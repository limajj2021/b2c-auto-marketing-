// 行銷 Skills：精簡自 coreyhaines31/marketingskills（MIT License, Copyright (c) 2025 Corey Haines）
// 的 social、copywriting、copy-editing、marketing-psychology、events、content-strategy。
// 不載入原始檔（每個 1～2 萬字），只取跟 Threads 串文有關的規則改寫成中文，依任務與品牌按需挑選，控制 prompt 長度。
import type { Brand, Settings } from '../types';

export const SKILLS = {
  /** social／copywriting：No AI Tells */
  ai_tells: '・避免 AI 語感：「不是＿＿，而是＿＿」整串最多出現一次；不要「結果？＿＿」「答案很簡單：」這種自問自答；不要整串都是一行一句的短句；不要每行開頭都放 emoji；不要「在這個＿＿的時代」「讓我們一起」「值得一提的是」「不僅＿＿更＿＿」；結尾不要空泛的「你怎麼看？」「同意嗎？」，要問讀者答得出來的具體問題。',
  /** social：Hook Formulas */
  hooks: '・第一行四選一：一個常見做法其實讓人吃虧（說出具體代價）；一個具體結果加上意外的原因；一句真實場景裡的對話或抱怨；一個讀者會想反駁的判斷。要有具體名詞或數字，不要抽象形容詞。',
  /** copy-editing：sweeps */
  editing: '・寫完自己刪一輪：不影響意思的形容詞、副詞、「進行」「做出」這類虛詞都刪掉；每則只留一個重點，一句能講完就不要兩句。',
  /** marketing-psychology：loss aversion、specificity；不用假急迫 */
  persuasion: '・最後的邀請：給一個具體、低門檻的下一步，講清楚對方會拿到什麼；用「繼續這樣做會損失什麼」說服，不要吹噓，也不要假急迫（限時、名額不多）。產品只在最後一兩則出現。',
  /** events：sponsorship */
  events: '・寫活動贊助時，從主辦方的處境出發（預算不夠、提案被拒、跟品牌談條件），把活動翻成品牌在意的事：受眾是誰、曝光在哪、怎麼回報；活動類型要具體（迎新、成發、畢展、校慶、音樂祭、展演）。',
  /** content-strategy：pillars */
  pillars: '・題材在這幾類輪替：實用教學、觀點翻轉、真實案例、產業幕後、服務介紹（最多兩成）；這次挑跟最近幾篇不同類的。',
} as const;
export type SkillKey = keyof typeof SKILLS;

const EVENTS = /活動|贊助|策展|展演|社團|音樂祭|主辦/;

/** 依任務與品牌挑要載入的 Skills（只放用得到的） */
export function pickSkills(kind: 'write' | 'idea', brand: Pick<Brand, 'name' | 'description'>, s: Pick<Settings, 'services'>): SkillKey[] {
  const events = EVENTS.test(`${brand.name}${brand.description}${s.services}`);
  if (kind === 'idea') return events ? ['pillars', 'events'] : ['pillars'];
  return ['hooks', 'ai_tells', 'editing', 'persuasion', ...(events ? (['events'] as SkillKey[]) : [])];
}

export const skillText = (keys: SkillKey[]) => keys.map((k) => SKILLS[k]).join('\n');
