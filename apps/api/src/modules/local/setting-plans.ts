import { isDeepStrictEqual } from "node:util";
import { DEFAULT_DOC_PATHS } from "@nd-factory/contracts/document-outline";
import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { CurrentSettings, ProjectSettings, SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OperationName, OPERATIONS } from "@nd-factory/contracts/operations";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type AppliedSecretEntry, type AppliedSettingChange, type ImportSettingChange, importSettingChange, ownProjectSettingChange, type ProposedSettingChange, type SecretEntryChange, sessionCreateChange, sessionSettingChange, SETTING_PLAN_TTL_SECONDS, type SettingChange, type SettingPlanChange, settingPlanCodec, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { secretCodec, secretKey, type SecretRow } from "@nd-factory/contracts/rows/secrets";
import { userCodec, type UserRow } from "@nd-factory/contracts/rows/users";
import { importRefusal } from "@nd-factory/contracts/settings-backup";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { readMachine, readOwnerMachines, teamEnabled } from "../machines/rows.ts";
import { destinationsOf, receivingOf } from "../notices/deliver.ts";
import { type Operate, planningContextOf, sessionPlanningContextOf } from "../operate.ts";
import { createProjectsOfTeams, distinctNamesOf, load, loadAll, loadProject, type Loaded, repositoriesOf, reservedReasonOf } from "../projects/rows.ts";
import { incomingTransferOf } from "../projects/transfers.ts";
import { refOf } from "../secrets/account-group-choices.ts";
import { ownSecretRows, readSessionSecrets, secretRowsOf } from "../secrets/delivery.ts";
import { enteredSecret } from "../secrets/index.ts";
import { secretIdNamed, shareLimitRefusal, shareSourceOf } from "../secrets/shares.ts";
import { createSeatsOf, requireOwner, seatOf } from "../teams/seats-of.ts";
import { readTeam } from "../teams/teams.ts";
import { profileOf } from "../users/profile.ts";
import { readContainers } from "./consultations.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { readStates } from "./ndf-auths.ts";
import { readUserSettings } from "./ndf-setting-changes.ts";
import { askConversationWrites, conversationOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";
import { failedWith, markWrite, secretPhrase, withApplied } from "./setting-plan-rows.ts";
import { type Call, type CallSource, cloudFederationCall, NO_NAMES, repositoryCall, seatCall, secretCall, type Values } from "./setting-plan-calls.ts";
import { applyHeldEntry, withHeldProgress } from "./setting-plans-held.ts";
import { developmentChange, missionChange, type OwnProject, ownProjectChange, ownProjectOf, type WritableChange } from "./setting-plans-development.ts";
import { wakeMachines } from "./wake.ts";

// 設定の案の受け取り・読み出し・確定（#1598。docs/nd-factory/detail/setting-plans.md の「設定の案」）。
// 設定の控えの取り込みの案（detail/settings-backup.md の「取り込みの案」）は、どのセッションにも結ばない同じ行で、同じ確定を通す。
// 設定ごとの書き込みは持たず、フロントがふだん呼ぶ操作を本人の権限で呼ぶ（I14・I46）。案を受けるときは、その書き込みを捨てて断る理由だけを見る。案の中身（名前など）は、ログにも操作の記録にも出さない

type ApplyItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "setting_plans.apply" }>>;

/** 案を受けて書く操作の記録の行。operation を渡すと、確定を待たずに呼んだ操作の名前で残す */
export type PlanAudit = (more: { readonly itemIndex: number; readonly targetIds: Readonly<Record<string, unknown>>; readonly operation?: OperationName; readonly projectId?: Id<"prj"> }) => TransactItem;

// ---- 行 ----

const readPlans = (db: Db, userId: string): Promise<Loaded<SettingPlanRow>[]> => loadAll(db, settingPlanCodec, `USER#${userId}`, "SETTING_PLAN#", "local");

/** 期限の内の案。新しい順 */
export const openPlansOf = async (db: Db, userId: string, nowMs: number): Promise<SettingPlanRow[]> =>
  (await readPlans(db, userId))
    .map((read) => read.row)
    .filter((row) => !isExpired(row.expire_at, nowMs))
    .sort((a, b) => (a.plan_id < b.plan_id ? 1 : -1));

/** 確定した変更の、案の行に残す形。シークレットの用途は転送の確定の行だけに書き、入力のカードで登録したシークレットの ID は操作の記録だけに、預けた値の置き換えの印は転送の行だけに残す。シークレットを移した先と、転送の登録先のアカウントグループは、AI が読む案の行に残さない */
function storedChange(change: AppliedSettingChange): SettingChange {
  if (change.kind === "secret_transfer") return { ...change, entries: change.entries.map(({ description: _description, account_group: _group, ...entry }) => entry) };
  if (change.kind === "secret_move") return { kind: change.kind, secret_id: change.secret_id };
  if (change.kind !== "secret_entry") return change;
  const { secret_id: _secret, replace: _replace, account_group: _group, ...entry } = change;
  return entry;
}

const isTransfer = ({ changes }: Pick<SettingPlanRow, "changes">): boolean => changes.some(({ change }) => change.kind === "secret_transfer");

type SessionPlan = Pick<SettingPlanRow, "user_id" | "changes" | "role"> & { readonly machine_id: string; readonly session_id: string };
/** どのセッションにも結ばない、設定の控えの取り込みの案 */
type ImportPlan = { readonly user_id: SettingPlanRow["user_id"]; readonly machine_id?: never; readonly session_id?: never; readonly role?: never; readonly changes: (Omit<SettingPlanChange, "change"> & { readonly change: ImportSettingChange })[] };

/**
 * 案の行を作る書き込み。同じセッションの、何も確定していない前の案を置き換える。取り込みの案は、前の取り込みの案だけを置き換える。
 * PC から転送の案とほかの設定の案は、互いに置き換えない。役のある案は、同じ役の前の案だけを置き換える。ほかの会話が出した案を、本人が読む前に消さないため
 */
export async function planWrites(db: Db, clock: Clock, plan: SessionPlan | ImportPlan, planId: SettingPlanRow["plan_id"] = newId("spl", clock)): Promise<{ readonly planId: SettingPlanRow["plan_id"]; readonly writes: TransactItem[] }> {
  const now = clock.iso();
  const row = { ...plan, direct: false, version: 1, plan_id: planId, created_at: now, updated_at: now, expire_at: Math.floor(clock.epochMs() / 1000) + SETTING_PLAN_TTL_SECONDS };
  const isReplaced = (old: SettingPlanRow): boolean => !old.direct && old.session_id === plan.session_id && isTransfer(old) === isTransfer(plan) && (plan.role === undefined || old.role === plan.role) && old.changes.every(({ state }) => state === "open");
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

/** フロントの操作を呼んで確定する変更。シークレットの登録は、値をフロントが先に送るか、PC が後で送るので含めない */
type CalledChange = Exclude<AppliedSettingChange, AppliedSecretEntry>;
type ChangeOf<Kind extends SettingChange["kind"]> = Extract<AppliedSettingChange, { kind: Kind }>;

/** 利用者の今の設定。選んでいない値は既定で補う */
async function readProfile(db: Db, userId: string): Promise<{ readonly row: UserRow; readonly values: CurrentSettings["account"] } | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) return null;
  const profile = profileOf(user.row);
  return { row: user.row, values: { ...profile, locale: profile.locale === "en" ? "en" : "ja" } };
}

/** アカウントの変更。案に無い項目は今の値のまま渡す */
async function accountCall(db: Db, userId: Id<"usr">, { kind: _, ...patch }: ChangeOf<"account">): Promise<Call | null> {
  const profile = await readProfile(db, userId);
  if (profile === null) return null;
  const { display_name, locale, time_zone } = profile.values;
  const before = Object.fromEntries(Object.entries(profile.values).filter(([key]) => key in patch));
  return { operation: "users.update", item: { display_name, locale, time_zone, ...patch, version: profile.row.version }, before, names: NO_NAMES };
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

/** 本人のシークレットの、案に残す今の値。確定までに別のグループへ移っていれば、本人が読んだものと違うので確定しない */
const secretValuesOf = ({ name, account_group }: SecretRow): Values => ({ name, account_group: refOf(account_group) });

/** 本人のシークレットを、本人が選んだアカウントグループへ移す */
async function secretMoveCall(db: Db, userId: Id<"usr">, { secret_id, account_group }: ChangeOf<"secret_move">): Promise<Call | null> {
  const secret = await load(db, secretCodec, secretKey({ holder_id: userId, secret_id }), "secrets");
  return secret === null ? null : { operation: "secrets.update", item: { holder: "user", secret_id, account_group, version: secret.row.version }, before: secretValuesOf(secret.row), names: NO_NAMES };
}

/** プロジェクトのシークレットを、別のプロジェクトへ渡す。シークレットの行の値も暗号文も読まない */
async function secretShareCall(db: Db, clock: Clock, { kind: _, ...item }: ChangeOf<"secret_share">): Promise<Call | null> {
  const [from, to] = await Promise.all([loadProject(db, item.project_id), loadProject(db, item.to_project_id)]);
  const [teamId, toTeamId] = [from?.row.current_team_id, to?.row.current_team_id];
  if (from === null || to === null || teamId === undefined || toTeamId === undefined) return null;
  const [secretId, team] = await Promise.all([secretIdNamed(db, { holder_id: item.project_id, name: item.name, team_id: teamId }), readTeam(db, toTeamId as Id<"team">)]);
  return {
    operation: "secret_shares.create",
    item: { ...item, idempotency_key: newIdempotencyKey(clock) },
    before: { name: from.row.name, to_name: to.row.name, team_id: teamId, to_team_id: toTeamId, ...(secretId === null ? {} : { secret_id: secretId }) },
    names: { ...NO_NAMES, project: from.row.name, to_project: to.row.name, team: team?.row.name ?? null },
  };
}

/** チームの作成。solo は、1 人だけのチーム（人を招けない）の印 */
const teamCreateCall = (clock: Clock, { kind, name }: ChangeOf<"team_create" | "solo_team_create">): Call => ({
  operation: "teams.create",
  item: { name, ...(kind === "solo_team_create" ? { solo: true } : {}), idempotency_key: newIdempotencyKey(clock) },
  before: {},
  names: NO_NAMES,
});

/** チームの名前の変更 */
async function teamRenameCall(db: Db, { team_id, name }: ChangeOf<"team_rename">): Promise<Call | null> {
  const team = await readTeam(db, team_id as Id<"team">);
  return team === null ? null : { operation: "teams.update", item: { team_id, name, version: team.row.version }, before: { name: team.row.name }, names: { ...NO_NAMES, team: team.row.name } };
}

/** プロジェクトの作成。チームは本人が確定で選ぶ */
async function projectCreateCall(db: Db, clock: Clock, { kind: _, ...fields }: ChangeOf<"project_create">): Promise<Call | null> {
  if (fields.team_id === undefined) return null;
  const team = await readTeam(db, fields.team_id as Id<"team">);
  return team === null ? null : { operation: "projects.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, team: team.row.name } };
}

/** プロジェクトの名前の変更 */
async function projectRenameCall(db: Db, { project_id, name }: ChangeOf<"project_rename">): Promise<Call | null> {
  const project = await loadProject(db, project_id);
  return project === null ? null : { operation: "projects.update", item: { project_id, name, version: project.row.version }, before: { name: project.row.name }, names: { ...NO_NAMES, project: project.row.name } };
}

/** PC から転送。AI が書いた理由の文（note）は、操作へ渡さない */
const secretTransferCall = (clock: Clock, { kind: _, entries, ...target }: ChangeOf<"secret_transfer">): Call => ({
  operation: "secret_transfers.create",
  item: { ...target, entries: entries.map(({ note: _note, ...entry }) => entry), idempotency_key: newIdempotencyKey(clock) },
  before: {},
  names: NO_NAMES,
});

/** セッションの開始。始められるかは、操作が PC の状態とリポジトリの登録から確かめる */
async function sessionCreateCall(db: Db, clock: Clock, userId: Id<"usr">, { kind: _, ...fields }: ChangeOf<"session_create">): Promise<Call | null> {
  const [project, machine] = await Promise.all([loadProject(db, fields.project_id), readMachine(db, userId, fields.machine_id as Id<"mch">)]);
  return project === null || machine === null ? null : { operation: "session_containers.create", item: { ...fields, idempotency_key: newIdempotencyKey(clock) }, before: {}, names: { ...NO_NAMES, project: project.row.name, machine: machine.name } };
}

type CallReader<Kind extends CalledChange["kind"]> = (from: CallSource, change: ChangeOf<Kind>) => Call | null | Promise<Call | null>;

/** 変更の種類から、呼ぶ操作の読み手。種類を足して書き忘れると、型の検査で落ちる */
const CALL_READERS: { readonly [Kind in CalledChange["kind"]]: CallReader<Kind> } = {
  team_create: ({ clock }, change) => teamCreateCall(clock, change),
  solo_team_create: ({ clock }, change) => teamCreateCall(clock, change),
  team_rename: ({ db }, change) => teamRenameCall(db, change),
  team_delete: ({ db, clock, userId }, change) => deleteCall(db, clock, userId, change),
  account: ({ db, userId }, change) => accountCall(db, userId, change),
  account_delete: ({ db, clock, userId }, change) => deleteCall(db, clock, userId, change),
  ndf_user_setting: ({ db, clock, userId }, change) => ndfUserCall(db, clock, userId, change),
  notification_target: ({ db, userId }, change) => notificationCall(db, userId, change),
  project_create: ({ db, clock }, change) => projectCreateCall(db, clock, change),
  project_rename: ({ db }, change) => projectRenameCall(db, change),
  project_transfer: ({ db, clock }, change) => projectCall(db, clock, change),
  project_archive: ({ db, clock }, change) => projectCall(db, clock, change),
  project_transfer_accept: ({ db }, change) => transferAcceptCall(db, change),
  repository_add: ({ db, clock }, change) => projectRepositoryCall(db, clock, change),
  shared_document_place: ({ db, clock }, change) => projectRepositoryCall(db, clock, change),
  invitation_create: ({ db, clock }, change) => teamCall(db, clock, change),
  work_repository_create: ({ db, clock }, change) => teamCall(db, clock, change),
  work_repository_update: ({ db }, change) => workRepositoryCall(db, change),
  work_repository_delete: ({ db }, change) => workRepositoryCall(db, change),
  machine_delete: ({ db, clock, userId }, change) => deleteCall(db, clock, userId, change),
  session_create: ({ db, clock, userId }, change) => sessionCreateCall(db, clock, userId, change),
  session_delete: ({ db, clock, userId }, change) => deleteCall(db, clock, userId, change),
  secret_move: ({ db, userId }, change) => secretMoveCall(db, userId, change),
  secret_share: ({ db, clock }, change) => secretShareCall(db, clock, change),
  secret_transfer: ({ clock }, change) => secretTransferCall(clock, change),
  secret_update: secretCall,
  secret_delete: secretCall,
  repository_remove: repositoryCall,
  repository_documents: repositoryCall,
  seat_update: seatCall,
  seat_delete: seatCall,
  cloud_federation: cloudFederationCall,
};

/** 確定のときに呼ぶ操作と、今の値。対象が無ければ null（見えない対象は、操作の認可が同じ理由で断る） */
export async function callOf(from: CallSource, change: CalledChange): Promise<Call | null> {
  // 表は種類ごとに型を照らしてある。引いた読み手と変更の種類が同じことは、型では表せない
  const read = CALL_READERS[change.kind] as CallReader<CalledChange["kind"]>;
  return await read(from, change);
}

/** current は、今の値が expected と違うので断ったときの、今の値 */
type Prepared = { readonly ok: true; readonly call: Call; readonly output: HandlerOutput } | { readonly ok: false; readonly output: HandlerOutput; readonly current?: Values };

/**
 * 変更を、本人の権限で、書き込まずに走らせる。断られたら、その操作の理由のまま返す。
 * expected は、本人が読んだ「変える前の値」。今の値と違えば確定しない。退会と PC の登録の解除は、操作の中で外へ働きかける。
 * そのため、違うときは、外へ働きかけない文脈（案を受けるときと同じ）で呼び、断る理由だけを見る。見えない対象は、値が変わったことも知らせず 404 にする（I2）。
 * secretId は、変えるか消すシークレット。確定では、案に残した ID のものだけを変える
 */
export async function prepare(operate: Operate, ctx: HandlerContext, userId: Id<"usr">, change: CalledChange, expected?: Values, secretId: string | undefined = expected?.secret_id): Promise<Prepared> {
  if (change.kind === "account" && Object.keys(change).length === 1) return { ok: false, output: failedWith("item_invalid") };
  const call = await callOf({ db: ctx.db, clock: ctx.clock, userId, secretId }, change);
  if (call === null) return { ok: false, output: failedWith("not_found") };
  const isChanged = expected !== undefined && !isDeepStrictEqual(call.before, expected);
  const output = await operate(isChanged ? planningContextOf(ctx.db, ctx.clock, userId) : ctx, call.operation, call.item);
  if (isChanged && output.result.ok) return { ok: false, output: failedWith("state_mismatch"), current: call.before };
  return output.result.ok ? { ok: true, call, output } : { ok: false, output: { result: output.result, writes: [] } };
}

export const operateOf = (deps: LocalDeps): Operate => {
  if (deps.operate === undefined) throw new Error("設定の案から操作を呼ぶ部品が無い");
  return deps.operate;
};

// ---- 持ち主の操作 ----

/** AI に見せる変更。移すシークレットの名前とグループは出さない。ほかのグループのセッションの案も、移した後の案も読めるため */
const shownToMission = (entry: SettingPlanChange): SettingPlanChange => (entry.change.kind === "secret_move" ? { ...entry, before: {} } : entry);

async function planView(db: Db, row: SettingPlanRow, nowMs: number) {
  const session = row.session_id === undefined ? {} : { machine_id: row.machine_id, session_id: row.session_id };
  return { plan_id: row.plan_id, ...session, direct: row.direct, changes: await withHeldProgress(db, row, nowMs), created_at: row.created_at, expires_at: new Date(row.expire_at * 1000).toISOString() };
}

const listHandler: Handler = async (raw, ctx) => {
  const { machine_id, session_id } = raw as { readonly machine_id?: Id<"mch">; readonly session_id?: string };
  const { principal } = ctx;
  // ミッションの証明は、本人と同じに読める。確定は、操作の表の印（missionClosed）が断る
  if (principal.kind !== "human" && principal.kind !== "mission") return failedWith("not_found");
  const { userId } = principal;
  // セッションを指さなければ、どのセッションにも結ばない案
  const machine = machine_id === undefined ? undefined : await readMachine(ctx.db, userId, machine_id, false);
  if (machine === null || machine?.state === "deleted") return failedWith("not_found");
  const nowMs = ctx.clock.epochMs();
  const plans = (await openPlansOf(ctx.db, userId, nowMs)).filter((row) => row.machine_id === machine_id && row.session_id === session_id);
  const items = principal.kind === "mission" ? plans.map((row) => ({ ...row, changes: row.changes.map(shownToMission) })) : plans;
  return { result: { ok: true, items: await Promise.all(items.map((row) => planView(ctx.db, row, nowMs))), next_cursor: null }, writes: [] };
};

/** 本人の、期限の内の案。ほかの人の案は、在ることも 404 で隠す */
async function ownPlan(ctx: HandlerContext, planId: string): Promise<{ readonly userId: Id<"usr">; readonly read: Loaded<SettingPlanRow> } | null> {
  if (ctx.principal.kind !== "human") return null;
  const { userId } = ctx.principal;
  const read = await load(ctx.db, settingPlanCodec, settingPlanKey({ user_id: userId, plan_id: planId }), "local");
  return read === null || isExpired(read.row.expire_at, ctx.clock.epochMs()) ? null : { userId, read };
}

// 確定する変更が、案の変更と同じ種類で同じ対象を指すか。違ってよいのは、人が直せる値だけ
const SUBJECT_KEYS = ["kind", "team_id", "project_id", "machine_id", "scan_id", "to_team_id", "to_project_id", "transfer_id", "github_repo", "repository", "branch", "first_message", "email", "role", "removal_kind", "session_id", "tool", "secret_kind", "secret_id", "held"] as const;
// 案に無く、確定で初めて決まる対象。作るプロジェクトのチームは本人が選び（P2）、入力のカードのシークレットは本人が先に登録する
const DECIDED_ON_APPLY: Partial<Record<SettingChange["kind"], (typeof SUBJECT_KEYS)[number]>> = { project_create: "team_id", secret_entry: "secret_id" };
// 自分のプロジェクトの設定を変える種類は、人が直せる値が無いので、変更の全体を照らす
const subjectOf = (change: SettingChange) => {
  const values: Readonly<Record<string, unknown>> = change;
  return [...SUBJECT_KEYS.map((key) => (key === DECIDED_ON_APPLY[change.kind] ? null : values[key])), change.kind === "account" ? Object.keys(change).sort() : null, change.kind === "secret_share" || change.kind === "session_create" || change.kind === "project_rename" ? change.name : null, ownProjectSettingChange.safeParse(change).data ?? null];
};

/** 読めるだけで、確定できない変更か。今は AI が元の操作を直に呼ぶ設定の、前に書いた案。名前の変更は、役のある案（開発のセッションが出した案）だけを確定できる */
const isReadOnlyChange = (change: SettingChange, role: SettingPlanRow["role"]): boolean => !(change.kind === "project_rename" && role !== undefined) && change.kind !== "secret_transfer" && change.kind !== "secret_entry" && ![sessionSettingChange, sessionCreateChange, ownProjectSettingChange].some((form) => form.safeParse(change).success);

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

/** 会話の AI へ送る、登録された知らせ */
const entryNoticeText = ({ name, tool, secret_kind }: Pick<SecretEntryChange, "name" | "tool" | "secret_kind">): string =>
  `${secretPhrase({ name, tool, kind: secret_kind })}が、入力のカードで登録されました。値はここに書きません。接続できるかは、まだ確かめていません。`;

/**
 * 入力のカードを確定する。値はフロントが secrets.create か secrets.update へ先に送っていて、ここでは受けない。本人の権限で、確定する変更と同じ置き場と名前の行に
 * 値があることを見てから、案の行に残し、同じトランザクションで会話へ知らせる。登録していないものを、登録されたと知らせない
 */
async function applySecretEntry(deps: LocalDeps, ctx: HandlerContext, read: Loaded<SettingPlanRow>, index: number, change: AppliedSecretEntry): Promise<HandlerOutput> {
  const { machine_id, session_id, plan_id, user_id } = read.row;
  const { secret_id } = change;
  if (secret_id === undefined) return failedWith("item_invalid");
  const found = await enteredSecret(ctx, change.place, secret_id);
  if (!found.ok) return found.refused;
  if (found.row.name !== change.name || !found.row.has_value) return failedWith("state_mismatch");
  const container = machine_id === undefined || session_id === undefined ? null : await readContainer(ctx.db, machine_id, session_id);
  const machineId = machine_id as Id<"mch">;
  // 会話が無ければ知らせない。登録されたことは、案の状態（nd-settings show）で分かる
  const conversation = container === null ? null : conversationOf(container, await readSessions(ctx.db, machineId), ctx.clock.epochMs());
  const told = conversation === null ? [] : askConversationWrites({ machineId, conversation, text: entryNoticeText(change), origin: "secret_entry", clock: ctx.clock });
  return {
    result: { ok: true, item: { plan_id, index, secret_id } },
    writes: [...told, markWrite(read, withApplied(read.row, index, { change: storedChange(change) }), ctx.clock)],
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
    } else if (isReadOnlyChange(planned.change, read.row.role) || !isDeepStrictEqual(subjectOf(planned.change), subjectOf(item.change))) return failedWith("state_mismatch");
    const { change } = item;
    // 作るプロジェクトのチームを、本人がまだ選んでいない
    if (change.kind === "project_create" && change.team_id === undefined) return failedWith("state_mismatch");
    if (change.kind === "secret_entry" && change.held !== undefined) {
      // 預けた値の登録は、人が直せる値が無いので、変更の全体を照らす
      return isDeepStrictEqual(storedChange(change), planned.change) ? await applyHeldEntry(deps, ctx, read, item.index, change) : failedWith("state_mismatch");
    }
    if (change.kind === "secret_entry") return await applySecretEntry(deps, ctx, read, item.index, change);
    // 案を書いた後に、ほかで値が変わっていれば、読んだ案と違う変更になるので確定しない
    const prepared = await prepare(operateOf(deps), ctx, userId, change, planned.before);
    if (!prepared.ok) return prepared.output;
    const { call, output } = prepared;
    const made = output.result["item"] as Readonly<Record<string, unknown>>;
    // 前のリポジトリは、呼んだ操作の要素だけが持つ
    const targets: Readonly<Record<string, unknown>> = { repo_id: call.item["repo_id"], ...made };
    const ids = Object.fromEntries((["team_id", "project_id", "machine_id", "session_id", "transfer_id", "destination_id", "invitation_id", "repo_id", "new_repo_id", "secret_id"] as const).flatMap((key) => (targets[key] === undefined ? [] : [[key, targets[key]]])));
    // 作ったプロジェクトのチームは、確定で初めて決まる
    const next = withApplied(read.row, item.index, { change: storedChange(item.change), names: call.names });
    // この操作は本人のもので、プロジェクトの区切りに記録を残さない。渡す操作を直に呼んだときと同じに、渡した元の側にも残す
    const counterparts = change.kind === "secret_share" && output.auditCounterparts !== undefined ? { auditCounterparts: [{ projectId: change.project_id as Id<"prj">, hidesActor: false }, ...output.auditCounterparts] } : {};
    // 記録の操作の名前は案の確定になるので、渡したことを機能の名前で残す（docs/nd-factory/feature-usage.md の「トグルと操作の対応」）
    const used = change.kind === "secret_share" ? ({ auditFeature: "secret_shares" } as const) : {};
    return { ...output, ...counterparts, ...used, result: { ok: true, item: { plan_id: item.plan_id, index: item.index, ...ids } }, writes: [...output.writes, markWrite(read, next, ctx.clock)] };
  };

export const settingPlanHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "setting_plans.list": listHandler,
  "setting_plans.apply": applyHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type HeldSecret = NonNullable<CurrentSettings["secrets"]>[number];
/** セッションの AI に見せるシークレットの項目。値も用途も持たない */
const heldOf = ({ name, kind, delivery, has_value }: SecretRow) => ({ name, kind, delivery, has_value });
/** 要求を出した nd ランタイムが扱えるもの。前の版は、知らない項目や形で応答の全体を読めない */
export type ReadableSettings = { /** ミッションのセッションの、手順書が使う値 */ readonly detailed: boolean; /** 開発のセッションの、自分のプロジェクトの設定 */ readonly project: boolean; /** 預けた値の確定を受け取って、値を送れるか */ readonly held?: boolean };

/** 本人が見られる置き場のシークレットの、名前・種類・渡し方・値の有無。読むのはセッションの AI なので、本人の置き場は、そのセッションのアカウントグループで使えるものだけにする。値の行は読まない */
async function heldSecretsOf(db: Db, userId: Id<"usr">, accountGroup: SessionContainerRow["account_group"], teamIds: readonly string[], projects: CurrentSettings["projects"]): Promise<HeldSecret[]> {
  const groups = await Promise.all([
    ownSecretRows(db, userId, accountGroup).then((rows) => rows.map((row): HeldSecret => ({ holder: "user", ...heldOf(row) }))),
    ...teamIds.map(async (team_id) => (await secretRowsOf(db, team_id)).map((row): HeldSecret => ({ holder: "team", team_id, ...heldOf(row) }))),
    // 前のチームが登録した行は、フロントの一覧（secrets.list）と同じく、無いものとして扱う
    ...projects.map(async ({ project_id, team_id }) => (await secretRowsOf(db, project_id)).filter((row) => row.team_id === team_id).map((row): HeldSecret => ({ holder: "project", project_id, ...heldOf(row) }))),
  ]);
  return groups.flat();
}

/** 今の設定に、手順書が使う値を足す（docs/nd-factory/mission-scenarios.md の「3 つの手順」）。settings に載った、本人が見られるチーム・プロジェクト・PC の分だけを読む */
async function withDetails(db: Db, userId: Id<"usr">, accountGroup: SessionContainerRow["account_group"], workProjectId: string | undefined, settings: CurrentSettings): Promise<CurrentSettings> {
  const { teams, projects, machines } = settings;
  const [targets, secrets, containers, details, auths] = await Promise.all([
    destinationsOf(db, userId),
    heldSecretsOf(db, userId, accountGroup, teams.map((team) => team.team_id), projects),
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
    machines: (await readOwnerMachines(db, userId)).map((machine) => ({ machine_id: machine.machine_id, name: machine.name, enabled_team_ids: teamIds.filter((id) => teamEnabled(machine, id)), container: machine.container_concurrency ?? null, machine: machine.machine_concurrency ?? null })),
    plans: listedPlans(plans),
  };
  return detailed ? await withDetails(db, userId, container.account_group, profile.row.work_project_id, settings) : settings;
}

/** 案の応答に載せる形。シークレットの用途などの中身は返さない */
const listedPlans = (rows: readonly SettingPlanRow[]): CurrentSettings["plans"] => rows.map((row) => ({ plan_id: row.plan_id, direct: row.direct, changes: row.changes.map(({ change, state }) => ({ kind: change.kind, state })) }));

/**
 * 開発のセッションが読む、自分のプロジェクトの設定（issues/3877/design.md の「読めるもの」）。対象はセッションの行のプロジェクトだけで、本人がもう見られなければ null。
 * シークレットは、このプロジェクトのセッションに渡してよいものだけにし、値・用途・ほかに渡しているプロジェクトは返さない
 */
async function projectSettingsOf(db: Db, container: SessionContainerRow, userId: Id<"usr">, nowMs: number): Promise<ProjectSettings | null> {
  const { project_id, machine_id, session_id, account_group: accountGroup } = container;
  const [project, seats] = await Promise.all([loadProject(db, project_id), createSeatsOf(db)(userId)]);
  const seat = seats.find(({ teamId }) => teamId === project?.row.current_team_id);
  if (project === null || seat === undefined) return null;
  const { teamId } = seat;
  const [team, repositories, secrets, plans, sessions] = await Promise.all([
    readTeam(db, teamId),
    repositoriesOf(db, project_id),
    readSessionSecrets(db, { userId, projectId: project_id, teamId, accountGroup }),
    openPlansOf(db, userId, nowMs),
    readSessions(db, machine_id as Id<"mch">),
  ]);
  if (team === null) return null;
  const { name, shared_documents, cloud_federation } = project.row;
  return {
    session: { machine_id, conversation_id: conversationOf(container, sessions, nowMs)?.session_id ?? null },
    project: {
      project_id,
      name,
      team: { team_id: teamId, name: team.row.name, my_role: seat.role },
      repositories: repositories.map(({ row }) => ({ github_repo: row.github_repo, primary: row.primary, doc_branch: row.doc_branch ?? null, doc_paths: [...(row.doc_paths ?? DEFAULT_DOC_PATHS)] })),
      shared_documents: shared_documents?.github_repo ?? null,
      cloud_federation: { aws: cloud_federation?.aws !== undefined, gcp: cloud_federation?.gcp !== undefined },
    },
    secrets: secrets.map(({ holder, row }) => ({ holder, ...heldOf(row) })),
    plans: listedPlans(plans.filter((row) => row.session_id === session_id)),
  };
}

/** 作るプロジェクトのチームがまだ決まらないときに、チームによらず断る理由。無ければ null */
export async function newProjectRefusal(db: Db, userId: Id<"usr">, { primary_repository, sub_repositories }: Pick<ChangeOf<"project_create">, "primary_repository" | "sub_repositories">): Promise<string | null> {
  const names = distinctNamesOf(primary_repository, sub_repositories);
  if (names === null) return "repository_already_added";
  const visible = async () => (await createProjectsOfTeams(db)((await createSeatsOf(db)(userId)).map((seat) => seat.teamId))).map(({ projectId }) => projectId);
  return await reservedReasonOf(db, userId, visible, names);
}

/** 入力のカードの案を断る理由。無ければ null。フィーチャートグル mission_scenarios が Off の間は受けない */
async function entryRefusal(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, change: SecretEntryChange): Promise<string | null> {
  if ((await deps.flags?.isOn("mission_scenarios", userId)) !== true) return FEATURE_DISABLED.code;
  if (deps.checkSecretEntry === undefined) throw new Error("入力のカードの案を確かめる部品が無い");
  const refused = await deps.checkSecretEntry(ctx, change);
  return refused === null ? null : String(refused.result["reason"]);
}

/** 移す案にするシークレットの今の値。このセッションの AI に見せないものは、無いものと同じに断る。移す先の有無は、ほかのグループが在ることを教えるので断る理由にしない */
async function moveToPlan(deps: LocalDeps, db: Db, userId: Id<"usr">, accountGroup: SessionContainerRow["account_group"], secretId: string): Promise<{ readonly before: Values } | { readonly reason: string }> {
  if ((await deps.flags?.isOn("account_groups", userId)) !== true) return { reason: FEATURE_DISABLED.code };
  const secret = (await ownSecretRows(db, userId, accountGroup)).find(({ secret_id }) => secret_id === secretId);
  return secret === undefined ? { reason: "not_found" } : { before: secretValuesOf(secret) };
}

/** 受けた案の全体のうち、変更 1 件を確かめるのに要るもの */
export type PlanScope = { readonly changes: SettingPlanRequest["changes"]; readonly accountGroup: SessionContainerRow["account_group"]; readonly sendsHeld: boolean };
/** 変更 1 件のうち、案の行に残さずに確かめだけに使うもの。own は、トグル session_settings が On の開発のセッションだけが持つ */
type PlacedAt = { readonly own: OwnProject | null; readonly secretId?: string; readonly toName?: string };
type PlannedChange = Omit<SettingPlanChange, "state"> | { readonly reason: string };

type PlannedEntry = Extract<ProposedSettingChange, { kind: "secret_entry" }>;

/** シークレットの登録の案。預けた値のものは 1 件ずつのカードに、ほかはカード 1 枚に出すので、1 つの案の値は、ツール・登録先・渡すときが同じものに限る */
async function plannedEntry(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, { changes, sendsHeld }: PlanScope, change: PlannedEntry): Promise<PlannedChange> {
  if (change.held !== undefined) {
    const reason = (sendsHeld ? null : "runtime_outdated") ?? (await entryRefusal(deps, ctx, userId, change));
    return reason === null ? { change, before: {}, names: NO_NAMES } : { reason };
  }
  const first = changes.filter((one) => one.kind === "secret_entry").find(({ held }) => held === undefined) ?? change;
  const sameCard = isDeepStrictEqual([change.tool, change.place, change.delivery], [first.tool, first.place, first.delivery]);
  const reason = sameCard ? await entryRefusal(deps, ctx, userId, change) : "item_invalid";
  return reason === null ? { change, before: {}, names: NO_NAMES } : { reason };
}

/** 渡す案の元のシークレット。受けられなければ、渡し先を読む前に断る理由。トグルと元のプロジェクトの側だけで決まるので、渡し先が在っても無くても同じになる */
async function plannedShareSource(deps: LocalDeps, db: Db, { userId, projectId, teamId }: OwnProject, { name, to_project_id }: ChangeOf<"secret_share">): Promise<{ readonly reason: string } | { readonly secretId: string }> {
  if ((await deps.flags?.isOn("secret_shares", userId)) !== true) return { reason: FEATURE_DISABLED.code };
  if (to_project_id === projectId) return { reason: "item_invalid" };
  const owner = requireOwner(await seatOf(db, teamId, userId));
  const found = owner.ok ? await shareSourceOf(db, { holder_id: projectId, name, team_id: teamId }) : owner;
  if (!found.ok) return { reason: String(found.refused.result["reason"]) };
  const full = await shareLimitRefusal(db, found.source.row);
  return full === null ? { secretId: found.source.row.secret_id } : { reason: String(full.result["reason"]) };
}

/**
 * 開発のセッションの、シークレットを別のプロジェクトへ渡す案。AI へ返す理由は、渡し先を読む前に決まるものだけにする。渡し先を読んだ後の理由（見えない・持ち主でない・同じ名前があるなど）は、
 * どれも断らずに案にし、本人のカードと確定だけで伝える。見えない渡し先は、在っても名前を残さない
 */
async function plannedShare(deps: LocalDeps, ctx: HandlerContext, own: OwnProject, change: ChangeOf<"secret_share">, toName: string | undefined): Promise<PlannedChange> {
  const source = await plannedShareSource(deps, ctx.db, own, change);
  if ("reason" in source) return source;
  const from = await loadProject(ctx.db, own.projectId);
  const call = await secretShareCall(ctx.db, ctx.clock, change);
  const isSeen = call !== null && (await operateOf(deps)(ctx, call.operation, call.item)).result["reason"] !== "not_found";
  if (isSeen) return { change, before: call.before, names: call.names };
  const name = from?.row.name ?? null;
  return { change, before: { name, team_id: own.teamId, secret_id: source.secretId }, names: { ...NO_NAMES, project: name, to_project: toName ?? null } };
}

/** 変更 1 件を本人の権限で確かめ、案に残す今の値と名前を添える。受けられなければ理由を返す */
export async function plannedChange(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, scope: PlanScope, change: WritableChange, { own, secretId, toName }: PlacedAt): Promise<PlannedChange> {
  if (own !== null && change.kind === "secret_share") return await plannedShare(deps, ctx, own, change, toName);
  if (change.kind === "secret_entry") return await plannedEntry(deps, ctx, userId, scope, change);
  if (change.kind === "secret_move") {
    const move = await moveToPlan(deps, ctx.db, userId, scope.accountGroup, change.secret_id);
    return "reason" in move ? move : { change, before: move.before, names: NO_NAMES };
  }
  if (change.kind === "project_create") {
    // 見える人を AI に決めさせない。書いてあるチームは捨て、チームの役割は本人が選んだ確定で確かめる（P2）
    const { team_id: _, ...rest } = change;
    const reason = await newProjectRefusal(ctx.db, userId, rest);
    return reason === null ? { change: rest, before: {}, names: NO_NAMES } : { reason };
  }
  const prepared = await prepare(operateOf(deps), ctx, userId, change, undefined, secretId);
  return prepared.ok ? { change, before: prepared.call.before, names: prepared.call.names } : { reason: String(prepared.output.result["reason"]) };
}

/** 要求を出したセッション。isOwnOpen は、自分のプロジェクトの設定を読み、変えられる開発のセッション（トグル session_settings が On）か */
type SettingSession = { readonly container: SessionContainerRow; readonly isMission: boolean; readonly isOwnOpen: boolean };

/** 動いているセッションの種類と、トグル。受けないセッションなら断る理由 */
export async function settingSessionOf(deps: LocalDeps, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, sessionId: string): Promise<SettingSession | { readonly reason: "not_found" | "not_mission" }> {
  const container = await readContainer(db, machine.machine_id, sessionId);
  if (container === null || container.state !== "running") return { reason: "not_found" };
  const isMission = container.consultation?.mission === true;
  // テーマの相談は、読むことも案を出すこともできない
  if (!isMission && container.consultation !== undefined) return { reason: "not_mission" };
  return { container, isMission, isOwnOpen: !isMission && (await deps.flags?.isOn("session_settings", machine.user_id as Id<"usr">)) === true };
}

type PlanRefused = Extract<SettingPlanOutcome, { result: "refused" }>;
const refusedPlan = (reason: string, index: number | null = null): PlanRefused => ({ result: "refused", reason, index });

/** 変更の無い依頼への答え。セッションの種類に合う今の設定 */
async function settingsOutcome(db: Db, { container, isMission, isOwnOpen }: SettingSession, userId: Id<"usr">, nowMs: number, readable: ReadableSettings): Promise<SettingPlanOutcome> {
  if (isMission) return { result: "settings", settings: await currentSettingsOf(db, container, userId, nowMs, readable.detailed) };
  if (!readable.project || !isOwnOpen) return refusedPlan("not_mission");
  const settings = await projectSettingsOf(db, container, userId, nowMs);
  return settings === null ? refusedPlan("not_found") : { result: "project_settings", settings };
}

/** 案を出した役と、対象を限る自分のプロジェクト。トグル session_settings が On の開発のセッションだけが持ち、案を出せない役か、本人がもう見られないプロジェクトなら断る */
async function plannerOf(db: Db, { container, isOwnOpen }: SettingSession, userId: Id<"usr">, asked: SettingPlanRequest["role"]): Promise<{ readonly own: OwnProject | null; readonly role?: SettingPlanRow["role"] } | PlanRefused> {
  if (!isOwnOpen) return { own: null };
  if (asked === undefined || asked === "other") return refusedPlan("role_read_only");
  const own = await ownProjectOf(db, userId, container);
  return own === null ? refusedPlan("not_found") : { own, role: asked };
}

/** 変更を確かめるのに要るもの。earlier は、このセッションの期限の内の案（開発のセッションだけ） */
type PlanMaterials = { readonly scope: PlanScope; readonly own: OwnProject | null; readonly earlier: readonly SettingPlanRow[] };

/** 変更を 1 件ずつ、セッションの種類で書けるかと本人の権限で確かめる。1 つでも断られたら、その番号を付けて断る */
async function checkedChanges(deps: LocalDeps, ctx: HandlerContext, userId: Id<"usr">, { container, isMission }: SettingSession, { scope, own, earlier }: PlanMaterials): Promise<{ readonly checked: SettingPlanChange[] } | PlanRefused> {
  const { db, clock } = ctx;
  const checked: SettingPlanChange[] = [];
  for (const [index, proposed] of scope.changes.entries()) {
    const placed = isMission ? missionChange(proposed) : own === null ? await developmentChange(db, container, earlier, proposed) : await ownProjectChange(db, clock, container, own, earlier, proposed);
    if ("reason" in placed) return refusedPlan(placed.reason, index);
    const planned = await plannedChange(deps, ctx, userId, scope, placed.change, { ...placed, own });
    if ("reason" in planned) return refusedPlan(planned.reason, index);
    checked.push({ ...planned, state: "open" });
  }
  return { checked };
}

/**
 * ミッションのセッションか開発のセッションが出した設定の案を受ける。書ける種類は、セッションの種類で違う（setting-plans-development.ts）。変更ごとに本人の権限で確かめ、1 つでも断られたら案の全体を受けない（I46）。
 * トグル session_settings が On の開発のセッションでは、案を出せるのをオーガナイザーとバトラーに限り、対象を自分のプロジェクトに限る。ミッションのセッションでは、役を見ない。
 * 開発のセッションの今の設定は、トグル session_settings が On で、応答を読める nd ランタイムにだけ返す。読むだけなので、どの役にも返す
 */
export async function settingPlansCreate(deps: LocalDeps, db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SettingPlanRequest, audit: PlanAudit, readable: ReadableSettings): Promise<SettingPlanOutcome> {
  const nowMs = clock.epochMs();
  const userId = machine.user_id as Id<"usr">;
  const { session_id } = request;
  const session = await settingSessionOf(deps, db, machine, session_id);
  if ("reason" in session) return refusedPlan(session.reason);
  if (request.changes.length === 0) return await settingsOutcome(db, session, userId, nowMs, readable);
  const planner = await plannerOf(db, session, userId, request.role);
  if ("result" in planner) return planner;
  const earlier = session.isMission ? [] : (await openPlansOf(db, userId, nowMs)).filter((row) => row.session_id === session_id);
  const scope: PlanScope = { changes: request.changes, accountGroup: session.container.account_group, sendsHeld: readable.held === true };
  const planned = await checkedChanges(deps, sessionPlanningContextOf(db, clock, userId), userId, session, { scope, own: planner.own, earlier });
  if ("result" in planned) return planned;
  const { planId, writes } = await planWrites(db, clock, { user_id: userId, machine_id: machine.machine_id, session_id, changes: planned.checked, ...(planner.role === undefined ? {} : { role: planner.role }) });
  // 外れるのは、確かめた後にほかで設定か前の案が変わったときだけ。何も書かれていないので、案を出し直してもらう
  if (!(await writeAtomically(db, [...writes, audit({ itemIndex: 1, targetIds: { session_id, plan_id: planId } })])).ok) return refusedPlan("state_mismatch");
  return { result: "planned", plan_id: planId };
}
