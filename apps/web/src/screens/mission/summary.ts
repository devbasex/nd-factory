import type { ListRow } from "../../app/operations.ts";
import { GROUPS, movingEntries, queuedEntries, type QueueRow, queueView } from "../local/queue-view.ts";
import { containerKey } from "../local/session-list.ts";

// セッションのキューの進みと、見えるチームのキューへの絞り込み。考える材料（material.ts）が、プロジェクトが動いていないかを決めるのに使う

const latest = (times: readonly string[]): string | null => times.reduce<string | null>((a, b) => (a === null || b > a ? b : a), null);

/**
 * キュー 1 つの進み。steady は順調に数える Issue（実行中・再開の順番待ち・順番待ち・前工程待ち・計画の中断で止めたもの）、movable はそのうち今進められるもの（実行中と 2 つの順番待ち）。
 * open はキューにある終わっていない Issue の数、movedAt はキューの項目と実行が最後に動いた時刻（考える材料の「7 日動いていない」に使う）。
 * 終わっていない Issue のどれかの時刻が分からなければ、動いていないとは言えないので null
 */
export type QueueProgress = { key: string; steady: number; movable: number; open: number; movedAt: string | null };

/** セッションのキューの進み。halted は queueView と同じ（コンテナが止まっているか、再開した後の値がまだ届いていない） */
export function progressOf(row: QueueRow, halted: boolean): QueueProgress {
  const { groups } = queueView(row.queue, halted);
  const paused = groups.paused.filter((entry) => entry.interrupted === null).length;
  const waiting = queuedEntries(groups).length + groups.resuming.length;
  const open = GROUPS.filter((group) => group !== "done" && group !== "verifying").flatMap((group) => groups[group]).filter((entry) => entry.planned && entry.issue !== null);
  const movedAt = open.some((entry) => entry.since === null) ? null : latest([...open.flatMap((entry) => entry.since ?? []), ...row.queue.runs.map((run) => run.updated_at)]);
  return {
    key: containerKey(row),
    steady: movingEntries(groups).length + waiting + groups.blocked.length + paused,
    movable: movingEntries(groups).length + waiting,
    open: open.length,
    movedAt,
  };
}

type ContainerRow = Pick<ListRow<"session_containers.list">, "machine_id" | "session_id" | "project_id">;

/**
 * 見えるチームのキューだけ。席のあるチームのプロジェクトのコンテナのものに絞り、席を失ったチームと見えないプロジェクトのものは、件数にも数えない。
 * チームかキューを読めていなければ null（0 件と見せない）
 */
export function visibleQueues(
  queues: readonly QueueProgress[] | null,
  containers: readonly ContainerRow[],
  teams: readonly { team_id: string }[] | null,
  projects: readonly { project_id: string; team_id: string }[],
): readonly QueueProgress[] | null {
  if (queues === null || teams === null) return null;
  const held = new Set(teams.map((team) => team.team_id));
  const seen = new Set(projects.filter((project) => held.has(project.team_id)).map((project) => project.project_id));
  const visible = new Set(containers.filter((c) => seen.has(c.project_id)).map(containerKey));
  return queues.filter((queue) => visible.has(queue.key));
}
