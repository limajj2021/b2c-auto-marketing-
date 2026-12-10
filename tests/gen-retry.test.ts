// AI 生成避開半夜尖峰、Gemini 忙碌時換備援模型並隔一段時間自動重試；沒有成效權限的帳號每天自動重新檢查
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { upsertAccount } from '../src/threads/accounts';
import { ensureSlots, genBackoffMin, refreshAccountViews } from '../src/threads/scheduler';
import { timing } from '../src/threads/api';
import { jres, makeEnv, mockFetch } from './helpers';

let restore = () => {};
afterEach(() => restore());
beforeAll(() => { timing.sleep = async () => {}; });
const gem = (parts: string[]) => jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ parts }) }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } });
const busy = () => jres({ error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand.' } }, 503);

async function setup() {
  const env: any = await makeEnv();
  await env.DB.prepare(`UPDATE brand_settings SET posting_mode='A', auto_post_enabled=1, posts_per_day=1, publishing_times='["10:00"]', daily_gen_limit=10`).run();
  await upsertAccount(env, 'b1', { userId: '7', username: 'main', token: 'TOK', expiresAt: null });
  return env;
}
const slots = async (env: any) => (await env.DB.prepare(`SELECT id,status,scheduled_at,gen_attempts,gen_retries,next_gen_at,error_message FROM posts WHERE slot_key IS NOT NULL ORDER BY scheduled_at`).all()).results as any[];

describe('generation retry and off-peak timing', () => {
  it('does not write tomorrow\'s post at midnight; waits until the morning', async () => {
    const env = await setup();
    const m = mockFetch(() => gem(['鉤子，', '結尾。'])); restore = m.restore;
    await ensureSlots(env, new Date('2026-11-08T16:05:00Z')); // 台北 11/9 00:05：今天 10:00 的那篇照常，明天的還不寫
    expect((await slots(env)).map((r) => r.scheduled_at)).toEqual(['2026-11-09T02:00:00.000Z']);
    await ensureSlots(env, new Date('2026-11-09T01:00:00Z')); // 台北 09:00
    expect((await slots(env)).length).toBe(2);
  });

  it('when Gemini is busy it tries the backup model; still busy → waits and retries later without counting as a failure', async () => {
    const env = await setup();
    const models: string[] = [];
    let up = false;
    const m = mockFetch((u) => { models.push(u.split('/models/')[1]?.split(':')[0] ?? ''); return up ? gem(['鉤子，', '結尾。']) : busy(); }); restore = m.restore;
    const T0 = new Date("2026-11-08T23:30:00Z"); // 台北 07:30（明天的貼文還不會寫，只看今天這篇）
    await ensureSlots(env, T0);
    expect(models.slice(0, 2)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
    let [r] = await slots(env);
    expect(r).toMatchObject({ status: 'gen_failed', gen_attempts: 0, gen_retries: 1 });
    expect(r.next_gen_at).toBe(new Date(T0.getTime() + 15 * 60000).toISOString());
    expect(r.error_message).toContain('自動重試');
    // 時間還沒到不重試
    const n = models.length;
    await ensureSlots(env, new Date(T0.getTime() + 10 * 60000));
    expect(models.length).toBe(n);
    // 再忙一次：間隔加長
    await ensureSlots(env, new Date(T0.getTime() + 16 * 60000));
    [r] = await slots(env);
    expect(r.gen_retries).toBe(2); expect(r.gen_attempts).toBe(0);
    // 不忙了：自動完成，直接排程
    up = true;
    await ensureSlots(env, new Date(T0.getTime() + 50 * 60000));
    [r] = await slots(env);
    expect(r).toMatchObject({ status: 'scheduled', next_gen_at: null });
    expect(genBackoffMin(0)).toBe(15); expect(genBackoffMin(2)).toBe(60); expect(genBackoffMin(9)).toBe(120);
  });

  it('uses the backup model when only the main one is busy, and records which model wrote it', async () => {
    const env = await setup();
    const m = mockFetch((u) => u.includes('flash-lite') ? busy() : gem(['鉤子，', '結尾。'])); restore = m.restore;
    await ensureSlots(env, new Date('2026-11-09T00:30:00Z'));
    const [r] = await slots(env);
    expect(r.status).toBe('scheduled');
    const g: any = await env.DB.prepare(`SELECT model FROM ai_generations WHERE status='ok'`).first();
    expect(g.model).toBe('gemini-3.5-flash');
  });

  it('busy failures do not use up the daily AI quota', async () => {
    const env = await setup();
    await env.DB.prepare(`UPDATE brand_settings SET daily_gen_limit=1`).run();
    for (let i = 0; i < 3; i++) await env.DB.prepare(`INSERT INTO ai_generations(brand_id,provider,model,prompt_version,status,created_at) VALUES('b1','gemini','m','v3:x','failed',?)`).bind('2026-11-09T00:10:00.000Z').run();
    const m = mockFetch(() => gem(['鉤子，', '結尾。'])); restore = m.restore;
    await ensureSlots(env, new Date('2026-11-09T00:30:00Z'));
    expect((await slots(env))[0].status).toBe('scheduled');
  });
});

describe('insights permission recheck', () => {
  it('an account marked "no permission" is checked again after 24 hours and restored without reconnecting', async () => {
    const env: any = await makeEnv();
    const a = await upsertAccount(env, 'b1', { userId: '1', username: 'main', token: 'A', expiresAt: null });
    let allowed = false, calls = 0;
    const m = mockFetch(() => { calls++; return allowed ? jres({ data: [{ name: 'views', values: [{ value: 9, end_time: '2026-11-08T08:00:00+0000' }] }] }) : jres({ error: { code: 10, message: 'Application does not have permission for this action' } }, 403); }); restore = m.restore;
    const T = new Date('2026-11-08T05:00:00Z');
    await refreshAccountViews(env, T);
    const st = async () => ((await env.DB.prepare('SELECT insights_status s FROM threads_accounts WHERE id=?').bind(a).first()) as any).s;
    expect(await st()).toBe('no_permission');
    allowed = true;
    await refreshAccountViews(env, new Date(T.getTime() + 3 * 3600000));
    expect(calls).toBe(1); // 24 小時內不重查
    await refreshAccountViews(env, new Date(T.getTime() + 25 * 3600000));
    expect(await st()).toBe('ok');
  });
});
