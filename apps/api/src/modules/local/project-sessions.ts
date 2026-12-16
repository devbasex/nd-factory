import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readOwnerMachines } from "../machines/rows.ts";
import { loadProject } from "../projects/rows.ts";
import { readTeamSeats } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { stopWrites } from "./containers.ts";

// プロジェクトのセッション。割り当てを移す操作と、プロジェクトを永久にアーカイブする操作が使う（docs/nd-factory/detail/users-and-teams.md の「割り当てを変える流れ」）

const ACTIVE: ReadonlySet<SessionContainerRow["state"]> = new Set(["preparing", "resuming", "running", "stopping", "deleting"]);

// 止めるか消すのに失敗したコンテナは、まだ動いているかもしれない
const isActive = (row: SessionContainerRow): boolean => ACTIVE.has(row.state) || (row.state === "failed" && (row.step === "stop" || row.step === "delete"));

/** 今のチームの人のマシンで動いている（準備中と止めている途中を含む）、プロジェクトのセッション */
export async function activeSessions(db: Db, project: Pick<ProjectRow, "project_id" | "current_team_id">): Promise<SessionContainerRow[]> {
  if (project.current_team_id === undefined) return [];
  const seats = await readTeamSeats(db, project.current_team_id as Id<"team">);
  const machines = (await Promise.all(seats.map((s) => readOwnerMachines(db, s.row.user_id as Id<"usr">)))).flat();
  const rows = await Promise.all(machines.map((m) => readContainers(db, m.machine_id)));
  return rows.flat().filter((row) => row.project_id === project.project_id && isActive(row));
}

/** 割り当てを移すプロジェクトのセッションに、止める指示を出す。何度呼んでも同じ結果になり、並んだ書き込みに外れた分は定期の処理の次の回が続ける */
export async function stopTransferSessions(db: Db, at: { readonly project_id: string; readonly transfer_id: string }, now: string, log?: Logger): Promise<void> {
  const before = await loadProject(db, at.project_id);
  const sessions = before === null ? [] : await activeSessions(db, before.row);
  // 一覧を読んだ後も同じ移しの途中なら、一覧のセッションはどれも移しの前に始まっている（移す間は始められない）。
  // 違えば、移しが終わった後に始まったセッションかもしれないので、何も止めない
  if ((await loadProject(db, at.project_id))?.row.transfer_in_progress !== at.transfer_id) return;
  for (const row of sessions) {
    const writes = stopWrites(row, now);
    if (writes.length > 0) await writeAtomically(db, writes, log);
  }
}
