// 留言互動（@darkseoking 第 2 件事：爆文底下跟每個留言者真實互動，下一篇會優先推給他們）。
// 流程：抓新留言 → AI 用品牌語氣擬一句回覆 → 預設放首頁一鍵送出；品牌開了「自動回覆留言」就直接送出。
// 需要 threads_read_replies；讀不到的帳號標記 no_permission，首頁提示重新連結（就地更新，設定與歷史保留），24 小時後自動再試。
// Threads API 沒有按讚功能，按讚只能請人做（首頁提醒）。
import { BudgetError, canAfford } from '../budget';
import { getBrand, getSettings } from '../db';
import { logEvent } from '../log';
import type { Env } from '../types';
import { iso } from '../util/time';
import { aiCall } from '../ai/provider';
import { getVoice } from '../ai/learn';
import { resolveCred } from './accounts';
import { createContainer, listConversation, publishContainer } from './api';

const RECENT_HOURS = 24;   // 一般貼文：發文後 24 小時內抓留言
const VIRAL_HOURS = 72;    // 爆文：72 小時內
const EVERY_MS = 30 * 60000;
const RETRY_PERM_MS = 24 * 3600000;

/** cron 每輪呼叫 */
export async function syncComments(env: Env, now: Date): Promise<void> {
  const brand = await getBrand(env);
  // 一次查出這個品牌所有「該抓留言」的貼文（閒置時只多這一次查詢）
  const posts = (await env.DB.prepare(
    `SELECT p.id,p.threads_post_id,p.account_id,a.username,a.replies_status,a.replies_checked_at FROM posts p JOIN threads_accounts a ON a.id=p.account_id
     WHERE p.brand_id=? AND p.status='published' AND p.threads_post_id IS NOT NULL AND a.status='ok'
       AND (p.published_at>? OR (p.viral_at IS NOT NULL AND p.published_at>?))
       AND (p.comments_checked_at IS NULL OR p.comments_checked_at<?)
       AND (a.replies_status IS NULL OR a.replies_status<>'no_permission' OR a.replies_checked_at<?)
     ORDER BY p.published_at DESC LIMIT 6`,
  ).bind(brand.id, new Date(now.getTime() - RECENT_HOURS * 3600000).toISOString(), new Date(now.getTime() - VIRAL_HOURS * 3600000).toISOString(),
    new Date(now.getTime() - EVERY_MS).toISOString(), new Date(now.getTime() - RETRY_PERM_MS).toISOString())
    .all<{ id: number; threads_post_id: string; account_id: number; username: string | null }>().catch(() => ({ results: [] as any[] }))).results;
  if (!posts.length) return;
  const blocked = new Set<number>();
  for (const p of posts) {
    if (blocked.has(p.account_id)) continue;
    if (!canAfford(env, 6)) return;
    const cred = await resolveCred(env, p.account_id);
    if (!cred) { blocked.add(p.account_id); continue; }
    let list;
    try { list = await listConversation(cred, p.threads_post_id); } catch (e) {
      if (e instanceof BudgetError) throw e;
      await logEvent(env, brand.id, 'warn', 'comments', `@${p.username} 讀取留言失敗，稍後再試：${(e as Error).message}`, undefined, { throttleMinutes: 180 });
      blocked.add(p.account_id); continue;
    }
    if (list === null) {
      await env.DB.prepare(`UPDATE threads_accounts SET replies_status='no_permission',replies_checked_at=? WHERE id=?`).bind(iso(now), p.account_id).run();
      await logEvent(env, brand.id, 'warn', 'comments', `@${p.username} 目前的授權讀不到留言：重新連結一次就能開啟留言互動`, undefined, { throttleMinutes: 1440 });
      blocked.add(p.account_id); continue;
    }
    await env.DB.prepare(`UPDATE threads_accounts SET replies_status='ok',replies_checked_at=? WHERE id=?`).bind(iso(now), p.account_id).run();
    await env.DB.prepare('UPDATE posts SET comments_checked_at=? WHERE id=?').bind(iso(now), p.id).run();
    for (const r of list) {
      if (r.is_reply_owned_by_me || !r.text?.trim() || (r.username && r.username === p.username)) continue;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO comment_replies(brand_id,account_id,post_id,reply_id,username,text,commented_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'pending',?,?)`,
      ).bind(brand.id, p.account_id, p.id, r.id, r.username ?? null, r.text.slice(0, 1000), r.timestamp ?? null, iso(now), iso(now)).run();
    }
  }
  await draftReplies(env, now);
}

const DRAFT_SCHEMA = {
  type: 'object',
  properties: { replies: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, reply: { type: 'string' } }, required: ['id', 'reply'], additionalProperties: false } } },
  required: ['replies'], additionalProperties: false,
};

/** 還沒擬回覆的留言：同一篇貼文的一起送給 AI（一篇一次呼叫）；品牌開了自動回覆就直接送出 */
export async function draftReplies(env: Env, now: Date): Promise<void> {
  const brand = await getBrand(env);
  const s = await getSettings(env, brand.id);
  const rows = (await env.DB.prepare(
    `SELECT c.id,c.post_id,c.username,c.text,p.content FROM comment_replies c JOIN posts p ON p.id=c.post_id
     WHERE c.brand_id=? AND c.status='pending' AND c.draft IS NULL ORDER BY c.id LIMIT 20`,
  ).bind(brand.id).all<{ id: number; post_id: number; username: string | null; text: string; content: string }>()).results;
  if (!rows.length) return;
  const voice = await getVoice(env, brand.id);
  const byPost = new Map<number, typeof rows>();
  for (const r of rows) byPost.set(r.post_id, [...(byPost.get(r.post_id) ?? []), r]);
  for (const [, list] of byPost) {
    if (!canAfford(env, 6)) return;
    const prompt = `你是「${brand.name}」的 Threads 小編，要回覆讀者在你貼文底下的留言。
${voice ? `\n# 品牌語氣（照這個口吻）\n${voice.slice(0, 600)}\n` : ''}
# 你的貼文開頭
${String(list[0].content).split('\n').filter(Boolean).slice(0, 3).join('\n')}

# 讀者留言
${list.map((r) => `[${r.id}] ${r.username ? '@' + r.username + '：' : ''}${r.text}`).join('\n')}

# 回覆規則
1. 每則 1～2 句、40 字以內，針對他說的內容具體回應，像真人在聊天；每則開頭不要一樣。
2. 他問問題就直接回答重點；他分享經驗就接住並多問一句；不同意就有禮貌地補充觀點。
3. 不推銷、不放連結、不叫人私訊（除非他主動問怎麼聯絡）；不用「感謝您的留言」這種客套話。
4. 廣告、洗版、跟主題無關或惡意的留言，reply 留空字串（不回）。
5. 一律繁體中文。
只輸出 JSON：{"replies":[{"id":留言編號,"reply":"回覆"}]}`;
    let out: { id: number; reply: string }[] = [];
    try {
      const r = await aiCall(env, { prompt, maxTokens: 800, kind: 'write', temperature: 0.8, schema: DRAFT_SCHEMA }, now);
      out = JSON.parse(r.raw.replace(/^```(?:json)?|```$/g, '').trim())?.replies ?? [];
    } catch (e) {
      if (e instanceof BudgetError) throw e;
      await logEvent(env, brand.id, 'warn', 'comments', `擬留言回覆失敗，下一輪再試：${(e as Error).message}`, undefined, { throttleMinutes: 60 });
      return;
    }
    for (const r of list) {
      const reply = String(out.find((x) => Number(x.id) === r.id)?.reply ?? '').trim().slice(0, 300);
      if (!reply) { await env.DB.prepare(`UPDATE comment_replies SET status='skipped',draft='',updated_at=? WHERE id=?`).bind(iso(now), r.id).run(); continue; }
      await env.DB.prepare(`UPDATE comment_replies SET draft=?,updated_at=? WHERE id=? AND status='pending'`).bind(reply, iso(now), r.id).run();
      if (s.auto_reply_comments) await sendCommentReply(env, r.id, reply, 'auto', now);
    }
  }
}

/** 送出一則回覆（一鍵送出或自動）；同一則留言只會回一次 */
export async function sendCommentReply(env: Env, id: number, text: string, actor: string, now = new Date()): Promise<{ ok: boolean; error?: string }> {
  const brand = await getBrand(env);
  const c = await env.DB.prepare(`SELECT * FROM comment_replies WHERE id=? AND brand_id=?`).bind(id, brand.id).first<any>();
  if (!c) return { ok: false, error: '找不到這則留言' };
  if (c.status === 'sent') return { ok: false, error: '這則留言已經回過了' };
  const body = String(text ?? '').trim().slice(0, 500);
  if (!body) return { ok: false, error: '回覆內容是空的' };
  // 先搶佔，避免同時按兩次送出兩則
  const claim = await env.DB.prepare(`UPDATE comment_replies SET status='sending',updated_at=? WHERE id=? AND status IN ('pending','failed')`).bind(iso(now), id).run();
  if (claim.meta.changes !== 1) return { ok: false, error: '這則留言正在送出或已處理' };
  const cred = await resolveCred(env, c.account_id);
  try {
    if (!cred) throw new Error('發文帳號授權已失效，請重新連結');
    const sent = await publishContainer(cred, await createContainer(cred, body, c.reply_id));
    await env.DB.prepare(`UPDATE comment_replies SET status='sent',draft=?,sent_id=?,error=NULL,updated_at=? WHERE id=?`).bind(body, sent, iso(now), id).run();
    await logEvent(env, brand.id, 'info', 'comments', `已回覆 @${c.username ?? ''} 的留言（${actor === 'auto' ? '自動' : actor}）`, undefined, { throttleMinutes: 10 });
    return { ok: true };
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    await env.DB.prepare(`UPDATE comment_replies SET status='failed',error=?,updated_at=? WHERE id=?`).bind(String((e as Error).message).slice(0, 200), iso(now), id).run();
    return { ok: false, error: (e as Error).message };
  }
}
