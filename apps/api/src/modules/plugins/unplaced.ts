import type { PluginUnplacedReason } from "@nd-factory/contracts/plugins";
import type { PluginRow } from "@nd-factory/contracts/rows/users";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readContainers } from "../local/consultations.ts";
import { isActive } from "../local/session-containers/rows.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { isInScope } from "./scope.ts";

type Unplaced = {
  /** 選択の、置けなかった理由の種類 */
  readonly reasonsOf: (row: PluginRow) => PluginUnplacedReason[];
  /** 上限で切られて reasonsOf に出ない残りの数。切られていなければ 0 */
  readonly remaining: number;
};

/**
 * 選択ごとの、本人の PC が置けなかった理由の種類と、上限で切られた残りの数を読む（docs/nd-factory/plugins.md の「1 つを置くまで」）。
 * 数えるのは、shown のプロジェクトのセッションで起きたもののうち、今もその SHA を使うものだけ。shown は、呼び出した人に見えるプロジェクト（委任なら、委任の範囲の中のもの）
 */
export async function readUnplaced(db: Db, userId: Id<"usr">, shown: ReadonlySet<string>): Promise<Unplaced> {
  const machines = (await readOwnerMachines(db, userId)).filter(({ unplaced_plugins, unplaced_plugins_remaining }) => (unplaced_plugins ?? []).length + (unplaced_plugins_remaining ?? []).length > 0);
  const reports = await Promise.all(
    machines.map(async ({ machine_id, unplaced_plugins, unplaced_plugins_remaining }) => {
      const projects = new Map((await readContainers(db, machine_id)).filter(isActive).map((row) => [row.session_id, row.project_id]));
      const shownProjects = (sessionIds: readonly string[]) => sessionIds.flatMap((id) => projects.get(id) ?? []).filter((id) => shown.has(id));
      return {
        failures: (unplaced_plugins ?? []).map(({ session_ids, ...plugin }) => ({ ...plugin, projectIds: shownProjects(session_ids) })),
        remaining: (unplaced_plugins_remaining ?? []).filter(({ session_id }) => shownProjects([session_id]).length > 0).reduce((sum, one) => sum + one.remaining, 0),
      };
    }),
  );
  const failures = reports.flatMap((report) => report.failures);
  const reasonsOf: Unplaced["reasonsOf"] = ({ name, commit_sha, enabled, scope }) => {
    if (!enabled) return [];
    const own = failures.filter((failure) => failure.name === name && failure.commit_sha === commit_sha && failure.projectIds.some((id) => isInScope(scope, id)));
    return [...new Set(own.map(({ reason }) => reason))].toSorted();
  };
  return { reasonsOf, remaining: reports.reduce((sum, report) => sum + report.remaining, 0) };
}
