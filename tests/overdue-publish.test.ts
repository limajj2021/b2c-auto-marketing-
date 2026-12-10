// 審核逾時自動發布：審核模式下 AI 排程寫好的草稿，時間到了沒人審就自動發，積壓的分散到之後幾天
import { describe, expect, it } from 'vitest';
import { upsertAccount } from '../src/threads/accounts';
import { publishDue, releaseOverdue } from '../src/threads/scheduler';
import { makeEnv } from './helpers';

const NOW = new Date('2026-11-26T03:05:00Z'); // 台北 11:05
async function setup() {
  const env: any = await makeEnv();
  await env.DB.prepare(`UPDATE brand_settings SET posting_mode='B', auto_post_enabled=1`).run();
  const a = await upsertAccount(env, 'b1', { userId: '7', username: 'main', token: 'TOK', expiresAt: null });
  const add = (slot: string | null, at: string, err: string | null = null, content = '正常的貼文內容。') =>
    env.DB.prepare(`INSERT INTO posts(brand_id,account_id,content,parts,status,slot_key,scheduled_at,error_message,updated_at,created_at) VALUES('b1',?,?,?,'draft',?,?,?,'x','x')`)
      .bind(a, content, JSON.stringify([content]), slot, at, err).run();
  return { env, a, add };
}
const rows = async (env: any) => (await env.DB.prepare(`SELECT id,status,approved_by,scheduled_at,error_message FROM posts ORDER BY id`).all()).results as any[];

describe('overdue drafts are published automatically', () => {
  it('a draft just past its time goes out now; older backlog is spread one per day, newest first', async () => {
    const { env, add } = await setup();
    await add('d1', '2026-11-26T02:00:00.000Z'); // 1 小時前 → 馬上
    await add('d2', '2026-11-25T02:00:00.000Z'); // 昨天 → 積壓
    await add('d3', '2026-11-24T02:00:00.000Z'); // 前天 → 積壓
    await add('d4', '2026-11-27T02:00:00.000Z'); // 還沒到 → 不動
    expect(await releaseOverdue(env, NOW)).toBe(3);
    const r = await rows(env);
    expect(r[0]).toMatchObject({ status: 'scheduled', approved_by: 'overdue', scheduled_at: NOW.toISOString() });
    expect(r[1]).toMatchObject({ status: 'scheduled', scheduled_at: '2026-11-26T06:00:00.000Z' }); // 原本 10:00 → 今天 14:00
    expect(r[2]).toMatchObject({ status: 'scheduled', scheduled_at: '2026-11-27T06:00:00.000Z' }); // 隔天
    expect(r[3].status).toBe('draft');
    // 新的積壓接在最後一篇的隔天，不會同一天塞兩篇
    await add('d5', '2026-11-23T02:00:00.000Z');
    await releaseOverdue(env, NOW);
    expect((await rows(env))[4].scheduled_at).toBe('2026-11-28T06:00:00.000Z');
  });

  it('leaves manual / ChatGPT drafts, drafts needing edits, and failing content alone; can be switched off', async () => {
    const { env, add } = await setup();
    await add(null, '2026-11-26T02:00:00.000Z'); // 手動或 ChatGPT 存的
    await add('e1', '2026-11-26T02:00:00.000Z', '內容檢查未通過：x');
    await add('e2', '2026-11-26T02:00:00.000Z', null, '保證獲利，穩賺不賠');
    await env.DB.prepare(`UPDATE brand_settings SET banned_words='["穩賺不賠"]'`).run();
    await releaseOverdue(env, NOW);
    const r = await rows(env);
    expect(r.every((x) => x.status === 'draft')).toBe(true);
    expect(r[2].error_message).toContain('內容檢查未通過');
    await add('e3', '2026-11-26T02:00:00.000Z');
    await env.DB.prepare(`UPDATE brand_settings SET overdue_publish=0`).run();
    expect(await releaseOverdue(env, NOW)).toBe(0);
  });

  it('auto-released posts stop when auto posting is paused (treated like AI-approved, not human-approved)', async () => {
    const { env, add } = await setup();
    await add('d1', '2026-11-26T02:00:00.000Z');
    await releaseOverdue(env, NOW);
    await publishDue(env, NOW, true); // humanOnly：自動發文暫停時
    expect((await rows(env))[0].status).toBe('scheduled');
  });
});
