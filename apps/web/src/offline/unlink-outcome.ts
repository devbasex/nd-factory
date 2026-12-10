import type { SignoutFlag } from "./signout-flag.ts";

// 今のログインの連携の解除で、logins.delete の応答と解除のフラグの段から次の動きを決める
// （#4 の設計書の「状態遷移」の表）。理由のコードを持つかを決めるのは、ここの 1 か所だけにする

type Stage = Extract<SignoutFlag, { kind: "unlink" }>["stage"];

/** 解除を送った段の間に受けた logins.delete の失敗。成功と 401 session_ended は渡さない。通信の失敗は status 0 */
export type UnlinkFirstResponse = { status: number; reason: string };

// 解除が確定していないと分かる 409。404 は理由のコードによらず同じに扱う
const REJECTED: ReadonlySet<string> = new Set(["state_mismatch", "version_mismatch", "login_delete_in_progress", "last_login"]);

/** フラグに書く段と理由。check_session は logins.delete を送らず、users.get でセッションの存続を確かめる段 */
export function unlinkOutcomeOf({ status, reason }: UnlinkFirstResponse): { stage: Stage; reason: string | null } {
  if (status === 404 || (status === 409 && REJECTED.has(reason))) return { stage: "check_session", reason };
  // 解除が確定したか分からない。送り直しても分からないので、理由を持たずに存続を確かめる
  const unknown = (status === 409 && reason === "result_unknown") || (status === 422 && reason === "idempotency_key_reused");
  return { stage: unknown ? "check_session" : "sent", reason: null };
}

/** 再開の最初の動き。フラグの段だけで決める */
export function resumeActionOf({ stage }: { stage: Stage }): "check_session" | "resend_unlink" {
  return stage === "check_session" ? "check_session" : "resend_unlink";
}
