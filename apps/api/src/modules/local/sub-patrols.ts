import { type MachineRow, NDF_PC_PLACE, ndfMachinePullKey, ndfPullCodec, type NdfPullRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type SubPatrolChange, type SubPatrolPointerRow, subPatrolPointerCodec, type SubPatrolReading } from "@nd-factory/contracts/rows/local/sub-patrols";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { isSameSubPatrol, isSubPatrolWritten, readSubPatrol, SUB_PATROLS_KEY, subPatrolsWritable, takesSubPatrols } from "@nd-factory/core/sub-patrols";
import { supportsFeature } from "../machines/features.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll, ownedProject, projectPk, projectUnchanged, repositoriesOf } from "../projects/rows.ts";
import { readContainers } from "./consultations.ts";
import { allowedRepository, developmentRefused, readQueue } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { isExpiredPull, newPull, pullToCreate } from "./ndf-setting-pulls.ts";
import { markViewed, readDefinitions, readValues } from "./ndf-settings.ts";
import { ANY } from "./rows.ts";
import { readsOwnLocal } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// サブリポジトリの巡回（#2840。docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。今の値と次の巡回の時期は、
// 本人のセッションに届いた NDF の答えのまま返し、正本の写しを作らない。変更は、ndf設定のリポジトリの変更と同じ道で Pull Request にする

// マージした値を NDF が読むまで、変更中として返す長さ。NDF は計画の周ごとにメインの clone を早送りする
const MERGED_WAIT_MS = 3_600_000;
// 変更の在りかを残す長さ。サブリポジトリごとに 1 行なので、開いている間に消えないよう、変更の行より長く残す
const POINTER_KEEP_SECONDS = 365 * 86_400;

type Unavailable = "session_not_running" | "sub_patrols_unsupported" | "ndf_setting_not_read" | "runtime_outdated";
/** 値を読むセッションと、その PC */
type Source = { readonly machine: MachineRow; readonly container: SessionContainerRow };

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const isSameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// メインのリポジトリの、本人のセッション。動いているものを先に、相談でないもの、新しいものの順に選ぶ。無ければ null
async function sourceOf({ db, principal }: Pick<HandlerContext, "db" | "principal">, projectId: string, main: string): Promise<Source | null> {
  if (!readsOwnLocal(principal)) return null;
  const machines = await readOwnerMachines(db, principal.userId);
  const found = await Promise.all(
    machines.map(async (machine) =>
      (await readContainers(db, machine.machine_id))
        .filter((row) => row.project_id === projectId && isSameName(row.repository, main) && row.state !== "deleting" && developmentRefused(row, machine) === null)
        .map((container): Source => ({ machine, container })),
    ),
  );
  const rank = ({ container }: Source): number => Number(container.state !== "running") * 2 + Number(container.consultation !== undefined);
  return found.flat().sort((a, b) => rank(a) - rank(b) || (a.container.session_id < b.container.session_id ? 1 : -1))[0] ?? null;
}

// そのセッションの NDF が答えた `queue.sub_patrols` の値（書いていなければ null）と、選べない理由。値が届いていないか読めなければ values は undefined
async function settingOf(db: Db, { machine, container }: Source, nowMs: number): Promise<{ readonly values: unknown; readonly unavailable: Unavailable | null }> {
  const { machine_id } = machine;
  const [row, definitions, writable] = await Promise.all([readValues(db, machine_id, container.session_id), readDefinitions(db, machine_id, container.session_id, nowMs), readDefinitions(db, machine_id, NDF_PC_PLACE, nowMs)]);
  const supported = definitions !== null && takesSubPatrols(new Set(definitions.map(({ key }) => key)));
  const text = supported ? row?.values.find(({ key }) => key === SUB_PATROLS_KEY)?.value : undefined;
  const values: unknown = text == null ? undefined : JSON.parse(text);
  const reason = (): Unavailable | null => {
    if (!supportsFeature(machine, "sub_patrols")) return "runtime_outdated";
    if (container.state !== "running") return "session_not_running";
    if (row?.problem?.code === "unsupported" || (definitions !== null && !supported)) return "sub_patrols_unsupported";
    // 書いてよいかは、セッションの中の AI が偽れない「PC だけ」の定義で決める
    if (writable !== null && !subPatrolsWritable(writable)) return "sub_patrols_unsupported";
    return values === undefined || writable === null ? "ndf_setting_not_read" : null;
  };
  return { values, unavailable: reason() };
}

const STATES = ["pending", "handed", "open", "merged", "conflict", "failed"] as const;
type Shown = { readonly state: (typeof STATES)[number] | "expired" } & Pick<NdfPullRow, "change_id" | "number" | "problem" | "updated_at"> & Pick<SubPatrolChange, "value"> & { readonly current: SubPatrolReading | null };

// フロントに返す、最後の変更。終わったものと、今効いている値と同じになったものは返さない
function shownChange(row: NdfPullRow | undefined, now: SubPatrolReading | null, nowMs: number): Shown | null {
  if (row?.sub_patrol === undefined || row.expire_at * 1000 <= nowMs) return null;
  const { repository, value } = row.sub_patrol;
  if (now !== null && isSameSubPatrol(now, value)) return null;
  if (row.state === "merged" && nowMs - Date.parse(row.updated_at) >= MERGED_WAIT_MS) return null;
  const state = isExpiredPull(row, nowMs) ? "expired" : STATES.find((one) => one === row.state);
  if (state === undefined) return null;
  const { change_id, number, problem, updated_at, conflicts } = row;
  const written = conflicts[0]?.current ?? null;
  const current = state === "conflict" ? readSubPatrol(written === null ? null : { [repository]: JSON.parse(written) as unknown }, repository) : null;
  return { change_id, value, state, number, problem, current, updated_at };
}

// サブリポジトリ（小文字の名前）ごとの、最も新しい変更の行。変えたのがチームのほかの人でも引ける
async function latestChanges(db: Db, projectId: string): Promise<ReadonlyMap<string, NdfPullRow>> {
  const pointers = (await loadAll<SubPatrolPointerRow>(db, subPatrolPointerCodec, projectPk(projectId), "SUB_PATROL#", "local")).map(({ row }) => row);
  const rows = await Promise.all(pointers.map(async (pointer) => [pointer.repository.toLowerCase(), (await load<NdfPullRow>(db, ndfPullCodec, ndfMachinePullKey(pointer), "local"))?.row] as const));
  return new Map(rows.flatMap(([name, row]) => (row === undefined ? [] : [[name, row] as const])));
}

export const subPatrolsGetHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const { project_id } = raw as { readonly project_id: string };
  const { db, principal } = ctx;
  const nowMs = ctx.clock.epochMs();
  const repositories = (await repositoriesOf(db, project_id)).map(({ row }) => row);
  const main = repositories.find(({ primary }) => primary);
  const source = main === undefined ? null : await sourceOf(ctx, project_id, main.github_repo);
  // 見ている間だけ読み直させるのは、ndf設定のページと同じ
  if (source !== null && isSelf(principal) && source.container.state === "running") await markViewed(deps, db, principal.userId, source.machine.machine_id, source.container.session_id, nowMs);
  const { values, unavailable } = source === null ? { values: undefined, unavailable: "session_not_running" as const } : await settingOf(db, source, nowMs);
  const queue = source === null || source.container.state !== "running" ? null : ((await readQueue(db, source.machine.machine_id, source.container.session_id, nowMs))?.queue ?? null);
  const times = queue?.state === "running" ? (queue.sub_patrols ?? []) : [];
  const changes = await latestChanges(db, project_id);
  const item = {
    project_id,
    unavailable,
    repositories: repositories
      .filter(({ primary }) => !primary)
      .map(({ github_repo: repository }) => {
        const value = values === undefined ? null : readSubPatrol(values, repository);
        return { repository, value, change: shownChange(changes.get(repository.toLowerCase()), value, nowMs), times: times.find((one) => isSameName(one.repository, repository))?.times ?? null };
      }),
  };
  return { result: { ok: true, item }, writes: [] };
};

const pointerWrite = (row: Omit<SubPatrolPointerRow, "schema_version" | "incarnation">): TransactItem => ({ ...putIfAbsent({ table: "local", item: rowToCreate(subPatrolPointerCodec, row), onConflict: "fail" }), condition: ANY });

export const subPatrolsUpdateHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const { project_id, repository, value, expected } = raw as { readonly project_id: string } & SubPatrolChange;
  const { db, principal, clock } = ctx;
  if (!isSelf(principal)) return refuse(404, "not_found");
  const owned = await ownedProject(ctx, project_id);
  if (!owned.ok) return owned.refused;
  if (!isSubPatrolWritten(value)) return refuse(409, "ndf_setting_invalid");
  const repositories = (await repositoriesOf(db, project_id)).map(({ row }) => row);
  const main = repositories.find(({ primary }) => primary);
  const sub = repositories.find((one) => !one.primary && isSameName(one.github_repo, repository));
  if (main === undefined || sub === undefined) return refuse(409, "repo_not_in_project");
  const source = await sourceOf(ctx, project_id, main.github_repo);
  if (source === null) return refuse(409, "session_not_running");
  const { machine, container } = source;
  const { unavailable } = await settingOf(db, source, clock.epochMs());
  if (unavailable !== null) return refuse(409, unavailable);
  const allowed = await allowedRepository(db, machine, project_id, main.github_repo);
  if ("reason" in allowed) return refuse(allowed.status, allowed.reason);
  const row = { ...newPull(clock, principal.userId), machine_id: machine.machine_id, project_id: container.project_id, place: container.session_id, repository: main.github_repo, changes: [], sub_patrol: { repository: sub.github_repo, value, expected } };
  return {
    result: { ok: true, item: { change_id: row.change_id, state: row.state } },
    writes: [
      pullToCreate(row),
      pointerWrite({ version: 1, project_id: container.project_id, repository: sub.github_repo, machine_id: machine.machine_id, change_id: row.change_id, expire_at: Math.floor(clock.epochMs() / 1000) + POINTER_KEEP_SECONDS }),
      projectUnchanged(owned.project),
      owned.seatCheck,
    ],
    auditSettings: [{ scope: "repo", key: SUB_PATROLS_KEY, action: expected.mode === "unset" ? "add" : "change" }],
    afterCommit: async () => {
      await wakeMachines(deps, db, principal.userId, { type: "settings", machineId: machine.machine_id });
    },
  };
};
