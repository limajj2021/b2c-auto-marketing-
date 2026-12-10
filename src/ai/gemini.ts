import { getBrand, getSettings, jsonArr } from '../db';
import { effective, type Account } from '../threads/accounts';
import type { Brand, Env, Settings } from '../types';
import { REGULATED_INDUSTRIES } from '../types';
import { localDate, iso, zonedToUtc } from '../util/time';
import { THREADS_MAX_CHARS, checkParts } from './compliance';
import { toTag } from '../threads/topic';
import { BudgetError, geminiFetch } from '../budget';
import { similarity } from '../util/text';
import { getLearnings, getVoice } from './learn';
import { aiCall } from './provider';
import { pickSkills, skillText } from './skills';
import type { BudgetState } from './usage';
import { timing } from '../threads/api';

export class QuotaError extends Error {}

export interface GenResult { generationId: number; parts: string[]; issues: string[]; /** AI 為這篇挑的主題標籤 */ tag: string }
/** autoPublish：全自動發文，寫完沒人會改，所以不能留空格給人補；fix：上一版沒過檢查的原因，這次要避開 */
/** variant：底層 Prompt 版本（回測時可指定 v2／v3）；recent：同品牌最近發過或排好的開頭，避免各帳號寫出雷同的東西 */
export interface GenOpts { topic?: string; account?: Account | null; rewriteOf?: string[]; pattern?: PatternKey; autoPublish?: boolean; fix?: string[]; variant?: 'v2' | 'v3' | 'v4'; recent?: string[]; angle?: string; learnings?: string[]; voice?: string;
  /** 這個帳號最近兩篇寫了什麼（連續兩篇不能同主題） */ lastTopics?: string[];
  /** 這個帳號最近一篇爆文（爆文後下一篇要換角度，不可延續同主題） */ afterViral?: string; /** v5：這篇可不可以提自家實績數字（約三篇一次，避免行銷感太重） */ brag?: boolean; /** 指定 Gemini 模型（回測比較用） */ model?: string }

/** 底層 Prompt 版本：寫進 ai_generations.prompt_version（格式 v2:套路代號），方便日後比較哪個套路成效好 */
export const PROMPT_VERSION = 'v4';
/** 正式環境用哪一版（回測通過才切換）；回測時用 GenOpts.variant 指定 */
// 2026-11-19 回測：觸及預測分數 v2 57～58 → v3 70～81，開頭雷同度 0.1 → 0.0
// 2026-11-30 v4：ANFLOW 實際數據顯示 v3 開頭變成場景鋪陳（平均曝光 7.9 vs ChatGPT 13.7），且出現「，。」→ 第一行要有張力、串縮短、修標點
export const ACTIVE_PROMPT: 'v2' | 'v3' | 'v4' = 'v4';

/** 開頭不能直接套用的套話：模板只當骨架，照抄會讓每個帳號看起來一樣，也是演算法判定低品質的訊號 */
export const STOCK_OPENERS = ['其實只在乎三件事', '只在乎三件事', '醒醒吧', '這不是你能力的問題', '別再被假', '像在「乞討」', '像在乞討', '別傻了', '你以為只要'];
/** 金融借貸敏感詞：Meta 對推薦借貸類內容較保守，開頭避開，改講生活裡的錢 */
export const SENSITIVE_HOOK = ['借錢', '借款', '貸款', '放款', '核貸', '撥款', '利率', '利息', '額度', '調頭寸', '週轉', '周轉', '融資', '信貸'];

/** 開頭切入角度：每篇隨機指定一種，避免 AI 每篇都寫成同一個場景（回測發現會一直寫「週五晚上的咖啡廳」） */
export const OPENING_ANGLES = [
  '從一個跟本帳號主軸直接相關的近期變化或節日切入（跟主軸無關的熱門話題不要用）', '從一句客戶或身邊人真的會說的話（引號）切入', '從一個反直覺的數字或比例切入（只能用可引用數據，沒有就用情境假設）',
  '從一個具體物品切入（收據、合約、手機畫面、行事曆…自己挑）', '從兩種人的對比切入', '從一個常見誤解或流行說法切入，然後反駁',
  '從一段對話切入', '從一個時間點的倒數切入', '從一個職業或身分的日常切入', '從讀者會想留言反駁的一句話切入',
];

/** v4：第一行不能是慢慢鋪陳的場景（v3 實測變成「每到＿＿的＿＿裡，總坐著＿＿」，曝光最差） */
export const SLOW_OPENER = /^(每到|每當|每次到|每年|在[^，。？！]{1,14}裡|[^，。？！]{0,10}(午後|傍晚|深夜|清晨|下午|晚上)[^，。？！]{0,6}[，,])/u;

/**
 * 帳號層級的多樣性規則（依 @darkseoking 的實測心得：爆文後發高度相似的延伸文會被多樣性機制壓下去）：
 * 連續兩篇不同主題；爆文後的下一篇要對同一群讀者換角度，只跟爆文弱相關。
 */
export function accountContext(o: Pick<GenOpts, 'lastTopics' | 'afterViral'>): string[] {
  return [
    o.lastTopics?.length ? `・這個帳號最近兩篇寫的是：${o.lastTopics.join('；')}。這篇要換一個主題與角度（同一群讀者、不同題目），不可以再寫同一件事。` : '',
    o.afterViral ? `・這個帳號上一篇爆文寫的是：「${o.afterViral}」。這篇絕對不可以延續同主題或寫成延伸文；要對同一群讀者、換一個只跟它弱相關的角度。` : '',
  ].filter(Boolean);
}

/** v3：比對自家帳號與高觸及帳號（SnakeSponsor）後加上的「觸及規則」 */
function reachRules(o: GenOpts, finance: boolean): string[] {
  return [
    '# 觸及規則（最高優先，Threads 演算法會先看第一則決定要不要推）',
    o.variant === 'v4'
      ? '・第一則的第一行就要有張力，從這四種挑一種：衝突（「新進同事的薪水竟然比你還高」）、讀者想回答的反問（「到底要修，還是乾脆換車？」）、反常識的結論、具體金額。場景、時間、地點只能放在第二行以後當佐證。'
      : '・第一則一定要有「具體錨點」：一個看得見的人、場景、時間點或金額（人物身分、地點、時刻、物品、金額擇一兩個）。不要用抽象概念開頭（例如「資金安排」「品牌經營」「短影音策略」）。',
    o.variant === 'v4' ? '・第一行禁止用慢慢鋪陳的句型：「每到＿＿」「每當＿＿」「在＿＿裡，」「＿＿的午後／傍晚／深夜／下午，」。讀者在動態牆上只看得到第一行，沒有張力就直接滑走。' : '',
    '・場景要自己想、而且每篇不同：不要用「手機跳出通知」「一張帳單擺在桌上」「週五晚上的咖啡廳」這種大家都用過的開場，也不要跟下面列出的最近開頭用同一個場景。',
    `・這篇的開頭切入角度：${o.angle ?? OPENING_ANGLES[0]}。`,
    '・只寫本帳號主軸（品牌服務與讀者處境）範圍內的題材，不寫日常文；時事、節日、熱門話題只有跟主軸直接相關才用，無關的熱門話題就算流量大也不要蹭（會打亂帳號定位，之後的貼文反而推不出去）。只用大家都知道的事實，不要編造新聞細節。',
    ...accountContext(o),
    '・情境裡的金額、人數可以寫成「假設」「例如」的情境數字，但不能寫成統計結果或研究。',
    `・下列套話不能出現在第一則（模板只是骨架，換成你自己的說法）：${STOCK_OPENERS.join('、')}。`,
    '・第一則要能單獨被看懂、讓人想點開看下一則；不要只丟一個口號。',
    '・最後一則（系統會在它後面加 CTA）要先放一行讀者可以直接回答的問句，結尾用「？」，例如二選一或「你遇過嗎？」，讓人想留言；留言比按讚更能換到推薦。',
    finance ? `・本品牌是金融相關：第一則與第二則不要出現這些字：${SENSITIVE_HOOK.join('、')}；改講生活裡跟錢有關的處境（月底、帳單、家人、工作、夢想），服務留到最後一則再輕帶。` : '',
    o.learnings?.length ? `・這個品牌最近的成效數據歸納出的寫法（系統每晚依實際曝光更新，優先照做）：\n${o.learnings.map((h) => `  ・${h}`).join('\n')}` : '',
    o.recent?.length ? `・同品牌各帳號最近已經發過或排好的開頭如下，這篇的題材、切角和開頭都不能跟它們相似：\n${o.recent.map((h) => `  ・${h}`).join('\n')}` : '',
    '',
  ];
}

/**
 * 觀點拆解串文的套路庫。needs：需要「可引用數據」裡有素材才能用（引言、案例、報告），沒有素材時不選，避免捏造。
 * 熱門事件（D）與長文議題（L）需要即時新聞或不同版面，不放進自動發文。
 */
export const PATTERNS = {
  A: { name: '文化對比', needs: false, flow: '「為什麼有人做＿＿像在＿＿，有人做同一件事卻像在＿＿？」（兩個對比詞依這個產業自己想）→ 痛點場景 →「破局關鍵：邏輯完全不同」→ A 思維（👉 結果）→ B 思維（👉 結果）→「醒醒吧」→ CTA' },
  B: { name: '業內引言', needs: true, flow: '開頭引用「可引用數據」中的一句業內引言（必須原文、註明來源）→ 下一則揭曉關鍵詞 → 重新定義（不是 X 而是 Y）→ 1️⃣2️⃣3️⃣ 三層 → 🧭 反問讀者 → CTA' },
  C: { name: '荒謬場景', needs: false, flow: '「花了＿＿做了＿＿，結果卻還＿＿？這不是＿＿問題，真相是：」→「觀念落伍」→ 證據（有數據用數據，沒有就用案例或邏輯）→「想像一下：」before→after ×3 → 三贏 →「這就是我們在做的事」' },
  E: { name: '成功案例', needs: true, flow: '「從 0 到＿＿」（數字只能來自可引用數據）→ 原本窘境 →「👉 這就是大多數人的現實」→ 我們先問一個關鍵問題 → ✔️ 三步拆解 → 結果數字 →「你以為靠關係？其實靠策略」' },
  F: { name: '打臉迷思', needs: false, flow: '「你還在＿＿嗎？別傻了。很多人以為是＿＿，但真相是……」→ 下一則重複揭曉 → 正常狀況 vs 異常狀況 → 🚫 無效行為清單 → 💥 錯！階梯清單（做 1／50／100／300 次各會怎樣，用邏輯推演，不寫成統計結果）→ CTA' },
  G: { name: '權威數據', needs: true, flow: '「＿＿才是王？一份報告打臉所有＿＿！」（報告必須來自可引用數據並註明出處）→ 數字並列比較 → 🤔 為什麼 → 📈 趨勢 → 🧠 金句 → CTA' },
  H: { name: '反常識金句', needs: false, flow: '「最好的＿＿？不是＿＿，是＿＿」→「很多人覺得狂，其實真相是⋯」→ 證據（有數據用數據，沒有就用案例或邏輯）→ 回應反對意見 → CTA' },
  I: { name: '只在乎三件事', needs: false, flow: '「🔍＿＿其實只在乎三件事：不是＿＿、不是＿＿……而是⋯」→ 1️⃣2️⃣3️⃣ 用讀者的內心問句當小標 → 📩 CTA' },
  J: { name: '揭弊', needs: false, flow: '「別再被假＿＿騙了」→ 付出 vs 回報的落差（具體數字只能來自可引用數據，沒有就用具體場景）→ 排比「所謂＿＿，變成＿＿」×3 → 戳破讀者自我設限 → 我們要建的新做法 → CTA' },
  K: { name: '錢從哪來', needs: false, flow: '「＿＿的錢從哪來？」→ 熱鬧畫面讓讀者代入 → 用一句話揭曉答案 → 拆解收入或成本來源（用邏輯推演）→ 拉回讀者也能用' },
  /** 來源：Kallaway「Illusion of Novelty」（讓無聊題材變得讓人上癮）。改寫：「新」必須是真的（新角度、新發現的細節），不可把舊東西說成新的；時效只在真的有理由時用 */
  N: { name: '新鮮感揭露', needs: false, flow: '新揭露＋好處：讀者很熟悉的一件事，其實有個地方變了或被忽略了（必須是真的新角度），而且直接連到讀者想要的結果 → 對比：「你以為＿＿，但現在＿＿」，拉出舊觀念跟新做法的落差 → 貼近讀者的證據：一個讀者能代入的具體情境或案例（數字只用可引用數據，否則寫成「假設」）→ （真的有時效才寫）為什麼現在就該知道 → 篤定地講完觀點，不要一直加但書；語氣像在分享內行人才知道的事，不是叫賣' },
} as const;
export type PatternKey = keyof typeof PATTERNS;

/** 依有沒有素材挑套路，避開上一次用過的，讓帳號內容不重複 */
export function pickPattern(hasFacts: boolean, last?: string | null, rnd = Math.random): PatternKey {
  const ok = (Object.keys(PATTERNS) as PatternKey[]).filter((k) => (hasFacts || !PATTERNS[k].needs) && k !== last);
  return ok[Math.floor(rnd() * ok.length) % ok.length];
}

/** 串文則數：v4 縮短到 3～5 則（實測 4 則的曝光比 6～7 則好，新帳號讀者不會點到第 5 則以後） */
export function threadRange(s: Pick<Settings, 'thread_min' | 'thread_max'>, v4: boolean): { min: number; max: number } {
  let min = Math.max(1, s.thread_min ?? 4), max = Math.max(min, s.thread_max ?? 7);
  if (v4 && max > 1) { max = Math.min(max, 5); min = Math.min(min, 3, max); }
  return { min, max };
}

/** 把套路的段落平均分到 n 則：第 1 則是鉤子，最後一則是收尾與邀請 */
export function partPlan(flow: string, n: number): string[] {
  const beats = flow.replace(/before\s*→\s*after/g, 'before 對比 after').split('→').map((x) => x.trim()).filter(Boolean);
  if (n <= 1) return [beats.join(' → ')];
  const head = beats[0], mid = beats.slice(1, -1), tail = beats.length > 1 ? beats[beats.length - 1] : '收尾';
  const slots = n - 2, plan = [head];
  for (let i = 0; i < slots; i++) {
    const a = Math.floor((i * mid.length) / slots), b = Math.floor(((i + 1) * mid.length) / slots);
    plan.push(mid.slice(a, Math.max(b, a + 1)).join(' → ') || '延伸前一則的論點，給一個具體例子');
  }
  plan.push(`${tail} → 一句讀者答得出來的問句 → 一句低門檻邀請，以 👇 結尾`);
  return plan;
}

/** 超過 22 字（給一點寬容）的行所佔比例；網址行不算 */
export function longLineRatio(parts: string[]): number {
  const lines = parts.join('\n').split('\n').map((l) => l.trim()).filter((l) => l && !/https?:\/\//.test(l));
  return lines.length ? lines.filter((l) => [...l].length > 22).length / lines.length : 0;
}

const S2T: Record<string, string> = { '们': '們', '这': '這', '个': '個', '为': '為', '运': '運', '两': '兩', '说': '說', '会': '會', '时': '時', '对': '對', '现': '現', '经': '經', '样': '樣', '实': '實', '题': '題', '让': '讓', '还': '還', '过': '過', '网': '網', '问': '問', '间': '間', '关': '關', '开': '開', '动': '動', '产': '產', '业': '業', '务': '務', '员': '員', '东': '東', '书': '書', '买': '買', '卖': '賣', '钱': '錢', '银': '銀', '写': '寫', '级': '級', '认': '認', '识': '識', '请': '請', '读': '讀', '谁': '誰', '谈': '談', '质': '質', '资': '資', '进': '進', '远': '遠', '选': '選', '预': '預', '头': '頭', '广': '廣', '电': '電', '话': '話', '从': '從', '众': '眾', '优': '優', '价': '價', '办': '辦', '场': '場', '赞': '贊', '处': '處' };
/** 把沒有歧義的常見簡體字轉成繁體（存檔前自動做，不用再請 AI 重寫） */
export const toTrad = (t: string) => t.replace(/[们这个为运两说会时对现经样实题让还过网问间关开动产业务员东书买卖钱银写级认识请读谁谈质资进远选预头广电话从众优价办场赞处]/g, (c) => S2T[c] ?? c);

/** 簡體字（只列沒有歧義、繁體不會用到的字） */
export const SIMPLIFIED = /[们这个为运两说会时对现经样实题让还过网问间关开动产业务员东书买卖钱银写级认识请读谁谈质资进远选预头广电话从众优价办场赞处]/;

/**
 * v5：有品牌風格指南的品牌用這版。依 Gemini Flash-Lite 實測：規則一多、互相矛盾，它就會漏掉結尾、拆成一行一則、亂用實績數字；
 * 所以只留必要規則、依重要性排序，並把套路直接展開成每一則要寫什麼。
 */
export function buildVoicePrompt(brand: Brand, s: Settings, o: GenOpts): string {
  const e = effective(o.account ?? null, s);
  const { max } = threadRange(s, true);
  const facts = s.fact_bank?.trim() || '';
  const pat = PATTERNS[o.pattern ?? 'C'];
  // 有設定 CTA 時系統會在最後自動附上邀請與連結，AI 只要用問句收尾，避免邀請重複兩次
  const plan = partPlan(pat.flow, max).map((x, i, a) => (i === a.length - 1 && e.cta ? x.replace(' → 一句低門檻邀請，以 👇 結尾', '（用問句收尾就好，不要自己寫邀請或「領取＿＿」，系統會自動附上）') : x));
  const regulated = REGULATED_INDUSTRIES.includes(brand.industry);
  const finance = regulated || /借|貸|資金|理財|財務|金融|錢/.test(`${brand.industry}${brand.description}${s.services}`);
  const banned = jsonArr(s.banned_words);
  return [
    `你是「${brand.name}」的 Threads 小編${e.persona ? `（人設：${e.persona}）` : ''}。請用這個品牌官方帳號的口吻，寫一串 ${max} 則的 Threads 串文。`,
    '',
    '# 品牌',
    `介紹：${brand.description}`,
    `服務：${s.services}`,
    `讀者：${s.audience}`,
    o.topic ? `這次的主題（一定要圍繞它）：${o.topic}` : `可選主題：${e.topics.join('、') || '品牌服務相關'}（挑一個跟最近的貼文不同的）`,
    facts && o.brag !== false ? `可以引用的事實（只有這些，不可另外編數字或案例）：\n${facts}` : `${facts ? '這篇不要寫任何自家實績數字（累計金額、名單家數之類），用觀點和情境說服。' : ''}不要寫任何統計、比例或研究，需要數字時用「假設」「例如」的情境。`,
    '',
    '# 品牌寫作風格（最重要。只學語氣、節奏和寫法，不可照抄任何句子或案例）',
    o.voice!,
    '',
    `# 這篇的寫法：「${pat.name}」，每一則要寫的內容`,
    ...plan.map((x, i) => `第 ${i + 1} 則：${x}`),
    `（大綱只是方向：「＿＿」換成這次主題的具體內容，「」裡的句子是示意，一律換成自己的話，不要照抄。這篇的開頭角度：${o.angle ?? OPENING_ANGLES[0]}）`,
    '',
    '# 必守規則',
    `1. 剛好寫 ${max} 則：第 1 則 2～4 行，第一行就要有衝突、反問、反常識結論或具體數字（不要慢慢鋪陳場景），只丟問題不給答案；其他每則 3～8 行、只講一個重點。`,
    '2. 排版：每行 15～18 個字，只在標點或 emoji 後面換行，絕不在一句話中間換行；一個位置只放一個標點（不要「，。」）；段落之間空一行，不用「-」分隔。',
    '3. 自然、像真人講話：「不是＿＿，而是＿＿」整串最多一次；不要「結果？」「答案很簡單：」這種自問自答；挑釁詞（別傻了、醒醒吧、錯！）整串最多一個；不要每一則都用 emoji 開頭；「👇」只放在最後一則的最後；不要假急迫（倒數、只剩幾天、名額有限）。',
    '4. 一律繁體中文，不加 hashtag，不寫網址或 LINE ID；邀請句只寫「領取＿＿」，不要寫「點主頁」「看留言」「點連結」，系統會自動附上連結。',
    o.pattern !== 'A' && /乞討/.test(o.voice ?? '') ? '5. 這篇不要用「乞討」和「商業談判」這組比喻（那是另一種寫法專用的），換成這次主題自己的對比。' : null,
    banned.length ? `・禁用詞（一個字都不能出現）：${banned.join('、')}` : null,
    finance ? `・本品牌與金錢相關：第一、二則不要出現這些字：${SENSITIVE_HOOK.join('、')}；改講生活裡跟錢有關的處境，服務留到最後一則再輕帶。` : null,
    regulated ? '・本業務受金融法規監管：只提供一般知識與諮詢邀請，不得提及任何利率、成數、額度或核貸可能性。' : null,
    '・不要用「保證」「零風險」「穩賺」這類誇大或絕對的說法；不要留【待補】之類要人補的空格。',
    // 行銷 Skills：鉤子、AI 語感、邀請已由風格指南與第 3 條涵蓋，這裡只補其他用得到的
    skillText(pickSkills('write', brand, s).filter((k) => !['hooks', 'ai_tells', 'persuasion'].includes(k))),
    o.learnings?.length ? `6. 最近成效數據歸納的寫法（優先照做）：${o.learnings.join('；')}` : null,
    '・定位：只寫品牌主軸範圍內的題材，不寫日常文；時事、節日、熱門話題只有跟主軸直接相關才用，無關的熱門話題不要蹭。',
    ...accountContext(o),
    o.recent?.length ? `\n# 最近已經寫過的開頭（題材、場景、開頭都不能跟這些相似）\n${o.recent.slice(0, 12).map((h) => `・${h}`).join('\n')}` : null,
    o.fix?.length ? `\n# 上一版沒有通過，這次一定要改掉\n${o.fix.map((x) => `・${x}`).join('\n')}` : null,
    o.rewriteOf ? `\n# 改寫\n保留核心觀點，鉤子、切角、用字、例子都要不同。原文：\n${o.rewriteOf.map((p, i) => `(${i + 1}) ${p}`).join('\n')}` : null,
    '',
    '# 輸出',
    '只輸出 JSON：{"parts":["第1則",...],"topic_tag":"主題標籤"}。topic_tag 是 2～8 個字、跟這篇內容直接相關的具體興趣社群（依這篇的活動類型或痛點來取，每篇不同），不用品牌名稱、不含 #。',
  ].filter((x) => x !== null).join('\n').replace(/\n{3,}/g, '\n\n');
}

/** 只用品牌公開資料與企業提供的數據；不得放入任何顧客資料。 */
export function buildPrompt(brand: Brand, s: Settings, o: GenOpts = {}): string {
  // 品牌有寫作風格指南時用精簡版（v5）：規則少、不互相打架，並直接給每一則的大綱
  if ((o.variant ?? ACTIVE_PROMPT) === 'v4' && o.voice) return buildVoicePrompt(brand, s, o);
  const e = effective(o.account ?? null, s);
  const regulated = REGULATED_INDUSTRIES.includes(brand.industry);
  const v4 = (o.variant ?? ACTIVE_PROMPT) === 'v4';
  const { min, max } = threadRange(s, v4);
  const facts = s.fact_bank?.trim() || '';
  const pat = o.pattern ? PATTERNS[o.pattern] : null;
  const v3 = (o.variant ?? ACTIVE_PROMPT) !== 'v2'; // v3 的規則 v4 都沿用
  const finance = regulated || /借|貸|資金|理財|財務|金融|錢/.test(`${brand.industry}${brand.description}${s.services}`);
  const lines = [
    '# 角色',
    `你是「${brand.name}」的 Threads 內容策略師${e.persona ? `，人設：${e.persona}` : ''}，專寫「觀點拆解串文」。`,
    '讓目標讀者在這串文裡經歷：被戳痛 → 發現「不是我的錯，是觀念錯了」→ 看到證據 → 看見更好的可能 → 自然想找你。最後一則才輕帶品牌服務。',
    '',
    '# 品牌資料',
    `品牌介紹：${brand.description}`,
    `產品與服務：${s.services}`,
    `目標讀者：${s.audience}`,
    `語氣：${e.tone}`,
    `可用主題：${e.topics.join('、') || '品牌服務相關知識'}`,
    o.topic ? `本次指定主題（務必圍繞此主題）：${o.topic}` : '',
    `禁用詞：${jsonArr(s.banned_words).join('、') || '無'}`,
    `可引用數據（唯一可用的數字、引言、案例、報告來源）：\n${facts || '（無）'}`,
    `品牌寫作原則：${s.style_preset || '爭議化、數據化、具體化'}`,
    v4 && o.voice ? `\n# 品牌寫作風格（從這個品牌官方帳號的歷史文章歸納，照這個語氣與節奏寫；只學寫法，不可照抄任何句子或案例）\n${o.voice}` : '',
    '',
    '# 本次套路',
    pat ? `使用「${pat.name}」當主架構：${pat.flow}` : '從文化對比、荒謬場景、打臉迷思、反常識金句、只在乎三件事、揭弊、錢從哪來中挑一個最適合主題的當主架構。',
    '套路是骨架，句型裡的「＿＿」要換成符合品牌與讀者的具體內容；不必逐字照抄。',
    '',
    ...(v3 ? reachRules(o, finance) : []),
    '# 寫作規則',
    max === 1 ? '・只寫 1 則。' : `・共 ${min} 到 ${max} 則。第 1 則是鉤子：1 到 3 行、不超過 60 字，不給答案、不放連結。`,
    '・每則 2～8 行，一則只講一個重點。',
    '',
    '# 排版規則（手機上要整齊，務必遵守）',
    '# 斷行嚴格規則（違反就整串重寫）',
    '・只能在標點符號後面換行：換行的位置就是句子原本的標點（逗號、句號、問號…）或 emoji。',
    '・一個位置只放一個標點：不要寫成「，。」「？，」「！。」，也不要在行首放「、」「，」。',
    '・絕對不能在一句話中間換行（不准斷句）。錯誤示範：「很多人以為只要」換行「努力就會成功」。正確：「很多人以為，只要努力就會成功。」',
    `・每一行 ${LINE_MIN}～${LINE_MAX} 個字（含標點）：最少 ${LINE_MIN} 字、最多 ${LINE_MAX} 字；不要三五個字就換行，短句用逗號接在同一行。`,
    `・一句話超過 ${LINE_MAX} 個字時，把句子改短，或在句中的逗號處換行；寧可整句放在同一行，也不能從句子中間切開。`,
    '・每一句都要有標點符號，換行的地方也要保留標點，不要把標點拿掉。',
    '・不要把「」裡的詞、數字和單位、英文單字拆到兩行。',
    '・段落之間空一行，只空一行；不要用「-」「—」「---」之類的符號分隔。',
    '・條列時每一項獨立一行，用 emoji 或 1️⃣2️⃣3️⃣ 開頭；項目的說明寫在下一行，不要跟在同一行後面。',
    '・行首、行尾不要空格。',
    '・懸念切割：前一則停在「真相是……」「而是⋯」，下一則開頭重複這句再揭曉。',
    ...(v4 ? ['・翻轉歸因、二元對比（成本 vs 投資、要錢 vs 創造價值）、重新定義，挑一個最適合的用就好，不要三個都用。'] : [
      '・至少一次翻轉歸因：「這不是你能力的問題，而是＿＿的問題」。',
      '・至少一組二元對比，例如：成本 vs 投資、被管理者 vs 資產、要錢 vs 創造價值。',
      '・重新定義：「＿＿在意的不是＿＿，而是＿＿」。',
    ]),
    '・關鍵詞用「」框起來；emoji 只當段落標記（👉💬1️⃣2️⃣3️⃣🚫💥🧭🔍📩🤔📈🧠✔️），每則最多 3 個。',
    '・語氣直接、略帶挑釁（別傻了、醒醒吧、錯！），但最後一定站在讀者這邊；不得人身攻擊、歧視、針對特定個人或品牌。',
    '・不加 hashtag，不寫「總之」，不寫網址。',
    '',
    ...(v4 ? ['# 行銷寫作守則', skillText(pickSkills('write', brand, s)), ''] : []),
    '# 事實規則（最高優先，違反就整串作廢）',
    v3 ? '・統計數字、比例、排名、報告、引言、客戶案例只能來自「可引用數據」，並寫出來源；情境裡的假設金額可以用，但要寫成「假設」「例如」。'
      : '・數字、比例、金額、排名、報告、引言、客戶案例只能來自「可引用數據」，並寫出來源。',
    '・沒有素材時改用具體場景、案例情境或邏輯推演，不要寫成統計結果；不可以寫「研究顯示」「某業內人直言」「調查發現」這類沒有出處的說法。',
    o.autoPublish
      ? '・這串會直接自動發布，沒有人會再修改：絕對不要寫【待補數據】或任何要人補的空格、括號註記；沒有素材就不要用數字，改用具體場景或邏輯推演。'
      : '・真的需要一個數字才講得通時，寫成【待補數據：要補什麼】讓人工補上；只用於數字，整串最多 2 處。',
    o.autoPublish ? '・不要用「保證」「零風險」「0 費用」「免審核」「秒過件」這類誇大或絕對的說法。' : '',
    regulated ? '・本業務受金融法規監管：只提供一般知識與諮詢邀請，不得提及任何利率、成數、額度或核貸可能性，也不得使用【待補數據】以外的數字。' : '',
    '',
    '# 結尾',
    '・最後一則：可先用 🧭 反問收束 →「這就是我們在做的事」或「你不是一個人」→ 一句價值主張（不賣夢想，專賣＿＿）→ 一句邀請讀者私訊或加 LINE，最後一行用「👇」結尾。',
    '・不要自己寫連結或 LINE ID，系統會在最後一則下方自動附上 CTA 與連結。',
    `・每則不超過 ${THREADS_MAX_CHARS - 80} 字。`,
    o.fix?.length ? `\n# 修正\n上一版沒有通過檢查，這次一定要避開：\n${o.fix.map((x) => `・${x}`).join('\n')}` : '',
    o.rewriteOf ? `\n# 改寫\n請改寫以下串文：保留核心觀點，但鉤子、切角、用字與例子要完全不同，符合上述人設，避免與原文雷同。\n原文：\n${o.rewriteOf.map((p, i) => `(${i + 1}) ${p}`).join('\n')}` : '',
    '',
    '# 輸出',
    v4 ? '・另外給這串一個 Threads 主題標籤 topic_tag：2～8 個字，是一個「具體」的興趣社群，例如「機車維修」「職場薪資」「租屋族」「新手爸媽」「短影音剪輯」；不要用「理財」「生活」「小資」這種大類（新帳號在大池子裡搶不到曝光），不要用品牌名稱，不含 #、句點與 &。'
    : v3 ? '・另外給這串一個 Threads 主題標籤 topic_tag：2～12 個字，是目標讀者會追蹤或搜尋的興趣社群，而且要跟本品牌的服務直接相關（開頭用時事切入也一樣，標籤要回到品牌領域，例如「小資理財」「短影音剪輯」「房仲經營」），不要用品牌名稱，不含 #、句點與 &。'
      : '・另外給這串一個 Threads 主題標籤 topic_tag：2～12 個字、跟這串的主題直接相關、讀者會搜尋的詞（例如「短影音剪輯」「房仲經營」），不含 #、句點與 &。',
    '只輸出 JSON：{"parts":["第1則內文","第2則內文", ...],"topic_tag":"主題標籤"}，不要輸出套路說明、備選鉤子或其他文字。',
  ];
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 解析模型輸出：優先 JSON；失敗時整段視為單則。 */
/** 貼文結尾用的加好友連結：有設定 LINE 官方短網址（lin.ee）就用它，否則用 line.me 連結（發布時換成系統追蹤短連結） */
export const postLink = (s: Pick<Settings, 'line_add_url' | 'line_short_url'>) => s.line_short_url || s.line_add_url;

/** 手機上一行能完整顯示的字數（保守值）；超過的行會被自動折行，排版就亂了 */
export const LINE_MAX = 18;
/** 一行至少寫到這個字數再換行（客戶要求：不要三五個字就換行） */
export const LINE_MIN = 15;

/** 整理排版：去掉行首尾空白、行尾逗號、當分隔線用的「-」，多個空行合成一個 */
export function tidyPart(s: string): string {
  // 每一行之間都空一行（AI 偶爾會這樣排）：收掉空行，再依標點與字數重新整理
  const raw = s.replace(/\r/g, '').split('\n');
  const nonBlank = raw.filter((l) => l.trim()).length, blank = raw.length - nonBlank;
  const src = nonBlank >= 4 && blank >= nonBlank - 1 ? raw.filter((l) => l.trim()) : raw;
  const lines = src
    .map((l) => cleanPunct(toTrad(l.trim())))
    .map((l) => (/^[-—–_─]{1,5}$/.test(l) ? '' : l));
  return mergeShortLines(lines).flatMap(wrapAtPunct).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 標點清理：AI 有時會在標點後再補一個（「，。」「？，。」）、行首放「、」，或在行尾塞一串 emoji（「👉💬🧠」）。
 * 一個位置只留第一個標點（刪節號「…」不動）；行首的頓號、逗號、句號刪掉；行尾連續 3 個以上 emoji 只留第一個。
 */
export function cleanPunct(line: string): string {
  return line
    .replace(/([，。？！；：、,.?!;:])[，。、,.；;]+/g, '$1')
    .replace(/^[、，。,.]+\s*/, '')
    .replace(/((?:\p{Extended_Pictographic}\uFE0F?)(?:\s*\p{Extended_Pictographic}\uFE0F?){2,})$/u, (m) => m.match(/\p{Extended_Pictographic}\uFE0F?/u)![0]);
}

/**
 * 太長的行在標點後面換行，每行盡量寫滿但不超過上限；單一個子句本身就超過上限時整句保留，絕不從句子中間切。
 * 有網址的行不動。
 */
export function wrapAtPunct(line: string): string[] {
  if (len(line) <= LINE_MAX || /https?:\/\//.test(line)) return [line];
  // 子句＝內容＋標點＋緊接的右引號／括號（不讓「」」被擠到下一行開頭）＋ emoji
  const clauses = line.match(/[^，。？！；：…,?!;:]+[，。？！；：…,?!;:]*[」』）)】]*\s*(\p{Extended_Pictographic}\uFE0F?)*/gu) ?? [line];
  const out: string[] = [];
  let cur = '';
  for (const c of clauses.map((x) => x.trim()).filter(Boolean)) {
    if (cur && len(cur) + len(c) > LINE_MAX) { out.push(cur); cur = c; } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

const len = (t: string) => [...t].length;
const ENDS_PUNCT = /[，。？！：；、,.?!:;…⋯」』）)👇]$/u;
const LIST_HEAD = /^(\p{Extended_Pictographic}|[0-9]️⃣|[0-9]+[.、)]|[-•・])/u;
/**
 * 不准斷句（嚴格規則）：同一段裡，行尾不是標點就代表句子被從中間切開，直接接回下一行（不加標點，避免加錯）。
 * 條列項目（emoji、1️⃣ 開頭）的標題行與空行不動。寧可一行長一點，也不在句子中間換行。
 */
export function mergeShortLines(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const prev = out[out.length - 1];
    if (prev && l && !LIST_HEAD.test(l) && !LIST_HEAD.test(prev) && !ENDS_PUNCT.test(prev) && !/\p{Extended_Pictographic}$/u.test(prev)) {
      out[out.length - 1] = `${prev}${l}`; // 句子被切開：接回去
    } else if (prev && l && !LIST_HEAD.test(l) && !LIST_HEAD.test(prev) && /[，、：；,:;]$/.test(prev) && len(prev) < LINE_MIN && len(prev) + len(l) <= LINE_MAX) {
      out[out.length - 1] = `${prev}${l}`; // 逗號後就換行、又不到最少字數：同一句的下一段接上來
    } else out.push(l);
  }
  return out;
}

/**
 * 存檔前的機械修正（不靠 AI 自己遵守）：
 * 1. 同一句話（8 字以上）出現在好幾則：只留最後一次（例如每則結尾都重複「透過 LINE 聯繫…」）
 * 2. 「👇」只能在最後一則：其他則行尾的 👇 拿掉，只有 👇 的行整行刪掉
 */
export function dedupeParts(parts: string[]): string[] {
  const norm = (l: string) => l.replace(/[\s👇]/gu, '');
  const lastAt = new Map<string, number>();
  parts.forEach((p, i) => p.split('\n').forEach((l) => { const k = norm(l); if ([...k].length >= 8) lastAt.set(k, i); }));
  return parts.map((p, i) => {
    const last = i === parts.length - 1;
    const lines = p.split('\n').filter((l) => { const k = norm(l); return !([...k].length >= 8 && lastAt.get(k)! > i); })
      .map((l) => (last ? l : l.replace(/\s*👇\s*$/u, ''))).filter((l, j, arr) => last || l.trim() || (j > 0 && arr[j - 1].trim()));
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }).filter(Boolean);
}

/**
 * 則數超過上限時：把相鄰、合起來最短的兩則併成一則，直到符合上限（內容一句都不丟，結尾的結論與邀請也保留）。
 * 第一則是鉤子，不跟後面合併；只有上限是 1 時才全部合成一則。
 */
export function fitParts(parts: string[], max: number): string[] {
  const out = [...parts];
  if (max <= 1) return out.length ? [out.join('\n\n')] : out;
  while (out.length > max) {
    let best = -1, bestLen = Infinity;
    for (let i = 1; i < out.length - 1; i++) { const l = out[i].length + out[i + 1].length; if (l < bestLen) { bestLen = l; best = i; } }
    if (best < 0) break;
    out.splice(best, 2, `${out[best]}\n${out[best + 1]}`);
  }
  return out;
}

/** 讀出模型給的主題標籤（沒有就是空字串） */
export function parseTag(raw: string): string {
  try { const j = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); return toTag(j?.topic_tag ?? ''); } catch { return ''; }
}

/** 格式檢查：要能解析成 JSON 的 parts，則數夠、每則不超過 Threads 上限 */
export function wellFormed(raw: string, minParts: number): boolean {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    const j = JSON.parse(t), arr = Array.isArray(j) ? j : j?.parts;
    if (!Array.isArray(arr)) return false;
    const p = arr.map((x: unknown) => String(x ?? '').trim()).filter(Boolean);
    return p.length >= minParts && p.every((x: string) => [...x].length <= THREADS_MAX_CHARS);
  } catch { return !/^[{[]/.test(t); } // 純文字（非 JSON）沿用舊的單則處理；看起來是 JSON 卻壞掉才算失敗
}

export function parseParts(raw: string): string[] {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    const j = JSON.parse(t);
    const arr = Array.isArray(j) ? j : j?.parts;
    if (Array.isArray(arr)) { const p = arr.map((x) => String(x ?? '').trim()).filter(Boolean); if (p.length) return p; }
  } catch { /* fall through */ }
  return [t];
}

export function appendCta(parts: string[], cta: string, url: string): string[] {
  const out = [...parts];
  const tail = [cta, url].filter(Boolean).join(' ');
  const last = out.length - 1;
  if (tail && !out[last].includes(url || '\u0000')) out[last] = `${out[last].trim()}\n\n${tail}`;
  return out;
}

async function checkQuota(env: Env, brand: Brand, s: Settings, now: Date): Promise<void> {
  const dayStart = zonedToUtc(localDate(now, brand.timezone), '00:00', brand.timezone).toISOString();
  // 只算成功的生成：Gemini 忙碌時的失敗呼叫不花 token，也不該吃掉當天額度
  const day = await env.DB.prepare(`SELECT COUNT(*) c FROM ai_generations WHERE brand_id=? AND created_at>=? AND status='ok' AND prompt_version NOT IN ('learn','voice')`).bind(brand.id, dayStart).first<{ c: number }>();
  if ((day?.c ?? 0) >= s.daily_gen_limit) throw new QuotaError('每日生成次數已達上限');
  const monthStart = `${localDate(now, brand.timezone).slice(0, 7)}-01T00:00:00.000Z`;
  const tok = await env.DB.prepare('SELECT COALESCE(SUM(input_tokens+output_tokens),0) t FROM ai_generations WHERE brand_id=? AND created_at>=?').bind(brand.id, monthStart).first<{ t: number }>();
  if ((tok?.t ?? 0) >= s.monthly_token_limit) throw new QuotaError('本月 Token 額度已用完');
}

/** Gemini 暫時忙碌（503/429/5xx、連線失敗）：不是內容或設定的問題，過一陣子再試就會好，不算進失敗次數。 */
export class TransientGenError extends Error {}
export const FALLBACK_MODEL = 'gemini-3.5-flash';
const BUSY = new Set([429, 500, 502, 503, 504, 524]); // 524：Cloudflare 等太久（模型思考過久）
export const isBusy = (status: number) => BUSY.has(status);

/** 先用主要模型；忙碌就稍等一下改用備援模型（備援也失敗就回傳原本的忙碌結果）。連線失敗視為忙碌。 */
export async function callWithFallback(env: Env, model: string, call: (m: string) => Promise<Response>): Promise<{ res: Response; model: string }> {
  const attempt = async (m: string): Promise<Response> => {
    try { return await call(m); } catch (e) {
      if (e instanceof BudgetError) throw e;
      throw new TransientGenError(`Gemini 連線失敗：${(e as Error).message}`.slice(0, 200));
    }
  };
  const res = await attempt(model);
  const fb = env.GEMINI_FALLBACK_MODEL || FALLBACK_MODEL;
  if (!isBusy(res.status) || fb === model) return { res, model };
  await timing.sleep(1500);
  const r2 = await attempt(fb).catch((e) => { if (e instanceof TransientGenError) return null; throw e; });
  return r2?.ok ? { res: r2, model: fb } : { res, model };
}

/** 把 Gemini 的錯誤回應轉成錯誤（記下原因，不記內容或金鑰）；忙碌類錯誤用 TransientGenError */
export async function geminiError(res: Response): Promise<Error> {
  const eb: any = await res.json().catch(() => ({}));
  const why = [eb?.error?.status, eb?.error?.message].filter(Boolean).join(' ').replace(/key=[^&\s]+/gi, 'key=***').slice(0, 200);
  const msg = `Gemini HTTP ${res.status}${why ? `：${why}` : ''}`;
  return isBusy(res.status) ? new TransientGenError(msg) : new Error(msg);
}

/** 讀這個帳號最近兩篇的題材，以及 72 小時內的爆文（給 accountContext） */
export async function loadAccountContext(env: Env, accountId: number, now: Date): Promise<Pick<GenOpts, 'lastTopics' | 'afterViral'>> {
  const rows = (await env.DB.prepare(
    `SELECT idea,topic_tag,content,viral_at FROM posts WHERE account_id=? AND content IS NOT NULL AND status IN ('published','scheduled','publishing','draft')
     ORDER BY COALESCE(published_at,scheduled_at,created_at) DESC LIMIT 2`,
  ).bind(accountId).all<{ idea: string | null; topic_tag: string | null; content: string; viral_at: string | null }>().catch(() => ({ results: [] as any[] }))).results;
  const label = (r: { idea: string | null; topic_tag: string | null; content: string }) =>
    r.idea || `${r.topic_tag ? `#${r.topic_tag} ` : ''}${String(r.content).split('\n').filter(Boolean)[0]?.slice(0, 40) ?? ''}`;
  const viral = await env.DB.prepare(
    `SELECT content FROM posts WHERE account_id=? AND viral_at IS NOT NULL AND viral_at>? ORDER BY viral_at DESC LIMIT 1`,
  ).bind(accountId, new Date(now.getTime() - 72 * 3600000).toISOString()).first<{ content: string }>().catch(() => null);
  return { lastTopics: rows.map(label).filter(Boolean), afterViral: viral ? String(viral.content).split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 60) : undefined };
}

/** 串文輸出格式（Claude 結構化輸出用；Gemini 只靠 prompt 要求 JSON） */
export const THREAD_SCHEMA = {
  type: 'object',
  properties: { parts: { type: 'array', items: { type: 'string' } }, topic_tag: { type: 'string' } },
  required: ['parts', 'topic_tag'], additionalProperties: false,
};

/** 呼叫 AI（Claude 或 Gemini）產生一串貼文並記錄用量。額度不足丟 QuotaError（呼叫端須保留既有草稿、不再生成）。 */
export async function generateThread(env: Env, o: GenOpts = {}, now = new Date()): Promise<GenResult> {
  const brand = await getBrand(env);
  const s = await getSettings(env, brand.id);
  await checkQuota(env, brand, s, now);
  // 換個套路：避開這個品牌上一次用過的
  const variant = o.variant ?? ACTIVE_PROMPT;
  const last = await env.DB.prepare(`SELECT prompt_version v FROM ai_generations WHERE brand_id=? AND prompt_version LIKE 'v_:%' ORDER BY id DESC LIMIT 1`).bind(brand.id).first<{ v: string }>();
  // v3：同品牌各帳號最近的開頭一起給 AI，避免幾個帳號同時寫出雷同的貼文
  if (variant !== 'v2' && !o.recent) {
    const rows = (await env.DB.prepare(`SELECT content FROM posts WHERE brand_id=? AND content IS NOT NULL AND status IN ('published','scheduled','draft','publishing') ORDER BY id DESC LIMIT ?`).bind(brand.id, variant === 'v4' ? 30 : 15).all<{ content: string }>()).results;
    o = { ...o, recent: rows.map((r) => String(r.content).split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 50)) };
  }
  const pattern = o.pattern ?? pickPattern(!!s.fact_bank?.trim(), last?.v?.split(':')[1]);
  if (variant === 'v4' && !o.learnings) o = { ...o, learnings: await getLearnings(env, brand.id) };
  // 每個品牌自己的產業寫作指南（由排程 ensureVoice 建立，見 scheduler）；還沒有就用舊版 prompt
  if (variant === 'v4' && o.voice === undefined) o = { ...o, voice: await getVoice(env, brand.id) };
  if (o.voice && o.brag === undefined) o = { ...o, brag: Math.random() < 0.34 };
  if (o.account && o.lastTopics === undefined) o = { ...o, ...(await loadAccountContext(env, o.account.id, now)) };
  o = { ...o, pattern, variant, angle: o.angle ?? OPENING_ANGLES[Math.floor(Math.random() * OPENING_ANGLES.length)] };
  const started = Date.now();
  let usedModel = '', provider = 'gemini', budget: BudgetState = 'ok';
  const record = async (status: string, text: string | null, err: string | null, inT = 0, outT = 0) =>
    (await env.DB.prepare(
      `INSERT INTO ai_generations(brand_id,provider,model,prompt_version,input_tokens,output_tokens,status,result,error_message,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(brand.id, provider, usedModel || env.GEMINI_MODEL || 'gemini-3.5-flash-lite', `${variant === 'v4' && o.voice ? 'v5' : variant}:${pattern}`, inT, outT, status, text, err, Date.now() - started, iso(now)).run()).meta.last_row_id as number;
  const { min, max } = threadRange(s, variant === 'v4');
  let inT = 0, outT = 0;
  try {
    // 模型：有 Claude 金鑰用 Claude（結構化輸出，格式不會壞）；否則 Gemini（忙碌時換備援模型，再忙由排程稍後重試）
    const prompt = buildPrompt(brand, s, o);
    const call = async () => { const r = await aiCall(env, { prompt, maxTokens: 3000, kind: 'write', schema: THREAD_SCHEMA, model: o.model || s.ai_model || undefined }, now); usedModel = r.model; provider = r.provider; budget = r.budget; inT += r.inT; outT += r.outT; return r.raw; };
    let raw = await call();
    // 格式壞掉（JSON 沒寫好、整串塞成一則）：自動再寫一次；Claude 額度吃緊時不重寫
    if (!wellFormed(raw, max === 1 ? 1 : Math.min(2, min)) && budget === 'ok') raw = await call();
    if (!raw.trim()) throw new Error('AI 回傳空內容');
    if (!wellFormed(raw, max === 1 ? 1 : Math.min(2, min))) throw new Error('AI 回傳的格式不正確（重試後仍失敗），稍後再試');
    const e = effective(o.account ?? null, s);
    const parts = appendCta(dedupeParts(fitParts(parseParts(raw).map(tidyPart).filter(Boolean), max)), e.cta, postLink(s));
    const id = await record('ok', JSON.stringify(parts), null, inT, outT);
    // v4：開頭是慢鋪陳，或跟同品牌最近的開頭太像（含其他帳號）→ 帶著原因重寫一次
    if (variant === 'v4' && !o.fix?.length && budget === 'ok') { // Claude 額度吃緊時不重寫
      // 只比第一行（最後一則會被系統加上 CTA 與連結，不能拿來比）
      const head = parseParts(raw).map(tidyPart).filter(Boolean)[0]?.split('\n').find(Boolean) ?? '';
      const why = SIMPLIFIED.test(parts.join('')) ? `出現簡體字（${parts.join('').match(SIMPLIFIED)![0]}）：全部改用繁體中文`
        : o.voice && longLineRatio(parts) > 0.3 ? '太多行超過 18 個字：每行 15～18 字，長句在逗號處換行或改短'
        : SLOW_OPENER.test(parts[0].trim()) ? '第一行是慢慢鋪陳的場景，沒有張力：第一行改成衝突、反問、反常識結論或具體金額'
        : o.recent?.some((r) => similarity(head, r) >= 0.5) ? `開頭跟同品牌最近的貼文太像（${o.recent.find((r) => similarity(head, r) >= 0.5)}）：換一個完全不同的題材與開頭` : '';
      if (why) return generateThread(env, { ...o, fix: [why] }, now);
    }
    return { generationId: id, parts, tag: parseTag(raw), issues: checkParts(parts, { industry: brand.industry, bannedWords: jsonArr(s.banned_words) }) };
  } catch (e) {
    await record('failed', null, String((e as Error).message).slice(0, 300), inT, outT);
    throw e;
  }
}
