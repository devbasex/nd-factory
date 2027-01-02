import type { ListRow } from "../../app/operations.ts";
import { byNameOrder } from "./group-sessions.ts";
import { machineBlock } from "./new-session.ts";
import type { ListedSession } from "./session-list.ts";

// 過去のセッション（R25）に並べるものの決め方（docs/nd-factory/detail/local-conversation.md の「過去のセッション」）。
// 手を打てるもの、つまり片付けられるコンテナだけを並べる

type MachineRow = ListRow<"machines.list">;

/** 指示の届かない PC と、そこに残る片付けられるコンテナの数 */
export type UnreachableMachine = { machine: MachineRow; count: number };

export type PastList = {
  // 1 コンテナ 1 行。どの行も選んで削除できる
  rows: readonly ListedSession[];
  // PC の名前の順
  unreachable: readonly UnreachableMachine[];
};

// 残っているコンテナとして並べる一覧の状態。始める・止めるのに失敗したセッションと、始めるのに空くのを待つセッションも含める
const LEFTOVER_STATES: readonly ListedSession["state"][] = ["stopped", "startFailed", "startWaiting", "stopFailed"];

/** 停止中か失敗か空くのを待っていて、コンテナが残り、削除の途中でないセッション。同じコンテナの前の会話とコンテナの無い会話の記録は今の会話でないので外れる */
const isLeftover = ({ state, isCurrent, container }: ListedSession): boolean => LEFTOVER_STATES.includes(state) && isCurrent && container !== null && container.state !== "deleting";

/** 並べる行と、指示の届かない PC ごとの件数に分ける。届くかは、削除のボタンと同じくマシンだけで決める（フロントの通信は削除のボタンが見る） */
export function pastListOf(sessions: readonly ListedSession[]): PastList {
  const leftovers = sessions.filter(isLeftover);
  const reachable = (session: ListedSession) => machineBlock(session.machine, null, "unknown") === null;
  const away = new Map<string, UnreachableMachine>();
  for (const { machine } of leftovers.filter((session) => !reachable(session))) {
    const held = away.get(machine.machine_id);
    away.set(machine.machine_id, { machine, count: (held?.count ?? 0) + 1 });
  }
  return { rows: leftovers.filter(reachable), unreachable: [...away.values()].sort((a, b) => byNameOrder(a.machine, b.machine)) };
}

/** サイドバーの入口に添える件数。指示の届かない PC のものも数える */
export const pastCount = ({ rows, unreachable }: PastList): number => rows.length + unreachable.reduce((sum, { count }) => sum + count, 0);
