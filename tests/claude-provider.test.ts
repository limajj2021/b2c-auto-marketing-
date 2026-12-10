// 改用 Claude（有金鑰時）、每週用量上限 10%、行銷 Skills 按需載入、品牌風格指南
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildPrompt, generateThread } from '../src/ai/gemini';
import { pickSkills } from '../src/ai/skills';
import { claudeBudget, weekStart } from '../src/ai/usage';
import { timing } from '../src/threads/api';
import { jres, makeEnv, mockFetch } from './helpers';

let restore = () => {};
afterEach(() => restore());
beforeAll(() => { timing.sleep = async () => {}; });
const NOW = new Date('2026-12-02T04:00:00Z'); // 台北週三 12:00
const claudeOk = (parts: string[]) => jres({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ parts, topic_tag: '活動贊助' }) }], usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } });

describe('Claude provider', () => {
  it('uses Claude with structured output and low effort when the key is set, and records usage', async () => {
    const env: any = await makeEnv(); env.ANTHROPIC_API_KEY = 'sk-test';
    const reqs: any[] = [];
    const m = mockFetch((u, i) => { reqs.push({ u, body: JSON.parse(String(i?.body)) }); return claudeOk(['迎新預算只剩三千塊，你還在掃街？', '結尾？']); }); restore = m.restore;
    const g = await generateThread(env, {}, NOW);
    expect(reqs[0].u).toContain('api.anthropic.com/v1/messages');
    expect(reqs[0].body).toMatchObject({ model: 'claude-opus-5-5', output_config: { effort: 'low', format: { type: 'json_schema' } } });
    expect(g.parts[0]).toContain('迎新預算');
    const r: any = await env.DB.prepare(`SELECT provider,model,input_tokens,output_tokens FROM ai_generations WHERE status='ok'`).first();
    expect(r).toEqual({ provider: 'claude', model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 500 });
  });

  it('stays on Gemini without a Claude key', async () => {
    const env: any = await makeEnv();
    const m = mockFetch((u) => { expect(u).toContain('generativelanguage'); return jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ parts: ['新進同事薪水比你高？', '結尾？'] }) }] } }] }); }); restore = m.restore;
    await generateThread(env, {}, NOW);
  });

  it('weekly cap = 10% of the budget across all brands; tight at 70% stops rewrites, 100% falls back to Gemini or pauses until Monday', async () => {
    const env: any = await makeEnv(); env.ANTHROPIC_API_KEY = 'sk-test'; env.CLAUDE_WEEKLY_BUDGET_USD = '20';
    expect(weekStart(NOW).toISOString()).toBe('2026-11-29T16:00:00.000Z'); // 台北週一 11/30 00:00
    const spend = (inT: number, outT: number, at = '2026-12-01T00:00:00.000Z') => env.DB.prepare(`INSERT INTO ai_generations(brand_id,provider,model,prompt_version,input_tokens,output_tokens,status,created_at) VALUES('other','claude','claude-opus-5-5','v4:A',?,?,'ok',?)`).bind(inT, outT, at).run();
    await spend(1_000_000, 0, '2026-11-25T00:00:00.000Z'); // 上週的不算
    expect((await claudeBudget(env, NOW)).state).toBe('ok');
    await spend(100_000, 55_000); // 0.4 + 1.1 = $1.5 ≥ 70% of $2
    let b = await claudeBudget(env, NOW);
    expect(b).toMatchObject({ state: 'tight', spentUsd: 1.5, capUsd: 2 });
    // 吃緊時開頭慢鋪陳也不重寫（只呼叫一次）
    let n = 0;
    const m = mockFetch((u) => { if (u.includes('anthropic')) { n++; return claudeOk(['每到週末的午後，\n社團辦公室裡。', '結尾？']); } return jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ parts: ['Gemini 寫的鉤子？', '結尾？'] }) }] } }] }); }); restore = m.restore;
    await generateThread(env, {}, NOW);
    expect(n).toBe(1);
    await spend(0, 30_000); // 再 $0.6 → 超過 $2
    b = await claudeBudget(env, NOW);
    expect(b.state).toBe('paused'); expect(b.resetAt).toBe('2026-12-06T16:00:00.000Z');
    const g = await generateThread(env, {}, NOW); // 有 Gemini 金鑰 → 暫時改用 Gemini
    expect(g.parts[0]).toContain('Gemini');
    expect(n).toBe(1);
    env.GEMINI_API_KEY = '';
    await expect(generateThread(env, {}, NOW)).rejects.toThrow('下週一自動恢復');
  });
});

describe('skills and brand voice', () => {
  it('loads only the skills a task needs and puts the stored voice guide into the prompt', () => {
    expect(pickSkills('write', { name: '史邦蛇', description: '幫活動找贊助' }, { services: '' } as any)).toContain('events');
    expect(pickSkills('write', { name: 'X', description: '房仲' }, { services: '' } as any)).not.toContain('events');
    expect(pickSkills('idea', { name: 'X', description: '' }, { services: '' } as any)).toEqual(['pillars']);
    const s: any = { style_preset: '', thread_min: 4, thread_max: 7, fact_bank: '', content_tone: 't', content_topics: '[]', banned_words: '[]', services: '', audience: '' };
    const p = buildPrompt({ id: 'b', name: '史邦蛇', industry: 'general', description: '幫活動找贊助', timezone: 'Asia/Taipei' } as any, s, { variant: 'v4', voice: '【語氣】像業內前輩' });
    for (const k of ['品牌寫作風格', '不可照抄', '【語氣】像業內前輩', '像真人講話', '主辦方的處境', '寫完自己刪一輪']) expect(p).toContain(k);
    expect(p).not.toContain('至少一次翻轉歸因');
  });
});

describe('thread length cap', () => {
  it('keeps the ending when the model writes too many parts', async () => {
    const { fitParts } = await import('../src/ai/gemini');
    const r = fitParts(['鉤子？', '短一', '短二', '比較長的一段內容在這裡', '短三', '結尾邀請👇'], 4);
    expect(r).toHaveLength(4);
    expect(r[0]).toBe('鉤子？'); expect(r[3]).toContain('結尾邀請');
    expect(r.join('').replace(/\n/g, '')).toBe('鉤子？短一短二比較長的一段內容在這裡短三結尾邀請👇'.replace(/\n/g, '')); // 一句都沒丟
    expect(fitParts(['1', '2'], 5)).toEqual(['1', '2']);
    expect(fitParts(['1', '2', '3'], 1)).toEqual(['1\n\n2\n\n3']);
  });
});

describe('v5 voice prompt', () => {
  it('is compact, gives a per-part plan and flags simplified Chinese', async () => {
    const { buildPrompt, partPlan, SIMPLIFIED } = await import('../src/ai/gemini');
    const plan = partPlan('A → B → C → 「想像一下：」before→after ×3 → 三贏 → 我們', 5);
    expect(plan).toHaveLength(5); expect(plan[0]).toBe('A'); expect(plan[4]).toContain('👇');
    expect(plan.join('|')).toContain('before 對比 after');
    const s: any = { style_preset: '', thread_min: 4, thread_max: 7, fact_bank: '自述：200 萬', content_tone: 't', content_topics: '[]', banned_words: '[]', services: '贊助顧問', audience: '社團' };
    const p = buildPrompt({ id: 'b', name: '史邦蛇', industry: 'general', description: 'd', timezone: 'Asia/Taipei' } as any, s, { variant: 'v4', voice: '【語氣】前輩', pattern: 'C', recent: ['舊開頭'] });
    for (const k of ['剛好寫 5 則', '第 1 則：', '第 5 則：', '【語氣】前輩', '舊開頭', '自述：200 萬']) expect(p).toContain(k);
    expect(p).not.toContain('新進同事'); // 不再夾帶別的品牌的例子
    expect(p.length).toBeLessThan(3000);
    expect(SIMPLIFIED.test('其實不是靠运气')).toBe(true);
    const { tidyPart } = await import('../src/ai/gemini');
    expect(tidyPart('你還在到处求品牌施捨經費嗎？')).toBe('你還在到處求品牌施捨經費嗎？'); expect(SIMPLIFIED.test('其實不是靠運氣，後來發現')).toBe(false);
  });
});

describe('v5 fixes from batch 4', () => {
  it('collapses double spacing, measures long lines, and can hide brand claims', async () => {
    const { tidyPart, longLineRatio, buildPrompt } = await import('../src/ai/gemini');
    expect(tidyPart('你還在拿辛苦去敲門嗎？\n\n別傻了。\n\n很多人以為是企劃書不夠精美，\n\n但真相是⋯')).not.toMatch(/\n\n/);
    expect(tidyPart('第一段的第一行，\n第一段第二行。\n\n第二段。')).toMatch(/\n\n/); // 正常的段落空行保留
    expect(longLineRatio(['有些人的「提案」卻像在談一場正式的「商業合作」？\n短行，'])).toBe(0.5);
    const s: any = { style_preset: '', thread_min: 4, thread_max: 7, fact_bank: '自述：200 萬', content_tone: 't', content_topics: '[]', banned_words: '[]', services: '', audience: '' };
    const b = { id: 'b', name: 'X', industry: 'general', description: 'd', timezone: 'Asia/Taipei' } as any;
    expect(buildPrompt(b, s, { variant: 'v4', voice: 'v', brag: false })).not.toContain('自述：200 萬');
    expect(buildPrompt(b, s, { variant: 'v4', voice: 'v', brag: true })).toContain('自述：200 萬');
  });
});

describe('industry voice for every brand', () => {
  it('builds a per-brand voice from its own data, and v5 keeps industry rules (banned words, finance) without SnakeSponsor wording', async () => {
    const { ensureVoice, getVoice } = await import('../src/ai/learn');
    const { buildPrompt, PATTERNS } = await import('../src/ai/gemini');
    const env: any = await makeEnv();
    let body = '';
    const m = mockFetch((_u, i) => { body = String(i?.body); return jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ voice: '【讀者】小資上班族\n【語氣】像懂錢的朋友' }) }] } }] }); }); restore = m.restore;
    const brand: any = { id: 'b1', name: '安流', industry: 'general', description: '資金流動夥伴', timezone: 'Asia/Taipei' };
    const s: any = { services: '資金規劃', audience: '上班族', content_tone: '親切', banned_words: '["保證過件"]', fact_bank: '', thread_min: 4, thread_max: 7, content_topics: '[]' };
    expect(await ensureVoice(env, brand, s)).toContain('【語氣】');
    expect(body).toContain('依這個品牌的產業與讀者來寫');
    expect(await getVoice(env, 'b1')).toContain('懂錢的朋友');
    const p = buildPrompt(brand, s, { variant: 'v4', voice: await getVoice(env, 'b1'), pattern: 'A' });
    expect(p).toContain('保證過件'); expect(p).toContain('本品牌與金錢相關');
    expect(p).not.toContain('乞討'); expect(PATTERNS.A.flow).not.toContain('乞討');
  });
});

describe('mechanical cleanup', () => {
  it('drops a sentence repeated across parts and keeps 👇 only in the last part', async () => {
    const { dedupeParts } = await import('../src/ai/gemini');
    const rep = '透過 LINE 聯繫安流，線上評估讓資金安排更清楚。';
    const r = dedupeParts([`第一則內容，\n\n${rep}\n👇`, `第二則內容？👇\n\n${rep}\n👇`, `最後一則？\n${rep}\n👇`]);
    expect(r[0]).toBe('第一則內容，'); expect(r[1]).toBe('第二則內容？');
    expect(r[2]).toContain(rep); expect(r[2]).toContain('👇');
  });
});

describe('per-brand model', () => {
  it('uses the brand ai_model for writing when set', async () => {
    const env: any = await makeEnv();
    await env.DB.prepare(`UPDATE brand_settings SET ai_model='gemini-3.5-flash'`).run();
    const urls: string[] = [];
    const m = mockFetch((u) => { urls.push(u); return jres({ candidates: [{ content: { parts: [{ text: JSON.stringify({ parts: ['新進同事薪水比你高？', '結尾？'] }) }] } }] }); }); restore = m.restore;
    await generateThread(env, {}, NOW);
    expect(urls[0]).toContain('/models/gemini-3.5-flash:generateContent');
  });
});
