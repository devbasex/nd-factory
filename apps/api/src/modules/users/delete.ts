import { readRow } from "@nd-factory/contracts/row-codec";
import { userPurgeMarkCodec, PURGE_PENDING } from "@nd-factory/contracts/rows/local";
import { cognitoSubjectCodec, loginCodec, loginSubjectCodec, userCodec, type LoginRow } from "@nd-factory/contracts/rows/users";
import { deleteIfVersion, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import { isPlanning } from "../operate.ts";
import { type Failed, failed, failedAtLimit } from "../teams/rules.ts";
import type { SaasOwnerHooks, UserModuleDeps } from "./index.ts";
import { load } from "./load.ts";
import { partitionRows } from "./move.ts";
import { deleteCognitoUser } from "./unlink.ts";
import type { Loaded } from "./writes.ts";

// 退会（users.delete。docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。
// 1 つのトランザクションで、利用者の行・ログインの組・IdP の主体の一意の行・Cognito の主体の対応の行・チームの席を消し、利用者の削除待ちの行を書く。
// 確定の前に Cognito の利用者を消す。残りの行（委任・許可されたドメイン・手元の Chrome・通知と通知先・マシンと手元の会話）は定期ジョブ（purgeUser）が消す

// 1 回の書き込みで組む件の上限。dispatch が足す記録・冪等キー・要求元の照らしを含めて TransactWriteItems の上限 100 に収める
export const USER_DELETE_MAX_WRITES = 80;

type DeleteItem = { readonly version: number; readonly idempotency_key: string };

// 利用者の席をすべて外す件を、チームごとに組む関数（チームのモジュールの releaseSeatsOf。api-fn の配線が渡す）
export type ReleaseSeats = (db: Db, userId: Id<"usr">) => Promise<readonly (readonly TransactItem[])[] | "last_owner">;

type Refusal = { readonly result: Failed };

// 消すログイン。username は Cognito の利用者の名前（対応の行が無ければ null で、Cognito を呼ばない）
type DeletedLogin = { readonly cognitoSub: string; readonly username: string | null };

type UserDeletePlan = { readonly ok: true; readonly writes: TransactItem[]; readonly logins: readonly DeletedLogin[]; readonly saas: readonly AuditSaasChange[] } | ({ readonly ok: false } & Refusal);

const refuse = (status: number, reason: string): UserDeletePlan => ({ ok: false, result: failed(status, reason) });

const deleteRead = <L>(loaded: Loaded<L>, onConflict: "version_mismatch" | "state_mismatch"): TransactItem =>
  deleteIfVersion({
    table: "users",
    key: { pk: String(loaded.raw["pk"]), sk: String(loaded.raw["sk"]) },
    expect: { version: loaded.stored.version, incarnation: loaded.stored.incarnation },
    onConflict,
  });

/** ログインの組 1 つについて、その行と、この利用者のものである IdP の主体の行・Cognito の対応の行を消す件と、消すログインを組む */
async function planLoginDelete(db: Db, userId: Id<"usr">, raw: StoredRow): Promise<{ readonly writes: TransactItem[]; readonly login: DeletedLogin }> {
  const writes: TransactItem[] = [];
  const read = readRow(loginCodec, raw);
  if (!read.ok) throw new Error(`ログインの組の行の形が合わない: ${read.reason}`);
  const login: LoginRow = read.row;
  writes.push(deleteRead({ row: login, raw, stored: read.stored }, "state_mismatch"));
  const subject = await load(db, loginSubjectCodec, { pk: `LOGIN#${login.idp}#${login.subject}`, sk: "LOGIN" });
  if (subject !== null && subject.row.user_id === userId) writes.push(deleteRead(subject, "state_mismatch"));
  const binding = await load(db, cognitoSubjectCodec, { pk: `COGNITO#${login.cognito_sub}`, sk: "COGNITO" });
  const bound = binding !== null && binding.row.user_id === userId ? binding : null;
  if (bound !== null) writes.push(deleteRead(bound, "state_mismatch"));
  return { writes, login: { cognitoSub: login.cognito_sub, username: bound?.row.cognito_username ?? null } };
}

/** 1 回の退会で抜けられるチームの数。件の多いチームから数えるので、どのチームを残しても、この数までなら収まる */
function teamsThatFit(seats: readonly (readonly TransactItem[])[], room: number): number {
  let used = 0;
  return seats.map((items) => items.length).sort((a, b) => b - a).filter((count) => (used += count) <= room).length;
}

/**
 * 書く前の照合と、確定の書き込みの組み立て。上から順に、最初に当たった理由で断る。
 * 版の食い違い → ログインの連携の解除の途中 → ほかに持ち主のいないチーム → 最後の SaaS オーナー → 書き込みの件の上限
 */
async function planUserDelete(db: Db, userId: Id<"usr">, version: number, nowIso: string, releaseSeats: ReleaseSeats, saasOwners: SaasOwnerHooks | undefined): Promise<UserDeletePlan> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" });
  if (user === null) throw new Error("利用者の行が無い");
  if (user.row.version !== version) return refuse(409, "version_mismatch");
  const rows = await partitionRows(db, "users", `USER#${userId}`);
  if (rows.some((row) => row["sk"] === "LOGIN_DELETE")) return refuse(409, "login_delete_in_progress");

  const writes: TransactItem[] = [deleteRead(user, "version_mismatch")];
  const logins: DeletedLogin[] = [];
  for (const raw of rows.filter((row) => String(row["sk"]).startsWith("LOGIN#"))) {
    const planned = await planLoginDelete(db, userId, raw);
    writes.push(...planned.writes);
    logins.push(planned.login);
  }

  // 席はチームのモジュールが外す件を組む（ほかに持ち主のいないチームがあれば last_owner）
  const seats = await releaseSeats(db, userId);
  if (seats === "last_owner") return refuse(409, "last_owner");
  writes.push(...seats.flat());
  // SaaS オーナーなら SaaS 管理のモジュールが外す件を組む（最後の SaaS オーナーは退会できない）
  const saas = (await saasOwners?.release(db, userId)) ?? { writes: [], changes: [] };
  if (saas === "last_saas_owner") return refuse(409, "last_saas_owner");
  writes.push(...saas.writes);
  // 削除待ちの行。定期ジョブが残りの行を消し終えたら消す
  writes.push(
    putIfAbsent({ table: "local", item: rowToCreate(userPurgeMarkCodec, { user_id: userId, requested_at: nowIso, purge_pending: PURGE_PENDING }), onConflict: "state_mismatch" }),
  );
  if (writes.length > USER_DELETE_MAX_WRITES) {
    const others = writes.length - seats.flat().length;
    return { ok: false, result: failedAtLimit(409, "too_many_teams", seats.length, teamsThatFit(seats, USER_DELETE_MAX_WRITES - others)) };
  }
  return { ok: true, writes, logins, saas: saas.changes };
}

const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// users.delete。(1) 読んで照合し書き込みを組む、(2) 要求元の照合を打つ、(3) Cognito の利用者を消す、(4) 確定の書き込みを返す。
// Cognito の失敗は投げる（何も確定せず、要求全体の 503）。Cognito を消した後に確定が外れても、同じアカウントでサインインし直せば
// 付け替え（signin.md）で元の利用者に戻るので、退会をやり直せる。ログには結果の種類だけを出す
export const usersDeleteHandler =
  (deps: UserModuleDeps): Handler =>
  async (raw, ctx) => {
    const { principal } = ctx;
    if (principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
    const item = raw as DeleteItem;
    if (deps.releaseSeats === undefined) throw new Error("席を外す関数が配線されていない");
    // 設定の案を受けるときは、サインインの利用者を消さない。マシンの API の関数はログインの行を並べて読めないので、ほかの理由は確定が確かめる
    if (isPlanning(ctx)) return (await deps.releaseSeats(ctx.db, principal.userId)) === "last_owner" ? refused(409, "last_owner") : { result: { ok: true, item: { user_id: principal.userId } }, writes: [] };
    const plan = await planUserDelete(ctx.db, principal.userId, item.version, ctx.clock.iso(), deps.releaseSeats, deps.saasOwners);
    if (!plan.ok) {
      deps.log?.info("退会を断った", { result: "rejected", reason: plan.result.reason });
      return { result: plan.result, writes: [] };
    }
    if (!(await ctx.checkRequester())) return refused(409, "state_mismatch");
    let skipped = 0;
    for (const login of plan.logins) {
      if (login.username === null) skipped += 1;
      else await deleteCognitoUser(deps.cognito, login.username, login.cognitoSub);
    }
    if (skipped > 0) deps.log?.warn("対応の行が無く、Cognito の利用者を消せないログインがある", { skipped });
    deps.log?.info("退会を進めた", { result: "deleted", logins: plan.logins.length });
    return { result: { ok: true, item: { user_id: principal.userId } }, writes: plan.writes, ...(plan.saas.length === 0 ? {} : { auditSaas: plan.saas }) };
  };
