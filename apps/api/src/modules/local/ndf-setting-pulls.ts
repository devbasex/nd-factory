import { type MachineNdfPull, NDF_CHANGE_BATCH_MAX, type NdfPullResult } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, NDF_PC_PLACE, type NdfDockerfileChange, ndfPullCodec, ndfPullKey, type NdfPullRow, type NdfRepositoryChange, type SessionContainerRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { ndfSettingRefusal } from "@nd-factory/core/ndf-setting";
import { SESSION_DOCKERFILE_PATH, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { supportsFeature } from "../machines/features.ts";
import { load, loadAll } from "../projects/rows.ts";
import { allowedRepository, developmentRefused } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { githubReady } from "./ndf-auths.ts";
import { ndfSettingsViewed, readDefinitions } from "./ndf-settings.ts";
import { patchedRow } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// ndf設定のリポジトリの変更（#752。detail/ndf-settings.md の「リポジトリの変更」）。まとめて 1 つの変更として残し、nd ランタイムが Pull Request にする。
// 正本はリポジトリの宛て先のブランチなので、ここでは値を決めない。Pull Request の状態も、nd ランタイムが持ち主の GitHub のログインで読む

const DAY_MS = 86_400_000;
// 渡せないまま期限が切れるまでと、終わった変更を残す長さ
const KEEP_MS = 30 * DAY_MS;
// 開いている Pull Request の状態を確かめ直すまで（ミリ秒）。フロントを見ている間だけ確かめる
const RECHECK_MS = 60_000;
// サブリポジトリの巡回の Pull Request だけは、見ていなくても確かめ直す間隔。変更中の値をチームのほかの人も読むので、変えた人が見ていなくても、マージと閉じたことを知る
const SUB_PATROL_RECHECK_MS = 600_000;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const expireAt = (ms: number): number => Math.floor(ms / 1000);

// この PC のリポジトリの変更と、持ち主の .ndf/ の用意のうち、まだどの PC にも渡していないものと、この PC に渡したもの
export const readPulls = async (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">): Promise<NdfPullRow[]> => {
  const read = async (pk: string) => (await loadAll<NdfPullRow>(db, ndfPullCodec, pk, "NDF_PULL#", "local")).map((l) => l.row);
  const [changes, prepares] = await Promise.all([read(`MACHINE#${machine.machine_id}`), read(`USER#${machine.user_id}`)]);
  return [...changes, ...prepares.filter((row) => row.machine_id === null || row.machine_id === machine.machine_id)];
};

const isWaiting = (row: NdfPullRow): boolean => row.state === "pending" || row.state === "handed";
export const isExpiredPull = (row: NdfPullRow, nowMs: number): boolean => isWaiting(row) && nowMs - Date.parse(row.created_at) >= KEEP_MS;

type Patch = Partial<Pick<NdfPullRow, "machine_id" | "state" | "number" | "conflicts" | "dockerfile_conflict" | "problem" | "text">>;
// 終えていない変更は、期限が切れたことをフロントで知らせる間も残す
const patched = (row: NdfPullRow, patch: Patch & Pick<NdfPullRow, "state">, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem =>
  patchedRow(ndfPullKey(row), row.version, { ...patch, expire_at: expireAt(nowMs + (patch.state === "handed" || patch.state === "open" ? 2 * KEEP_MS : KEEP_MS)) }, nowMs, onConflict);

export const withdrawnPull = (row: NdfPullRow, nowMs: number): TransactItem => patched(row, { state: "withdrawn" }, nowMs, "state_mismatch");

export const newPull = (clock: Clock, userId: Id<"usr">) => {
  const now = clock.iso();
  return { version: 1, change_id: newId("nsc", clock), user_id: userId, state: "pending" as const, number: null, conflicts: [], problem: null, text: "", created_at: now, updated_at: now, expire_at: expireAt(clock.epochMs() + 2 * KEEP_MS) };
};
export const pullToCreate = (row: Omit<NdfPullRow, "schema_version" | "incarnation">): TransactItem => putIfAbsent({ table: "local", item: rowToCreate(ndfPullCodec, row), onConflict: "fail" });

// プロジェクトにリポジトリを足すときに残す、.ndf/ の用意（#1601。detail/ndf-settings.md の「.ndf/ の用意」）。.ndf/ があるかは、渡した PC がリポジトリを読んで決める
export const prepareToCreate = (clock: Clock, { userId, projectId, repository }: { readonly userId: Id<"usr">; readonly projectId: string; readonly repository: string }): TransactItem =>
  pullToCreate({ ...newPull(clock, userId), machine_id: null, project_id: projectId as Id<"prj">, repository, changes: [], prepare: true });

type CreateItem = { readonly project_id: string; readonly machine_id: string; readonly place: string; readonly changes: readonly NdfRepositoryChange[]; readonly dockerfile?: NdfDockerfileChange };

// プロジェクトの Dockerfile を変える Pull Request を断る理由（project-images.md の「編集のしかた」）。主リポジトリのセッションに限り、守りの検査を通ったものだけを受ける
function dockerfileRefusal(machine: Pick<MachineRow, "runtime_version" | "runtime_features">, primary: boolean, dockerfile: NdfDockerfileChange): HandlerOutput | null {
  if (!supportsFeature(machine, "session_dockerfile")) return refuse(409, "runtime_outdated");
  if (!primary) return refuse(409, "ndf_setting_invalid");
  if (dockerfile.content === null) return dockerfile.expected === null ? refuse(409, "ndf_setting_changed") : null;
  return sessionDockerfileViolations(dockerfile.content).length > 0 ? refuse(409, "ndf_setting_invalid") : null;
}

// 設定の値の変更を断る理由。効く範囲がセッションの外に広がるので、セッションの中の定義は使わない
async function changesRefusal(db: Db, machineId: string, changes: readonly NdfRepositoryChange[], nowMs: number): Promise<HandlerOutput | null> {
  if (changes.length === 0) return null;
  const definitions = await readDefinitions(db, machineId, NDF_PC_PLACE, nowMs);
  if (definitions === null) return refuse(409, "ndf_setting_not_read");
  if (new Set(changes.map((c) => c.key)).size !== changes.length) return refuse(409, "ndf_setting_invalid");
  for (const { key, value, expected } of changes) {
    if (value === null && expected === null) return refuse(409, "ndf_setting_changed");
    const refusal = ndfSettingRefusal(definitions.find((d) => d.key === key), "repo", value);
    if (refusal !== null) return refuse(409, refusal);
  }
  return null;
}

type PullTarget = { readonly machine: MachineRow; readonly container: SessionContainerRow; readonly repository: { readonly github_repo: string; readonly primary: boolean } };

// 変える先のリポジトリ。見ているセッションのものだけを受け、変えられなければ断る理由を返す
async function pullTarget(ctx: HandlerContext, { project_id, machine_id, place }: CreateItem): Promise<PullTarget | HandlerOutput> {
  const machine = await ownMachine(ctx, machine_id);
  if (machine === null) return NOT_FOUND;
  const container = (await load<SessionContainerRow>(ctx.db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: place }), "local"))?.row;
  if (container === undefined || container.state === "deleting" || container.project_id !== project_id) return NOT_FOUND;
  const refused = developmentRefused(container, machine);
  if (refused !== null) return refused;
  if (!supportsFeature(machine, "repository_settings")) return refuse(409, "runtime_outdated");
  const allowed = await allowedRepository(ctx.db, machine, project_id, container.repository);
  return "reason" in allowed ? refuse(allowed.status, allowed.reason) : { machine, container, repository: allowed.repository };
}

// 操作の記録に残す変更の種類。after は書く値、before はフロントで見ていた値で、無いものは null
function auditOf(key: string, after: string | null, before: string | null) {
  const written = before === null ? ("add" as const) : ("change" as const);
  return { scope: "repo" as const, key, action: after === null ? ("remove" as const) : written };
}

// PC がオフラインでも受け、つながったら渡す
export const pullCreateHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const { changes, dockerfile } = item;
  const { principal } = ctx;
  if (!isSelf(principal)) return NOT_FOUND;
  const target = await pullTarget(ctx, item);
  if ("result" in target) return target;
  const { machine, container, repository } = target;
  if (changes.length === 0 && dockerfile === undefined) return refuse(409, "ndf_setting_invalid");
  const nowMs = ctx.clock.epochMs();
  const refused = (dockerfile === undefined ? null : dockerfileRefusal(machine, repository.primary, dockerfile)) ?? (await changesRefusal(ctx.db, machine.machine_id, changes, nowMs));
  if (refused !== null) return refused;
  const row = { ...newPull(ctx.clock, principal.userId), machine_id: machine.machine_id, project_id: container.project_id, place: container.session_id, repository: repository.github_repo, changes: [...changes], ...(dockerfile === undefined ? {} : { dockerfile }) };
  return {
    result: { ok: true, item: { change_id: row.change_id, state: row.state } },
    writes: [pullToCreate(row)],
    // Dockerfile の変更は、ファイルの場所をキーにして残す。中身は残さない
    auditSettings: [...changes.map(({ key, value, expected }) => auditOf(key, value, expected)), ...(dockerfile === undefined ? [] : [auditOf(SESSION_DOCKERFILE_PATH, dockerfile.content, dockerfile.expected)])],
    afterCommit: async () => {
      await wakeMachines(deps, ctx.db, principal.userId, { type: "settings", machineId: machine.machine_id });
    },
  };
};

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type Owned = Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids" | "runtime_version" | "runtime_features">;

// .ndf/ の用意のうち、この PC に今は渡せないもの。閉じずに残し、GitHub へのログインか、チームの使用か、ほかの PC を待つ
async function unpreparable(db: Db, machine: Owned, prepares: readonly NdfPullRow[]): Promise<readonly NdfPullRow[]> {
  if (prepares.length === 0 || !supportsFeature(machine, "repository_prepare") || !(await githubReady(db, machine.machine_id))) return prepares;
  const allowed = await Promise.all(prepares.map((row) => allowedRepository(db, machine, row.project_id, row.repository)));
  return prepares.filter((_, k) => {
    const found = allowed[k]!;
    return "reason" in found && (found.reason === "team_not_enabled" || found.reason === "project_transfer_in_progress");
  });
}

// 渡す変更と、状態を確かめる Pull Request。前の nd ランタイムには渡さない
export async function duePulls(db: Db, machine: Owned, nowMs: number): Promise<NdfPullRow[]> {
  if (!supportsFeature(machine, "repository_settings")) return [];
  const all = await readPulls(db, machine);
  const prepares = all.filter((row) => row.prepare === true && isWaiting(row));
  const refused = new Set(await unpreparable(db, machine, prepares));
  const patrols = supportsFeature(machine, "sub_patrols");
  const rows = all.filter((row) => !refused.has(row) && (patrols || row.sub_patrol === undefined));
  const stale = rows.filter((row) => row.state === "open" && nowMs - Date.parse(row.updated_at) >= RECHECK_MS);
  const viewed = stale.length > 0 && (await ndfSettingsViewed(db, machine.machine_id, nowMs)) !== null;
  return [...rows.filter((row) => isWaiting(row) && !isExpiredPull(row, nowMs)), ...stale.filter((row) => viewed || (row.sub_patrol !== undefined && nowMs - Date.parse(row.updated_at) >= SUB_PATROL_RECHECK_MS))].sort((a, b) => (a.change_id < b.change_id ? -1 : 1));
}

// 渡す前に、リポジトリをまだ変えてよいかを確かめ直す。外れた変更は閉じる
export async function pullsForMachine(db: Db, machine: Owned, nowMs: number): Promise<{ enabled_team_ids: string[]; pulls: MachineNdfPull[] } | null> {
  const pulls: MachineNdfPull[] = [];
  for (const row of (await duePulls(db, machine, nowMs)).slice(0, NDF_CHANGE_BATCH_MAX)) {
    const allowed = await allowedRepository(db, machine, row.project_id, row.repository);
    if ("reason" in allowed) {
      // チームの移動は終われば続けられる。開いている Pull Request は、確かめないだけで閉じない
      if (isWaiting(row) && allowed.reason !== "project_transfer_in_progress") await writeAtomically(db, [patched(row, { state: "failed", problem: "repo_not_allowed" }, nowMs, "fail")]);
      continue;
    }
    if (row.state === "pending" && !(await writeAtomically(db, [patched(row, { state: "handed", ...(row.prepare === true ? { machine_id: machine.machine_id } : {}) }, nowMs, "fail")])).ok) continue;
    const open = row.state === "open";
    pulls.push({ change_id: row.change_id, team_id: allowed.teamId, repository: row.repository, number: open ? row.number : null, changes: open ? [] : row.changes, ...(open || row.dockerfile === undefined ? {} : { dockerfile: row.dockerfile }), ...(open || row.prepare === undefined ? {} : { prepare: row.prepare }), ...(open || row.sub_patrol === undefined ? {} : { sub_patrol: row.sub_patrol }) });
  }
  return pulls.length === 0 ? null : { enabled_team_ids: [...new Set(pulls.map((p) => p.team_id))], pulls };
}

// 渡した変更の結果と、開いている Pull Request の今の状態を残す
export async function pullResultsCreate(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, results: readonly NdfPullResult[], nowMs: number): Promise<void> {
  const rows = results.length === 0 ? [] : await readPulls(db, machine);
  for (const { change_id, ...result } of results) {
    const row = rows.find((r) => r.change_id === change_id);
    if (row?.state === "handed") await writeAtomically(db, [patched(row, result, nowMs, "fail")]);
    else if (row?.state === "open" && (result.state === "open" || result.state === "merged" || result.state === "closed")) await writeAtomically(db, [patched(row, { state: result.state }, nowMs, "fail")]);
  }
}
