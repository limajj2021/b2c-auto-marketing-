// Claude 每週用量控制（日常自動生成：構思、撰寫、審查、重寫、每晚優化都算）。
// 限制：Claude 訂閱（Pro／Max）的週額度沒有 API 可讀，也不能接到伺服器自動產文；
// 這裡管的是「Claude API 金鑰」的花費：用每次回應的實際 token 數 × 公開牌價估算，
// 快取讀寫一律按一般輸入價計（高估，保守），與帳單可能有小誤差。週期為台灣時間週一 00:00 起算。
import type { Env } from '../types';
import { addDays, localDate, zonedToUtc } from '../util/time';

/** 每百萬 token 美元（輸入, 輸出）；不在表上的模型按 Opus 計（保守） */
const PRICE: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
};
const priceOf = (m: string) => PRICE[m] ?? PRICE['claude-opus-5-5'];
const TZ = 'Asia/Taipei';

/** 本週一 00:00（台灣時間）的 UTC 時間 */
export function weekStart(now: Date): Date {
  const today = localDate(now, TZ);
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=週日
  return zonedToUtc(addDays(today, -((dow + 6) % 7)), '00:00', TZ);
}

export const weeklyCapUsd = (env: Pick<Env, 'CLAUDE_WEEKLY_BUDGET_USD' | 'CLAUDE_WEEKLY_SHARE'>) =>
  (Number(env.CLAUDE_WEEKLY_BUDGET_USD) || 20) * (Number(env.CLAUDE_WEEKLY_SHARE) || 0.1);

export type BudgetState = 'ok' | 'tight' | 'paused';
export interface ClaudeBudget { state: BudgetState; spentUsd: number; capUsd: number; resetAt: string }
/** 用到 70%：只寫必要的（不重寫、不做每晚優化）；用到 100%：暫停 Claude，到下週一恢復 */
export const TIGHT_AT = 0.7;

/** 全部工作區加總（同一個 Claude 帳戶） */
export async function claudeBudget(env: Env, now = new Date()): Promise<ClaudeBudget> {
  const from = weekStart(now);
  const rows = (await env.DB.prepare(
    `SELECT model,COALESCE(SUM(input_tokens),0) i,COALESCE(SUM(output_tokens),0) o FROM ai_generations WHERE provider='claude' AND created_at>=? GROUP BY model`,
  ).bind(from.toISOString()).all<{ model: string; i: number; o: number }>()).results;
  const spentUsd = rows.reduce((n, r) => { const [pi, po] = priceOf(r.model); return n + (r.i * pi + r.o * po) / 1e6; }, 0);
  const capUsd = weeklyCapUsd(env);
  const state: BudgetState = spentUsd >= capUsd ? 'paused' : spentUsd >= capUsd * TIGHT_AT ? 'tight' : 'ok';
  return { state, spentUsd: Math.round(spentUsd * 1000) / 1000, capUsd, resetAt: new Date(from.getTime() + 7 * 86400000).toISOString() };
}
