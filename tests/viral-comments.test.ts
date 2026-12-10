// 爆文後保護與留言互動（參考 @darkseoking 的五件事）
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { accountContext, buildPrompt, loadAccountContext } from '../src/ai/gemini';
import { upsertAccount } from '../src/threads/accounts';
import { timing } from '../src/threads/api';
import { draftReplies, sendCommentReply, syncComments } from '../src/threads/comments';
import { detectViral, publishDue } from '../src/threads/scheduler';
import { jres, makeEnv, mockFetch } from './helpers';

let restore = () => {};
afterEach(() => restore());
beforeAll(() => { timing.sleep = async () => {}; });
const NOW = new Date('2026-12-10T04:00:00Z');
const h = (n: number) => new Date(NOW.getTime() - n * 3600000).toISOString();

async function post(env: any, account: number, o: { views?: number; published?: string; status?: string; content?: string; viral?: string; scheduled?: string; tag?: string; threadsId?: string } = {}) {
  const r = await env.DB.prepare(`INSERT INTO posts(brand_id,account_id,content,parts,status,topic_tag,threads_post_id,published_at,scheduled_at,viral_at,approved_by,updated_at,created_at) VALUES('b1',?,?,?,?,?,?,?,?,?,?,'x','x')`)
    .bind(account, o.content ?? '內容', JSON.stringify([o.content ?? '內容']), o.status ?? 'published', o.tag ?? null, o.threadsId ?? `T${Math.random()}`, o.published ?? null, o.scheduled ?? null, o.viral ?? null, o.status === 'scheduled' ? 'boss' : null).run();
  const id = r.meta.last_row_id as number;
  if (o.views !== undefined) await env.DB.prepare(`INSERT INTO post_metrics(post_id,brand_id,views,likes,replies,reposts,quotes,shares,fetched_at) VALUES(?,'b1',?,0,0,0,0,0,'x')`).bind(id, o.views).run();
  return id;
}

describe('positioning and diversity (things 1 and 5)', () => {
  it('no longer tells the AI to ride unrelated trending topics, and every prompt carries the niche rule', () => {
    const s: any = { style_preset: '', thread_min: 4, thread_max: 7, fact_bank: '', content_tone: 't', content_topics: '[]', banned_words: '[]', services: '', audience: '' };
    const b: any = { id: 'b', name: 'X', industry: 'general', description: 'd', timezone: 'Asia/Taipei' };
    for (const p of [buildPrompt(b, s, { variant: 'v4' }), buildPrompt(b, s, { variant: 'v4', voice: '【語氣】v' })]) {
      expect(p).not.toContain('熱門遊戲'); expect(p).not.toContain('社群上正在吵');
      expect(p).toMatch(/無關的熱門話題/);
    }
  });

  it('the next post must change topic, and right after a viral post it must not be a follow-up', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    await post(env, a, { content: '老車修理八千塊，修還是換？', published: h(50), tag: '機車維修' });
    await post(env, a, { content: '新進同事薪水比你高？', published: h(20), viral: h(18) });
    const ctx = await loadAccountContext(env, a, NOW);
    expect(ctx.lastTopics).toHaveLength(2);
    expect(ctx.afterViral).toContain('新進同事薪水');
    const rules = accountContext(ctx).join('\n');
    expect(rules).toContain('換一個主題');
    expect(rules).toContain('絕對不可以延續同主題');
  });
});

describe('viral detection and rest (thing 3)', () => {
  it('marks a post viral at 3x the account median (min 50) and only once', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    for (const v of [10, 12, 15, 8]) await post(env, a, { views: v, published: h(48) });
    const p = await post(env, a, { views: 40, published: h(2) });
    expect(await detectViral(env, p, a, 40, NOW)).toBe(false); // 3 倍中位數＝36，但不到 50
    expect(await detectViral(env, p, a, 60, NOW)).toBe(true);
    expect(await detectViral(env, p, a, 90, NOW)).toBe(false); // 已標記過
  });

  it('postpones only the same account’s next post until 36h after the viral one; never deletes it', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    const b = await upsertAccount(env, 'b1', { userId: '2', username: 'other', token: 'T2', expiresAt: null });
    await post(env, a, { published: h(10), viral: h(8) });
    const next = await post(env, a, { status: 'scheduled', scheduled: h(1) });
    const otherAcct = await post(env, b, { status: 'scheduled', scheduled: h(1) });
    const m = mockFetch((u) => u.includes('threads_publish') ? jres({ id: 'P' }) : jres({ id: 'C' })); restore = m.restore;
    await publishDue(env, NOW);
    const r1: any = await env.DB.prepare('SELECT status,scheduled_at FROM posts WHERE id=?').bind(next).first();
    expect(r1).toEqual({ status: 'scheduled', scheduled_at: new Date(Date.parse(h(10)) + 36 * 3600000).toISOString() });
    expect(((await env.DB.prepare('SELECT status FROM posts WHERE id=?').bind(otherAcct).first()) as any).status).toBe('published');
  });
});

describe('comment interaction (thing 2)', () => {
  const ai = (replies: unknown) => jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ replies }) }] } }] });

  it('pulls new comments (skipping our own chain), drafts replies, and leaves them for one-tap sending', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    const p = await post(env, a, { published: h(2), threadsId: 'ROOT' });
    let calls = 0;
    const m = mockFetch((u) => {
      if (u.includes('/ROOT/conversation')) { calls++; return jres({ data: [{ id: 'R1', text: '這個做法適合小社團嗎？', username: 'amy' }, { id: 'OWN', text: '串文第二則', username: 'main', is_reply_owned_by_me: true }, { id: 'R2', text: '加我賴賺大錢', username: 'spam' }] }); }
      if (u.includes('generativelanguage')) return ai([{ id: 1, reply: '小社團更適合，受眾精準反而好談。' }, { id: 2, reply: '' }]);
      return jres({ id: 'X' });
    }); restore = m.restore;
    await syncComments(env, NOW);
    const rows: any[] = (await env.DB.prepare('SELECT reply_id,status,draft FROM comment_replies ORDER BY id').all()).results;
    expect(rows.map((r) => r.reply_id)).toEqual(['R1', 'R2']);
    expect(rows[0]).toMatchObject({ status: 'pending', draft: '小社團更適合，受眾精準反而好談。' });
    expect(rows[1].status).toBe('skipped'); // 廣告不回
    await syncComments(env, NOW); // 30 分鐘內不重抓
    expect(calls).toBe(1);
    expect(((await env.DB.prepare('SELECT replies_status s FROM threads_accounts WHERE id=?').bind(a).first()) as any).s).toBe('ok');
    expect(p).toBeGreaterThan(0);
  });

  it('marks accounts without read permission so the dashboard can ask for one reconnect', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    await post(env, a, { published: h(2), threadsId: 'ROOT' });
    const m = mockFetch(() => jres({ error: { code: 10, message: 'Application does not have permission for this action' } }, 403)); restore = m.restore;
    await syncComments(env, NOW);
    expect(((await env.DB.prepare('SELECT replies_status s FROM threads_accounts WHERE id=?').bind(a).first()) as any).s).toBe('no_permission');
  });

  it('sends a reply once (to the comment), and auto mode sends right after drafting', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'T', expiresAt: null });
    const p = await post(env, a, { published: h(2) });
    await env.DB.prepare(`INSERT INTO comment_replies(brand_id,account_id,post_id,reply_id,username,text,status,draft,created_at,updated_at) VALUES('b1',?,?,'R9','amy','問題','pending','回答','x','x')`).bind(a, p).run();
    const bodies: string[] = [];
    const m = mockFetch((u, i) => { bodies.push(`${u} ${String(i?.body ?? '')}`); return u.includes('threads_publish') ? jres({ id: 'SENT' }) : jres({ id: 'C1' }); }); restore = m.restore;
    expect(await sendCommentReply(env, 1, '回答', 'boss', NOW)).toEqual({ ok: true });
    expect(bodies[0]).toContain('reply_to_id=R9');
    expect((await sendCommentReply(env, 1, '再一次', 'boss', NOW)).ok).toBe(false);
    // 自動回覆
    await env.DB.prepare(`UPDATE brand_settings SET auto_reply_comments=1`).run();
    await env.DB.prepare(`INSERT INTO comment_replies(brand_id,account_id,post_id,reply_id,username,text,status,created_at,updated_at) VALUES('b1',?,?,'R10','bob','好文','pending','x','x')`).bind(a, p).run();
    restore();
    const m2 = mockFetch((u) => u.includes('generativelanguage') ? ai([{ id: 2, reply: '謝謝你看完，最有感的是哪段？' }]) : u.includes('threads_publish') ? jres({ id: 'S2' }) : jres({ id: 'C2' })); restore = m2.restore;
    await draftReplies(env, NOW);
    expect(((await env.DB.prepare(`SELECT status FROM comment_replies WHERE reply_id='R10'`).first()) as any).status).toBe('sent');
  });
});
