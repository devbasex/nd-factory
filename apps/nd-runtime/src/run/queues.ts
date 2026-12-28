import { join } from "node:path";
import type { HeartbeatContainers, HeartbeatQueue, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "../command.ts";
import { type ConcurrencySettings, loadOf, readDockerMemory } from "../concurrency.ts";
import { createQueueOrderRunner } from "../queue-orders.ts";
import { type IssueFacts, newIssueFacts, type SavedTitles, savedTitlesFile, titlesToSave } from "../session-queues.ts";
import { createStandby } from "../session-standby.ts";
import { readTextOrNull, writeSmall } from "../state.ts";
import type { Storage } from "./storage.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Notices } from "./notices.ts";
import type { Sessions } from "./sessions.ts";

// セッションのキュー（NDF のスーパーバイザーの計画）の読み取りと、同時実行の上限・並び順・待機モード

/** 起動し直しても残す Issue の題（状態ディレクトリの中。session-queues.md の「セッションのキュー」） */
const TITLES_FILE = "issue-titles.json";

/** 残しておいた題。無いか、読めないか、別の版が書いた形なら空から始める */
async function readSavedTitles(dir: string): Promise<Map<string, SavedTitles>> {
  try {
    return new Map(Object.entries(savedTitlesFile.parse(JSON.parse((await readTextOrNull(join(dir, TITLES_FILE))) ?? "{}"))));
  } catch {
    return new Map();
  }
}

export type Queues = ReturnType<typeof createQueues>;

export type QueuesDeps = {
  readonly docker: CommandRunner;
  readonly sessions: Sessions;
  readonly notices: Notices;
  readonly storage: Storage;
  /** 次の間隔を待たずに、コンテナの中の `ndf` の様子を読む */
  readonly readSoon: () => void;
};

export function createQueues({ dir, log, now, signal, status }: RunBase, { docker, sessions, notices, storage, readSoon }: QueuesDeps) {
  const { jobs, manager: sessionContainers } = sessions;
  /** フロントで決めた順番待ちの並び順の受け渡し（#1580）。結果は次のハートビートで送る。打ち終えたら、NDF が返す並びを次の間隔を待たずに読む */
  const queueOrders = createQueueOrderRunner({
    jobs,
    isRunning: sessions.isRunning,
    signal,
    onDone: readSoon,
  });
  /** 最後に読んだセッションのキュー（セッションの ID ごと）と、最後に 2xx を受けたその値（メモリ。起動の後に 1 回は送る） */
  const sessionQueues = new Map<string, SessionQueue>();
  const sentQueues = new Map<string, string>();
  /** Issue の題と、止まった実行が済んだか。前の回に読めなかった理由も持つ（セッションの ID ごと） */
  const issueFacts = new Map<string, IssueFacts>();
  /** 状態ディレクトリに残す題（セッションの ID ごと。止まったセッションの分も持つ）と、最後に書いた中身。初めて読むまでは null */
  let savedTitles: Map<string, SavedTitles> | null = null;
  let titlesWritten = "";
  /** 持ち主がフロントで詳細を開いている実行（最後のハートビートの応答。#1371）。そのセッションの読み取りで、その 1 件の工程ごとの経過を先に読む */
  let queueViewed: HeartbeatResponse["queue_run_viewed"] = undefined;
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
  /** 動いているセッションのコンテナのキューを、1 つずつ読む。読めなかったコンテナは前の値のまま */
  const readQueues = async (at: number): Promise<boolean> => {
    const { sessions: listed } = await sessionContainers.state();
    const running = (listed ?? []).filter((s) => s.state === "running");
    /** 一時停止で凍っていて、最後に読めた値を残すセッション。読む間に凍ったものも足す */
    const paused = new Set<string>((listed ?? []).flatMap((s) => (s.state === "paused" ? [s.session_id] : [])));
    const saved = (savedTitles ??= await readSavedTitles(dir));
    let changed = false;
    const read = new Map<string, SessionQueue | null>();
    for (const { session_id } of running) {
      const known = issueFacts.get(session_id) ?? newIssueFacts(saved.get(session_id));
      issueFacts.set(session_id, known);
      const mask = await sessionContainers.maskOf(session_id);
      const viewed = queueViewed?.session_id === session_id ? queueViewed : null;
      const found = mask === null ? null : await jobs.read_queue({ session_id, now: at, facts: known, viewed });
      if ((found === null || found.queue === null || found.problems.length > 0) && (await sessionContainers.isPaused(session_id))) {
        paused.add(session_id);
        continue;
      }
      for (const reason of found?.problems ?? []) log("session_queue_not_read", { session_id, reason });
      // 読む間に本体が変えた値（シークレットを渡し直した時刻と、置き場の外と分かった会話）は、本体のものを残す
      const facts = { ...(found?.facts ?? known), secretsAt: known.secretsAt, talksOutside: known.talksOutside };
      issueFacts.set(session_id, facts);
      const queue = found?.queue ?? null;
      read.set(session_id, queue);
      saved.set(session_id, titlesToSave(facts));
      if (queue === null || JSON.stringify(queue) === JSON.stringify(sessionQueues.get(session_id))) continue;
      sessionQueues.set(session_id, queue);
      changed = true;
    }
    for (const session_id of sessionQueues.keys()) if (!paused.has(session_id) && !running.some((s) => s.session_id === session_id)) sessionQueues.delete(session_id);
    for (const session_id of issueFacts.keys()) if (!read.has(session_id) && !paused.has(session_id)) issueFacts.delete(session_id);
    for (const session_id of appliedLimits.keys()) if (!read.has(session_id) && !paused.has(session_id)) appliedLimits.delete(session_id);
    // 一覧を読めなかった回は、消えたセッションとみなさない
    if (listed !== undefined) for (const session_id of saved.keys()) if (!listed.some((s) => s.session_id === session_id)) saved.delete(session_id);
    const titles = JSON.stringify(Object.fromEntries(saved));
    // 書けなければ覚えるのはメモリだけにし、次の回に書き直す
    if (titles !== titlesWritten && (await writeSmall(join(dir, TITLES_FILE), titles))) titlesWritten = titles;
    await balanceQueues(read);
    return changed;
  };
  /** 同時実行の上限を割り振り、変わったコンテナのキューに伝える（runner.md の「同時実行の上限」） */
  const balanceQueues = async (read: ReadonlyMap<string, SessionQueue | null>): Promise<void> => {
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
    /** キューを読む。変わったものがあれば真 */
    read: readQueues,
    observeStandby,
    /** シークレットを渡し直した。前の組で読めなかった題を、次の間隔を待たずに読み直す */
    secretsPlaced: (sessionId: string): void => {
      const known = issueFacts.get(sessionId);
      if (known === undefined) return;
      known.secretsAt = now();
      readSoon();
    },
    touched: standby.touched,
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
