import { orderableItems, sameOrder } from "@nd-factory/contracts/queue-order";
import { useEffect, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { AskDialog } from "../shared/settings-parts.tsx";
import type { SessionQueue } from "./queue-view.ts";

// 進捗のパネルの順番待ちの並び順（#1580。docs/nd-factory/detail/local-conversation.md の「順番待ちの並び順」）。動かした順をすぐ見せ、API と nd ランタイムを通して
// NDF の計画へ渡す。NDF が受けたら、届いたキューの並び（NDF が返した並び）に合わせる。渡せなければ元の順へ戻し、理由を出す。
// 戻せる操作なので、確認のダイアログを出さない（.ndf/policy.md）。照合できない間の押下で人に聞くダイアログ（#687）だけは、進捗のパネルに置く

type ContainerRow = ListRow<"session_containers.list">;
type MachineRow = ListRow<"machines.list">;

/** 結果が届くのを待つ上限（ミリ秒）。nd ランタイムはハートビートごとに受け、打った結果を次のハートビートで送る。過ぎたら元の順へ戻す */
const RESULT_WAIT_MS = 3 * 60_000;

/** 並び順を動かせない理由。動かせるときは null */
export type OrderBlock = "not_owner" | "offline" | "machine" | "halted" | "unsupported";

/**
 * 並び順を動かせるか。セッションの持ち主（自分のマシンの行が読める）だけが、動いているセッションで、端末とマシンがつながっていて、
 * コンテナの NDF が並び順を受けるときに動かせる。どれかが欠ければ、動かす手を出さない
 */
export function orderBlock({ online, machine, container, halted, queue }: { online: boolean; machine: MachineRow | null; container: ContainerRow | null; halted: boolean; queue: SessionQueue | null }): OrderBlock | null {
  if (machine === null || container === null) return "not_owner";
  if (!online) return "offline";
  if (machine.state !== "online" || machine.paused) return "machine";
  if (halted || container.state !== "running") return "halted";
  return queue?.order === true ? null : "unsupported";
}

/** 進捗のパネルへ渡す、並び順の様子と動かし方 */
export type QueueOrdering = {
  /** フロントで動かし、NDF の結果がまだ届いていない並び（リポジトリごとの名前の並び） */
  orders: ReadonlyMap<string, readonly string[]>;
  /** 渡せなかった理由の文。無ければ null */
  problem: string | null;
  move: (repo: string, names: readonly string[]) => void;
  /** 並び順を渡す操作。照合できない間に聞く中身を OrderAskDialog が出す */
  action: SettingsAction;
};

/** 動かした並び。orderId は API が受けた指示の ID で、受ける前は null。at は動かした時刻 */
type Moved = { repo: string; names: readonly string[]; orderId: string | null; at: number };

const NO_ORDERS: ReadonlyMap<string, readonly string[]> = new Map();

/**
 * 並び順の様子。block が null でなければ、動かす手を出さない（null を返す）。receivedAt は最後に届いたキューの時刻で、NDF が受けた後の並びかを見分ける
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
  const order = container?.queue_order ?? null;
  const nowMs = io.clock.epochMs();

  const fail = (reason: string) => {
    setMoved(null);
    setProblem(t("local.queue.order.failed", { reason }));
  };
  // API が断ったか、送れなかった
  const refused = moved !== null && moved.orderId === null && !action.busy && action.note?.alert === true ? t(action.note.key) : null;
  // nd ランタイムが打った結果。NDF が受けたら、その後に届いたキューで動かした並びをやめる
  const result = moved === null || order === null || order.order_id !== moved.orderId ? null : order;
  const current = moved === null || queue === null ? null : orderableItems(queue, moved.repo).map((item) => item.name);
  const settled = result?.state === "applied" && receivedAt !== null && receivedAt > result.at;
  const reflected = current !== null && moved !== null && moved.orderId !== null && sameOrder(current, moved.names);
  const late = moved !== null && nowMs - moved.at > RESULT_WAIT_MS && result?.state !== "applied";
  useEffect(() => {
    if (refused !== null) fail(refused);
    else if (result?.state === "failed") fail(result.problem ?? t("local.queue.order.unknown"));
    else if (late) fail(t("local.queue.order.unknown"));
    else if (settled || reflected) setMoved(null);
    // fail と t は描くたびに作り直すが、決める値（理由と結果）が変わったときだけ動けばよいので、依存に入れない
  }, [refused, result?.state, result?.problem, late, settled, reflected]);

  if (block !== null) return null;
  return {
    orders: moved === null ? NO_ORDERS : new Map([[moved.repo, moved.names]]),
    problem,
    action,
    move: (repo, names) => {
      const at = io.clock.epochMs();
      setProblem(null);
      setMoved({ repo, names, orderId: null, at });
      action.run("session_queue_order.update", { repo, names: [...names] }, { ids: { machine_id: machineId, session_id: container?.session_id ?? "" } }, "local.queue.order.sending", (item) =>
        setMoved((now) => (now !== null && now.at === at ? { ...now, orderId: String(item["order_id"]) } : now)),
      );
    },
  };
}

/** 照合できない間に並び順を渡そうとしたとき、送るかを聞くダイアログ（#687）。並び順を変える前の確認ではない */
export function OrderAskDialog({ ordering }: { ordering: QueueOrdering }) {
  return <AskDialog action={ordering.action} />;
}
