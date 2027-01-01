import { type ConsultationMaterial } from "@nd-factory/contracts/machine-endpoint";
import { DEFAULT_DOC_PATHS } from "@nd-factory/contracts/document-outline";
import { pickItems } from "@nd-factory/contracts/queue-order";
import { branchName, QUEUE_ITEMS_MAX, QUEUE_RUNS_MAX, type QueueRun, type SessionQueueRow, sessionQueueCodec, sessionQueueKey } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadProject, repositoriesOf } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { isMovedAway } from "./rows.ts";

// 相談の「材料を足す」（docs/nd-factory/detail/work-repository.md の「材料を足す」）。選べるのは、持ち主に今見えるプロジェクトだけである。
// 見えるかは、選ぶときと、nd ランタイムへ相談の start を渡すたびに照らす。見えなくなったプロジェクトは渡さず、nd ランタイムは写しを消す

/** 持ち主に今見えるプロジェクトか。チームに割り当てられ、持ち主がそのチームに席を持つ。仕事のリポジトリのプロジェクトは材料にしない */
async function visibleProject(db: Db, userId: string, projectId: string, workProjectId: string) {
  if (projectId === workProjectId) return null;
  const project = await loadProject(db, projectId);
  const teamId = project?.row.current_team_id;
  if (project === null || teamId === undefined) return null;
  return (await seatOf(db, teamId as Id<"team">, userId as Id<"usr">)) === null ? null : project.row;
}

/** 選んだ材料を受けてよいか。重なりが無く、どれも持ち主に今見える。見えないものがあれば、あることを知らせないよう無いときと同じに扱う */
export async function materialsVisible(db: Db, userId: string, workProjectId: string, projectIds: readonly string[]): Promise<boolean> {
  if (new Set(projectIds).size !== projectIds.length) return false;
  return (await Promise.all(projectIds.map((id) => visibleProject(db, userId, id, workProjectId)))).every((p) => p !== null);
}

/** 材料に載せるリポジトリの数の上限（契約の consultationMaterial の repositories と同じ） */
const MATERIAL_REPOSITORIES_MAX = 100;

const byUpdated = <T extends { readonly updated_at: string }>(a: T, b: T): number => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0);

/** 持ち主のマシンにある、そのプロジェクトのセッションのキューを合わせたもの。実行は更新の新しい順に上限まで、工程の細目は載せない */
async function progressOf(db: Db, userId: string, projectId: string, nowMs: number): Promise<ConsultationMaterial["progress"]> {
  const machines = (await readOwnerMachines(db, userId as Id<"usr">)).filter((m) => m.state !== "deleted");
  const sessions = (await Promise.all(machines.map((m) => readContainers(db, m.machine_id)))).flat().filter((row) => row.project_id === projectId && row.consultation === undefined && !isMovedAway(row));
  const queues = await Promise.all(sessions.map((row) => load<SessionQueueRow>(db, sessionQueueCodec, sessionQueueKey({ machine_id: row.machine_id, session_id: row.session_id }), "local")));
  const live = queues.flatMap((q) => (q === null || q.row.expire_at * 1000 <= nowMs ? [] : [q.row.queue]));
  const allItems = live.flatMap((q) => q.items);
  const items = pickItems(allItems, QUEUE_ITEMS_MAX);
  const allRuns = live.flatMap((q) => q.runs).sort(byUpdated);
  const remaining = { items: allItems.length - items.length, runs: Math.max(0, allRuns.length - QUEUE_RUNS_MAX) };
  const runs = allRuns.slice(0, QUEUE_RUNS_MAX).map(({ steps_rest: _rest, ...run }): QueueRun => ({ ...run, steps: null }));
  // nd ランタイムが送る前に切った数も足す
  const itemsRest = live.reduce((sum, { omitted, rest }) => sum + (omitted ?? []).reduce((count, one) => count + one.count, 0) + (rest?.items ?? 0), remaining.items);
  const runsRest = live.reduce((sum, { rest }) => sum + (rest?.runs ?? 0), remaining.runs);
  if (itemsRest + runsRest === 0) return { items, runs };
  return { items, runs, rest: { ...(itemsRest === 0 ? {} : { items: itemsRest }), ...(runsRest === 0 ? {} : { runs: runsRest }) } };
}

/** 相談の start に添える材料。選んだうち、持ち主に今見えるものだけを、選んだ順に返す */
export async function materialsFor(db: Db, userId: string, workProjectId: string, projectIds: readonly string[], nowMs: number): Promise<ConsultationMaterial[]> {
  const found = await Promise.all(
    projectIds.map(async (projectId): Promise<ConsultationMaterial | null> => {
      const project = await visibleProject(db, userId, projectId, workProjectId);
      if (project === null) return null;
      const registered = (await repositoriesOf(db, projectId)).map((r) => r.row);
      const repositories = registered
        .sort((a, b) => Number(b.primary) - Number(a.primary))
        .slice(0, MATERIAL_REPOSITORIES_MAX)
        .map((r) => ({ github_repo: r.github_repo, primary: r.primary, branch: branchName.safeParse(r.doc_branch).data ?? null, doc_paths: [...(r.doc_paths ?? DEFAULT_DOC_PATHS)] }));
      if (repositories.length === 0) return null;
      const remaining = registered.length - repositories.length;
      return { project_id: project.project_id, name: project.name.slice(0, 100), repositories, ...(remaining === 0 ? {} : { repositories_rest: remaining }), progress: await progressOf(db, userId, projectId, nowMs) };
    }),
  );
  return found.filter((m) => m !== null);
}
