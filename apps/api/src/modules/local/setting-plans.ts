import { isDeepStrictEqual } from "node:util";
import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { CurrentSettings, SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OperationName, OPERATIONS } from "@nd-factory/contracts/operations";
import { itemFailureOf } from "@nd-factory/contracts/reasons";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type AppliedSecretEntry, type AppliedSettingChange, type ImportSettingChange, importSettingChange, type SecretEntryChange, SETTING_PLAN_TTL_SECONDS, type SettingChange, settingChange, type SettingPlanChange, settingPlanCodec, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import { userCodec, type UserRow } from "@nd-factory/contracts/rows/users";
import { toolLabelOf } from "@nd-factory/contracts/secret-tools";
import { importRefusal } from "@nd-factory/contracts/settings-backup";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { secretShapeIn } from "@nd-factory/core/redact";
import { readMachine, readOwnerMachines, teamEnabled } from "../machines/rows.ts";
import { destinationsOf, receivingOf } from "../notices/deliver.ts";
import { type Operate, planningContextOf } from "../operate.ts";
import { createProjectsOfTeams, distinctNamesOf, load, loadAll, loadProject, type Loaded, repositoriesOf, reservedReasonOf } from "../projects/rows.ts";
import { incomingTransferOf } from "../projects/transfers.ts";
import { secretRowsOf } from "../secrets/delivery.ts";
import { enteredSecret } from "../secrets/index.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { readTeam } from "../teams/teams.ts";
import { profileOf } from "../users/profile.ts";
import { readContainers } from "./consultations.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { readInputs } from "./inputs.ts";
import { readStates } from "./ndf-auths.ts";
import { readUserSettings } from "./ndf-setting-changes.ts";
import { askConversationWrites, conversationOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// 設定の案の受け取り・読み出し・確定・元に戻す（#1598。docs/nd-factory/detail/api.md の「設定の案」）。
// 設定の控えの取り込みの案（detail/settings-backup.md の「取り込みの案」）は、どのセッションにも結ばない同じ行で、同じ確定を通す。
// 設定ごとの書き込みは持たず、フロントがふだん呼ぶ操作を本人の権限で呼ぶ（I14・I46）。案を受けるときは、確定なしで変えるもののほかは、その書き込みを捨てて断る理由だけを見る。案の中身（名前など）は、ログにも操作の記録にも出さない

type Values = SettingPlanChange["before"];
type ApplyItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "setting_plans.apply" }>>;

/** 1 つの変更を確定するために呼ぶ操作と、そのときの今の値と、対象の呼び名 */
type Call = { readonly operation: OperationName; readonly item: Readonly<Record<string, unknown>>; readonly before: Values; readonly names: SettingPlanChange["names"] };

export const NO_NAMES: SettingPlanChange["names"] = { team: null, project: null, machine: null };

/** 案を受けて書く操作の記録の行。operation を渡すと、確定なしで変えた操作の名前で残す */
export type PlanAudit = (more: { readonly itemIndex: number; readonly targetIds: Readonly<Record<string, unknown>>; readonly operation?: OperationName }) => TransactItem;

export const failedWith = (code: Parameters<typeof itemFailureOf>[0]): HandlerOutput => ({ result: itemFailureOf(code), writes: [] });

// ---- 行 ----

const readPlans = (db: Db, userId: string): Promise<Loaded<SettingPlanRow>[]> => loadAll(db, settingPlanCodec, `USER#${userId}`, "SETTING_PLAN#", "local");

/** 期限の内の案。新しい順 */
export const openPlansOf = async (db: Db, userId: string, nowMs: number): Promise<SettingPlanRow[]> =>
  (await readPlans(db, userId))
    .map((read) => read.row)
    .filter((row) => !isExpired(row.expire_at, nowMs))
    .sort((a, b) => (a.plan_id < b.plan_id ? 1 : -1));

const withState = (row: SettingPlanRow, index: number, state: SettingPlanChange["state"], change?: SettingChange): SettingPlanRow => ({
  ...row,
  changes: row.changes.map((entry, i) => (i === index ? { ...entry, state, change: change ?? entry.change } : entry)),
});

/** 確定した変更の、案の行に残す形。シークレットの用途は転送の確定の行だけに書き、入力のカードで登録したシークレットの ID は操作の記録だけに残す */
function storedChange(change: AppliedSettingChange): SettingChange {
  if (change.kind === "secret_transfer") return { ...change, entries: change.entries.map(({ description: _, ...entry }) => entry) };
  if (change.kind !== "secret_entry") return change;
  const { secret_id: _, ...entry } = change;
  return entry;
}

/** 作るものを番号で指していた変更 1 件を、作ったもの（made は確定した操作の結果）を直に指すように替える。指していなければそのまま返す */
function pointingToMade(entry: SettingPlanChange, index: number, applied: SettingChange, made: Readonly<Record<string, unknown>>): SettingPlanChange {
  const { change, names } = entry;
  if (applied.kind === "team_create" && change.kind === "project_create" && change.team_change === index) {
    const { team_change: _, ...rest } = change;
    return { ...entry, change: { ...rest, team_id: made["team_id"] as Id<"team"> }, names: { ...names, team: applied.name } };
  }
  if (applied.kind === "project_create" && change.kind === "session_create" && change.project_change === index) {
    const { project_change: _, ...rest } = change;
    return { ...entry, change: { ...rest, project_id: made["project_id"] as Id<"prj"> }, names: { ...names, project: applied.name } };
  }
  return entry;
}

/**
 * 確定した変更（applied）が、同じ案の確定を待つ変更の「変える前の値」を変えたら、それに揃える。揃えないと、本人が同じ案で確定した変更を、ほかでの変更と取り違えて断る。
 * 揃えるのは、アカウントの値と、チームとプロジェクトの名前。ほかの値は、案の後に変わったものとして断る
 */
function followingApplied(entry: SettingPlanChange, applied: SettingChange): SettingPlanChange {
  const { change, before, names, state } = entry;
  if (state !== "open") return entry;
  if (applied.kind === "account" && (change.kind === "account" || change.kind === "account_delete")) {
    return { ...entry, before: { ...before, ...Object.fromEntries(Object.entries(applied).filter(([key]) => key in before)) } };
  }
  if (applied.kind === "team_rename" && (change.kind === "team_rename" || change.kind === "team_delete") && change.team_id === applied.team_id) {
    return { ...entry, before: { name: applied.name }, names: { ...names, team: applied.name } };
  }
  if (applied.kind === "project_rename" && (change.kind === "project_rename" || change.kind === "project_archive" || change.kind === "project_transfer") && change.project_id === applied.project_id) {
    return { ...entry, before: { name: applied.name }, names: { ...names, project: applied.name } };
  }
  return entry;
}

/** 同じ案で作るものを番号で指していて、まだ確定できない変更か。何も指していないものも含む */
const isWaitingForMade = (change: SettingChange): boolean => (change.kind === "project_create" && change.team_id === undefined) || (change.kind === "session_create" && change.project_id === undefined);

const markWrite = (read: Loaded<SettingPlanRow>, next: SettingPlanRow, clock: Clock): TransactItem =>
  replaceRead({ table: "local", codec: settingPlanCodec, read, next: { ...next, updated_at: clock.iso() }, onConflict: "state_mismatch" });

const isTransfer = ({ changes }: Pick<SettingPlanRow, "changes">): boolean => changes.some(({ change }) => change.kind === "secret_transfer");

type SessionPlan = Pick<SettingPlanRow, "user_id" | "direct" | "changes"> & { readonly machine_id: string; readonly session_id: string };
/** どのセッションにも結ばない、設定の控えの取り込みの案。どれも確定を待つ */
type ImportPlan = { readonly user_id: SettingPlanRow["user_id"]; readonly direct: false; readonly machine_id?: never; readonly session_id?: never; readonly changes: (Omit<SettingPlanChange, "change"> & { readonly change: ImportSettingChange })[] };

/**
 * 案の行を作る書き込み。確定を待つ案は、同じセッションの、何も確定していない前の案を置き換える。取り込みの案は、前の取り込みの案だけを置き換える。
 * PC から転送の案とほかの設定の案は、互いに置き換えない
 */
export async function planWrites(db: Db, clock: Clock, plan: SessionPlan | ImportPlan): Promise<{ readonly planId: SettingPlanRow["plan_id"]; readonly writes: TransactItem[] }> {
  const planId = newId("spl", clock);
  const now = clock.iso();
  const row = { ...plan, version: 1, plan_id: planId, created_at: now, updated_at: now, expire_at: Math.floor(clock.epochMs() / 1000) + SETTING_PLAN_TTL_SECONDS };
  const isReplaced = (old: SettingPlanRow): boolean => !plan.direct && !old.direct && old.session_id === plan.session_id && isTransfer(old) === isTransfer(plan) && old.changes.every(({ state }) => state === "open");
  const replaced = (await readPlans(db, plan.user_id)).filter((read) => isReplaced(read.row));
  return {
    planId,
    writes: [
      putIfAbsent({ table: "local", item: rowToCreate(settingPlanCodec, row), onConflict: "fail" }),
      ...replaced.map((read) => deleteIfVersion({ table: "local", key: settingPlanKey(read.row), expect: { version: read.stored.version, incarnation: read.stored.incarnation }, onConflict: "state_mismatch" })),
    ],
  };
}

// ---- 変更から、フロントがふだん呼ぶ操作へ ----

/** フロントの操作を呼んで確定する変更。入力のカードは、値を送る操作をフロントが先に済ませるので含めない */
type CalledChange = Exclude<AppliedSettingChange, AppliedSecretEntry>;
type ChangeOf<Kind extends SettingChange["kind"]> = Extract<AppliedSettingChange, { kind: Kind }>;

/** 利用者の今の設定。選んでいない値は既定で補う */
async function readProfile(db: Db, userId: string): Promise<{ readonly row: UserRow; readonly values: CurrentSettings["account"] } | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) return null;
  const profile = profileOf(user.row);
  return { row: user.row, values: { ...profile, locale: profile.locale === "en" ? "en" : "ja" } };
}

const concurrencyOf = (machine: MachineRow) => ({ container: machine.container_concurrency ?? null, machine: machine.machine_concurrency ?? null });

/** アカウントの変更。案に無い項目は今の値のまま渡す */
async function accountCall(db: Db, userId: Id<"usr">, { kind: _, ...patch }: ChangeOf<"account">): Promise<Call | null> {
  const profile = await readProfile(db, userId);
  if (profile === null) return null;
  const { display_name, locale, time_zone } = profile.values;
  const before = Object.fromEntries(Object.entries(profile.values).filter(([key]) => key in patch));
  return { operation: "users.update", item: { display_name, locale, time_zone, ...patch, version: profile.row.version }, before, names: NO_NAMES };
}

/** 自分のマシンの設定の変更 */
async function machineCall(db: Db, userId: Id<"usr">, change: ChangeOf<"machine_team" | "machine_concurrency">): Promise<Call | null> {
  const machine = await readMachine(db, userId, change.machine_id as Id<"mch">);
  if (machine === null) return null;
  const { kind, ...item } = change;
  if (kind === "machine_concurrency") return { operation: "machine_concurrency.update", item, before: concurrencyOf(machine), names: { ...NO_NAMES, machine: machine.name } };
  const team = await readTeam(db, change.team_id as Id<"team">);
  return team === null ? null : { operation: "machine_teams.update", item, before: { use: teamEnabled(machine, change.team_id) ? "on" : "off" }, names: { ...NO_NAMES, team: team.row.name, machine: machine.name } };
}

/** ユーザーのスコープの ndf設定。操作は、フロントで見ている PC を求めるので、本人の PC の 1 台を渡す。書く先は PC によらず、すべての PC へ渡る */
async function ndfUserCall(db: Db, clock: Clock, userId: Id<"usr">, { key, value }: ChangeOf<"ndf_user_setting">): Promise<Call | null> {
  const [settings, machines] = await Promise.all([readUserSettings(db, userId), readOwnerMachines(db, userId)]);
  const machine = machines.find(({ state }) => state !== "deleted");
  const current = settings?.values.find((setting) => setting.key === key)?.value ?? null;
  return machine === undefined ? null : { operation: "ndf_setting_changes.create", item: { machine_id: machine.machine_id, scope: "user", key, value, expected: current, idempotency_key: newIdempotencyKey(clock) }, before: { value: current }, names: NO_NAMES };
}

/** 登録済みの通知先の受け取り方 */
async function notificationCall(db: Db, userId: Id<"usr">, { kind: _, ...item }: ChangeOf<"notification_target">): Promise<Call | null> {
  const found = (await destinationsOf(db, userId)).find(({ row }) => row.destination_id === item.destination_id);
  return found === undefined ? null : { operation: "notification_targets.update", item, before: receivingOf(found.row), names: NO_NAMES };
}

/** 今あるプロジェクトに足すリポジトリと、共有文書の置き場 */
async function projectRepositoryCall(db: Db, clock: Clock, { kind, ...item }: ChangeOf<"repository_add" | "shared_document_place">): Promise<Call | null> {
  const project = await loadProject(db, item.project_id);
  if (project === null) return null;
  const names = { ...NO_NAMES, project: project.row.name };
  return kind === "repository_add"
    ? { operation: "repositories.add", item: { ...item, idempotency_key: newIdempotencyKey(clock) }, before: {}, names }
    : { operation: "shared_document_places.update", item: { ...item, version: project.row.version }, before: { github_repo: project.row.shared_documents?.github_repo ?? null }, names };
}

/** プロジェクトの移しと、永久のアーカイブ */
async function projectCall(db: Db, clock: Clock, change: ChangeOf<"project_transfer" | "project_archive">): Promise<Call | null> {
  const project = await loadProject(db, change.project_id);
  if (project === null) return null;
  const { project_id } = change;
  const { name, version } = project.row;
  const at = { before: { name }, names: { ...NO_NAMES, project: name } };
  if (change.kind === "project_archive") return { operation: "projects.archive", item: { project_id, version }, ...at };
  const team = await readTeam(db, change.to_team_id as Id<"team">);
  return team === null ? null : { operation: "project_transfers.create", item: { project_id, to_team_id: change.to_team_id, version, idempotency_key: newIdempotencyKey(clock) }, before: at.before, names: { ...at.names, team: team.row.name } };
}

/** 届いた移しの受け入れ */
async function transferAcceptCall(db: Db, { kind: _, ...item }: ChangeOf<"project_transfer_accept">): Promise<Call | null> {
  const teamId = item.team_id as Id<"team">;
  const [project, team] = await Promise.all([incomingTransferOf(db, teamId, item.transfer_id), readTeam(db, teamId)]);
  if (project === null || team === null) return null;
  const { name, version } = project.row;
  return { operation: "project_transfers.accept", item: { ...item, version }, before: { name }, names: { ...NO_NAMES, project: name, team: team.row.name } };
}

/** ndf-home のリポジトリの変更と登録の解除。今のリポジトリを読み、案の後に変わっていれば確定しないようにする */
async function workRepositoryCall(db: Db, change: ChangeOf<"work_repository_update" | "work_repository_delete">): Promise<Call | null> {
  const { project_id } = change;
  const [project, repositories] = await Promise.all([loadProject(db, project_id), repositoriesOf(db, project_id)]);
  const current = repositories.find(({ row }) => row.primary)?.row;
  if (project === null || current === undefined) return null;
  const item = { project_id, repo_id: current.repo_id };
  const at = { before: { github_repo: current.github_repo }, names: { ...NO_NAMES, project: project.row.name } };
  return change.kind === "work_repository_delete" ? { operation: "work_repositories.delete", item, ...at } : { operation: "work_repositories.update", item: { ...item, github_repo: change.github_repo }, ...at };
}

/** チームへの招待と、ndf-home のリポジトリの登録 */
async function teamCall(db: Db, clock: Clock, { kind, ...item }: ChangeOf<"invitation_create" | "work_repository_create">): Promise<Call | null> {
  const team = await readTeam(db, item.team_id as Id<"team">);
  return team === null ? null : { operation: kind === "invitation_create" ? "invitations.create" : "work_repositories.create", item: { ...item, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, team: team.row.name } };
}

/** 消すと戻せない操作（docs/nd-factory/mission-freedom.md の K7）。対象の呼び名を、案の後に変わっていれば確定しない */
async function deleteCall(db: Db, clock: Clock, userId: Id<"usr">, change: ChangeOf<"account_delete" | "team_delete" | "machine_delete" | "session_delete">): Promise<Call | null> {
  switch (change.kind) {
    case "account_delete": {
      const profile = await readProfile(db, userId);
      return profile === null ? null : { operation: "users.delete", item: { version: profile.row.version, idempotency_key: newIdempotencyKey(clock) }, before: { display_name: profile.values.display_name }, names: NO_NAMES };
    }
    case "team_delete": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      return team === null ? null : { operation: "teams.delete", item: { team_id: change.team_id, version: team.row.version }, before: { name: team.row.name }, names: { ...NO_NAMES, team: team.row.name } };
    }
    case "machine_delete": {
      const machine = await readMachine(db, userId, change.machine_id as Id<"mch">);
      const { kind: _, ...item } = change;
      return machine === null ? null : { operation: "machines.delete", item: { ...item, idempotency_key: newIdempotencyKey(clock) }, before: { name: machine.name }, names: { ...NO_NAMES, machine: machine.name } };
    }
    case "session_delete": {
      const { machine_id, session_id } = change;
      const machine = await readMachine(db, userId, machine_id as Id<"mch">);
      const session = machine === null ? null : await readContainer(db, machine_id, session_id);
      if (machine === null || session === null) return null;
      const { unsaved } = session;
      // 本人がカードで読んだ数を、確かめたものとして渡す。違っていれば、PC が消さずに残す
      return { operation: "session_containers.delete", item: { machine_id, session_id, ...(unsaved === null ? {} : { confirmed: unsaved }) }, before: { unsaved }, names: { ...NO_NAMES, machine: machine.name, session: session.name ?? null } };
    }
  }
}

/** プロジェクトのセッションの開始。番号で指すプロジェクトは、まだ無い */
async function sessionCall(db: Db, clock: Clock, userId: Id<"usr">, { kind: _, ...fields }: ChangeOf<"session_create">): Promise<Call | null> {
  if (fields.project_id === undefined) return null;
  const [project, machine] = await Promise.all([loadProject(db, fields.project_id), readMachine(db, userId, fields.machine_id as Id<"mch">)]);
  return project === null || machine === null ? null : { operation: "session_containers.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, project: project.row.name, machine: machine.name } };
}

/** 確定のときに呼ぶ操作と、今の値。対象が無ければ null（見えない対象は、操作の認可が同じ理由で断る） */
async function callOf(db: Db, clock: Clock, userId: Id<"usr">, change: CalledChange): Promise<Call | null> {
  switch (change.kind) {
    case "team_create":
      return { operation: "teams.create", item: { name: change.name, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: NO_NAMES };
    case "solo_team_create":
      return { operation: "teams.create", item: { name: change.name, solo: true, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: NO_NAMES };
    case "ndf_user_setting":
      return await ndfUserCall(db, clock, userId, change);
    case "notification_target":
      return await notificationCall(db, userId, change);
    case "repository_add":
    case "shared_document_place":
      return await projectRepositoryCall(db, clock, change);
    case "team_rename": {
      const team = await readTeam(db, change.team_id as Id<"team">);
      return team === null ? null : { operation: "teams.update", item: { team_id: change.team_id, name: change.name, version: team.row.version }, before: { name: team.row.name }, names: { ...NO_NAMES, team: team.row.name } };
    }
    case "project_create": {
      // 番号で指すチームは、まだ無い
      if (change.team_id === undefined) return null;
      const team = await readTeam(db, change.team_id as Id<"team">);
      const { kind: _, ...fields } = change;
      return team === null ? null : { operation: "projects.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, team: team.row.name } };
    }
    case "project_rename": {
      const project = await loadProject(db, change.project_id);
      return project === null ? null : { operation: "projects.update", item: { project_id: change.project_id, name: change.name, version: project.row.version }, before: { name: project.row.name }, names: { ...NO_NAMES, project: project.row.name } };
    }
    case "account":
      return await accountCall(db, userId, change);
    case "machine_team":
    case "machine_concurrency":
      return await machineCall(db, userId, change);
    case "session_create":
      return await sessionCall(db, clock, userId, change);
    case "project_transfer":
    case "project_archive":
      return await projectCall(db, clock, change);
    case "project_transfer_accept":
      return await transferAcceptCall(db, change);
    case "invitation_create":
    case "work_repository_create":
      return await teamCall(db, clock, change);
    case "work_repository_update":
    case "work_repository_delete":
      return await workRepositoryCall(db, change);
    case "account_delete":
    case "team_delete":
    case "machine_delete":
    case "session_delete":
      return await deleteCall(db, clock, userId, change);
    case "secret_transfer": {
      const { kind: _, entries, ...target } = change;
      return { operation: "secret_transfers.create", item: { ...target, entries: entries.map(({ note: _note, ...entry }) => entry), idempotency_key: newIdempotencyKey(clock) }, before: {}, names: NO_NAMES };
    }
  }
}

type Prepared = { readonly ok: true; readonly call: Call; readonly output: HandlerOutput } | { readonly ok: false; readonly output: HandlerOutput };

/**
 * 変更を、本人の権限で、書き込まずに走らせる。断られたら、その操作の理由のまま返す。
 * expected は、本人が読んだ「変える前の値」。今の値と違えば確定しない。退会と PC の登録の解除は、操作の中で外へ働きかける。
 * そのため、違うときは、外へ働きかけない文脈（案を受けるときと同じ）で呼び、断る理由だけを見る。見えない対象は、値が変わったことも知らせず 404 にする（I2）
 */
export async function prepare(operate: Operate, ctx: HandlerContext, userId: Id<"usr">, change: CalledChange, expected?: Values): Promise<Prepared> {
  const isEmpty = (change.kind === "account" && Object.keys(change).length === 1) || isWaitingForMade(change);
  if (isEmpty) return { ok: false, output: failedWith("item_invalid") };
  const call = await callOf(ctx.db, ctx.clock, userId, change);
  if (call === null) return { ok: false, output: failedWith("not_found") };
  const isChanged = expected !== undefined && !isDeepStrictEqual(call.before, expected);
  const output = await operate(isChanged ? planningContextOf(ctx.db, ctx.clock, userId) : ctx, call.operation, call.item);
  if (isChanged && output.result.ok) return { ok: false, output: failedWith("state_mismatch") };
  return output.result.ok ? { ok: true, call, output } : { ok: false, output: { result: output.result, writes: [] } };
}

export const operateOf = (deps: LocalDeps): Operate => {
  if (deps.operate === undefined) throw new Error("設定の案から操作を呼ぶ部品が無い");
  return deps.operate;
};

// ---- 持ち主の 3 つの操作 ----

function planView(row: SettingPlanRow) {
  const session = row.session_id === undefined ? {} : { machine_id: row.machine_id, session_id: row.session_id };
  return { plan_id: row.plan_id, ...session, direct: row.direct, changes: row.changes, created_at: row.created_at, expires_at: new Date(row.expire_at * 1000).toISOString() };
}

const listHandler: Handler = async (raw, ctx) => {
  const { machine_id, session_id } = raw as { readonly machine_id?: Id<"mch">; readonly session_id?: string };
  const { principal } = ctx;
  // ミッションの証明は、本人と同じに読める。確定は、操作の表の印（missionClosed）が断る
  if (principal.kind !== "human" && principal.kind !== "mission") return failedWith("not_found");
  const { userId } = principal;
  // セッションを指さなければ、どのセッションにも結ばない案
  const machine = machine_id === undefined ? undefined : await readMachine(ctx.db, userId, machine_id);
  if (machine === null || machine?.state === "deleted") return failedWith("not_found");
  const plans = (await openPlansOf(ctx.db, userId, ctx.clock.epochMs())).filter((row) => row.machine_id === machine_id && row.session_id === session_id);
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
const SUBJECT_KEYS = ["kind", "team_id", "team_change", "project_id", "project_change", "machine_id", "repository", "branch", "scan_id", "to_team_id", "transfer_id", "github_repo", "email", "role", "removal_kind", "session_id", "tool", "secret_kind"] as const;
const subjectOf = (change: SettingChange) => {
  const values: Readonly<Record<string, unknown>> = change;
  return [...SUBJECT_KEYS.map((key) => values[key]), change.kind === "account" ? Object.keys(change).sort() : null];
};

/**
 * 取り込みの案の変更を確定しない理由。確定してよければ null。値はサーバーが控えから作ったものなので、人が選べるのは作るプロジェクトのチームだけで（P2）、
 * ほかが案と違えば断る。案の行に、書けない種類か控えに入れない値（PC に固有の値・秘密の形の文字など）が混ざっていても、ここで止める
 */
function importRefused(planned: SettingChange, given: SettingChange): HandlerOutput | null {
  const change = importSettingChange.safeParse(planned);
  if (!change.success || importRefusal(change.data) !== null) return failedWith("item_invalid");
  const wanted = planned.kind === "project_create" && given.kind === "project_create" ? { ...planned, team_id: given.team_id } : planned;
  return isDeepStrictEqual(wanted, given) ? null : failedWith("state_mismatch");
}

/** 会話への文でのシークレットの呼び方。名前と種類だけで、値も用途も書かない */
export const secretPhrase = ({ name, tool, kind }: Pick<SecretRow, "name" | "tool" | "kind">): string => {
  const label = toolLabelOf({ name, tool });
  return `シークレット「${name}」（${label === null ? "" : `${label}。`}${kind === "env" ? "環境変数" : "ファイル"}）`;
};

/** 会話の AI へ送る、登録された知らせ */
const entryNoticeText = ({ name, tool, secret_kind }: SecretEntryChange): string =>
  `${secretPhrase({ name, tool, kind: secret_kind })}が、入力のカードで登録されました。値はここに書きません。接続できるかは、まだ確かめていません。`;

/**
 * 入力のカードを確定する。値はフロントが secrets.create か secrets.update へ先に送っていて、ここでは受けない。本人の権限で、確定する変更と同じ置き場と名前の行に
 * 値があることを見てから、案の行に残し、同じトランザクションで会話へ知らせる。登録していないものを、登録されたと知らせない
 */
async function applySecretEntry(deps: LocalDeps, ctx: HandlerContext, read: Loaded<SettingPlanRow>, index: number, change: AppliedSecretEntry): Promise<HandlerOutput> {
  const { machine_id, session_id, plan_id, user_id } = read.row;
  const found = await enteredSecret(ctx, change.place, change.secret_id);
  if (!found.ok) return found.refused;
  if (found.row.name !== change.name || !found.row.has_value) return failedWith("state_mismatch");
  const container = machine_id === undefined || session_id === undefined ? null : await readContainer(ctx.db, machine_id, session_id);
  const machineId = machine_id as Id<"mch">;
  // 会話が無ければ知らせない。登録されたことは、案の状態（nd-settings show）で分かる
  const conversation = container === null ? null : conversationOf(container, await readSessions(ctx.db, machineId), ctx.clock.epochMs());
  const told = conversation === null ? [] : askConversationWrites({ machineId, conversation, text: entryNoticeText(change), origin: "secret_entry", clock: ctx.clock });
  return {
    result: { ok: true, item: { plan_id, index, secret_id: change.secret_id } },
    writes: [...told, markWrite(read, withState(read.row, index, "applied", storedChange(change)), ctx.clock)],
    afterCommit: async () => void (await wakeMachines(deps, ctx.db, user_id as Id<"usr">, { type: "input", machineId })),
  };
}

/** 確定する。変えるのは、フロントがふだん呼ぶ操作の書き込みで、案の行の状態を同じトランザクションで書く */
const applyHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ApplyItem;
    const plan = await ownPlan(ctx, item.plan_id);
    if (plan === null) return failedWith("not_found");
    const { userId, read } = plan;
    const planned = read.row.changes[item.index];
    if (planned === undefined || planned.state !== "open" || read.row.direct) return failedWith("state_mismatch");
    if (read.row.session_id === undefined) {
      const refused = importRefused(planned.change, item.change);
      if (refused !== null) return refused;
    } else if (!isDeepStrictEqual(subjectOf(planned.change), subjectOf(item.change))) return failedWith("state_mismatch");
    // 同じ案で作るチームかプロジェクトを、まだ確定していない
    if (isWaitingForMade(item.change)) return failedWith("state_mismatch");
    const { change } = item;
    if (change.kind === "secret_entry") return await applySecretEntry(deps, ctx, read, item.index, change);
    // 案を書いた後に、ほかで値が変わっていれば、読んだ案と違う変更になるので確定しない
    const prepared = await prepare(operateOf(deps), ctx, userId, change, planned.before);
    if (!prepared.ok) return prepared.output;
    const { call, output } = prepared;
    const made = output.result["item"] as Readonly<Record<string, unknown>>;
    // 前のリポジトリは、呼んだ操作の要素だけが持つ
    const targets: Readonly<Record<string, unknown>> = { repo_id: call.item["repo_id"], ...made };
    const ids = Object.fromEntries((["team_id", "project_id", "machine_id", "session_id", "transfer_id", "destination_id", "invitation_id", "repo_id", "new_repo_id"] as const).flatMap((key) => (targets[key] === undefined ? [] : [[key, targets[key]]])));
    const applied = withState(read.row, item.index, "applied", storedChange(item.change));
    const next = { ...applied, changes: applied.changes.map((entry) => followingApplied(pointingToMade(entry, item.index, item.change, made), item.change)) };
    return { ...output, result: { ok: true, item: { plan_id: item.plan_id, index: item.index, ...ids } }, writes: [...output.writes, markWrite(read, next, ctx.clock)] };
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
    const prepared = await prepare(operateOf(deps), ctx, userId, settingChange.parse({ kind: "account", ...applied.before }) as ChangeOf<"account">, values);
    if (!prepared.ok) return prepared.output;
    return { ...prepared.output, result: { ok: true, item: { plan_id: read.row.plan_id } }, writes: [...prepared.output.writes, markWrite(read, withState(read.row, 0, "reverted"), ctx.clock)] };
  };

export const settingPlanHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "setting_plans.list": listHandler,
  "setting_plans.apply": applyHandler(deps),
  "setting_plans.revert": revertHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type HeldSecret = NonNullable<CurrentSettings["secrets"]>[number];

/** 本人が見られる置き場のシークレットの、名前・種類・渡し方・値の有無。値の行は読まない */
async function heldSecretsOf(db: Db, userId: Id<"usr">, teamIds: readonly string[], projects: CurrentSettings["projects"]): Promise<HeldSecret[]> {
  const held = ({ name, kind, delivery, has_value }: SecretRow) => ({ name, kind, delivery, has_value });
  const groups = await Promise.all([
    secretRowsOf(db, userId).then((rows) => rows.map((row): HeldSecret => ({ holder: "user", ...held(row) }))),
    ...teamIds.map(async (team_id) => (await secretRowsOf(db, team_id)).map((row): HeldSecret => ({ holder: "team", team_id, ...held(row) }))),
    // 前のチームが登録した行は、フロントの一覧（secrets.list）と同じく、無いものとして扱う
    ...projects.map(async ({ project_id, team_id }) => (await secretRowsOf(db, project_id)).filter((row) => row.team_id === team_id).map((row): HeldSecret => ({ holder: "project", project_id, ...held(row) }))),
  ]);
  return groups.flat();
}

/** 今の設定に、手順書が使う値を足す（docs/nd-factory/mission-scenarios.md の「3 つの手順」）。settings に載った、本人が見られるチーム・プロジェクト・PC の分だけを読む */
async function withDetails(db: Db, userId: Id<"usr">, workProjectId: string | undefined, settings: CurrentSettings): Promise<CurrentSettings> {
  const { teams, projects, machines } = settings;
  const [targets, secrets, containers, details, auths] = await Promise.all([
    destinationsOf(db, userId),
    heldSecretsOf(db, userId, teams.map((team) => team.team_id), projects),
    Promise.all(machines.map((machine) => readContainers(db, machine.machine_id))),
    Promise.all(projects.map(async (listed) => ({ listed, repositories: await repositoriesOf(db, listed.project_id), project: await loadProject(db, listed.project_id) }))),
    Promise.all(machines.map((machine) => readStates(db, machine.machine_id))),
  ]);
  const running = containers.flat().filter((row) => row.state === "running");
  return {
    ...settings,
    ndf_home: projects.some((project) => project.project_id === workProjectId),
    has_notification_target: targets.length > 0,
    projects: details.flatMap(({ listed, project, repositories }) =>
      // 読む間に別のチームへ移ったプロジェクトは見せない
      project?.row.current_team_id !== listed.team_id
        ? []
        : [
            {
              ...listed,
              repositories: repositories.map(({ row }) => ({ github_repo: row.github_repo, primary: row.primary })),
              shared_documents: project.row.shared_documents?.github_repo ?? null,
              sessions: running.filter((row) => row.project_id === listed.project_id).map((row) => ({ session_id: row.session_id, machine_id: row.machine_id, name: row.name ?? null })),
            },
          ],
    ),
    machines: machines.map((machine, index) => ({ ...machine, ndf_auths: auths[index]?.items.map(({ kind, name, state }) => ({ kind, name, state })) ?? null })),
    secrets,
  };
}

/** 本人が見られる今の設定と、このセッションの案の状態。detailed なら、手順書が使う値を足す */
async function currentSettingsOf(db: Db, container: SessionContainerRow, userId: Id<"usr">, nowMs: number, detailed: boolean): Promise<CurrentSettings> {
  const profile = await readProfile(db, userId);
  if (profile === null) throw new Error("利用者の行が無い");
  const seats = await createSeatsOf(db)(userId);
  const teamIds = seats.map((seat) => seat.teamId);
  const teams = await Promise.all(seats.map(async ({ teamId, role }) => ({ team: await readTeam(db, teamId), teamId, role })));
  const projects = await Promise.all((await createProjectsOfTeams(db)(teamIds)).map(async ({ projectId, teamId }) => ({ project: await loadProject(db, projectId), projectId, teamId })));
  const plans = (await openPlansOf(db, userId, nowMs)).filter((row) => row.session_id === container.session_id);
  const conversation = conversationOf(container, await readSessions(db, container.machine_id as Id<"mch">), nowMs);
  const settings: CurrentSettings = {
    session: { machine_id: container.machine_id, conversation_id: conversation?.session_id ?? null },
    account: profile.values,
    teams: teams.flatMap(({ team, teamId, role }) => (team === null ? [] : [{ team_id: teamId, name: team.row.name, my_role: role }])),
    projects: projects.flatMap(({ project, projectId, teamId }) => (project === null ? [] : [{ project_id: projectId, team_id: teamId, name: project.row.name }])),
    machines: (await readOwnerMachines(db, userId)).map((machine) => ({ machine_id: machine.machine_id, name: machine.name, enabled_team_ids: teamIds.filter((id) => teamEnabled(machine, id)), ...concurrencyOf(machine) })),
    plans: plans.map((row) => ({ plan_id: row.plan_id, direct: row.direct, changes: row.changes.map(({ change, state }) => ({ kind: change.kind, state })) })),
  };
  return detailed ? await withDetails(db, userId, profile.row.work_project_id, settings) : settings;
}

/** 本人がフロントから送った文への返事の間とみなす長さ。過ぎた文の後の変更は、確定を待つ案にする */
const REPLY_WINDOW_MS = 10 * 60_000;

/**
 * 本人がフロントから送った文への、返事の中か（I47）。最後に渡した入力が、出所の印も命令の印も無い会話の文で、AI がまだ答え終えていないときだけ真。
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

const hasSecretShape = (change: SettingChange): boolean => Object.values(change).flat().some((value) => typeof value === "string" && secretShapeIn(value) !== null);

/** 作るプロジェクトのチームがまだ決まらないときに、チームによらず断る理由。無ければ null */
export async function newProjectRefusal(db: Db, userId: Id<"usr">, { primary_repository, sub_repositories }: Pick<ChangeOf<"project_create">, "primary_repository" | "sub_repositories">): Promise<string | null> {
  const names = distinctNamesOf(primary_repository, sub_repositories);
  if (names === null) return "repository_already_added";
  const visible = async () => (await createProjectsOfTeams(db)((await createSeatsOf(db)(userId)).map((seat) => seat.teamId))).map(({ projectId }) => projectId);
  return await reservedReasonOf(db, userId, visible, names);
}

/**
 * 同じ案で作るチームに、プロジェクトを作る変更を確かめる。チームがまだ無いので projects.create は呼べず、チームによらない断る理由だけを見る。
 * 残り（チームの役割・導入・メインの重なり）は、チームを作った後の確定で projects.create が確かめる
 */
async function projectOfNewTeam(db: Db, userId: Id<"usr">, change: ChangeOf<"project_create">, earlier: readonly SettingChange[]): Promise<{ readonly team: string } | { readonly reason: string }> {
  const team = change.team_id === undefined && change.team_change !== undefined ? earlier[change.team_change] : undefined;
  if (team?.kind !== "team_create") return { reason: "item_invalid" };
  const reason = await newProjectRefusal(db, userId, change);
  return reason === null ? { team: team.name } : { reason };
}

/**
 * 同じ案で作るプロジェクトに、セッションを始める変更を確かめる。プロジェクトがまだ無いので session_containers.create は呼べず、作るプロジェクトのリポジトリか、本人の PC かだけを見る。
 * 残り（席・使用するチーム・PC の状態）は、プロジェクトを作った後の確定で session_containers.create が確かめる
 */
async function sessionOfNewProject(db: Db, userId: Id<"usr">, change: ChangeOf<"session_create">, earlier: readonly SettingChange[]): Promise<{ readonly project: string; readonly machine: string } | { readonly reason: string }> {
  const project = change.project_id === undefined && change.project_change !== undefined ? earlier[change.project_change] : undefined;
  if (project?.kind !== "project_create") return { reason: "item_invalid" };
  const machine = await readMachine(db, userId, change.machine_id as Id<"mch">);
  if (machine === null || machine.state === "deleted") return { reason: "not_found" };
  const names = [project.primary_repository, ...(project.sub_repositories ?? [])].map((name) => name.toLowerCase());
  return names.includes(change.repository.toLowerCase()) ? { project: project.name, machine: machine.name } : { reason: "repo_not_in_project" };
}

/** 同じ案で作るものを番号で指す変更を確かめ、対象の呼び名を返す。番号で指していなければ null（フロントがふだん呼ぶ操作で確かめる） */
async function namesOfMade(db: Db, userId: Id<"usr">, change: SettingChange, earlier: readonly SettingChange[]): Promise<Partial<SettingPlanChange["names"]> | { readonly reason: string } | null> {
  if (change.kind === "project_create" && change.team_change !== undefined) return await projectOfNewTeam(db, userId, change, earlier);
  if (change.kind === "session_create" && change.project_change !== undefined) return await sessionOfNewProject(db, userId, change, earlier);
  return null;
}

/** 入力のカードの案を断る理由。無ければ null。フィーチャートグル mission_scenarios が Off の間は受けない */
async function entryRefusal(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, change: SecretEntryChange): Promise<string | null> {
  if ((await deps.flags?.isOn("mission_scenarios", userId)) !== true) return FEATURE_DISABLED.code;
  if (deps.checkSecretEntry === undefined) throw new Error("入力のカードの案を確かめる部品が無い");
  const refused = await deps.checkSecretEntry(ctx, change);
  return refused === null ? null : String(refused.result["reason"]);
}

/**
 * ミッションのセッションが出した設定の案を受ける。変更ごとに本人の権限で確かめ、1 つでも断られたら案の全体を受けない（I46）。
 * 確定なしで変えてよいものは、本人の文への返事の中でだけその場で変え、ほかは確定を待つ案として残す。
 * detailed は、今の設定に足した値を読める nd ランタイムか（前の版は知らない項目で応答の全体を読めない）
 */
export async function settingPlansCreate(deps: LocalDeps, db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SettingPlanRequest, audit: PlanAudit, detailed: boolean): Promise<SettingPlanOutcome> {
  const refused = (reason: string, index: number | null = null): SettingPlanOutcome => ({ result: "refused", reason, index });
  const nowMs = clock.epochMs();
  const userId = machine.user_id as Id<"usr">;
  const { session_id } = request;
  const container = await readContainer(db, machine.machine_id, session_id);
  if (container === null || container.state !== "running") return refused("not_found");
  if (container.consultation?.mission !== true) return refused("not_mission");
  if (request.changes.length === 0) return { result: "settings", settings: await currentSettingsOf(db, container, userId, nowMs, detailed) };

  const ctx = planningContextOf(db, clock, userId);
  const changes: SettingPlanChange[] = [];
  const outputs: HandlerOutput[] = [];
  for (const [index, change] of request.changes.entries()) {
    if (hasSecretShape(change)) return refused("secret_like", index);
    if (change.kind === "secret_entry") {
      // カード 1 枚に出すので、1 つの案の値は、ツール・登録先・渡すときが同じものに限る
      const first = request.changes.find((one) => one.kind === "secret_entry") ?? change;
      const sameCard = isDeepStrictEqual([change.tool, change.place, change.delivery], [first.tool, first.place, first.delivery]);
      const reason = sameCard ? await entryRefusal(deps, ctx, userId, change) : "item_invalid";
      if (reason !== null) return refused(reason, index);
      changes.push({ change, before: {}, names: NO_NAMES, state: "open" });
      continue;
    }
    const made = await namesOfMade(db, userId, change, request.changes.slice(0, index));
    if (made !== null && "reason" in made) return refused(made.reason, index);
    if (made !== null) {
      changes.push({ change, before: {}, names: { ...NO_NAMES, ...made }, state: "open" });
      continue;
    }
    const prepared = await prepare(operateOf(deps), ctx, userId, change);
    if (!prepared.ok) return refused(String(prepared.output.result["reason"]), index);
    changes.push({ change, before: prepared.call.before, names: prepared.call.names, state: "open" });
    outputs.push(prepared.output);
  }
  const direct = request.changes.length === 1 && request.changes.every(isLight) && (await isReplyToPerson(db, container, nowMs));
  const { planId, writes } = await planWrites(db, clock, { user_id: userId, machine_id: machine.machine_id, session_id, direct, changes: direct ? changes.map((change) => ({ ...change, state: "applied" })) : changes });
  const targetIds = { session_id, plan_id: planId };
  const applied = direct ? [...outputs.flatMap((output) => output.writes), audit({ itemIndex: 2, targetIds, operation: "users.update" })] : [];
  // 外れるのは、確かめた後にほかで設定か前の案が変わったときだけ。何も書かれていないので、案を出し直してもらう
  if (!(await writeAtomically(db, [...writes, ...applied, audit({ itemIndex: 1, targetIds })])).ok) return refused("state_mismatch");
  return { result: direct ? "applied" : "planned", plan_id: planId };
}
