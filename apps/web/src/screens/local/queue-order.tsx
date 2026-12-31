import { orderableItems, sameOrder } from "@nd-factory/contracts/queue-order";
import { useEffect, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { reasonKey, type Translator } from "../../i18n/translate.ts";
import type { RefusalNext } from "../shared/refusal-next.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { AskDialog } from "../shared/settings-parts.tsx";
import type { SessionQueue } from "./queue-view.ts";

// 進捗のパネルの順番待ちの並び順（#1580。docs/nd-factory/detail/local-conversation.md の「順番待ちの並び順」）。動かした順をすぐ見せ、API と nd ランタイムを通して
// NDF の計画へ渡す。NDF が受けたら、届いたキューの並び（NDF が返した並び）に合わせる。渡せなければ元の順へ戻し、理由を出す。
// できるようになれば通る理由（PC がつながっていない・版が古い）で断られたら、並べた順を残し、理由と次の一手を出す。
// 戻せる操作なので、確認のダイアログを出さない（.ndf/policy.md）。照合できない間の押下で人に聞くダイアログ（#687）だけは、進捗のパネルに置く

type ContainerRow = ListRow<"session_containers.list">;
type MachineRow = ListRow<"machines.list">;

/** 結果が届くのを待つ上限（ミリ秒）。nd ランタイムはハートビートごとに受け、打った結果を次のハートビートで送る。過ぎたら元の順へ戻す */
const RESULT_WAIT_MS = 3 * 60_000;

/** 並び順を渡せない理由。渡せるときは null */
export type OrderBlock = "not_owner" | "offline" | "machine" | "halted" | "unsupported";

/**
 * 並び順を渡せるか。セッションの持ち主（自分のマシンの行が読める）だけが、動いているセッションで、端末とマシンがつながっていて、
 * コンテナの NDF が並び順を受けるときに渡せる
 */
export function orderBlock({ online, machine, container, halted, queue }: { online: boolean; machine: MachineRow | null; container: ContainerRow | null; halted: boolean; queue: SessionQueue | null }): OrderBlock | null {
  if (machine === null || container === null) return "not_owner";
  if (!online) return "offline";
  if (machine.state !== "online" || machine.paused) return "machine";
  if (halted || container.state !== "running") return "halted";
  return queue?.order === true ? null : "unsupported";
}

/** できるようになれば通る理由なので、動かす手を出し、押した所に理由と次の一手を出すもの。ほかの理由では動かす手を出さない */
const LATER: ReadonlySet<OrderBlock> = new Set<OrderBlock>(["machine", "unsupported"]);
const ORDER_UNAVAILABLE = reasonKey("order_unavailable");

/** 断られたが、残してある並び。押すまで渡さない */
type HeldOrder = {
  reason: string;
  /** 次の一手。null は、NDF が古い（セッションを再開すると新しくなる） */
  next: RefusalNext | null;
  again: () => void;
  /** 元の順に戻す */
  restore: () => void;
};

/** 進捗のパネルへ渡す、並び順の様子と動かし方 */
export type QueueOrdering = {
  /** フロントで動かし、NDF の結果がまだ届いていない並び（リポジトリごとの名前の並び） */
  orders: ReadonlyMap<string, readonly string[]>;
  /** 渡せなかった理由の文。無ければ null */
  problem: string | null;
  held: HeldOrder | null;
  move: (repo: string, names: readonly string[]) => void;
  /** 並び順を渡す操作。照合できない間に聞く中身を OrderAskDialog が出す */
  action: SettingsAction;
};

/** 動かした並び。orderId は API が受けた指示の ID で、受ける前は null。at は動かした時刻 */
type Moved = { repo: string; names: readonly string[]; orderId: string | null; at: number };

const NO_ORDERS: ReadonlyMap<string, readonly string[]> = new Map();

/** API が断ったか、送れなかった。isHeld は、並べた順を残して、もう一度渡せるようにするもの */
type Rejection = { note: NonNullable<SettingsAction["note"]>; isHeld: boolean };

function rejectionOf(moved: Moved | null, { busy, note }: SettingsAction): Rejection | null {
  if (moved === null || moved.orderId !== null || busy || note?.alert !== true) return null;
  return { note, isHeld: note.refused !== undefined || note.key === ORDER_UNAVAILABLE };
}

/** 動かした並びの行方を決めるもの。order は nd ランタイムが打った最後の結果、current は届いたキューの今の並び */
type Progress = { rejection: Rejection | null; order: ContainerRow["queue_order"] | null; current: readonly string[] | null; receivedAt: string | null; nowMs: number };

/** 動かした並びをやめるとき。failure は渡せなかった理由の文で、NDF が受けたなら null。まだ待つか、並べた順を残すなら、全体が null */
function endingOf(moved: Moved, { rejection, order, current, receivedAt, nowMs }: Progress, t: Translator): { failure: string | null } | null {
  if (rejection !== null && !rejection.isHeld) return { failure: t(rejection.note.key) };
  const result = order?.order_id === moved.orderId ? order : null;
  if (result?.state === "failed") return { failure: result.problem ?? t("local.queue.order.unknown") };
  if (rejection === null && result?.state !== "applied" && nowMs - moved.at > RESULT_WAIT_MS) return { failure: t("local.queue.order.unknown") };
  // NDF が受けたら、その後に届いたキューで動かした並びをやめる
  const isSettled = result?.state === "applied" && receivedAt !== null && receivedAt > result.at;
  const isReflected = moved.orderId !== null && current !== null && sameOrder(current, moved.names);
  return isSettled || isReflected ? { failure: null } : null;
}

/** 待つ間に入れ替わった顔ぶれ（current）へ、並べた順を当て直す。見せている並び（withOrders）と同じ決まり */
const reapplied = (names: readonly string[], current: readonly string[]): string[] => [...names.filter((name) => current.includes(name)), ...current.filter((name) => !names.includes(name))];

/**
 * 並び順の様子。動かす手を出さないときは null を返す。receivedAt は最後に届いたキューの時刻で、NDF が受けた後の並びかを見分ける
 */
export function useQueueOrder(
  client: RouteClient<"R17">,
  io: ScreenIo,
  { machineId, container, queue, receivedAt, block }: { machineId: string; container: ContainerRow | null; queue: SessionQueue | null; receivedAt: string | null; block: OrderBlock | null },
): QueueOrdering | null {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: "", failed: "local.queue.order.unknown" });
  const [moved, setMoved] = useState<Moved | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const current = moved === null || queue === null ? null : orderableItems(queue, moved.repo).map((item) => item.name);
  const rejection = rejectionOf(moved, action);
  const ending = moved === null ? null : endingOf(moved, { rejection, order: container?.queue_order ?? null, current, receivedAt, nowMs: io.clock.epochMs() }, t);
  const failure = ending?.failure ?? null;
  useEffect(() => {
    if (ending === null) return;
    setMoved(null);
    if (failure !== null) setProblem(t("local.queue.order.failed", { reason: failure }));
    // ending と t は描くたびに作り直すが、決める値（終わったかと理由）が変わったときだけ動けばよいので、依存に入れない
  }, [ending === null, failure]);

  if (block !== null && !LATER.has(block)) return null;
  const move = (repo: string, names: readonly string[]) => {
    const at = io.clock.epochMs();
    setProblem(null);
    setMoved({ repo, names, orderId: null, at });
    action.run("session_queue_order.update", { repo, names: [...names] }, { ids: { machine_id: machineId, session_id: container?.session_id ?? "" } }, "local.queue.order.sending", (item) =>
      setMoved((now) => (now !== null && now.at === at ? { ...now, orderId: String(item["order_id"]) } : now)),
    );
  };
  return {
    orders: moved === null ? NO_ORDERS : new Map([[moved.repo, moved.names]]),
    problem,
    action,
    held:
      moved === null || rejection?.isHeld !== true
        ? null
        : {
            reason: t(rejection.note.key),
            next: rejection.note.refused?.next ?? null,
            again: () => move(moved.repo, current === null ? moved.names : reapplied(moved.names, current)),
            restore: () => setMoved(null),
          },
    move,
  };
}

/** 照合できない間に並び順を渡そうとしたとき、送るかを聞くダイアログ（#687）。並び順を変える前の確認ではない */
export function OrderAskDialog({ ordering }: { ordering: QueueOrdering }) {
  return <AskDialog action={ordering.action} />;
}
