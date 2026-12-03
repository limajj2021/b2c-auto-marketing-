// prompt v4（第一行要有張力、串縮短、修「，。」）與每晚自動優化
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildPrompt, cleanPunct, generateThread, threadRange, tidyPart } from '../src/ai/gemini';
import { nightlyLearn } from '../src/ai/learn';
import { timing } from '../src/threads/api';
import { jres, makeEnv, mockFetch } from './helpers';

let restore = () => {};
afterEach(() => restore());
beforeAll(() => { timing.sleep = async () => {}; });
const gem = (o: unknown) => jres({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } });

describe('v4 layout fixes', () => {
  it('removes doubled punctuation, leading commas and emoji piles', () => {
    expect(cleanPunct('每到週末的下午茶時段，。')).toBe('每到週末的下午茶時段，');
    expect(cleanPunct('這句話你聽過嗎？，。')).toBe('這句話你聽過嗎？');
    expect(cleanPunct('、「下個月的保養費有著落嗎？」')).toBe('「下個月的保養費有著落嗎？」');
    expect(cleanPunct('旁邊的上班族皺眉。👉💬🧠')).toBe('旁邊的上班族皺眉。👉');
    expect(cleanPunct('真相是……')).toBe('真相是……');
    expect(tidyPart('咖啡廳裡總會出現兩種人，。\n一種先存錢，。')).not.toMatch(/，。/);
  });

  it('v4 caps auto threads at 3–5 parts and asks for a tense first line; v3 unchanged', () => {
    expect(threadRange({ thread_min: 4, thread_max: 7 } as any, true)).toEqual({ min: 3, max: 5 });
    expect(threadRange({ thread_min: 4, thread_max: 7 } as any, false)).toEqual({ min: 4, max: 7 });
    expect(threadRange({ thread_min: 1, thread_max: 1 } as any, true)).toEqual({ min: 1, max: 1 });
    const s: any = { style_preset: '', thread_min: 4, thread_max: 7, fact_bank: '', content_tone: 't', content_topics: '[]', banned_words: '[]', services: '', audience: '' };
    const p = buildPrompt({ id: 'b', name: 'X', industry: 'general', description: 'd', timezone: 'Asia/Taipei' } as any, s, { variant: 'v4', learnings: ['第一行用薪水衝突'] });
    for (const k of ['3 到 5 則', '第一行就要有張力', '每到＿＿', '一個位置只放一個標點', '具體」的興趣社群', '第一行用薪水衝突']) expect(p).toContain(k);
  });

  it('rewrites once when the first line is a slow scene-setting opener', async () => {
    const env: any = await makeEnv();
    const prompts: string[] = [];
    const m = mockFetch((_u, i) => {
      prompts.push(String(i?.body));
      return gem({ parts: [prompts.length === 1 ? '每到週末的下午茶時段，\n咖啡廳裡總會出現兩種人。' : '新進同事的薪水比你高，\n你會當天去找主管談嗎？', '結尾？'] });
    }); restore = m.restore;
    const g = await generateThread(env, {});
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain('慢慢鋪陳');
    expect(g.parts[0]).toContain('新進同事');
  });
});

describe('nightly self-optimization', () => {
  async function seed(env: any, n: number) {
    for (let i = 0; i < n; i++) {
      const r = await env.DB.prepare(`INSERT INTO posts(brand_id,content,parts,status,topic_tag,published_at,updated_at,created_at) VALUES('b1',?,?,'published',?,?,'x','x')`)
        .bind(`開頭${i}號`, JSON.stringify(Array(i % 2 ? 7 : 4).fill('x')), i % 2 ? '生活理財' : '職場薪資', '2026-11-25T02:00:00.000Z').run();
      await env.DB.prepare(`INSERT INTO post_metrics(post_id,brand_id,views,likes,replies,reposts,quotes,shares,fetched_at) VALUES(?,'b1',?,0,0,0,0,0,'x')`).bind(r.meta.last_row_id, i % 2 ? 3 : 40).run();
    }
  }
  const NIGHT = new Date('2026-11-29T20:00:00Z'); // 台北 11/30 04:00

  it('runs once a night in the early-morning window, saves notes, and the next post uses them', async () => {
    const env: any = await makeEnv();
    await env.DB.prepare(`UPDATE brand_settings SET daily_gen_limit=1`).run();
    await seed(env, 8);
    const bodies: string[] = [];
    const m = mockFetch((_u, i) => { const b = String(i?.body); bodies.push(b); return b.includes('成長分析師') ? gem({ notes: ['第一行用薪水衝突開頭', '串文 4 則以內'] }) : gem({ parts: ['新進同事薪水比你高，你會去談嗎？', '結尾？'] }); }); restore = m.restore;
    expect(await nightlyLearn(env, new Date('2026-11-29T14:00:00Z'))).toBe('skipped'); // 台北 22:00 不跑
    expect(await nightlyLearn(env, NIGHT)).toBe('done');
    const learnPrompt = bodies.find((b) => b.includes('成長分析師'))!;
    expect(learnPrompt).toContain('4 則以內平均 40');
    expect(learnPrompt).toContain('#職場薪資');
    expect(await nightlyLearn(env, new Date(NIGHT.getTime() + 30 * 60000))).toBe('skipped'); // 一天一次
    // 學習呼叫不吃每日生成額度（上限 1 仍可生成），且建議會進 prompt
    await generateThread(env, {});
    expect(bodies[bodies.length - 1]).toContain('第一行用薪水衝突開頭');
  });

  it('skips when there is too little data, keeps old notes when Gemini is busy, and can be switched off', async () => {
    const env: any = await makeEnv();
    await seed(env, 3);
    const m = mockFetch(() => jres({ error: { code: 503 } }, 503)); restore = m.restore;
    expect(await nightlyLearn(env, NIGHT)).toBe('no_data');
    const env2: any = await makeEnv();
    await seed(env2, 8);
    expect(await nightlyLearn(env2, NIGHT)).toBe('busy');
    expect(await env2.DB.prepare('SELECT * FROM brand_learnings').first()).toBeNull(); // 沒記今天已跑：下一輪再試
    await env2.DB.prepare(`UPDATE brand_settings SET nightly_learn=0`).run();
    expect(await nightlyLearn(env2, NIGHT)).toBe('skipped');
  });
});
