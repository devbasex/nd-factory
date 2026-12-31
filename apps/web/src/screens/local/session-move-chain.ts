import type { ListRow } from "../../app/operations.ts";
import { type Conversation, currentPlaceOf, type Place } from "./session-chain.ts";
import type { SessionFeed } from "./session-feed.ts";

// 別の PC で再開したセッションを、フロントで 1 つに見せる部分（docs/nd-factory/detail/local-conversation.md の「続きの会話」）。
// 会話の行は PC ごとに分かれたままで、つなぎはセッションのコンテナの行の moved_from（元の PC）だけが持つ

type ContainerRow = ListRow<"session_containers.list">;
type Containers = readonly ContainerRow[];

const rowAt = (containers: Containers, sessionId: string, machineId: string): ContainerRow | undefined => containers.find((c) => c.session_id === sessionId && c.machine_id === machineId);

/** 別の PC へ移したセッションの、元の PC に残る行か（取りやめた移す先の行も当たる）。残る分を削除している途中も含む */
export const isMovedRow = (container: Pick<ContainerRow, "state" | "moved_to">): boolean => container.state === "moved" || container.moved_to !== undefined;

/** 今のセッションの行でないか。移動済みの行（取りやめた移す先を含む）と、移す準備の途中の移す先の行が当たる。同じセッションの行は、ほかに 1 つだけ残る @internal */
export const isMovedAway = (container: ContainerRow, containers: Containers): boolean =>
  isMovedRow(container) || containers.some((c) => c.session_id === container.session_id && c.moving_to === container.machine_id);

/** セッションの今の行。別の PC へ移していれば、移した先のもの。もう無ければ undefined */
export const currentContainer = (containers: Containers, sessionId: string): ContainerRow | undefined => containers.find((c) => c.session_id === sessionId && !isMovedAway(c, containers));

/** 移した先の会話の前に、元の PC の会話をつなぐ。何度も移していれば、moved_from を順にたどる。つながらない会話は、そのまま残す */
export function joinMoved(conversations: readonly Conversation[], containers: Containers): readonly Conversation[] {
  const left = new Set(conversations);
  const joined = new Map<Conversation, Conversation>();
  const talksAt = (sessionId: string, machineId: string) => [...left].filter(({ row }) => row.container_id === sessionId && row.machine_id === machineId);
  for (const here of containers) {
    if (here.moved_from === undefined || isMovedAway(here, containers)) continue;
    for (const talk of talksAt(here.session_id, here.machine_id)) {
      let whole = talk;
      // 元の PC へ戻したセッションは、moved_from が互いを指す
      const seen = new Set<string>([here.machine_id]);
      for (let from: string | undefined = here.moved_from; from !== undefined && !seen.has(from); from = rowAt(containers, here.session_id, from)?.moved_from) {
        seen.add(from);
        // 移した先は同じ ID の会話を続ける。続きの会話から始まっていれば、その前の会話へつなぐ
        const first = whole.earlier[0] ?? whole.row;
        const candidates = talksAt(here.session_id, from);
        const holding = (id: string | null | undefined) => candidates.find(({ row, earlier }) => [...earlier, row].some((one) => one.session_id === id));
        const before = holding(first.session_id) ?? holding(first.continues);
        if (before === undefined) continue;
        left.delete(before);
        whole = { row: whole.row, earlier: [...before.earlier, before.row, ...whole.earlier], expired: before.expired };
      }
      joined.set(talk, whole);
    }
  }
  return conversations.flatMap((one) => (left.has(one) ? [joined.get(one) ?? one] : []));
}

/** その URL の会話の、今の場所。別の PC へ移したセッションなら、移した先の今の会話にする。移した先に会話がまだ無ければ、元の PC のまま */
export function currentPlaceIn(feed: Pick<SessionFeed, "rows" | "containers" | "followsMoves">, place: Place): Place {
  const linked = currentPlaceOf(feed.rows, place);
  if (!feed.followsMoves) return linked;
  const here = currentContainer(feed.containers, place.container_id);
  if (here === undefined || here.machine_id === linked.machine_id) return linked;
  const talk = feed.rows.find(({ row, isCurrent }) => isCurrent && row.machine_id === here.machine_id && row.container_id === here.session_id)?.row;
  return talk === undefined ? linked : { machine_id: talk.machine_id, container_id: talk.container_id, session_id: talk.session_id };
}
