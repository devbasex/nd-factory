import { isDeepStrictEqual } from "node:util";
import type { CurrentSettings, SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OperationName, OPERATIONS } from "@nd-factory/contracts/operations";
import { itemFailureOf } from "@nd-factory/contracts/reasons";
import {
  type MachineRow,
  type SessionContainerRow,
  SETTING_PLAN_TTL_SECONDS,
  type SettingChange,
  settingChange,
  type SettingPlanChange,
  settingPlanCodec,
  settingPlanKey,
  type SettingPlanRow,
} from "@nd-factory/contracts/rows/local";
import { userCodec, type UserRow } from "@nd-factory/contracts/rows/users";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { secretShapeIn } from "@nd-factory/core/redact";
import { readMachine, readOwnerMachines, teamEnabled } from "../machines/rows.ts";
import { type Operate, planningContextOf } from "../operate.ts";
import { createProjectsOfTeams, load, loadAll, loadProject, type Loaded } from "../projects/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { readTeam } from "../teams/teams.ts";
import { profileOf } from "../users/profile.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine, readInputs } from "./inputs.ts";
import { conversationOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";

// 会話の AI が書いた設定の案と、その確定（#1598。docs/nd-factory/detail/api.md の「設定の案」）。
// 設定ごとの書き込みは持たず、確定のときも案を受けるときも、フロントがふだん呼ぶ操作を本人の権限で呼ぶ（I14・I46）。案を受けるときは、書き込みを捨てて断る理由だけを見る。
// 案の中身（名前など）は、ログにも操作の記録にも出さない

type NewPlan = Omit<SettingPlanRow, "incarnation" | "schema_version">;
type Values = SettingPlanChange["before"];
type ApplyItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "setting_plans.apply" }>>;

/** 1 つの変更を確定するために呼ぶ操作と、そのときの今の値 */
type Call = { readonly operation: OperationName; readonly item: Readonly<Record<string, unknown>>; readonly before: Values; readonly names: SettingPlanChange["names"] };

const NO_NAMES: SettingPlanChange["names"] = { team: null, project: null, machine: null };
const failedWith = (code: Parameters<typeof itemFailureOf>[0]): HandlerOutput => ({ result: itemFailureOf(code), writes: [] });

/** 案を受けて書く操作の記録の行。operation を渡すと、確定なしで変えた操作の名前で残す */
type PlanAudit = (more: { readonly itemIndex: number; readonly targetIds: Readonly<Record<string, unknown>>; readonly operation?: OperationName }) => TransactItem;

// ---- 行 ----

const readPlans = (db: Db, userId: string): Promise<Loaded<SettingPlanRow>[]> => loadAll(db, settingPlanCodec, `USER#${userId}`, "SETTING_PLAN#", "local");

/** 期限の内の案。新しい順 */
export const openPlansOf = async (db: Db, userId: string, nowMs: number): Promise<SettingPlanRow[]> =>
  (await readPlans(db, userId)).map((read) => read.row).filter((row) => !isExpired(row.expire_at, nowMs)).sort((a, b) => (a.plan_id < b.plan_id ? 1 : -1));

const isTransfer = (row: Pick<SettingPlanRow, "changes">): boolean => row.changes.some(({ change }) => change.kind === "secret_transfer");
/** 何も確定していない案か。新しい案はこれを置き換える */
const isUntouched = (row: SettingPlanRow): boolean => !row.direct && row.changes.every(({ state }) => state === "open");

/** 確定を待つか、確定なしで変えた案の行を作る書き込み。同じセッションの、同じ種類の何も確定していない前の案は消す */
export async function planWrites(db: Db, plan: { readonly machine: Pick<MachineRow, "machine_id" | "user_id">; readonly sessionId: SettingPlanRow["session_id"]; readonly changes: SettingPlanChange[]; readonly direct: boolean }, clock: Clock): Promise<{ readonly planId: SettingPlanRow["plan_id"]; readonly writes: TransactItem[] }> {
  const now = clock.iso();
  const row: NewPlan = {
    version: 1,
    user_id: plan.machine.user_id,
    plan_id: newId("spl", clock),
    machine_id: plan.machine.machine_id,
    session_id: plan.sessionId,
    direct: plan.direct,
    changes: plan.changes,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(clock.epochMs() / 1000) + SETTING_PLAN_TTL_SECONDS,
  };
  const replaced = plan.direct ? [] : (await readPlans(db, row.user_id)).filter((read) => read.row.session_id === row.session_id && isTransfer(read.row) === isTransfer(row) && isUntouched(read.row));
  return {
    planId: row.plan_id,
    writes: [
      putIfAbsent({ table: "local", item: rowToCreate(settingPlanCodec, row), onConflict: "fail" }),
      ...replaced.map((read) => deleteIfVersion({ table: "local", key: settingPlanKey(read.row), expect: { version: read.stored.version, incarnation: read.stored.incarnation }, onConflict: "fail" })),
    ],
  };
}

const withState = (row: SettingPlanRow, index: number, state: SettingPlanChange["state"], change?: SettingChange): SettingPlanRow => ({
  ...row,
  changes: row.changes.map((entry, i) => (i === index ? { ...entry, state, change: change ?? entry.change } : entry)),
});

const markWrite = (read: Loaded<SettingPlanRow>, next: SettingPlanRow, clock: Clock): TransactItem =>
  replaceRead({ table: "local", codec: settingPlanCodec, read, next: { ...next, updated_at: clock.iso() }, onConflict: "state_mismatch" });

// ---- 変更から、フロントがふだん呼ぶ操作へ ----

/** 利用者の今の設定。対話の言語などの、選んでいない値は既定で補う */
async function readProfile(db: Db, userId: string): Promise<{ readonly row: UserRow; readonly values: CurrentSettings["account"] } | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) return null;
  const profile = profileOf(user.row);
  return { row: user.row, values: { ...profile, locale: profile.locale === "en" ? "en" : "ja" } };
}

const concurrencyOf = (machine: MachineRow) => ({ container: machine.container_concurrency ?? null, machine: machine.machine_concurrency ?? null });

/** 確定のときに呼ぶ操作と、今の値。対象が無ければ null（見えない対象は、操作の認可が同じ理由で断る） */
async function callOf(db: Db, clock: Clock, userId: Id<"usr">, change: SettingChange): Promise<Call | null> {
  switch (change.kind) {
    case "team_create":
      return { operation: "teams.create", item: { name: change.name, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: NO_NAMES };
    case "team_rename": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      return team === null ? null : { operation: "teams.update", item: { team_id: change.team_id, name: change.name, version: team.row.version }, before: { name: team.row.name }, names: { ...NO_NAMES, team: team.row.name } };
    }
    case "project_create": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      const { kind: _, ...fields } = change;
      return team === null ? null : { operation: "projects.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, team: team.row.name } };
    }
    case "project_rename": {
      const project = await loadProject(db, change.project_id);
      return project === null ? null : { operation: "projects.update", item: { project_id: change.project_id, name: change.name, version: project.row.version }, before: { name: project.row.name }, names: { ...NO_NAMES, project: project.row.name } };
    }
    case "account": {
      const profile = await readProfile(db, userId);
      if (profile === null) return null;
      const { kind: _, ...patch } = change;
      const { display_name, locale, time_zone } = profile.values;
      const before = Object.fromEntries(Object.entries(profile.values).filter(([key]) => key in patch));
      return { operation: "users.update", item: { display_name, locale, time_zone, ...patch, version: profile.row.version }, before, names: NO_NAMES };
    }
    case "machine_team": {
      const [machine, team] = [await readMachine(db, userId, change.machine_id as Id<"mch">), await readTeam(db, change.team_id as Id<"team">)];
      const { kind: _, ...item } = change;
      return machine === null || team === null ? null : { operation: "machine_teams.update", item, before: { use: teamEnabled(machine, change.team_id) ? "on" : "off" }, names: { ...NO_NAMES, team: team.row.name, machine: machine.name } };
    }
    case "machine_concurrency": {
      const machine = await readMachine(db, userId, change.machine_id as Id<"mch">);
      const { kind: _, ...item } = change;
      return machine === null ? null : { operation: "machine_concurrency.update", item, before: concurrencyOf(machine), names: { ...NO_NAMES, machine: machine.name } };
    }
    case "secret_transfer":
      return {
        operation: "secret_transfers.create",
        item: { machine_id: change.machine_id, scan_id: change.scan_id, entries: change.entries.map(({ note: _, ...target }) => target), idempotency_key: newIdempotencyKey(clock) },
        before: {},
        names: NO_NAMES,
      };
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
const SUBJECT_KEYS = ["kind", "team_id", "project_id", "machine_id", "scan_id"] as const;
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
    const ids = Object.fromEntries((["team_id", "project_id", "machine_id", "transfer_id"] as const).flatMap((key) => (made[key] === undefined ? [] : [[key, made[key]]])));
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

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** 本人が見られる今の設定と、このセッションの案の状態 */
async function currentSettingsOf(db: Db, container: SessionContainerRow, userId: Id<"usr">, nowMs: number): Promise<CurrentSettings> {
  const profile = await readProfile(db, userId);
  if (profile === null) throw new Error("利用者の行が無い");
  const seats = await createSeatsOf(db)(userId);
  const teams: CurrentSettings["teams"] = [];
  for (const seat of seats) {
    const team = await readTeam(db, seat.teamId);
    if (team !== null) teams.push({ team_id: seat.teamId, name: team.row.name, my_role: seat.role });
  }
  const projects: CurrentSettings["projects"] = [];
  for (const { projectId, teamId } of await createProjectsOfTeams(db)(seats.map((seat) => seat.teamId))) {
    const project = await loadProject(db, projectId);
    if (project !== null) projects.push({ project_id: projectId, team_id: teamId, name: project.row.name });
  }
  const machines = (await readOwnerMachines(db, userId)).filter((machine) => machine.state !== "deleted");
  return {
    account: profile.values,
    teams,
    projects,
    machines: machines.map((machine) => ({ machine_id: machine.machine_id, name: machine.name, enabled_team_ids: seats.map((seat) => seat.teamId).filter((id) => teamEnabled(machine, id)), ...concurrencyOf(machine) })),
    plans: (await openPlansOf(db, userId, nowMs))
      .filter((row) => row.session_id === container.session_id)
      .map((row) => ({ plan_id: row.plan_id, direct: row.direct, changes: row.changes.map(({ change, state }) => ({ kind: change.kind, state })) })),
  };
}

/** 本人がフロントから送った文への返事の間とみなす長さ。過ぎた文の後の変更は、確定を待つ案にする */
const REPLY_WINDOW_MS = 10 * 60_000;

/**
 * 本人がフロントから送った文の後の、返事の中か（I47）。最後に渡した入力が、出所の印も命令の印も無い会話の文で、AI がまだ答え終えていないときだけ真。
 * 仕組みが組んだ文・問いへの答え・PC の端末で打った文の後は偽
 */
async function isReplyToPerson(db: Db, container: SessionContainerRow, nowMs: number): Promise<boolean> {
  const conversation = conversationOf(container, await readSessions(db, container.machine_id as Id<"mch">), nowMs);
  if (conversation === null) return false;
  const last = (await readInputs(db, container.machine_id, nowMs)).findLast((input) => input.container_id === container.session_id && input.session_id === conversation.session_id && (input.state === "claimed" || input.state === "delivered"));
  if (last === undefined || last.question_id !== null || last.origin !== undefined || last.command !== undefined || last.interrupt !== undefined) return false;
  if (nowMs - Date.parse(last.created_at) > REPLY_WINDOW_MS) return false;
  const { state } = conversation;
  return state === undefined || state.kind === "working" || state.kind === "asking" || state.at < last.created_at;
}

/** 確定なしで変えてよい変更か。戻せて、秘密・見える人・費用・権限に関わらない、アカウントの表示の好みだけ（表示名は、ほかの人に見えるので含めない） */
const isLight = (change: SettingChange): boolean => change.kind === "account" && change.display_name === undefined;

const stringsIn = (value: unknown): string[] => (typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsIn) : []);

/**
 * ミッションのセッションの中のコマンドが出した設定の案を受ける。変更ごとに本人の権限で確かめ、1 つでも断られたら案の全体を受けない（I46）。
 * 確定なしで変えてよいものは、本人の文への返事の中でだけその場で変え、ほかは確定を待つ案として残す
 */
export async function settingPlansCreate(deps: LocalDeps, db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SettingPlanRequest, audit: PlanAudit): Promise<SettingPlanOutcome> {
  const refused = (reason: string, index: number | null = null): SettingPlanOutcome => ({ result: "refused", reason, index });
  const nowMs = clock.epochMs();
  const userId = machine.user_id as Id<"usr">;
  const container = await readContainer(db, machine.machine_id, request.session_id);
  if (container === null || container.state !== "running") return refused("not_found");
  if (container.consultation?.mission !== true) return refused("not_mission");
  if (request.changes.length === 0) return { result: "settings", settings: await currentSettingsOf(db, container, userId, nowMs) };

  const ctx = planningContextOf(db, clock, userId);
  const changes: SettingPlanChange[] = [];
  const outputs: HandlerOutput[] = [];
  for (const [index, change] of request.changes.entries()) {
    if (stringsIn(change).some((text) => secretShapeIn(text) !== null)) return refused("secret_like", index);
    const prepared = await prepare(operateOf(deps), ctx, userId, change);
    if (!prepared.ok) return refused(String(prepared.output.result["reason"]), index);
    changes.push({ change, before: prepared.call.before, names: prepared.call.names, state: "open" });
    outputs.push(prepared.output);
  }
  const [only] = changes;
  const direct = only !== undefined && changes.length === 1 && isLight(only.change) && (await isReplyToPerson(db, container, nowMs));
  const { planId, writes } = await planWrites(db, { machine, sessionId: request.session_id, changes: direct ? [{ ...only, state: "applied" }] : changes, direct }, clock);
  const targetIds = { session_id: request.session_id, plan_id: planId };
  const applied = direct ? [...(outputs[0]?.writes ?? []), audit({ itemIndex: 2, targetIds, operation: "users.update" })] : [];
  if (!(await writeAtomically(db, [...writes, ...applied, audit({ itemIndex: 1, targetIds })])).ok) throw new Error("設定の案の行の書き込みが外れた");
  return { result: direct ? "applied" : "planned", plan_id: planId };
}
