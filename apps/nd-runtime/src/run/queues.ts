import type { HeartbeatContainers, HeartbeatQueue, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "../command.ts";
import { type ConcurrencySettings, loadOf, readDockerMemory } from "../concurrency.ts";
import { createQueueOrderRunner } from "../queue-orders.ts";
import { createStandby } from "../session-standby.ts";
import type { Storage } from "./storage.ts";
import { tellSubProblems } from "../sub-problems.ts";
import type { RefusalNotices } from "../refusal-notices.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Notices } from "./notices.ts";
import { createQueueReadings, keepOnly, type QueueRound } from "./queue-readings.ts";
import type { Sessions } from "./sessions.ts";

// セッションのキュー（NDF のスーパーバイザーの計画）の読み取りと、同時実行の上限・並び順・待機モード

export type Queues = ReturnType<typeof createQueues>;

export type QueuesDeps = {
  readonly docker: CommandRunner;
  readonly sessions: Sessions;
  readonly notices: Notices;
  readonly storage: Storage;
  /** 次の間隔を待たずに、コンテナの中の `ndf` の様子を読む */
  readonly readSoon: () => void;
  /** 会話へ、理由と次にすることを 1 回だけ知らせる */
  readonly tellRefusal: RefusalNotices["tell"];
};

export function createQueues(base: RunBase, { docker, sessions, notices, storage, readSoon, tellRefusal }: QueuesDeps) {
  const { log, now, signal, status } = base;
  const { jobs, manager: sessionContainers } = sessions;
  /** フロントで決めた順番待ちの並び順の受け渡し（#1580）。結果は次のハートビートで送る。打ち終えたら、NDF が返す並びを次の間隔を待たずに読む */
  const queueOrders = createQueueOrderRunner({
    jobs,
    isRunning: sessions.isRunning,
    signal,
    onDone: readSoon,
  });
  /** 持ち主がフロントで詳細を開いている実行（最後のハートビートの応答。#1371）。そのセッションの読み取りで、その 1 件の工程ごとの経過を先に読む */
  let queueViewed: HeartbeatResponse["queue_run_viewed"] = undefined;
  const readings = createQueueReadings(base, sessions, () => queueViewed);
  const { queues: sessionQueues, issueFacts } = readings;
  /** 最後に 2xx を受けたセッションのキュー（セッションの ID ごと。メモリ。起動の後に 1 回は送る） */
  const sentQueues = new Map<string, string>();
  /** 待機モード（session-restarts.md の「待機モード」）。一時停止の間は測らない */
  const standby = createStandby(sessionContainers);
  const observeStandby = (containers: HeartbeatContainers | undefined): void => {
    if (status.paused || containers?.sessions === undefined) return;
    standby.observe(containers.sessions, sessionQueues, notices.reported().map(({ session }) => session), now());
  };
  const changedQueues = (): HeartbeatQueue[] => [...sessionQueues].flatMap(([session_id, queue]) => (sentQueues.get(session_id) === JSON.stringify(queue) ? [] : [{ session_id, queue }]));
  /** 持ち主が決めた同時実行の上限（ハートビートの応答）。受けるまでは割り振らない */
  let concurrencySettings: ConcurrencySettings | null = null;
  /** 各コンテナのスーパーバイザーに伝えた上限と、最後にスロットを渡したコンテナ（メモリ。読めなかったコンテナの数え方にだけ使う） */
  const appliedLimits = new Map<string, number>();
  let lastAllotted: string | null = null;
  /** 同時実行の上限を割り振り、変わったコンテナのキューに伝える（runner.md の「同時実行の上限」） */
  const balanceQueues = async ({ read, kept }: QueueRound): Promise<void> => {
    keepOnly(appliedLimits, kept);
    if (concurrencySettings === null || read.size === 0) return;
    // 読めなかったコンテナは、前に読めたキューの上限を使っているとみなす
    const loads = [...read].map(([id, queue]) => (queue === null ? { ...loadOf(id, null), limit: sessionQueues.get(id)?.concurrency ?? null } : loadOf(id, queue)));
    const allotted = await jobs.allot_slots({ settings: concurrencySettings, memory_bytes: await readDockerMemory(docker, signal), storage_stage: storage.stage(), loads, previous: appliedLimits, last: lastAllotted });
    lastAllotted = allotted.last;
    for (const load of loads) {
      const limit = allotted.limits.get(load.id);
      if (load.running === null || !load.planned || limit === undefined || limit === load.limit) continue;
      const applied = await jobs.limit_queue({ session_id: load.id, limit, command: read.get(load.id)?.command ?? "supervisor" });
      if (applied === "applied") appliedLimits.set(load.id, limit);
      else if (applied === "failed" && !(await sessionContainers.isPaused(load.id))) log("queue_concurrency_not_set", { reason: "failed" });
    }
  };

  return {
    issueFacts,
    readSoon,
    /** 最後に読んだ計画の、実行中の `ndf run` の数。読んでいないか分からなければ null */
    runningOf: (sessionId: string): number | null => sessionQueues.get(sessionId)?.running ?? null,
    /** キューを読む。変わったものがあれば真 */
    read: async (at: number): Promise<boolean> => {
      const round = await readings.read(at);
      await balanceQueues(round);
      // 会話へ置くのを待たず、キューの送信を遅らせない。置けなければ、次に読んだときに試し直す
      void tellSubProblems(round.read, tellRefusal).catch(() => log("sub_problems_not_told"));
      return round.changed;
    },
    observeStandby,
    /** シークレットを渡し直した。前の組で読めなかった題を、次の間隔を待たずに読み直す */
    secretsPlaced: (sessionId: string): void => {
      const known = issueFacts.get(sessionId);
      if (known === undefined) return;
      known.secretsAt = now();
      readSoon();
    },
    touched: standby.touched,
    /** 最後に読んだキュー（セッションの ID ごと） */
    all: (): ReadonlyMap<string, SessionQueue> => sessionQueues,
    /** 最後に読んだキューを、変わっていなくても次のハートビートで送る */
    resend: (sessionId: string): void => void sentQueues.delete(sessionId),
    /** 再開した後に読んだ値は、止まる前と同じでも送る。フロントは、再開の後に届くまで中断のまま出す */
    restarted: (sessionId: string): void => {
      sessionQueues.delete(sessionId);
      sentQueues.delete(sessionId);
    },
    area: {
      unreported: () => !status.paused && changedQueues().length > 0,
      heartbeat: () => {
        const queues = status.paused ? [] : changedQueues();
        const orderResults = [...queueOrders.results()];
        return { ...(queues.length === 0 ? {} : { queues }), ...(orderResults.length === 0 ? {} : { queue_order_results: orderResults }) };
      },
      reported: (body) => {
        for (const { session_id, queue } of body.queues ?? []) sentQueues.set(session_id, JSON.stringify(queue));
        queueOrders.sent(body.queue_order_results ?? []);
      },
      heard: (response) => {
        // 開いた実行が替わったら、フロントの人が待っているので、次の間隔を待たずに読む
        if (response.queue_run_viewed !== undefined && JSON.stringify(response.queue_run_viewed) !== JSON.stringify(queueViewed)) readSoon();
        queueViewed = response.queue_run_viewed;
        if (!status.paused && response.queue_orders_wanted !== undefined) queueOrders.accept(response.queue_orders_wanted);
        if (response.concurrency !== undefined) concurrencySettings = response.concurrency;
      },
    } satisfies RunArea as RunArea,
  };
}
