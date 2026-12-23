import { isDeepStrictEqual } from "node:util";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OperationName, OPERATIONS } from "@nd-factory/contracts/operations";
import { itemFailureOf } from "@nd-factory/contracts/reasons";
import { type SettingChange, settingChange, type SettingPlanChange, settingPlanCodec, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Clock } from "@nd-factory/core/clock";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { readMachine, teamEnabled } from "../machines/rows.ts";
import type { Operate } from "../operate.ts";
import { load, loadAll, loadProject, type Loaded } from "../projects/rows.ts";
import { readTeam } from "../teams/teams.ts";
import { profileOf } from "../users/profile.ts";
import type { LocalDeps } from "./index.ts";
import { isExpired } from "./rows.ts";
import { ownerMachine } from "./secret-scans.ts";

// 設定の案の読み出し・確定・元に戻す（#1598。docs/nd-factory/detail/api.md の「設定の案」）。
// 設定ごとの書き込みは持たず、フロントがふだん呼ぶ操作を本人の権限で呼ぶ（I14・I46）。案の中身（名前など）は、ログにも操作の記録にも出さない

type Values = SettingPlanChange["before"];
type ApplyItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "setting_plans.apply" }>>;

/** 1 つの変更を確定するために呼ぶ操作と、そのときの今の値 */
type Call = { readonly operation: OperationName; readonly item: Readonly<Record<string, unknown>>; readonly before: Values };

const failedWith = (code: Parameters<typeof itemFailureOf>[0]): HandlerOutput => ({ result: itemFailureOf(code), writes: [] });

// ---- 行 ----

/** 期限の内の案。新しい順 */
const openPlansOf = async (db: Db, userId: string, nowMs: number): Promise<SettingPlanRow[]> =>
  (await loadAll(db, settingPlanCodec, `USER#${userId}`, "SETTING_PLAN#", "local"))
    .map((read) => read.row)
    .filter((row) => !isExpired(row.expire_at, nowMs))
    .sort((a, b) => (a.plan_id < b.plan_id ? 1 : -1));

const withState = (row: SettingPlanRow, index: number, state: SettingPlanChange["state"], change?: SettingChange): SettingPlanRow => ({
  ...row,
  changes: row.changes.map((entry, i) => (i === index ? { ...entry, state, change: change ?? entry.change } : entry)),
});

const markWrite = (read: Loaded<SettingPlanRow>, next: SettingPlanRow, clock: Clock): TransactItem =>
  replaceRead({ table: "local", codec: settingPlanCodec, read, next: { ...next, updated_at: clock.iso() }, onConflict: "state_mismatch" });

// ---- 変更から、フロントがふだん呼ぶ操作へ ----

type ChangeOf<Kind extends SettingChange["kind"]> = Extract<SettingChange, { kind: Kind }>;

/** アカウントの変更。案に無い項目は今の値のまま渡す */
async function accountCall(db: Db, userId: Id<"usr">, { kind: _, ...patch }: ChangeOf<"account">): Promise<Call | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) return null;
  const profile = profileOf(user.row);
  const { display_name, locale, time_zone } = profile;
  const before = Object.fromEntries(Object.entries(profile).filter(([key]) => key in patch));
  return { operation: "users.update", item: { display_name, locale, time_zone, ...patch, version: user.row.version }, before };
}

/** 自分のマシンの設定の変更 */
async function machineCall(db: Db, userId: Id<"usr">, change: ChangeOf<"machine_team" | "machine_concurrency">): Promise<Call | null> {
  const machine = await readMachine(db, userId, change.machine_id as Id<"mch">);
  if (machine === null) return null;
  const { kind, ...item } = change;
  if (kind === "machine_concurrency") return { operation: "machine_concurrency.update", item, before: { container: machine.container_concurrency ?? null, machine: machine.machine_concurrency ?? null } };
  const team = await readTeam(db, change.team_id as Id<"team">);
  return team === null ? null : { operation: "machine_teams.update", item, before: { use: teamEnabled(machine, change.team_id) ? "on" : "off" } };
}

/** 確定のときに呼ぶ操作と、今の値。対象が無ければ null（見えない対象は、操作の認可が同じ理由で断る） */
async function callOf(db: Db, clock: Clock, userId: Id<"usr">, change: SettingChange): Promise<Call | null> {
  switch (change.kind) {
    case "team_create":
      return { operation: "teams.create", item: { name: change.name, idempotency_key: newIdempotencyKey(clock) }, before: {} };
    case "team_rename": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      return team === null ? null : { operation: "teams.update", item: { team_id: change.team_id, name: change.name, version: team.row.version }, before: { name: team.row.name } };
    }
    case "project_create": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      const { kind: _, ...fields } = change;
      return team === null ? null : { operation: "projects.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {} };
    }
    case "project_rename": {
      const project = await loadProject(db, change.project_id);
      return project === null ? null : { operation: "projects.update", item: { project_id: change.project_id, name: change.name, version: project.row.version }, before: { name: project.row.name } };
    }
    case "account":
      return await accountCall(db, userId, change);
    case "machine_team":
    case "machine_concurrency":
      return await machineCall(db, userId, change);
  }
}

type Prepared = { readonly ok: true; readonly call: Call; readonly output: HandlerOutput } | { readonly ok: false; readonly output: HandlerOutput };

/** 変更を、本人の権限で、書き込まずに走らせる。断られたら、その操作の理由のまま返す */
async function prepare(operate: Operate, ctx: HandlerContext, userId: Id<"usr">, change: SettingChange): Promise<Prepared> {
  if (change.kind === "account" && Object.keys(change).length === 1) return { ok: false, output: failedWith("item_invalid") };
  const call = await callOf(ctx.db, ctx.clock, userId, change);
  if (call === null) return { ok: false, output: failedWith("not_found") };
  const output = await operate(ctx, call.operation, call.item);
  return output.result.ok ? { ok: true, call, output } : { ok: false, output: { result: output.result, writes: [] } };
}

const operateOf = (deps: LocalDeps): Operate => {
  if (deps.operate === undefined) throw new Error("設定の案から操作を呼ぶ部品が無い");
  return deps.operate;
};

// ---- 持ち主の 3 つの操作 ----

function planView(row: SettingPlanRow) {
  return { plan_id: row.plan_id, machine_id: row.machine_id, session_id: row.session_id, direct: row.direct, changes: row.changes, created_at: row.created_at, expires_at: new Date(row.expire_at * 1000).toISOString() };
}

const listHandler: Handler = async (raw, ctx) => {
  const { machine_id, session_id } = raw as { readonly machine_id: string; readonly session_id: string };
  const machine = await ownerMachine(ctx, machine_id);
  if (machine === null) return failedWith("not_found");
  const plans = (await openPlansOf(ctx.db, machine.user_id, ctx.clock.epochMs())).filter((row) => row.machine_id === machine_id && row.session_id === session_id);
  return { result: { ok: true, items: plans.map(planView), next_cursor: null }, writes: [] };
};

/** 本人の、期限の内の案。ほかの人の案は、在ることも 404 で隠す */
async function ownPlan(ctx: HandlerContext, planId: string): Promise<{ readonly userId: Id<"usr">; readonly read: Loaded<SettingPlanRow> } | null> {
  if (ctx.principal.kind !== "human") return null;
  const { userId } = ctx.principal;
  const read = await load(ctx.db, settingPlanCodec, settingPlanKey({ user_id: userId, plan_id: planId }), "local");
  return read === null || isExpired(read.row.expire_at, ctx.clock.epochMs()) ? null : { userId, read };
}

// 確定する変更が、案の変更と同じ種類で同じ対象を指すか。違ってよいのは、人が直せる値だけ
const SUBJECT_KEYS = ["kind", "team_id", "project_id", "machine_id"] as const;
const subjectOf = (change: SettingChange) => {
  const values: Readonly<Record<string, unknown>> = change;
  return [...SUBJECT_KEYS.map((key) => values[key]), change.kind === "account" ? Object.keys(change).sort() : null];
};

/** 確定する。変えるのは、フロントがふだん呼ぶ操作の書き込みで、案の行の状態を同じトランザクションで書く */
const applyHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ApplyItem;
    const plan = await ownPlan(ctx, item.plan_id);
    if (plan === null) return failedWith("not_found");
    const { userId, read } = plan;
    const planned = read.row.changes[item.index];
    if (planned === undefined || planned.state !== "open" || read.row.direct || !isDeepStrictEqual(subjectOf(planned.change), subjectOf(item.change))) return failedWith("state_mismatch");
    const prepared = await prepare(operateOf(deps), ctx, userId, item.change);
    if (!prepared.ok) return prepared.output;
    const { call, output } = prepared;
    // 案を書いた後に、ほかで値が変わっていれば、読んだ案と違う変更になるので確定しない
    if (!isDeepStrictEqual(call.before, planned.before)) return failedWith("state_mismatch");
    const made = output.result["item"] as Readonly<Record<string, unknown>>;
    const ids = Object.fromEntries((["team_id", "project_id", "machine_id"] as const).flatMap((key) => (made[key] === undefined ? [] : [[key, made[key]]])));
    return { ...output, result: { ok: true, item: { plan_id: item.plan_id, index: item.index, ...ids } }, writes: [...output.writes, markWrite(read, withState(read.row, item.index, "applied", item.change), ctx.clock)] };
  };

/** 確定なしで変えたものを、変える前の値に戻す。変えた後にほかで値が変わっていれば戻さない */
const revertHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const plan = await ownPlan(ctx, (raw as { readonly plan_id: string }).plan_id);
    if (plan === null) return failedWith("not_found");
    const { userId, read } = plan;
    const applied = read.row.changes[0];
    if (!read.row.direct || applied?.state !== "applied" || applied.change.kind !== "account") return failedWith("state_mismatch");
    const { kind: _, ...values } = applied.change;
    const prepared = await prepare(operateOf(deps), ctx, userId, settingChange.parse({ kind: "account", ...applied.before }));
    if (!prepared.ok) return prepared.output;
    if (!isDeepStrictEqual(prepared.call.before, values)) return failedWith("state_mismatch");
    return { ...prepared.output, result: { ok: true, item: { plan_id: read.row.plan_id } }, writes: [...prepared.output.writes, markWrite(read, withState(read.row, 0, "reverted"), ctx.clock)] };
  };

export const settingPlanHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "setting_plans.list": listHandler,
  "setting_plans.apply": applyHandler(deps),
  "setting_plans.revert": revertHandler(deps),
});
