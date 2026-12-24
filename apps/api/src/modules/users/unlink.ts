import { cognitoSubjectCodec, loginCodec, loginDeleteCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { CognitoAdmin } from "@nd-factory/core/auth";
import type { Handler, HandlerOutput, RequesterVerdict } from "@nd-factory/core/dispatch";
import type { UserModuleDeps } from "./index.ts";
import { load } from "./load.ts";
import { buildReservation, buildUnlink, type LeaseKind, type UnlinkRead } from "./writes.ts";

// ログインの連携の解除（logins.delete。データの文書の「ログインの連携を解除する」の (1)〜(5)）。
// ここは (1) 書く前の照合（planUnlink）と (3) Cognito の 3 回の呼び出し（deleteCognitoUser）。予約と確定の書き込みは writes.ts が組む

type UnlinkRejectReason = "version_mismatch" | "state_mismatch" | "last_login" | "login_delete_in_progress";

export type UnlinkPlan =
  | { readonly kind: "reject"; readonly reason: UnlinkRejectReason }
  // 同じ冪等キーの前の実行が期限の前のリースを持つ。結果を確定できない（dispatch が 409 in_progress にし、保存しない）
  | { readonly kind: "unsettled" }
  | { readonly kind: "proceed"; readonly lease: LeaseKind };

const reject = (reason: UnlinkRejectReason): UnlinkPlan => ({ kind: "reject", reason });

// 書く前の照合。上から順に、最初に当たった結果を返す（詳細設計の planUnlink の表）
export function planUnlink(read: UnlinkRead, item: { readonly boundAuthTime: string; readonly idempotencyKey: string }, run: { readonly attemptId: string; readonly nowMs: number }): UnlinkPlan {
  const login = read.login.row;
  // フロントが読んだ後に、別のタブで連携を解除して結び直した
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

// 予約を取る 4 件のうち、外れた件の番号ごとの理由（buildReservation の並び。[0] 予約の行・[1] 利用者の行の login_count・[2] ログインの組の行・[3] 対応の行）
const RESERVATION_FAILURES = [
  { status: 409, reason: "login_delete_in_progress" },
  { status: 409, reason: "last_login" },
  { status: 409, reason: "version_mismatch" },
  { status: 409, reason: "state_mismatch" },
] as const;

type UnlinkItem = { readonly idp: "google" | "github"; readonly subject: string; readonly bound_auth_time: string; readonly idempotency_key: string };

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

// 予約を取る件が外れたときの結果。要求元の照合の外れは dispatch が 409 state_mismatch にするため、書き込みを持たない戻り値だけを返す。
// ほかは外れた件の番号のうち最も小さいものの理由で返す
function reservationFailure(verdict: Exclude<RequesterVerdict, { kind: "committed" }>): { output: HandlerOutput; reason: string } {
  if (verdict.kind === "requester_failed") return { output: { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] }, reason: "requester_failed" };
  const found = RESERVATION_FAILURES[verdict.failed[0] ?? 3] ?? RESERVATION_FAILURES[3];
  return { output: refuse(found.status, found.reason), reason: found.reason };
}

// logins.delete（データの文書の「ログインの連携を解除する」の (1)〜(5)）。
// (1) 読んで planUnlink で判定、(2) 進むときだけ予約を ctx.checkRequester で取る、(3) 取れたときだけ Cognito を呼ぶ、(4) 済んだ後にだけ確定の 5 件を返す。
// Cognito の失敗は投げる（予約を残し、dispatch が要求全体を 503 にする）。確定の外れは onConflict が決める。ログには結果の種類だけを出す
export const loginsDeleteHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const { principal } = ctx;
    if (principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
    const input = item as UnlinkItem;
    const userId = principal.userId;
    const nowMs = ctx.clock.epochMs();

    // (1) ログインの組の行の有無は冪等キーの照合の後に照合する（無ければ解除は確定済み）
    const user = await load(ctx.db, userCodec, { pk: `USER#${userId}`, sk: "USER" });
    if (user === null) throw new Error("利用者の行が無い");
    const loginRow = await load(ctx.db, loginCodec, { pk: `USER#${userId}`, sk: `LOGIN#${input.idp}#${input.subject}` });
    if (loginRow === null) {
      deps.log?.info("連携の解除を断った", { result: "rejected", reason: "not_found" });
      return refuse(404, "not_found");
    }
    const read: UnlinkRead = {
      user,
      login: loginRow,
      binding: await load(ctx.db, cognitoSubjectCodec, { pk: `COGNITO#${loginRow.row.cognito_sub}`, sk: "COGNITO" }),
      reservation: await load(ctx.db, loginDeleteCodec, { pk: `USER#${userId}`, sk: "LOGIN_DELETE" }),
    };
    const plan = planUnlink(read, { boundAuthTime: input.bound_auth_time, idempotencyKey: input.idempotency_key }, { attemptId: ctx.attemptId, nowMs });
    if (plan.kind === "reject") {
      deps.log?.info("連携の解除を断った", { result: "rejected", reason: plan.reason });
      return refuse(409, plan.reason);
    }
    if (plan.kind === "unsettled") {
      deps.log?.info("連携の解除を確定しなかった", { result: "unsettled" });
      return { result: { ok: false, status: 409, reason: "in_progress" }, writes: [], unsettled: true };
    }

    // (2) 予約を取る。取れた実行だけが Cognito を呼ぶ
    const reservation = buildReservation(plan.lease, read, { attemptId: ctx.attemptId, leaseKey: input.idempotency_key, nowMs });
    const verdict = await ctx.checkRequester(reservation);
    if (verdict.kind !== "committed") {
      const failure = reservationFailure(verdict);
      deps.log?.info("連携の解除の予約を取れなかった", { result: "rejected", reason: failure.reason });
      return failure.output;
    }

    // (3) Cognito の利用者を消す。binding は planUnlink が null でないことを確かめている
    const username = read.binding?.row.cognito_username;
    if (username === undefined) throw new Error("対応の行が無い");
    const cognito = await deleteCognitoUser(deps.cognito, username, loginRow.row.cognito_sub);
    deps.log?.info("連携の解除を進めた", { result: "deleted", lease: plan.lease, cognito });

    // (4) 確定。消した Cognito の主体で開いたセッションのエディターも、確定の後に切る（切れなくても、結んだ接続の 15 分の期限で中継が止める）
    const { closeEditors } = deps;
    const cognitoSub = loginRow.row.cognito_sub;
    return {
      result: { ok: true, item: { idp: input.idp, subject: input.subject } },
      writes: buildUnlink(read, ctx.attemptId),
      ...(closeEditors === undefined ? {} : { afterCommit: async () => void (await closeEditors(ctx.db, userId, { cognitoSub })) }),
    };
  };
