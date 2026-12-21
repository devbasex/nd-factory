import type { QueueOrderResult, QueueOrderWanted } from "@nd-factory/contracts/machine-endpoint";
import { orderSupervisor } from "./ndf-runs.ts";
import { createSerialResults, type SerialResults } from "./serial-results.ts";
import { cloneFor, type SessionPlace } from "./session-approvals.ts";

// フロントで決めた順番待ちの並び順を、セッションのコンテナの中の `ndf supervisor --order` へ渡す（#1580。docs/nd-factory/detail/session-queues.md の「順番待ちの並び順」）。
// 指示はハートビートの応答で届き、結果は次のハートビートの要求に載せる。打った指示の ID を覚え、同じ指示を 2 回打たない。
// NDF が受けた後の並びは、周期のキューの読み取り（`ndf supervisor --status`）でフロントへ届く

/** 覚えておく、打った指示の ID の数。セッションの数の上限より多く取る */
const DONE_MAX = 200;

export type QueueOrderRunnerDeps = {
  /** 動いているセッションのコンテナ。無ければ null */
  sessionPlace: (containerId: string) => Promise<SessionPlace | null>;
  signal?: AbortSignal | undefined;
  /** 指示を 1 つ打ち終えた（送る結果ができた） */
  onDone: () => void;
};

/** 受け取った指示を、裏で 1 つずつ順に打つ。打った指示と、打っている途中の指示は受けない */
export type QueueOrderRunner = SerialResults<QueueOrderWanted, QueueOrderResult>;

const failed = (order: QueueOrderWanted, text: string): QueueOrderResult => ({ session_id: order.session_id, order_id: order.order_id, state: "failed", text });

/** 指示を 1 つ打つ。止める合図のほかでは投げない */
async function applyQueueOrder(order: QueueOrderWanted, place: SessionPlace | null, signal?: AbortSignal): Promise<QueueOrderResult> {
  if (place === null) return failed(order, "セッションのコンテナが動いていない");
  const clone = await cloneFor(place, order.github, signal);
  if (clone === null) return failed(order, `コンテナに origin が ${order.github} のクローンが無い`);
  const ran = await orderSupervisor(place.run("ndf"), clone.path, order.names, signal);
  if (ran.state === "ok") return { session_id: order.session_id, order_id: order.order_id, state: "applied", text: null };
  if (ran.state === "unusable") return failed(order, "このセッションの NDF は並び順を受けない");
  return failed(order, ran.text ?? "ndf が並び順を受けなかった");
}

export function createQueueOrderRunner(deps: QueueOrderRunnerDeps): QueueOrderRunner {
  const { signal } = deps;
  const done: string[] = [];
  return createSerialResults<QueueOrderWanted, QueueOrderResult>({
    idOf: (order) => order.order_id,
    skip: (order) => done.includes(order.order_id),
    run: async (order) => {
      const result = await applyQueueOrder(order, await deps.sessionPlace(order.session_id), signal);
      done.push(order.order_id);
      if (done.length > DONE_MAX) done.shift();
      return result;
    },
    signal,
    // 思わぬ失敗は打たなかったものとし（onProblem を渡さない）、次に受け取ったときに打ち直す
    onDone: deps.onDone,
  });
}
