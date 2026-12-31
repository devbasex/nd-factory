import { chunkRequest, chunkResponse, STATUS_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import { BATCH_BODY_LIMIT, BATCH_MAX_CHUNKS } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { applyOutcome, type Conv, type PendingItem, readPending, slotOf, toChunkItem } from "../conversations.ts";
import { pickBatch } from "../schedule.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import { type ChunkCollectionDeps, createChunkCollection } from "./chunk-collection.ts";
import { createChunkHolds } from "./chunk-holds.ts";
import { type Link, type Step, UNREADABLE } from "./link.ts";
import type { Pauses } from "./pauses.ts";
import type { Readings } from "./readings.ts";

// 会話のチャンクの回。回の頭でコンテナを 1 回読み、増えた分を会話ごとに送る

export type ChunksDeps = ChunkCollectionDeps & { readonly link: Link };

/** この回で送るものの残り。会話ログごとに、先送りされたか・行の途中で止まっているかも覚える */
function createRound({ now }: RunBase, { allConvs }: Readings, { blockedPlace, ranges }: Pauses) {
  const deferredKeys = new Set<string>();
  const stalledSize = new Map<string, number>();
  /** この回で送るものが残っている会話ログ（`slotOf`）。会話ログごとの回の頭の大きさを持つ */
  let roundTargets = new Map<string, number>();

  /** 送っていないバイト列がありそうか（会話ログの大きさが送信済みのオフセットより大きい）。行の途中で止まっている間は数えない */
  const isPending = (conv: Conv): boolean => {
    const slot = slotOf(conv);
    if (deferredKeys.has(slot)) return true;
    const rec = conv.record;
    if (rec.sent_offset > 0 && (rec.dev !== conv.dev || rec.ino !== conv.ino)) return true;
    return conv.size > rec.sent_offset && stalledSize.get(slot) !== conv.size;
  };

  /** 会話ログごとの、次に送るもの。回の続きでは、この回で送るものが残っている会話ログだけを見る */
  const pendingItems = (continuing: boolean, at: number): PendingItem[] => {
    const items: PendingItem[] = [];
    // pickBatch は手元の会話ごとに最初のチャンクを選ぶので、前の会話ログ（containerDraining）の残りが新しい会話ログより先に送られる
    for (const conv of allConvs()) {
      const slot = slotOf(conv);
      if ((continuing && !roundTargets.has(slot)) || blockedPlace(conv.containerId)) continue;
      const item = readPending(conv, deferredKeys.has(slot), at, ranges());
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

  /** 送ったチャンクごとの結果を会話ログの記録に写し、回の頭の大きさまで送り終えた会話ログを、この回から外す。サーバーが受けたセッション（コンテナ）の ID を返す */
  const applyResults = (chunks: readonly PendingItem[], results: z.infer<typeof chunkResponse>["results"]): Set<string> => {
    const stored = new Set<string>();
    deferredKeys.clear();
    for (const [index, item] of chunks.entries()) {
      const outcome = results[index];
      if (outcome === undefined) continue;
      const slot = slotOf(item.conv);
      if (applyOutcome(item, outcome, now())) deferredKeys.add(slot);
      else if (outcome.result === "stored" || outcome.result === "duplicate") {
        stored.add(item.conv.containerId);
        const head = roundTargets.get(slot) ?? 0;
        if (item.kind === "gap" ? item.conv.size === 0 : item.conv.record.sent_offset >= head) roundTargets.delete(slot);
      }
    }
    return stored;
  };

  return {
    approxPending: (): boolean => allConvs().some(isPending),
    pendingConvs: (): Conv[] => allConvs().filter(isPending),
    pendingItems,
    applyResults,
    /** 新しい回を始める。今の大きさまでを、この回で送る */
    begin: (): void => {
      roundTargets = new Map(allConvs().map((conv) => [slotOf(conv), conv.size]));
    },
    /** 回の頭の大きさまで送り終えていないか、先送りされたものがあるか */
    unfinished: (): boolean => roundTargets.size > 0 || deferredKeys.size > 0,
  };
}

export function createChunks(base: RunBase, deps: ChunksDeps) {
  const { log, now, persist } = base;
  const { link, readings, pauses } = deps;
  const { afterOk, handleFailure } = link;
  const { pendingStatuses, markStatusesSent } = readings;
  const { blockedPlace, convertPauses, settleRanges } = pauses;
  const collect = createChunkCollection(base, deps);
  const round = createRound(base, readings, pauses);
  const holds = createChunkHolds(base.logger, round.pendingConvs, blockedPlace);
  let roundRemaining = false;

  const doChunkStep = async (): Promise<Step> => {
    const continuing = link.lastRequestKind === "chunk" && roundRemaining;
    let startedAt: number | null = null;
    if (!continuing) {
      // 新しい回の頭: 会話ログとセッションファイルと status を読み、この回で送る会話を決める
      startedAt = now();
      link.lastRoundAtMs = startedAt;
      // 送る分があると分かっていて始めた回だけが、起こす合図に応える。無いまま始めた回では印を残し、次のハートビートで応える
      if (round.approxPending()) link.wakePending = false;
      await collect();
      await convertPauses();
      await settleRanges();
      round.begin();
    }
    const at = now();
    const items = round.pendingItems(continuing, at);
    if (startedAt !== null) holds.read(startedAt, readings.collectorOk || readings.collectorState === "not_used", at);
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
    // 断られても、ここでは何もしない: 送った位置を進めないので、間を空けて同じ所から送り直す。会話への知らせは要求の列が出す
    const { data, failed } = await link.request("local_messages/create", parsed.data, z.unknown(), undefined, () => undefined);
    if (failed !== null) {
      roundRemaining = false;
      return handleFailure(failed);
    }
    const response = chunkResponse.safeParse(data);
    if (!response.success || response.data.results.length !== chunks.length) {
      log("response_invalid", { reason: "chunk_response" });
      return handleFailure(UNREADABLE);
    }
    holds.sent(round.applyResults(chunks, response.data.results), now());
    markStatusesSent(statuses);
    await persist();
    await afterOk();
    roundRemaining = round.unfinished();
    return {};
  };

  return {
    approxPending: round.approxPending,
    /** 前の要求がチャンクで、その回にたまった分がまだ残る */
    roundRemaining: (): boolean => roundRemaining,
    /** 送信が途切れた長さと理由の見張り */
    holds,
    area: { steps: { chunk: doChunkStep } } satisfies RunArea as RunArea,
  };
}
