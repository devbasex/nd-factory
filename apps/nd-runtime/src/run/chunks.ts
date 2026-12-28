import { chunkRequest, chunkResponse, STATUS_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import { BATCH_BODY_LIMIT, BATCH_MAX_CHUNKS } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { sendSigned } from "../client.ts";
import { collectOnce, type CollectorContext, type CollectUnavailable, type CollectResult, type Cursor, sizeCursor, splitProbes, SWEEP_EVERY_MS, sweepOnce } from "../collect.ts";
import { applyOutcome, carryOverContainers, type Conv, type PendingItem, readPending, scanContainers, slotOf, toChunkItem } from "../conversations.ts";
import type { DevRead } from "../dev-container-relay.ts";
import { rangeKeyOf } from "../pause-ranges.ts";
import { pickBatch } from "../schedule.ts";
import { updateState } from "../state.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { type Link, type Step, UNREADABLE } from "./link.ts";
import type { Pauses } from "./pauses.ts";
import type { Readings } from "./readings.ts";

// 会話のチャンクの回。回の頭でコンテナを 1 回読み、増えた分を会話ごとに送る

export type ChunksDeps = {
  readonly link: Link;
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly pauses: Pauses;
  /** 会話の一覧を読み直した */
  readonly onScanned: () => void;
  /** 問いと文の受け渡しの状態を読み直した */
  readonly onCollected: () => Promise<void>;
  /** Docker につながらない */
  readonly onDockerLost: () => void;
};

export function createChunks({ ctx, dir, keep, log, now, persist }: RunBase, { link, collector, readings, dev, pauses, onScanned, onCollected, onDockerLost }: ChunksDeps) {
  const { afterOk, handleFailure } = link;
  const { allConvs, noteSkills, pendingStatuses, markStatusesSent } = readings;
  const { blockedPlace, needsProbe, convertPauses, settleRanges } = pauses;
  const deferredKeys = new Set<string>();
  const stalledSize = new Map<string, number>();
  /** 後片付けを最後に試した時刻（メモリ）。失敗した後も 24 時間は打ち直さない */
  let lastSweepTriedAtMs: number | null = null;
  /** この回で送るものが残っている会話ログ（`slotOf`）。会話ログごとの回の頭の大きさを持つ */
  let roundTargets = new Map<string, number>();
  let roundRemaining = false;
  let recordsChanged = false;
  keep(() => {
    recordsChanged = false;
    return {};
  });

  /** 送っていないバイト列がありそうか（会話ログの大きさが送信済みのオフセットより大きい）。行の途中で止まっている間は数えない */
  const approxPending = (): boolean =>
    allConvs().some((conv) => {
      const slot = slotOf(conv);
      if (deferredKeys.has(slot)) return true;
      const rec = conv.record;
      if (rec.sent_offset > 0 && (rec.dev !== conv.dev || rec.ino !== conv.ino)) return true;
      return conv.size > rec.sent_offset && stalledSize.get(slot) !== conv.size;
    });

  /**
   * チャンクの回の頭に 1 回だけ呼ぶ。収集コンテナへ `collect` の `docker exec` を 1 回打ち、増えた分を会話ログの記録に結びつける。
   * 使えない回は位置を進めない（増えた分を持たない）
   */
  const collectRound = async (): Promise<void> => {
    const previousConvs = [...readings.containerDraining, ...(readings.containerScan?.convs ?? [])];
    const cursors: Cursor[] = [...new Set(previousConvs.map((conv) => conv.record))]
      .sort((a, b) => a.last_sent_at - b.last_sent_at)
      .map((rec) => ({ container_id: rec.container_id, path: rec.path, device: rec.dev, inode: rec.ino, offset: rec.sent_offset }));
    const logPaths = [
      ...[...new Set([...readings.records, ...previousConvs.map((conv) => conv.record)])].map((r) => ({ container_id: r.container_id, path: r.path })),
      ...pauses.ranges().flatMap((range) => (range.paths ?? []).map((path) => ({ container_id: range.container_id, path }))),
    ];
    const probed = new Map(
      logPaths.filter((r) => needsProbe(rangeKeyOf(r.container_id, r.path))).map((r) => [r.path, r.container_id]),
    );
    // 大きさだけを見る行は本文を返さず量の上限に当たらないので、先に並べる
    const changedSince = pauses.changedSince();
    const wanted = [...[...probed].map(([path, containerId]) => sizeCursor(containerId, path)), ...cursors];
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
      noteSkills(reads);
    }
    await sweepIfDue();
  };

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
    onScanned();
    // セッションファイルが消えた会話ログも、送っていない分が残る間は送り切る（ラッパーは終わるときにセッションファイルを消す）。表示をやめた開発コンテナの残りは送らない
    const active = new Set(devReads.map((read) => read.containerId));
    const sendable = previousConvs.filter((conv) => !devIds.has(conv.containerId) || active.has(conv.containerId));
    readings.containerDraining = carryOverContainers(sendable, readings.containerScan.convs, readings.records, reads, readings.containerScan.noRelayPaths);
    if (recordsChanged) await persist();
    for (const item of readings.containerScan.rejected) log("session_not_read", { session_id: item.containerId, conversation_id: item.sessionId, reason: item.reason });
  };

  /** 1 日に 1 回、消したコンテナのディレクトリを片付ける */
  const sweepIfDue = async (): Promise<void> => {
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

  /** 会話ログごとの、次に送るもの。回の続きでは、この回で送るものが残っている会話ログだけを見る */
  const pendingItems = (continuing: boolean, at: number): PendingItem[] => {
    const items: PendingItem[] = [];
    // pickBatch は手元の会話ごとに最初のチャンクを選ぶので、前の会話ログ（containerDraining）の残りが新しい会話ログより先に送られる
    for (const conv of allConvs()) {
      const slot = slotOf(conv);
      if ((continuing && !roundTargets.has(slot)) || blockedPlace(conv.containerId)) continue;
      const item = readPending(conv, deferredKeys.has(slot), at, pauses.ranges());
      if (item === null) {
        stalledSize.set(slot, conv.size);
        roundTargets.delete(slot);
      } else {
        stalledSize.delete(slot);
        items.push(item);
      }
    }
    return items;
  };

  /** 送ったチャンクごとの結果を会話ログの記録に写し、回の頭の大きさまで送り終えた会話ログを、この回から外す */
  const applyResults = (chunks: readonly PendingItem[], results: z.infer<typeof chunkResponse>["results"]): void => {
    deferredKeys.clear();
    for (const [index, item] of chunks.entries()) {
      const outcome = results[index];
      if (outcome === undefined) continue;
      const slot = slotOf(item.conv);
      if (applyOutcome(item, outcome, now())) deferredKeys.add(slot);
      else if (outcome.result === "stored" || outcome.result === "duplicate") {
        const head = roundTargets.get(slot) ?? 0;
        if (item.kind === "gap" ? item.conv.size === 0 : item.conv.record.sent_offset >= head) roundTargets.delete(slot);
      }
    }
  };

  const doChunkStep = async (): Promise<Step> => {
    const continuing = link.lastRequestKind === "chunk" && roundRemaining;
    if (!continuing) {
      // 新しい回の頭: 会話ログとセッションファイルと status を読み、この回で送る会話を決める
      link.lastRoundAtMs = now();
      link.wakePending = false;
      await collectRound();
      await convertPauses();
      await settleRanges();
      roundTargets = new Map(allConvs().map((conv) => [slotOf(conv), conv.size]));
    }
    const at = now();
    const items = pendingItems(continuing, at);
    const openStatuses = pendingStatuses().filter((s) => !blockedPlace(s.containerId));
    const batch = pickBatch(items, openStatuses, { maxChunks: BATCH_MAX_CHUNKS, maxBytes: BATCH_BODY_LIMIT, maxStatuses: STATUS_BATCH_MAX });
    // storage_limit の待ちの間はチャンクを送らない
    const chunks = at < link.chunksBlockedUntilMs ? [] : batch.chunks;
    const { statuses } = batch;
    // status は応答のたびに変わるので、それだけの要求は作らない。チャンクに相乗りするか、次のハートビートに載せる
    if (chunks.length === 0) {
      roundRemaining = false;
      return {};
    }
    const readAt = new Date(at).toISOString();
    const parsed = chunkRequest.safeParse({
      chunks: chunks.map(toChunkItem),
      ...(statuses.length > 0 ? { statuses: statuses.map((s) => ({ ...s.item, read_at: readAt })) } : {}),
    });
    if (!parsed.success) {
      log("request_invalid", { reason: "chunk_request" });
      roundRemaining = false;
      return {};
    }
    link.mark("chunk", chunks.map(({ conv }) => conv.containerId));
    link.wakePending = false;
    const result = await sendSigned("local_messages/create", parsed.data, ctx);
    if (result.kind !== "ok") {
      roundRemaining = false;
      return handleFailure(result);
    }
    const response = chunkResponse.safeParse(result.body);
    if (!response.success || response.data.results.length !== chunks.length) {
      log("response_invalid", { reason: "chunk_response" });
      return handleFailure(UNREADABLE);
    }
    applyResults(chunks, response.data.results);
    markStatusesSent(statuses);
    await persist();
    await afterOk();
    roundRemaining = roundTargets.size > 0 || deferredKeys.size > 0;
    return {};
  };

  return {
    approxPending,
    /** 前の要求がチャンクで、その回にたまった分がまだ残る */
    roundRemaining: (): boolean => roundRemaining,
    area: { steps: { chunk: doChunkStep } } satisfies RunArea as RunArea,
  };
}
