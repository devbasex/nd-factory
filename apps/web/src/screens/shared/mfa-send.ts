import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OneItem, OpNamed, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ApiReply } from "../../offline/api-transport.ts";
import { callSigned, type ItemResult } from "./reply-verdict.ts";
import { announceWritten } from "./stale-reads.ts";

// 多要素認証の書く操作の送り方（docs/nd-factory/mfa.md の「フロント」）。つながっているときにその場で送るだけで、後で送る列にも端末にも入れない

/** サインインの戻り先 */
export const MFA_PATH = "/me";

type MfaWrite = "mfa_challenges.create" | "mfa_methods.create" | "mfa_methods.update" | "mfa_methods.delete" | "mfa_recovery_codes.create" | "mfa_confirmations.create" | "mfa_recoveries.create" | "mfa_phone_requests.create" | "mfa_phone_requests.delete";

/** lockedUntil は、コードを止めたときだけ持つ。解ける時刻が無ければ null */
export type MfaSent<N extends MfaWrite> = { readonly ok: true; readonly item: OneItem<N> } | { readonly ok: false; readonly reason: string; readonly lockedUntil: string | null };

/** 1 件を送る。届いたか分からないか、サーバーの側の失敗なら null で、同じアイテム（同じ冪等キー）のまま送り直せる */
export async function sendMfa<N extends MfaWrite>(client: RouteClient<"R14">, io: ScreenIo, name: N, item: ItemOf<OpNamed<N>>): Promise<MfaSent<N> | null> {
  // 操作の名前を型の引数で受けるので、応答の型は絞れない
  const call = client.call as unknown as (name: N, items: readonly [typeof item]) => Promise<ApiReply>;
  const reply = await callSigned(() => call(name, [item]), io, MFA_PATH);
  const first = reply?.kind === "response" && reply.result.ok ? (reply.result.results[0] as ItemResult | undefined) : undefined;
  if (first === undefined || (!first.ok && first.status >= 500)) return null;
  announceWritten(name);
  if (first.ok) return { ok: true, item: first.item as OneItem<N> };
  // 結果の型は理由ごとの追加の項目を落とすので、ここで読む
  const { locked_until = null } = first as { locked_until?: string | null };
  return { ok: false, reason: first.reason, lockedUntil: locked_until };
}
