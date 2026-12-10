// 文章生成的模型切換：設定了 Claude API 金鑰（ANTHROPIC_API_KEY）就用 Claude，否則沿用 Gemini。
// Claude 每週用量到上限時，有 Gemini 金鑰就暫時改用 Gemini，沒有就暫停（排程會在之後重試）。
import Anthropic from '@anthropic-ai/sdk';
import { geminiFetch } from '../budget';
import type { Env } from '../types';
import { TransientGenError, callWithFallback, geminiError } from './gemini';
import { claudeBudget, type BudgetState } from './usage';

export const CLAUDE_MODEL = 'claude-opus-5-5';

export interface AiReq {
  prompt: string;
  maxTokens: number;
  /** 'write' 寫文章、'idea' 想題材、'learn' 每晚優化 */
  kind: 'write' | 'idea' | 'learn';
  /** 要求 JSON 時給 schema（Claude 用結構化輸出；Gemini 用 JSON 模式） */
  schema?: Record<string, unknown>;
  temperature?: number;
  /** 指定 Gemini 模型（回測比較用）；沒給就用 GEMINI_MODEL */
  model?: string;
}
export interface AiRes { raw: string; inT: number; outT: number; provider: 'claude' | 'gemini'; model: string; budget: BudgetState }

/** 這次要用哪個模型；回傳 null 代表 Claude 額度用完又沒有 Gemini，只能先暫停 */
export async function pickProvider(env: Env, now = new Date()): Promise<{ provider: 'claude' | 'gemini'; budget: BudgetState; resetAt?: string } | null> {
  if (!env.ANTHROPIC_API_KEY) return { provider: 'gemini', budget: 'ok' };
  const b = await claudeBudget(env, now);
  if (b.state !== 'paused') return { provider: 'claude', budget: b.state };
  return env.GEMINI_API_KEY ? { provider: 'gemini', budget: 'paused', resetAt: b.resetAt } : null;
}

export async function aiCall(env: Env, req: AiReq, now = new Date()): Promise<AiRes> {
  const pick = await pickProvider(env, now);
  if (!pick) throw new TransientGenError('本週 Claude 用量已達上限，暫停生成，下週一自動恢復');
  return pick.provider === 'claude' ? { ...(await claudeCall(env, req)), budget: pick.budget } : { ...(await geminiCall(env, req)), budget: pick.budget };
}

async function claudeCall(env: Env, req: AiReq): Promise<Omit<AiRes, 'budget'>> {
  // 經由固定在美國的轉送程式連線（同 Gemini），避免從不支援的地區發出請求
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, fetch: geminiFetch(env) as any, maxRetries: 1, timeout: 120_000 });
  const model = env.CLAUDE_MODEL || CLAUDE_MODEL;
  try {
    const msg = await client.messages.create({
      model,
      max_tokens: req.maxTokens,
      messages: [{ role: 'user', content: req.prompt }],
      // 用量控制：日常生成一律 low effort；要 JSON 時用結構化輸出，不會因格式壞掉而重寫
      output_config: { effort: 'low', ...(req.schema ? { format: { type: 'json_schema', schema: req.schema } } : {}) },
    });
    const u = msg.usage;
    const inT = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    if (msg.stop_reason === 'refusal') throw new Error('Claude 拒絕了這次的內容，換題材再試');
    const raw = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    return { raw, inT, outT: u.output_tokens ?? 0, provider: 'claude', model };
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
      throw new TransientGenError(`Claude 暫時忙碌：${(e as Error).message}`.slice(0, 200));
    }
    if (e instanceof Anthropic.APIError && (e.status === 529 || (e.status ?? 0) >= 500)) throw new TransientGenError(`Claude 暫時忙碌（HTTP ${e.status}）`);
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude API 金鑰無效，請到 Cloudflare 重新設定 ANTHROPIC_API_KEY');
    throw e;
  }
}

async function geminiCall(env: Env, req: AiReq): Promise<Omit<AiRes, 'budget'>> {
  const model = req.model || env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
    generationConfig: {
      temperature: req.temperature ?? 0.9, maxOutputTokens: req.maxTokens, ...(req.schema ? { responseMimeType: 'application/json' } : {}),
      // 非 Lite 模型（例如 Gemini Flash）會先思考：實測會把草稿、字數檢查寫進貼文、也常超過 100 秒逾時。
      // 所以強制結構化輸出（只能回 JSON），並把思考程度調低
      ...(!/lite/.test(model) ? { ...(req.schema ? { responseJsonSchema: req.schema } : {}), thinkingConfig: { thinkingLevel: 'low' } } : {}),
    },
  });
  const { res, model: used } = await callWithFallback(env, model, (m) => geminiFetch(env)(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body,
  }));
  if (!res.ok) throw await geminiError(res);
  const data: any = await res.json();
  const raw: string = data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? '').join('') ?? '';
  return { raw, inT: data?.usageMetadata?.promptTokenCount ?? 0, outT: data?.usageMetadata?.candidatesTokenCount ?? 0, provider: 'gemini', model: used };
}
