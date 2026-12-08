// 每晚自動優化：當地時間凌晨（避開 00:00 尖峰），每個品牌用一次 AI 呼叫，
// 比較最近兩週「曝光最好」與「最差」的貼文，歸納 3～5 條具體寫法，存進 brand_learnings；
// 隔天 generateThread（v4）會把它放進 prompt。資料不夠（少於 6 篇有數據）就不跑。
import { BudgetError, canAfford } from '../budget';
import { getBrand, getSettings } from '../db';
import { logEvent } from '../log';
import type { Brand, Env, Settings } from '../types';
import { iso, localDate, zonedToUtc } from '../util/time';
import { STOCK_OPENERS, TransientGenError } from './gemini';
import { aiCall, pickProvider } from './provider';

const RUN_FROM = '02:30';
const RUN_UNTIL = '06:30';
const MIN_POSTS = 6;
const jitterMin = (brandId: string) => [...brandId].reduce((h, c) => (h * 33 + c.charCodeAt(0)) >>> 0, 5) % 60;

const LEARN_SCHEMA = { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' } } }, required: ['notes'], additionalProperties: false };

export interface LearnPost { id: number; account: string; head: string; tag: string | null; parts: number; views: number; likes: number; replies: number; clicks: number }

/** 讀最近 2～16 天已發布、有成效數據的貼文（太新的數字還沒穩定） */
export async function learnSample(env: Env, brandId: string, now: Date): Promise<LearnPost[]> {
  const rows = (await env.DB.prepare(
    `SELECT p.id,COALESCE(a.username,'') account,p.content,p.parts,p.topic_tag tag,m.views,m.likes,
            MAX(0,COALESCE(m.replies,0)-(COALESCE(json_array_length(p.parts),1)-1)) replies,
            (SELECT COALESCE(SUM(l.clicks),0) FROM post_links l WHERE l.brand_id=p.brand_id AND l.post_id=p.id) clicks
       FROM posts p JOIN post_metrics m ON m.post_id=p.id LEFT JOIN threads_accounts a ON a.id=p.account_id
      WHERE p.brand_id=? AND p.status='published' AND p.published_at BETWEEN ? AND ?
      ORDER BY p.published_at DESC LIMIT 80`,
  ).bind(brandId, new Date(now.getTime() - 16 * 86400000).toISOString(), new Date(now.getTime() - 36 * 3600000).toISOString()).all<any>()).results;
  return rows.map((r) => ({
    id: r.id, account: r.account, tag: r.tag, views: r.views ?? 0, likes: r.likes ?? 0, replies: r.replies ?? 0, clicks: r.clicks ?? 0,
    parts: (() => { try { return JSON.parse(r.parts ?? '[]').length || 1; } catch { return 1; } })(),
    head: String(r.content ?? '').split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 60),
  }));
}

/** 不用 AI 的統計：則數長短、主題標籤的平均曝光 */
export function learnStats(posts: LearnPost[]) {
  const avg = (xs: LearnPost[]) => (xs.length ? Math.round((xs.reduce((n, p) => n + p.views, 0) / xs.length) * 10) / 10 : null);
  const byTag = new Map<string, LearnPost[]>();
  for (const p of posts) if (p.tag) byTag.set(p.tag, [...(byTag.get(p.tag) ?? []), p]);
  return {
    posts: posts.length, avg_views: avg(posts),
    short_avg: avg(posts.filter((p) => p.parts <= 4)), long_avg: avg(posts.filter((p) => p.parts > 4)),
    // 少於 3 篇的標籤不給 AI 看，避免拿兩三篇的偶然當結論
    tags: [...byTag].filter(([, xs]) => xs.length >= 3).map(([tag, xs]) => ({ tag, n: xs.length, avg: avg(xs) })).sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0)).slice(0, 8),
  };
}

export function learnPrompt(brandName: string, posts: LearnPost[], stats: ReturnType<typeof learnStats>, prev: string[]): string {
  const sorted = [...posts].sort((a, b) => b.views + b.replies * 20 + b.clicks * 10 - (a.views + a.replies * 20 + a.clicks * 10));
  const line = (p: LearnPost) => `・曝光 ${p.views}／讚 ${p.likes}／回覆 ${p.replies}／點擊 ${p.clicks}｜${p.parts} 則｜#${p.tag ?? '無'}｜@${p.account}｜開頭：${p.head}`;
  return `你是 Threads 成長分析師。以下是「${brandName}」最近兩週已發布貼文的真實成效（同一批帳號、同一段時間）。

# 表現最好的
${sorted.slice(0, 6).map(line).join('\n')}

# 表現最差的
${sorted.slice(-6).reverse().map(line).join('\n')}

# 統計
共 ${stats.posts} 篇，平均曝光 ${stats.avg_views}；4 則以內平均 ${stats.short_avg ?? '—'}、5 則以上平均 ${stats.long_avg ?? '—'}
主題標籤平均曝光：${stats.tags.map((t) => `#${t.tag}(${t.n}篇,${t.avg})`).join('、') || '無'}
${prev.length ? `\n# 上一次的建議（數據不支持就推翻，有效就保留）\n${prev.map((x) => `・${x}`).join('\n')}\n` : ''}
請比較好與差的差別，歸納 3～5 條「下一篇該怎麼寫」的具體做法，每條一句、40 字內：
1. 只根據上面的數據，不要引用外部研究或編造數字；某個標籤或題材少於 3 篇就不能下結論，不要拿來當建議。
2. 只給方向，不要給具體句子或開頭（例如不要寫「用『我真的不懂』開頭」），也不要建議 @ 標註帳號。
3. 不要叫所有帳號都寫同一個題材；題材建議要回到品牌的服務範圍，並保持多樣。
4. 4 則以內與 5 則以上的平均差距小於兩成時，不要對則數下結論。
5. 要具體到能直接照做（第一行怎麼寫、題材往哪個方向、幾則、用什麼標籤），不要空泛的「要有價值」。
6. 不要建議誇大、保證或任何違規說法。
只輸出 JSON：{"notes":["…","…"]}`;
}

/** 品牌寫作風格指南：從官方帳號歷史文章歸納一次、之後重複使用（不必每次重新分析歷史文章） */
export async function getVoice(env: Env, brandId: string): Promise<string> {
  const r = await env.DB.prepare('SELECT voice FROM brand_learnings WHERE brand_id=?').bind(brandId).first<{ voice: string | null }>().catch(() => null);
  return (r?.voice ?? '').trim();
}

const VOICE_SCHEMA = { type: 'object', properties: { voice: { type: 'string' } }, required: ['voice'], additionalProperties: false };

/**
 * 沒有寫作風格指南的品牌：用品牌資料＋自己過去表現最好與最差的貼文開頭，請 AI 歸納一份「這個產業」的寫作指南，存起來重用。
 * 只借用 SnakeSponsor 學到的「格式與寫法維度」，內容一律依這個品牌的產業與讀者寫，不帶入其他品牌的用詞。失敗就回傳空字串（沿用舊版 prompt）。
 */
export async function ensureVoice(env: Env, brand: Brand, s: Settings, now = new Date()): Promise<string> {
  const rows = (await env.DB.prepare(
    `SELECT p.content,m.views FROM posts p JOIN post_metrics m ON m.post_id=p.id WHERE p.brand_id=? AND p.status='published' ORDER BY m.views DESC LIMIT 40`,
  ).bind(brand.id).all<{ content: string; views: number }>()).results;
  // 品牌資料空白時，至少要有 4 篇自己發過的貼文可以歸納
  if (!brand.description?.trim() && !s.services?.trim() && rows.length < 4) return '';
  const head = (r: { content: string; views: number }) => `・曝光 ${r.views}｜${String(r.content).split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 50)}`;
  const prompt = `你是 Threads 內容策略顧問。請替下面這個品牌寫一份「寫作風格指南」，之後 AI 每次幫它寫 Threads 串文都會照著寫。

# 品牌
名稱：${brand.name}
介紹：${brand.description || '（沒有填，請從下面的貼文判斷這個品牌在做什麼）'}
服務：${s.services}
讀者：${s.audience}
語氣偏好：${s.content_tone}
${rows.length >= 4 ? `\n# 這個品牌自己發過的貼文（曝光高到低，只看開頭）\n${rows.slice(0, 6).map(head).join('\n')}\n…\n${rows.slice(-4).map(head).join('\n')}\n` : ''}
# 要求
1. 依這個品牌的產業與讀者來寫，用詞、例子、讀者的處境都要是這個產業的；不要寫成其他產業。
2. 用下面這些標題，每項 1～3 句、要具體到能直接照做：
【讀者】他們是誰、正卡在什麼處境
【語氣】像誰在講話、怎麼稱呼讀者與自己
【開頭鉤子】這個產業適合的 3～4 種第一行寫法（衝突、反問、反常識、具體數字），附方向但不要寫完整句子
【敘事邏輯】一串文從頭到尾怎麼推進
【用字】這個產業讀者熟悉的 6～10 個詞
【排版】每則 3～8 行、一行一個子句、段落空一行、emoji 只當段落標記
【產品置入】服務只在最後一兩則出現、怎麼帶
【結尾】一句讀者答得出來的問句＋低門檻邀請，以 👇 結尾
【不要寫】這個產業容易寫壞的 3～4 種寫法（含誇大、保證、AI 腔）
${rows.length >= 4 ? '3. 參考上面曝光高的貼文開頭有什麼共通點，寫進【開頭鉤子】；曝光低的寫法放進【不要寫】。' : ''}
4. 全文繁體中文，600 字以內，不要編造品牌沒提供的數字或實績。
只輸出 JSON：{"voice":"指南全文（用 \\n 換行）"}`;
  try {
    const r = await aiCall(env, { prompt, maxTokens: 1500, kind: 'learn', temperature: 0.4, schema: VOICE_SCHEMA }, now);
    // AI 有時會把標題後面的說明一起抄進來（【讀者】他們是誰…），只留標題
    const voice = String(JSON.parse(r.raw.replace(/^```(?:json)?|```$/g, '').trim())?.voice ?? '').trim().replace(/^(【[^】]+】)[^\n]*(?=\n)/gm, '$1').slice(0, 1500);
    await env.DB.prepare(`INSERT INTO ai_generations(brand_id,provider,model,prompt_version,input_tokens,output_tokens,status,result,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .bind(brand.id, r.provider, r.model, 'voice', r.inT, r.outT, voice ? 'ok' : 'failed', voice || null, iso(now)).run();
    if (!/【語氣】/.test(voice)) return '';
    await env.DB.prepare(`INSERT INTO brand_learnings(brand_id,notes,voice,updated_at) VALUES(?,?,?,?) ON CONFLICT(brand_id) DO UPDATE SET voice=excluded.voice`)
      .bind(brand.id, '[]', voice, iso(now)).run();
    await logEvent(env, brand.id, 'info', 'brand_voice', '已依品牌資料與過去貼文建立寫作風格指南（之後每次寫文章都會套用）');
    return voice;
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    // 記一筆失敗，排程 6 小時內不再重試
    await env.DB.prepare(`INSERT INTO ai_generations(brand_id,provider,model,prompt_version,status,error_message,created_at) VALUES(?,?,?,?,?,?,?)`)
      .bind(brand.id, 'gemini', env.GEMINI_MODEL || 'gemini-3.5-flash-lite', 'voice', 'failed', String((e as Error).message).slice(0, 200), iso(now)).run().catch(() => {});
    return '';
  }
}

export async function getLearnings(env: Env, brandId: string): Promise<string[]> {
  const r = await env.DB.prepare('SELECT notes FROM brand_learnings WHERE brand_id=?').bind(brandId).first<{ notes: string }>().catch(() => null);
  try { const a = JSON.parse(r?.notes ?? '[]'); return Array.isArray(a) ? a.map(String).slice(0, 5) : []; } catch { return []; }
}

/** cron 每輪呼叫；只在當地凌晨的時間窗、每天一次才真的跑 */
export async function nightlyLearn(env: Env, now: Date): Promise<'skipped' | 'no_data' | 'done' | 'busy' | 'failed'> {
  const brand = await getBrand(env);
  const s = await getSettings(env, brand.id);
  if (!s.nightly_learn || !env.GEMINI_API_KEY) return 'skipped';
  const today = localDate(now, brand.timezone);
  const from = zonedToUtc(today, RUN_FROM, brand.timezone).getTime() + jitterMin(brand.id) * 60000;
  if (now.getTime() < from || now.getTime() > zonedToUtc(today, RUN_UNTIL, brand.timezone).getTime()) return 'skipped';
  const row = await env.DB.prepare('SELECT notes,run_day FROM brand_learnings WHERE brand_id=?').bind(brand.id).first<{ notes: string; run_day: string | null }>();
  if (row?.run_day === today) return 'skipped';
  const markRan = (notes: string, stats: unknown) => env.DB.prepare(
    `INSERT INTO brand_learnings(brand_id,notes,stats,run_day,updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT(brand_id) DO UPDATE SET notes=excluded.notes,stats=excluded.stats,run_day=excluded.run_day,updated_at=excluded.updated_at`,
  ).bind(brand.id, notes, JSON.stringify(stats), today, iso(now)).run();
  const posts = await learnSample(env, brand.id, now);
  const stats = learnStats(posts);
  if (posts.length < MIN_POSTS) { await markRan(row?.notes ?? '[]', { ...stats, skipped: '數據不足' }); return 'no_data'; }
  if (!canAfford(env, 6)) return 'skipped';
  const prev = await getLearnings(env, brand.id);
  // Claude 額度吃緊（用到 70%）就先不做每晚優化，留給寫文章
  const pick = await pickProvider(env, now);
  if (!pick || pick.budget !== 'ok') return 'skipped';
  const started = Date.now();
  try {
    const r = await aiCall(env, { prompt: learnPrompt(brand.name, posts, stats, prev), maxTokens: 600, kind: 'learn', temperature: 0.3, schema: LEARN_SCHEMA }, now);
    const raw = r.raw, used = r.model, data = { usageMetadata: { promptTokenCount: r.inT, candidatesTokenCount: r.outT } };
    const notes = (JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim())?.notes ?? []).map((x: unknown) => String(x).trim().slice(0, 80)).filter(Boolean)
      // 防呆：不能有禁用套話、@ 帳號或照抄用的引號句子
      .filter((n: string) => !STOCK_OPENERS.some((w) => n.includes(w)) && !/[@#]/.test(n) && !/標籤/.test(n) && !/[「『][^」』]{6,}[」』]開頭/.test(n)).slice(0, 5);
    if (!notes.length) throw new Error('AI 沒有給出建議');
    await env.DB.prepare(`INSERT INTO ai_generations(brand_id,provider,model,prompt_version,input_tokens,output_tokens,status,result,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .bind(brand.id, r.provider, used, 'learn', data?.usageMetadata?.promptTokenCount ?? 0, data?.usageMetadata?.candidatesTokenCount ?? 0, 'ok', JSON.stringify(notes), Date.now() - started, iso(now)).run();
    await markRan(JSON.stringify(notes), stats);
    await logEvent(env, brand.id, 'info', 'nightly_learn', `每晚自動優化：依最近 ${stats.posts} 篇的成效更新了 ${notes.length} 條寫法`, { notes, stats });
    return 'done';
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    if (e instanceof TransientGenError) return 'busy'; // 不記今天已跑，時間窗內下一輪再試
    await markRan(row?.notes ?? '[]', { ...stats, error: String((e as Error).message).slice(0, 120) }); // 保留舊建議，明天再試
    await logEvent(env, brand.id, 'warn', 'nightly_learn', `每晚自動優化這次沒有成功，保留原本的建議：${(e as Error).message}`);
    return 'failed';
  }
}

