import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { mfaChallengeCodec, mfaChallengeKey, type MfaChallengeRow } from "@nd-factory/contracts/rows/mfa";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { newId } from "@nd-factory/core/ids";
import { load } from "../projects/rows.ts";
import { signInOf, signInRef } from "./sign-in-rows.ts";

// 登録と確かめの問い（docs/nd-factory/mfa.md の「コードの確かめ方」「保存する行」）。期限があり、1 回だけ使え、出したサインインでだけ受ける

type Use = MfaChallengeRow["use"];
type Purpose = Use["purpose"];
type ChallengeOf<P extends Purpose> = { readonly use: Extract<Use, { purpose: P }>; readonly spend: TransactItem };

const PASSKEY_CHALLENGE_MS = 300_000; // 5 分
// 認証アプリは、アプリを開いて読み取る時間を見込む
const LIFETIME_MS: Readonly<Record<Purpose, number>> = { confirm_passkey: PASSKEY_CHALLENGE_MS, register_passkey: PASSKEY_CHALLENGE_MS, register_totp: 600_000 };

/** 問いを今のサインインに結んで置く。ID を先に決めておく問い（認証アプリの登録）だけが、challenge_id を渡す */
export function issueChallenge(ctx: HandlerContext, use: Use, challenge_id: string = newId("mfc", ctx.clock)): { readonly challenge_id: string; readonly expires_at: string; readonly write: TransactItem } {
  const me = signInOf(ctx);
  const expiresAtMs = ctx.clock.epochMs() + LIFETIME_MS[use.purpose];
  const expires_at = new Date(expiresAtMs).toISOString();
  const item = rowToCreate(mfaChallengeCodec, { user_id: me.userId, challenge_id, ...signInRef(me), use, expires_at, expire_at: expireAtSeconds(expiresAtMs) });
  return { challenge_id, expires_at, write: putIfAbsent({ table: "users", item, onConflict: "fail" }) };
}

/** 答えに添えた問い。無い・使った・期限を過ぎた・別のサインインに出した・用途が違うなら null。spend は、使ったことにする件 */
export async function openChallenge<P extends Purpose>(ctx: HandlerContext, challengeId: string, purpose: P): Promise<ChallengeOf<P> | null> {
  const me = signInOf(ctx);
  const key = mfaChallengeKey({ user_id: me.userId, challenge_id: challengeId });
  const row = (await load(ctx.db, mfaChallengeCodec, key, "users"))?.row;
  if (row === undefined || row.cognito_sub !== me.cognitoSub || row.session_id !== me.sessionId) return null;
  if (row.use.purpose !== purpose || Date.parse(row.expires_at) <= ctx.clock.epochMs()) return null;
  return { use: row.use as ChallengeOf<P>["use"], spend: { table: "users", op: "delete", key, condition: cond.exists("pk"), onConflict: "state_mismatch" } };
}
