import { authReportsRequest, type AuthReport, type MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import { AUTH_LOGIN_TTL_SECONDS, authLoginCodec, authLoginKey, type AuthLoginRow, authStatesCodec, authStatesKey, type AuthStatesRow, machineKey, NDF_AUTHS_MAX, type NdfAuthKind, SEALED_AUTH_KINDS, type SealedCode, type UnusedAuth } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { load, loadAll } from "../projects/rows.ts";
import type { LocalDeps } from "./index.ts";
import { countActiveContainers } from "./containers.ts";
import { ownMachine } from "./inputs.ts";
import { ANY, isExpired } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// NDF の認証（#626。machines.md の「画面からの認証」）。持ち主の 6 つの操作と、エンドポイント machine が照合の後に呼ぶ 3 つの部品。
// 操作は行に指示を残すだけで、ログインと、認証を外すこと（removal の付いた行）はマシンの nd ランタイムが CLI で行う。認証コードはブラウザーで暗号化した暗号文だけを受け、
// マシンが受け取るか、閉じるか、10 分の期限を過ぎたら渡さない（行は TTL で消える）。暗号文は応答にもログにも出さない

// 指示を残してからこの間だけ、画面が読むたびにマシンを起こす（ミリ秒）。後はハートビートの応答が知らせる
const WAKE_WINDOW_MS = 10_000;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const accepted = (row: Pick<AuthLoginRow, "login_id" | "state">, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { login_id: row.login_id, state: row.state } }, writes });

const CLOSED: readonly AuthLoginRow["state"][] = ["succeeded", "failed"];
const isOpen = (row: AuthLoginRow, nowMs: number): boolean => !CLOSED.includes(row.state) && !isExpired(row.expire_at, nowMs);
// マシンが始めるか受け取るべき行。期限を過ぎた行は渡さない
const isDue = (row: AuthLoginRow, nowMs: number): boolean => (row.state === "requested" || row.state === "sent") && isOpen(row, nowMs);

// 取り消したが、マシンがまだ止め終えていないログイン
const isCancelled = (row: AuthLoginRow, nowMs: number): boolean => row.state === "failed" && row.problem === "cancelled" && row.stopped !== true && !isExpired(row.expire_at, nowMs);

const readLogins = async (db: Db, machineId: string): Promise<AuthLoginRow[]> => (await loadAll<AuthLoginRow>(db, authLoginCodec, `MACHINE#${machineId}`, "AUTH#", "local")).map((l) => l.row);
const readLogin = async (db: Db, machineId: string, loginId: string): Promise<AuthLoginRow | null> => (await load<AuthLoginRow>(db, authLoginCodec, authLoginKey({ machine_id: machineId, login_id: loginId }), "local"))?.row ?? null;
const readStates = async (db: Db, machineId: string): Promise<AuthStatesRow | null> => (await load<AuthStatesRow>(db, authStatesCodec, authStatesKey({ machine_id: machineId }), "local"))?.row ?? null;

type Patch = Partial<Pick<AuthLoginRow, "state" | "url" | "user_code" | "public_key" | "sealed" | "problem" | "stopped" | "phase" | "build_steps" | "phase_reported_at" | "image_started_at" | "expire_at">>;

// 読んだ版を条件に書き換える。並んだ 2 つの書き込みの片方だけが通る
const patched = (row: AuthLoginRow, patch: Patch, now: string, onConflict: TransactItem["onConflict"]): TransactItem => ({
  table: "local",
  op: "update",
  key: authLoginKey(row),
  update: [...Object.entries({ ...patch, updated_at: now }).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict,
});

// 持ち主本人のログインのマシン。委任（AI の道具）からは、読むことも含めて断つ。ほかの人には在ることも 404 で隠す
async function ownerMachine(ctx: HandlerContext, value: unknown): Promise<MachineRow | null> {
  return ctx.principal.kind === "human" ? await ownMachine(ctx, value) : null;
}

// 画面に出すログイン。暗号文は返さない。期限を過ぎた閉じていないログインは、失敗（expired）として見せる
function loginView(row: AuthLoginRow, nowMs: number) {
  const expired = !CLOSED.includes(row.state) && isExpired(row.expire_at, nowMs);
  return {
    login_id: row.login_id,
    kind: row.kind,
    name: row.name,
    removal: row.removal === true,
    state: expired ? "failed" : row.state,
    url: expired ? null : row.url,
    user_code: expired ? null : row.user_code,
    public_key: expired ? null : row.public_key,
    problem: expired ? "expired" : row.problem,
    phase: row.phase ?? null,
    build_steps: row.build_steps ?? null,
    image_started_at: row.image_started_at ?? null,
    phase_reported_at: row.phase_reported_at ?? null,
    created_at: row.created_at,
    expires_at: new Date(row.expire_at * 1000).toISOString(),
  };
}

function getHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const machine = await ownerMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
    if (machine === null) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const [logins, states, running] = await Promise.all([readLogins(ctx.db, machine.machine_id), readStates(ctx.db, machine.machine_id), countActiveContainers(ctx.db, machine.machine_id)]);
    // マシンが受け取って準備を知らせているログインは、起こさない（知らせるたびに updated_at が進む）
    const fresh = logins.some((row) => (isDue(row, nowMs) || isCancelled(row, nowMs)) && row.phase === undefined && nowMs - Date.parse(row.updated_at) < WAKE_WINDOW_MS);
    if (fresh) await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "auth", machineId: machine.machine_id });
    const item = {
      machine_id: machine.machine_id,
      statuses: states?.items ?? [],
      reported_at: states?.reported_at ?? null,
      unused: machine.unused_auths ?? [],
      running_sessions: running,
      logins: logins.sort((a, b) => (a.login_id < b.login_id ? 1 : -1)).map((row) => loginView(row, nowMs)),
    };
    return { result: { ok: true, item }, writes: [] };
  };
}

type CreateItem = { readonly machine_id: string; readonly kind: NdfAuthKind; readonly name?: string };

// 新しいログインか、認証を外す指示を始める。同じ相手の閉じていないものがあれば断る（期限切れ・取り消し・失敗の後は、始め直せる）
const startHandler = (removal: boolean): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const machine = await ownerMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  const named = SEALED_AUTH_KINDS.includes(item.kind);
  if (named && item.name === undefined) return refuse(400, "auth_name_required");
  const name = named ? (item.name ?? null) : null;
  const nowMs = ctx.clock.epochMs();
  if ((await readLogins(ctx.db, machine.machine_id)).some((row) => row.kind === item.kind && row.name === name && isOpen(row, nowMs))) return refuse(409, "login_in_progress");
  const now = ctx.clock.iso();
  const row: Omit<AuthLoginRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    login_id: newId("aul", ctx.clock),
    kind: item.kind,
    name,
    ...(removal ? { removal: true } : {}),
    state: "requested",
    url: null,
    user_code: null,
    public_key: null,
    sealed: null,
    problem: null,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(nowMs / 1000) + AUTH_LOGIN_TTL_SECONDS,
  };
  return accepted(row, [putIfAbsent({ table: "local", item: rowToCreate(authLoginCodec, row), onConflict: "fail" })]);
};

type UpdateItem = { readonly machine_id: string; readonly kind: UnusedAuth["kind"]; readonly name?: string; readonly unused: boolean };

// 「この PC では使わない」の印を付けるか外す（#896）。GitHub は操作の形が受けない。印はマシンの行に持ち、登録を解除したマシンと一緒に見えなくなる
const updateHandler: Handler = async (raw, ctx) => {
  const item = raw as UpdateItem;
  const machine = await ownerMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  const named = SEALED_AUTH_KINDS.includes(item.kind);
  if (named && item.name === undefined) return refuse(400, "auth_name_required");
  const auth: UnusedAuth = { kind: item.kind, name: named ? (item.name ?? null) : null };
  const others = (machine.unused_auths ?? []).filter((a) => a.kind !== auth.kind || a.name !== auth.name);
  // 上限を超えたら古い印から落とす。落ちた認証は、足りない認証としてまた画面に出る
  const unused = (item.unused ? [...others, auth] : others).slice(-NDF_AUTHS_MAX);
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, unused } },
    writes: [
      {
        table: "local",
        op: "update",
        key: machineKey(machine),
        update: [
          { kind: "set", path: "unused_auths", value: unused },
          { kind: "increment", path: "version", by: 1 },
        ],
        // ハートビートと並んだら組み直す
        condition: cond.and(cond.eq("version", machine.version), cond.ne("state", "deleted")),
        onConflict: "rebuild",
      },
    ],
  };
};

type TargetItem = { readonly machine_id: string; readonly login_id: string; readonly sealed?: SealedCode };

const targetHandler =
  (change: (row: AuthLoginRow, ctx: HandlerContext, item: TargetItem) => HandlerOutput): Handler =>
  async (raw, ctx) => {
    const item = raw as TargetItem;
    const machine = await ownerMachine(ctx, item.machine_id);
    const loginId = parseId("aul", item.login_id);
    const row = machine === null || loginId === null ? null : await readLogin(ctx.db, machine.machine_id, loginId);
    return row === null ? NOT_FOUND : change(row, ctx, item);
  };

const NOT_WAITING = refuse(409, "login_not_waiting");

// 暗号文を置く。マシンが公開鍵を出して待っている、期限の内のログインにだけ。平文は受けないので、ここでは中身を読まない
const code = (row: AuthLoginRow, ctx: HandlerContext, item: TargetItem): HandlerOutput => {
  if (item.sealed === undefined || !SEALED_AUTH_KINDS.includes(row.kind) || row.state !== "waiting" || row.public_key === null || !isOpen(row, ctx.clock.epochMs())) return NOT_WAITING;
  const out = accepted({ ...row, state: "sent" }, [patched(row, { state: "sent", sealed: item.sealed }, ctx.clock.iso(), "state_mismatch")]);
  return { ...out, conflicts: [{ result: NOT_WAITING.result }] };
};

const LOGIN_CLOSED = refuse(409, "login_closed");

// 閉じていないログインを取り消す。置いた暗号文も消す。マシンは取り消しを受け取り、動かしているログインの CLI を止める。認証を外す指示は取り消せない
const cancel = (row: AuthLoginRow, ctx: HandlerContext): HandlerOutput => {
  if (row.removal === true || !isOpen(row, ctx.clock.epochMs())) return LOGIN_CLOSED;
  const out = accepted({ ...row, state: "failed" }, [patched(row, { state: "failed", problem: "cancelled", sealed: null }, ctx.clock.iso(), "state_mismatch")]);
  return { ...out, conflicts: [{ result: LOGIN_CLOSED.result }] };
};

export const ndfAuthHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "ndf_auths.get": getHandler(deps),
  "ndf_auths.update": updateHandler,
  "ndf_auths.delete": startHandler(true),
  "ndf_auth_logins.create": startHandler(false),
  "ndf_auth_logins.code": targetHandler(code),
  "ndf_auth_logins.cancel": targetHandler(cancel),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// 始めるか、受け取るか、止めるべきログインか、認証を外す指示があるか。読めなければ無いものとする（次のハートビートで知らせる）
export async function hasAuthLogins(db: Db, machineId: Id<"mch">, nowMs: number): Promise<boolean> {
  try {
    return (await readLogins(db, machineId)).some((row) => isDue(row, nowMs) || isCancelled(row, nowMs));
  } catch {
    return false;
  }
}

// マシンへ渡すログインと、CLI を止めるログイン（cancelled）。暗号文は sent のときだけ載せる。
// 認証を外す指示と取り消しは、受けられる nd ランタイム（removals）にだけ渡す。前の版は、外す指示をログインと取り違える
export async function authLoginsList(db: Db, machineId: Id<"mch">, nowMs: number, removals: boolean): Promise<{ logins: MachineAuthLogin[]; cancelled?: AuthLoginRow["login_id"][] }> {
  const rows = await readLogins(db, machineId);
  const logins = rows.filter((row) => isDue(row, nowMs) && (removals || row.removal !== true)).map((row): MachineAuthLogin => ({
    login_id: row.login_id,
    kind: row.kind,
    name: row.name,
    state: row.state === "sent" ? "sent" : "requested",
    sealed: row.state === "sent" ? row.sealed : null,
    ...(row.removal === true ? { removal: true } : {}),
  }));
  return removals ? { logins, cancelled: rows.filter((row) => isCancelled(row, nowMs)).map((row) => row.login_id) } : { logins };
}

// 知らせた時刻から数えた、ログインの期限（秒）
const expireFrom = (nowMs: number): number => Math.floor(nowMs / 1000) + AUTH_LOGIN_TTL_SECONDS;

type ReportOf<K extends AuthReport["kind"]> = Extract<AuthReport, { kind: K }>;
type Applied = Patch | "same" | null;

// 準備の知らせ。期限をその時刻から数え直す。初回の準備の時間を、ログインの 10 分に含めない（#691）
function afterPreparing(row: AuthLoginRow, report: ReportOf<"preparing">, nowMs: number): Applied {
  if (row.removal === true) return null;
  // URL を出した後に遅れて届いた準備の知らせは、読み捨てる
  if (row.state !== "requested") return row.state === "failed" || row.state === "succeeded" ? null : "same";
  const now = new Date(nowMs).toISOString();
  const startedAt = row.image_started_at ?? (report.phase === "image" ? now : undefined);
  return { phase: report.phase, build_steps: report.steps, phase_reported_at: now, ...(startedAt === undefined ? {} : { image_started_at: startedAt }), expire_at: expireFrom(nowMs) };
}

// URL の知らせ。期限をその時刻から数え直す
function afterWaiting(row: AuthLoginRow, report: ReportOf<"waiting">, nowMs: number): Applied {
  if (row.removal === true) return null;
  if (row.state !== "requested") return row.state === "waiting" ? "same" : null;
  // 暗号文を戻す種類は公開鍵が要る
  if (SEALED_AUTH_KINDS.includes(row.kind) !== (report.public_key !== null)) return null;
  return { state: "waiting", url: report.url, user_code: report.user_code, public_key: report.public_key, expire_at: expireFrom(nowMs) };
}

function afterSucceeded(row: AuthLoginRow): Applied {
  if (row.state === "waiting" || row.state === "received" || (row.removal === true && row.state === "requested")) return { state: "succeeded", sealed: null };
  return row.state === "succeeded" ? "same" : null;
}

function afterFailed(row: AuthLoginRow, report: ReportOf<"failed">): Applied {
  // 取り消したログインの CLI を、マシンが止め終えた。次からは渡さない
  if (report.problem === "cancelled" && row.problem === "cancelled" && row.stopped !== true) return { stopped: true };
  return CLOSED.includes(row.state) ? (row.state === "failed" ? "same" : null) : { state: "failed", problem: report.problem, sealed: null };
}

// 知らせを行に当てる。今の状態と合わない知らせは null
function afterReport(row: AuthLoginRow, report: AuthReport, nowMs: number): Applied {
  switch (report.kind) {
    case "preparing":
      return afterPreparing(row, report, nowMs);
    case "waiting":
      return afterWaiting(row, report, nowMs);
    case "received":
      // 受け取ったら、すぐに暗号文を消す
      return row.state === "sent" ? { state: "received", sealed: null } : row.state === "received" ? "same" : null;
    case "succeeded":
      return afterSucceeded(row);
    case "failed":
      return afterFailed(row, report);
  }
}

// ほかの書き込みと並んで外れたら false
const write = async (db: Db, item: TransactItem): Promise<boolean> => (await writeAtomically(db, [item])).ok;

// 受けた知らせを 1 つずつ書く。期限を過ぎた・もう閉じたログインの知らせは closed で返す。並んだ書き込みに外れたら投げる（マシンが同じ要求を送り直す）。
// statuses があれば、マシンの認証の状態の行を丸ごと置き換える。本文の形が違えば null
export async function authReportsCreate(db: Db, machineId: Id<"mch">, body: unknown, nowMs: number): Promise<("recorded" | "closed")[] | null> {
  const parsed = authReportsRequest.safeParse(body);
  if (!parsed.success) return null;
  const { reports, statuses } = parsed.data;
  if (new Set(reports.map((r) => r.login_id)).size !== reports.length) return null;
  const now = new Date(nowMs).toISOString();
  const results: ("recorded" | "closed")[] = [];
  // 状態を先に書く。閉じたと見た画面は読み直しを止めるので、後に書くと前の状態のまま残る
  if (statuses !== undefined) {
    const item = rowToCreate(authStatesCodec, { version: 1, machine_id: machineId, items: statuses, reported_at: now });
    if (!(await write(db, { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }))) throw new Error("NDF の認証の状態の行の書き込みが外れた");
  }
  for (const report of reports) {
    const row = await readLogin(db, machineId, report.login_id);
    const after = row === null || isExpired(row.expire_at, nowMs) ? null : afterReport(row, report, nowMs);
    if (row === null || after === null) {
      results.push("closed");
      continue;
    }
    if (after !== "same" && !(await write(db, patched(row, after, now, "fail")))) throw new Error("NDF の認証のログインの行の書き込みが外れた");
    results.push("recorded");
  }
  return results;
}
