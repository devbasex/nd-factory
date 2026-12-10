import type { CognitoAdmin } from "@nd-factory/core/auth";
import type { LeaseKind, UnlinkRead } from "./writes.ts";

// ログインの連携の解除（logins.delete。データの文書の「ログインの連携を解除する」の (1)〜(5)）。
// ここは (1) 書く前の照合（planUnlink）と (3) Cognito の 3 回の呼び出し（deleteCognitoUser）。予約と確定の書き込みは writes.ts が組む

export type UnlinkRejectReason = "version_mismatch" | "state_mismatch" | "last_login" | "login_delete_in_progress";

export type UnlinkPlan =
  | { readonly kind: "reject"; readonly reason: UnlinkRejectReason }
  // 同じ冪等キーの前の実行が期限の前のリースを持つ。結果を確定できない（dispatch が 409 in_progress にし、保存しない）
  | { readonly kind: "unsettled" }
  | { readonly kind: "proceed"; readonly lease: LeaseKind };

const reject = (reason: UnlinkRejectReason): UnlinkPlan => ({ kind: "reject", reason });

// 書く前の照合。上から順に、最初に当たった結果を返す（詳細設計の planUnlink の表）
export function planUnlink(read: UnlinkRead, item: { readonly boundAuthTime: string; readonly idempotencyKey: string }, run: { readonly attemptId: string; readonly nowMs: number }): UnlinkPlan {
  const login = read.login.row;
  // 画面が読んだ後に、別のタブで連携を解除して結び直した
  if (item.boundAuthTime !== login.bound_auth_time) return reject("version_mismatch");
  if (read.binding === null || read.binding.row.user_id !== read.user.row.user_id) return reject("state_mismatch");
  // 最後のログインは予約を取らずに返す（Cognito を呼ばない）
  if (read.user.row.login_count < 2) return reject("last_login");
  const reservation = read.reservation?.row ?? null;
  if (reservation === null) return { kind: "proceed", lease: "take" };
  // 別のログインの予約は、期限の前後を問わず確定するまで残る
  if (reservation.idp !== login.idp || reservation.subject !== login.subject) return reject("login_delete_in_progress");
  if (Date.parse(reservation.lease_until) <= run.nowMs) return { kind: "proceed", lease: "takeover" };
  if (reservation.attempt_id === run.attemptId) return { kind: "proceed", lease: "extend" };
  if (reservation.lease_key === item.idempotencyKey) return { kind: "unsettled" };
  return reject("login_delete_in_progress");
}

const USER_NOT_FOUND = "UserNotFoundException";

const isUserNotFound = (e: unknown): boolean => e instanceof Error && e.name === USER_NOT_FOUND;

// 利用者が先に消えていれば済んだものとする（ほかの失敗は投げ、予約を残して要求全体を 503 にする）
async function unlessGone(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    if (!isUserNotFound(e)) throw e;
  }
}

// Cognito の利用者を、読んで・サインアウトさせて・消す。どれも 1 回ずつ送り、送り直さない（打ち直しはリースを引き継いだ実行が読み直してから行う）。
// 利用者が無いか、別の sub の利用者（作り直された）なら、残る 2 つを呼ばずに absent を返す
export async function deleteCognitoUser(cognito: CognitoAdmin, username: string, expectedSub: string): Promise<"deleted" | "absent"> {
  const user = await cognito.getUser(username);
  if (user === null || user.sub !== expectedSub) return "absent";
  await unlessGone(() => cognito.globalSignOut(username));
  await unlessGone(() => cognito.deleteUser(username));
  return "deleted";
}
