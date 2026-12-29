import { collectOnce, type CollectorContext, type CollectUnavailable, type CollectResult, type Cursor, sizeCursor, splitProbes, SWEEP_EVERY_MS, sweepOnce } from "../collect.ts";
import { carryOverContainers, type Conv, scanContainers } from "../conversations.ts";
import type { DevRead } from "../dev-container-relay.ts";
import { rangeKeyOf } from "../pause-ranges.ts";
import { updateState } from "../state.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Pauses } from "./pauses.ts";
import type { Readings } from "./readings.ts";

// 会話のチャンクの回の頭の読み取り。コンテナを 1 回読み、会話の一覧と増えた分を読み取りの値（readings.ts）へ写す

export type ChunkCollectionDeps = {
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly pauses: Pauses;
  /** 会話の一覧を読み直した */
  readonly onScanned: () => Promise<void>;
  /** 問いと文の受け渡しの状態を読み直した */
  readonly onCollected: () => Promise<void>;
  /** Docker につながらない */
  readonly onDockerLost: () => void;
};

/** この回に読む位置と、大きさだけを確かめる会話ログ（パスから、コンテナの ID） */
function planRead(readings: Readings, pauses: Pauses, previousConvs: readonly Conv[]): { probed: Map<string, string>; wanted: Cursor[] } {
  const cursors: Cursor[] = [...new Set(previousConvs.map((conv) => conv.record))]
    .sort((a, b) => a.last_sent_at - b.last_sent_at)
    .map((rec) => ({ container_id: rec.container_id, path: rec.path, device: rec.dev, inode: rec.ino, offset: rec.sent_offset }));
  const logPaths = [
    ...[...new Set([...readings.records, ...previousConvs.map((conv) => conv.record)])].map((r) => ({ container_id: r.container_id, path: r.path })),
    ...pauses.ranges().flatMap((range) => (range.paths ?? []).map((path) => ({ container_id: range.container_id, path }))),
  ];
  const probed = new Map(
    logPaths.filter((r) => pauses.needsProbe(rangeKeyOf(r.container_id, r.path))).map((r) => [r.path, r.container_id]),
  );
  // 大きさだけを見る行は本文を返さず量の上限に当たらないので、先に並べる
  return { probed, wanted: [...[...probed].map(([path, containerId]) => sizeCursor(containerId, path)), ...cursors] };
}

/** 1 日に 1 回、消したコンテナのディレクトリを片付ける */
function createSweep({ dir, log, now }: RunBase, collector: CollectorContext, readings: Readings): () => Promise<void> {
  /** 後片付けを最後に試した時刻（メモリ）。失敗した後も 24 時間は打ち直さない */
  let lastSweepTriedAtMs: number | null = null;
  return async (): Promise<void> => {
    const sweepRef = Math.max(readings.lastSweptAtMs ?? Number.NEGATIVE_INFINITY, lastSweepTriedAtMs ?? Number.NEGATIVE_INFINITY);
    if (readings.collectorState !== "running" || now() - sweepRef < SWEEP_EVERY_MS) return;
    lastSweepTriedAtMs = now();
    const removed = await sweepOnce(collector, now(), null);
    if (removed === null) return;
    readings.lastSweptAtMs = now();
    const sweptAt = readings.lastSweptAtMs;
    await updateState(dir, (state) => ({ ...state, last_sweep_at: sweptAt }));
    if (removed.length > 0) log("containers_swept", { count: removed.length });
  };
}

/** 返す関数は、チャンクの回の頭に 1 回だけ呼ぶ */
export function createChunkCollection(base: RunBase, { collector, readings, dev, pauses, onScanned, onCollected, onDockerLost }: ChunkCollectionDeps): () => Promise<void> {
  const { keep, log, persist } = base;
  const sweepIfDue = createSweep(base, collector, readings);
  let recordsChanged = false;
  keep(() => {
    recordsChanged = false;
    return {};
  });

  /** 収集コンテナの様子と、この回に読めた質問・発言の状態を持つ。収集コンテナを読めなかった回は、その分を前の値のままにする */
  const noteCollected = (result: CollectResult | CollectUnavailable, devIds: ReadonlySet<string>, devReads: readonly DevRead[]): void => {
    readings.collectorOk = !("unavailable" in result);
    readings.collectorState = "unavailable" in result ? result.unavailable : "running";
    if (!("unavailable" in result)) {
      readings.collectorLast = result;
    } else if (result.unavailable !== "not_used" && result.unavailable !== "opening") log("collector_unavailable", { reason: "failure" in result ? result.failure : result.unavailable });
    // ハートビートの間に Docker が終わって戻ることがある。次のハートビートで、止まったセッションと収集コンテナを見直す
    if (readings.collectorState === "docker_unavailable") {
      onDockerLost();
    }
    readings.devUnread = new Set(devReads.flatMap((read) => (read.fresh ? [] : [read.containerId])));
    const ofCollector = ({ container_id }: { container_id: string }): boolean => !devIds.has(container_id);
    const collected = "unavailable" in result ? { questions: readings.questions.filter(ofCollector), messages: readings.messageStates.filter(ofCollector) } : result;
    readings.questions = [collected, ...devReads.map((read) => read.result)].flatMap((r) => r.questions ?? []);
    readings.messageStates = [collected, ...devReads.map((read) => read.result)].flatMap((r) => r.messages ?? []);
  };

  /** 読めた所の会話の一覧を読み直し、終わった会話ログの送り切る残りを決める。読めなかった所の会話の一覧は、前に読めたもののままにする */
  const rescanContainers = async (previousConvs: readonly Conv[], devIds: ReadonlySet<string>, devReads: readonly DevRead[], reads: CollectResult["reads"]): Promise<void> => {
    const sources = [...(readings.collectorLast === null ? [] : [readings.collectorLast]), ...devReads.map((read) => read.result)];
    readings.containerScan = scanContainers(
      { op: "collect", containers: sources.flatMap((r) => r.containers), sessions: sources.flatMap((r) => r.sessions), statuses: sources.flatMap((r) => r.statuses), reads },
      {
        records: readings.records,
        onRecordsChanged: () => {
          recordsChanged = true;
        },
      },
    );
    await onScanned();
    // セッションファイルが消えた会話ログも、送っていない分が残る間は送り切る（ラッパーは終わるときにセッションファイルを消す）。表示をやめた開発コンテナの残りは送らない
    const active = new Set(devReads.map((read) => read.containerId));
    const sendable = previousConvs.filter((conv) => !devIds.has(conv.containerId) || active.has(conv.containerId));
    readings.containerDraining = carryOverContainers(sendable, readings.containerScan.convs, readings.records, reads, readings.containerScan.noRelayPaths);
    if (recordsChanged) await persist();
    for (const item of readings.containerScan.rejected) log("session_not_read", { session_id: item.containerId, conversation_id: item.sessionId, reason: item.reason });
  };

  /**
   * 収集コンテナへ `collect` の `docker exec` を 1 回打ち、増えた分を会話ログの記録に結びつける。
   * 使えない回は位置を進めない（増えた分を持たない）
   */
  const collect = async (): Promise<void> => {
    const previousConvs = [...readings.containerDraining, ...(readings.containerScan?.convs ?? [])];
    const { probed, wanted } = planRead(readings, pauses, previousConvs);
    const changedSince = pauses.changedSince();
    const devIds = new Set(dev.relay.choices().map((c) => c.container_id));
    const [result, devReads] = await Promise.all([
      collectOnce(collector, wanted.filter((c) => !devIds.has(c.container_id)), undefined, changedSince),
      dev.relay.collect(dev.added(), wanted.filter((c) => devIds.has(c.container_id)), changedSince),
    ]);
    noteCollected(result, devIds, devReads);
    await onCollected();
    const fresh = [...("unavailable" in result ? [] : [result]), ...devReads.flatMap((read) => (read.fresh ? [read.result] : []))];
    readings.containerChanged = new Map(fresh.flatMap((r) => r.changed_logs ?? []).map((c) => [c.container_id, c.logs]));
    const { probes, reads } = splitProbes(fresh.flatMap((r) => r.reads));
    const freshIds = new Set(devReads.flatMap((read) => (read.fresh ? [read.containerId] : [])));
    readings.containerProbes = new Map();
    for (const [path, containerId] of probed) if (devIds.has(containerId) ? freshIds.has(containerId) : readings.collectorOk) readings.containerProbes.set(path, probes.get(path) ?? { kind: "unreadable" });
    if (!readings.collectorOk && devIds.size === 0) {
      for (const conv of previousConvs) conv.fetched = null;
    } else {
      await rescanContainers(previousConvs, devIds, devReads, reads);
      readings.noteSkills(reads);
    }
    await sweepIfDue();
  };

  return collect;
}
