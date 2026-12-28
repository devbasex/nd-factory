import type { PluginUnplacedReason } from "@nd-factory/contracts/plugins";
import type { PluginRow } from "@nd-factory/contracts/rows/users";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readContainers } from "../local/consultations.ts";
import { isActive } from "../local/session-containers/rows.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { isInScope } from "./scope.ts";

/**
 * 選択ごとに、本人の PC が置けなかった理由の種類を返す関数を作る（docs/nd-factory/plugins.md の「1 つを置くまで」）。
 * 数えるのは、shown のプロジェクトのセッションで起きたもののうち、今もその SHA を使うものだけ。shown は、呼び出した人に見えるプロジェクト（委任なら、委任の範囲の中のもの）
 */
export async function unplacedReasonsOf(db: Db, userId: Id<"usr">, shown: ReadonlySet<string>): Promise<(row: PluginRow) => PluginUnplacedReason[]> {
  const machines = (await readOwnerMachines(db, userId)).filter(({ unplaced_plugins }) => (unplaced_plugins ?? []).length > 0);
  const failures = await Promise.all(
    machines.map(async ({ machine_id, unplaced_plugins }) => {
      const projects = new Map((await readContainers(db, machine_id)).filter(isActive).map((row) => [row.session_id, row.project_id]));
      return (unplaced_plugins ?? []).map(({ session_ids, ...plugin }) => ({ ...plugin, projectIds: session_ids.flatMap((id) => projects.get(id) ?? []).filter((id) => shown.has(id)) }));
    }),
  );
  return ({ name, commit_sha, enabled, scope }) => {
    if (!enabled) return [];
    const own = failures.flat().filter((failure) => failure.name === name && failure.commit_sha === commit_sha && failure.projectIds.some((id) => isInScope(scope, id)));
    return [...new Set(own.map(({ reason }) => reason))].toSorted();
  };
}
