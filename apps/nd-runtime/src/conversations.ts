import { CHUNK_LIMIT, TAIL_BYTES, type ChunkItem, type ChunkResponse, type StatusItem } from "@nd-factory/contracts/machine-endpoint";
import { type LocalSessionStatus, parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { HOST_CONTAINER_ID, type localRole } from "@nd-factory/contracts/rows/local";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { z } from "zod";
import type { CollectResult } from "./collect.ts";
import { checkTranscriptPath, hostProjectsRoot, isSkipped, listSessions, listSubagents, parseSessionFile, readStatusFile, type SessionNotice } from "./sessions.ts";
import { nextPause, rangeKeyOf, type NextPause } from "./pause-ranges.ts";
import { type BatchChunk } from "./schedule.ts";
import { continuesFrom, readChunk, sha256Hex, tailDigest } from "./tail.ts";
import type { PausedRange, StatusRecord, TranscriptRecord } from "./state.ts";

// ホストの共有ディレクトリのセッションファイルから、手元の会話（コンテナの ID・ラッパーの ID の組）を決め、
// 送っていないバイト列を 1 つずつのチャンクにし、サーバーの応答を送信の記録へ反映する。開発コンテナの分は、収集コンテナの結果
// （collectOnce）から同じ型で作る（scanContainers）。
// 共有ディレクトリにも会話ログにも書かない

type Role = z.infer<typeof localRole>;

/** サブエージェントの会話が、本体の会話に従うための値 */
type SubagentLink = {
  agentId: string;
  /** 本体の会話ログの送信の記録（送るときの会話ログの ID を `parent_file_id` にする） */
  parent: TranscriptRecord;
  toolUseId?: string | undefined;
};

/** 手元の会話 1 つ（セッションファイル 1 つの本体か、そのサブエージェント 1 つ）の、今の会話ログの場所と送信の記録 */
export type Conv = {
  key: string;
  containerId: string;
  sessionId: string;
  role: Role;
  /** セッションファイル（サブエージェントの会話では、本体のもの） */
  notice: SessionNotice;
  /** サブエージェントの会話だけが持つ */
  sub?: SubagentLink;
  /** 会話ログの実パス。まだ無い・消えたときは null */
  path: string | null;
  /** 会話ログを確認した置き場（`<config_dir>/projects` の実パス）。`path` が null なら null */
  root: string | null;
  dev: number;
  ino: number;
  size: number;
  /** 実パスの SHA-256 の先頭 16 字（新しい記録の会話ログの ID の前半） */
  idPrefix: string;
  record: TranscriptRecord;
  /**
   * 終わった会話ログ（`carryOver`）の送る範囲の終端。セッションファイルが消えたか別の会話ログを指すようになったのを
   * 最初に見つけたときの大きさで固定し、その後に書き足された分（別のラッパーで再開した会話）は送らない
   */
  drainEnd?: number;
  /**
   * 開発コンテナの会話ログだけが持つ。その回の `collectOnce` で受けた増えた分（受けていなければ null）。
   * ホストから会話ログを開けないので、`readPending` はファイルを読まずにこの値を使う
   */
  fetched?: { offset: number; bytes: Uint8Array; prevTail: string } | null;
};

export type ChangedStatus = { containerId: string; sessionId: string; sha256: string; item: Omit<StatusItem, "read_at"> };

/** 読まなかったもの。`scope` が `session` のものだけが、ハートビートの `rejected_sessions` の件数に入る（status のファイルとサブエージェントの会話ログの読めなさは数えない） */
type RejectedSession = { containerId: string; sessionId: string; reason: string; scope: "session" | "status" | "subagent" };

export type HostScan = {
  /** ハートビートの `sessions` に載せるもの（`relay: false` と読まないものを除く） */
  reported: SessionNotice[];
  convs: Conv[];
  /** 最後に送った値から変わった status（読めて、形が合うもの） */
  statuses: ChangedStatus[];
  /** 読まなかったもの（理由の種類だけ。`rejected_sessions` の件数と、手元のログに使う） */
  rejected: RejectedSession[];
  /** 役割 `organizer` のセッションファイルが 1 つも無い */
  noOrganizer: boolean;
  /** `relay: false` のセッションファイルが指す会話ログのパス（開かずに、書かれた文字列を絶対パスにしただけのもの） */
  noRelayPaths: string[];
  /** `relay: false` のセッション（`nd-runtime status` の「送らない（ND_RUNTIME_NO_RELAY）」に出す。サーバーへは送らない） */
  quiet: SessionNotice[];
  /** 会話（`keyOf`）ごとの、アカウントの使用率（%） */
  usage: Map<string, number>;
};

export type ScanEnv = {
  relayDir: string;
  home: string;
  extraConfigDirs: readonly string[];
  records: TranscriptRecord[];
  sentStatuses: readonly StatusRecord[];
  /** 記録が変わったとき（作成・引き継ぎ）に呼ぶ */
  onRecordsChanged: () => void;
};

export const keyOf = (containerId: string, sessionId: string, agentId?: string): string => `${containerId}\u0000${sessionId}\u0000${agentId ?? ""}`;

/** アカウントの使用率（%）。5 時間と 7 日の窓のうち高い方。届いていなければ 0 */
const usageOf = (status: LocalSessionStatus): number => Math.max(status.rate_limits?.five_hour_used_percentage ?? 0, status.rate_limits?.seven_day_used_percentage ?? 0);

/** セッションファイルを読み、会話ログの場所を確認し、送信の記録と結びつける */
export async function scanHost(env: ScanEnv): Promise<HostScan> {
  const listed = await listSessions(env.relayDir, HOST_CONTAINER_ID);
  const result: HostScan = { reported: [], convs: [], statuses: [], rejected: [], noOrganizer: true, noRelayPaths: [], quiet: [], usage: new Map() };
  for (const entry of listed) {
    if (isSkipped(entry)) {
      result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: entry.skipped, scope: "session" });
      continue;
    }
    if (entry.role === "organizer") result.noOrganizer = false;
    // `relay: false` は、会話ログも status のファイルも開かず、ハートビートにも載せない
    if (entry.noRelay === true) {
      // 同じ会話ログを前のラッパーの残りとして送らないよう、パスだけを控える（`carryOver`）
      result.noRelayPaths.push(resolve(entry.transcriptPath));
      result.quiet.push(entry);
      continue;
    }
    const root = await hostProjectsRoot(entry.configDir, env.home, env.extraConfigDirs);
    if (!root.ok) {
      result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: root.reason, scope: "session" });
      continue;
    }
    const check = await checkTranscriptPath(entry.transcriptPath, [root.root]);
    if (!check.ok && check.reason !== "missing") {
      result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: check.reason, scope: "session" });
      continue;
    }
    result.reported.push(entry);
    const conv = check.ok ? await resolveConv(env, entry, check, root.root) : missingConv(env, entry);
    if (conv !== null) result.convs.push(conv);
    if (conv !== null && check.ok) {
      const onRejected = (reason: string): void => void result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason, scope: "subagent" });
      for (const log of await listSubagents(check.path, [root.root], onRejected)) {
        result.convs.push(await resolveConv(env, entry, log.check, root.root, { agentId: log.agentId, parent: conv.record, toolUseId: log.toolUseId }));
      }
    }
    const status = await readStatusFile(join(env.relayDir, "sessions", `${entry.sessionId}.status.json`));
    if (!status.ok) {
      // 無いのは statusline がまだ書いていないだけ。ほかは理由の種類だけを残す
      if (status.reason !== "missing") result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: status.reason, scope: "status" });
      continue;
    }
    const parsed = parseLocalSessionStatus(status.value);
    if (parsed === null) {
      result.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: "status_invalid", scope: "status" });
      continue;
    }
    result.usage.set(keyOf(entry.containerId, entry.sessionId), usageOf(parsed));
    const sent = env.sentStatuses.find((s) => s.container_id === entry.containerId && s.session_id === entry.sessionId);
    if (sent?.sha256 !== status.sha256) {
      result.statuses.push({
        containerId: entry.containerId,
        sessionId: entry.sessionId,
        sha256: status.sha256,
        item: { container_id: entry.containerId, session_id: entry.sessionId, status: status.value as StatusItem["status"] },
      });
    }
  }
  return result;
}

/** 同じ手元の会話（置き場・ラッパー・エージェントの組。本体はエージェントを持たない）の記録か */
const recordOf =
  (notice: SessionNotice, agentId?: string) =>
  (r: TranscriptRecord): boolean =>
    r.container_id === notice.containerId && r.session_id === notice.sessionId && r.agent_id === agentId;

type CheckedTranscript = { fileId: string; dev: number; ino: number; path: string; size: number };

/**
 * 送信の記録を探す。記録はラッパーの ID ごとに分ける（サーバーの保存先がラッパーの ID ごとに分かれているので、別のラッパーで同じ会話ログを
 * 再開したときは、前のラッパーの送信済みの位置を使わず 0 から送る）。会話ログの実パスが変わっていて、同じラッパーの前の記録の送信済みの範囲を
 * 新しいファイルがそのまま頭に持つなら、記録を引き継ぐ
 */
async function resolveConv(env: ScanEnv, notice: SessionNotice, check: CheckedTranscript & { ok: true }, root: string, sub?: SubagentLink): Promise<Conv> {
  const own = env.records.filter(recordOf(notice, sub?.agentId));
  let record = own.find((r) => r.path === check.path);
  if (record === undefined) {
    const candidates = own.filter((r) => r.path !== check.path && r.sent_offset > 0).sort((a, b) => b.last_sent_at - a.last_sent_at);
    for (const previous of candidates) {
      if (await continuesFrom(check.path, { offset: previous.sent_offset, tailSha256: previous.tail_sha256 })) {
        // 前の会話ログの ID・世代・送信済みのオフセットを新しい実パスへ引き継ぐ（サーバーから見ると同じ会話ログの続き）
        record = { ...previous, path: check.path, dev: check.dev, ino: check.ino };
        env.records.splice(env.records.indexOf(previous), 1, record);
        env.onRecordsChanged();
        break;
      }
    }
  }
  if (record === undefined) {
    record = {
      container_id: notice.containerId,
      path: check.path,
      session_id: notice.sessionId,
      ...(sub === undefined ? {} : { agent_id: sub.agentId }),
      file_id: `${check.fileId}-0`,
      generation: 0,
      dev: check.dev,
      ino: check.ino,
      sent_offset: 0,
      tail_sha256: "",
      last_sent_at: 0,
    };
    env.records.push(record);
    env.onRecordsChanged();
  }
  return {
    key: keyOf(notice.containerId, notice.sessionId, sub?.agentId),
    containerId: notice.containerId,
    sessionId: notice.sessionId,
    role: notice.role,
    notice,
    ...(sub === undefined ? {} : { sub }),
    path: check.path,
    root,
    dev: check.dev,
    ino: check.ino,
    size: check.size,
    idPrefix: check.fileId,
    record,
  };
}

/** 会話ログが消えたセッション。送信済みの範囲があれば、「欠落範囲」のマーカーを送るために記録を結びつける */
function missingConv(env: ScanEnv, notice: SessionNotice): Conv | null {
  const record = env.records
    .filter((r) => recordOf(notice)(r) && r.sent_offset > 0)
    .sort((a, b) => b.last_sent_at - a.last_sent_at)[0];
  if (record === undefined) return null;
  return {
    key: keyOf(notice.containerId, notice.sessionId),
    containerId: notice.containerId,
    sessionId: notice.sessionId,
    role: notice.role,
    notice,
    path: null,
    root: null,
    dev: record.dev,
    ino: record.ino,
    size: 0,
    idPrefix: record.file_id.split("-")[0] ?? "",
    record,
  };
}

/** 手元の会話の会話ログ 1 つを区別する値（同じ手元の会話でも、会話ログが替わると別の値になる） */
export const slotOf = (conv: Conv): string => `${conv.key}\u0000${conv.record.path}`;

/**
 * 前の走査にあって今の走査に無い会話ログのうち、送っていないバイト列が残るものを、確認し直して返す。
 * ラッパーは終わるときにセッションファイルを消し、会話ログを切り替えるとセッションファイルは新しい会話ログを指す。
 * それまでに書かれた分は会話ログに残っているので、送り切るまで送る側に残す（ハートビートの `sessions` には載せない）。
 * 送る範囲の終端は、終わったのを最初に見つけたときの大きさで固定する（`drainEnd`）。
 * 今 `relay: false` のセッションが指す会話ログは、残りがあっても開かずに外す（`ND_RUNTIME_NO_RELAY` を付けて再開した会話を送らない）
 */
export async function carryOver(
  previous: readonly Conv[],
  current: readonly Conv[],
  records: readonly TranscriptRecord[],
  noRelayPaths: readonly string[] = [],
): Promise<Conv[]> {
  const live = new Set(current.map(slotOf));
  const quiet = await quietIdentities(noRelayPaths);
  const kept = new Map<string, Conv>();
  for (const conv of previous) {
    const slot = slotOf(conv);
    if (live.has(slot) || kept.has(slot) || conv.path === null || conv.root === null) continue;
    if (quiet.paths.has(resolve(conv.path)) || quiet.paths.has(resolve(conv.notice.transcriptPath))) continue;
    // サブエージェントの会話は、本体を送らないなら送らない
    const parent = conv.sub?.parent;
    if (parent !== undefined && (quiet.paths.has(parent.path) || quiet.files.has(`${parent.dev}:${parent.ino}`))) continue;
    // 新しい実パスへ引き継いだ記録・無くなった記録は、ここでは送らない
    if (!records.includes(conv.record)) continue;
    const check = await checkTranscriptPath(conv.path, [conv.root]);
    if (!check.ok || check.path !== conv.path) continue;
    // シンボリックリンクを通した別表記のパス（別アカウントの `projects` など）で再開した会話も、同じ実ファイルなら外す
    if (quiet.files.has(`${check.dev}:${check.ino}`)) continue;
    const rec = conv.record;
    // 置き換わった・短くなった会話ログには、送り切る続きが無い
    if (rec.sent_offset > 0 && (rec.dev !== check.dev || rec.ino !== check.ino)) continue;
    const end = conv.drainEnd ?? check.size;
    const size = Math.min(check.size, end);
    if (size <= rec.sent_offset) continue;
    kept.set(slot, { ...conv, dev: check.dev, ino: check.ino, size, drainEnd: end });
  }
  return [...kept.values()];
}

/**
 * `relay: false` のセッションが指す会話ログを、書かれたパス・実パス・実ファイル（dev と inode）で表す。
 * `realpath` と `stat` はメタデータだけを見て、会話ログの本文を開かない。無い・解決できないパスは、書かれたパスだけで照合する
 */
async function quietIdentities(paths: readonly string[]): Promise<{ paths: Set<string>; files: Set<string> }> {
  const result = { paths: new Set<string>(), files: new Set<string>() };
  for (const p of paths) {
    const written = resolve(p);
    result.paths.add(written);
    try {
      result.paths.add(await realpath(written));
      const info = await stat(written);
      result.files.add(`${info.dev}:${info.ino}`);
    } catch {
      // 無いファイルは、送り切る側の会話ログとも一致しない
    }
  }
  return result;
}

/** 次に送る 1 つのチャンク（本文か「欠落範囲」のマーカー）。送る前の用意 */
export type PendingItem = BatchChunk & {
  conv: Conv;
  kind: "body" | "gap";
  /** 欠落範囲の理由（読めない範囲は `missing`、一時停止で送らない範囲は `paused`。本文のときは `missing` のまま使わない） */
  gapReason: "missing" | "paused";
  offset: number;
  bytes: Uint8Array;
  gapLength: number;
  /** 欠落範囲の終わり。マーカーは 1 つ `CHUNK_LIMIT` までなので、終わりに届くまで分けて送る（本文のときは 0） */
  gapEnd: number;
  prevTail: string;
  readAt: string;
};

type PendingBase = Omit<PendingItem, "kind" | "gapReason" | "offset" | "bytes" | "length" | "gapLength" | "gapEnd" | "prevTail">;

/** 送信済みのオフセットから `end` まで（会話ログの今の大きさまで）の、一時停止の「欠落範囲」のマーカー。送る範囲が無ければ null */
function pausedGap(conv: Conv, base: PendingBase, end: number): PendingItem | null {
  const rec = conv.record;
  const gapEnd = Math.min(end, conv.size);
  if (gapEnd <= rec.sent_offset) return null;
  return {
    ...base,
    kind: "gap",
    gapReason: "paused",
    offset: rec.sent_offset,
    bytes: new Uint8Array(),
    length: 0,
    gapLength: Math.min(gapEnd - rec.sent_offset, CHUNK_LIMIT),
    gapEnd,
    prevTail: rec.tail_sha256,
  };
}

/** 送らない範囲の手前まで読んでも送れる行が無い（行の途中から送らない範囲に入る）とき、その行の頭からを送らない範囲に含める */
const crossingGap = (conv: Conv, base: PendingBase, pause: NextPause): PendingItem | null =>
  pause.kind === "until" && pause.end !== null && conv.size > pause.limit ? pausedGap(conv, base, pause.end) : null;

/**
 * 手元の会話の次のチャンクを用意する。送るものが無ければ null。
 * 読めない範囲（消えた・短くなった・置き換わった）は「欠落範囲」のマーカー（`missing`）に、一時停止で送らない範囲は
 * マーカー（`paused`）にする。`ranges` は一時停止で送らない範囲の全体
 */
export async function readPending(conv: Conv, deferred: boolean, nowMs: number, ranges: readonly PausedRange[]): Promise<PendingItem | null> {
  const rec = conv.record;
  const base: PendingBase = { key: conv.key, lastSentAt: rec.last_sent_at, deferred, conv, readAt: new Date(nowMs).toISOString() };
  const gap = (): PendingItem => {
    // 読めない範囲は、送信済みのオフセットから今のファイルの大きさまで（短くなった・消えたときは 1 バイト）。契約の上限ごとに分ける
    const gapEnd = Math.max(conv.size, rec.sent_offset + 1);
    return {
      ...base,
      kind: "gap",
      gapReason: "missing",
      offset: rec.sent_offset,
      bytes: new Uint8Array(),
      length: 0,
      gapLength: Math.min(gapEnd - rec.sent_offset, CHUNK_LIMIT),
      gapEnd,
      prevTail: rec.tail_sha256,
    };
  };
  if (conv.path === null) return rec.sent_offset > 0 ? gap() : null;
  if (conv.fetched !== undefined) return fetchedPending(conv, base, gap, ranges);
  if (rec.dev !== conv.dev || rec.ino !== conv.ino) {
    if (rec.sent_offset > 0) return gap();
    rec.dev = conv.dev;
    rec.ino = conv.ino;
  }
  const pause = nextPause(ranges, rangeKeyOf(conv.containerId, conv.path), rec.sent_offset);
  if (pause.kind === "blocked") return null;
  const skipped = pause.kind === "skip" ? pausedGap(conv, base, pause.end) : null;
  if (skipped !== null) return skipped;
  // 送らない範囲の途中で会話ログが終わっているときは、本文を読まずに、短くなっていないかだけを見る
  const limit = pause.kind === "until" ? pause.limit : pause.kind === "skip" ? rec.sent_offset : undefined;
  const end = limit === undefined ? conv.drainEnd : Math.min(limit, conv.drainEnd ?? limit);
  const result = await readChunk(conv.path, rec.sent_offset, end);
  if (result === null) return crossingGap(conv, base, pause);
  if ("shrunk" in result) return rec.sent_offset > 0 ? gap() : null;
  return {
    ...base,
    kind: "body",
    gapReason: "missing",
    offset: rec.sent_offset,
    bytes: result.bytes,
    length: result.bytes.length,
    gapLength: 0,
    gapEnd: 0,
    prevTail: await tailDigest(conv.path, rec.sent_offset),
  };
}

/** 開発コンテナの会話ログの次のチャンク。収集コンテナが読んだ増えた分を使い、置き換わった・短くなった会話ログは欠落範囲にする */
function fetchedPending(conv: Conv, base: PendingBase, gap: () => PendingItem, ranges: readonly PausedRange[]): PendingItem | null {
  const rec = conv.record;
  if (rec.dev !== conv.dev || rec.ino !== conv.ino) {
    // 同一性がまだ分からない記録（0）は、収集コンテナが最初に読んだ値を取り込む
    const unknown = rec.dev === 0 && rec.ino === 0;
    if (rec.sent_offset > 0 && !unknown) return gap();
    rec.dev = conv.dev;
    rec.ino = conv.ino;
  }
  if (conv.size < rec.sent_offset) return gap();
  const fetched = conv.fetched;
  // この回に読めていない会話ログの大きさは分からないので、送らない範囲も読めた回に扱う
  if (fetched === null || fetched === undefined) return null;
  const pause = nextPause(ranges, rangeKeyOf(conv.containerId, rec.path), rec.sent_offset);
  if (pause.kind === "blocked") return null;
  if (pause.kind === "skip") return pausedGap(conv, base, pause.end);
  // 受けた分が今の送信済みの位置からのものでなければ、次の回に読み直す
  if (fetched.offset !== rec.sent_offset) return null;
  const bytes = pause.kind === "until" ? cutAtLine(fetched.bytes, pause.limit - rec.sent_offset) : fetched.bytes;
  if (bytes.length === 0) return crossingGap(conv, base, pause);
  return { ...base, kind: "body", gapReason: "missing", offset: rec.sent_offset, bytes, length: bytes.length, gapLength: 0, gapEnd: 0, prevTail: fetched.prevTail };
}

/** 要求に載せるチャンクの形にする */
export function toChunkItem(item: PendingItem): ChunkItem {
  const { record: rec, sub } = item.conv;
  const envelope = {
    container_id: item.conv.containerId,
    session_id: item.conv.sessionId,
    role: item.conv.role,
    file_id: rec.file_id,
    offset: item.offset,
    read_at: item.readAt,
    prev_tail_sha256: item.prevTail,
    ...(sub === undefined ? {} : { agent_id: sub.agentId, parent_file_id: sub.parent.file_id }),
    ...(sub?.toolUseId === undefined ? {} : { tool_use_id: sub.toolUseId }),
  };
  if (item.kind === "gap") return { ...envelope, length: item.gapLength, sha256: "", gap: true, gap_reason: item.gapReason };
  return { ...envelope, length: item.length, sha256: sha256Hex(item.bytes), body: Buffer.from(item.bytes).toString("base64") };
}

/** チャンク 1 つ分のサーバーの応答（契約の `chunkResult`） */
export type ChunkOutcome = ChunkResponse["results"][number];

/** 次の世代の新しい会話ログの ID で 0 から送る（サーバーの値と手元の会話ログの今の同一性を取り込む） */
function advanceGeneration(conv: Conv): void {
  const rec = conv.record;
  rec.generation += 1;
  rec.file_id = `${rec.file_id.split("-")[0] ?? conv.idPrefix}-${rec.generation}`;
  rec.sent_offset = 0;
  rec.tail_sha256 = "";
  rec.dev = conv.dev;
  rec.ino = conv.ino;
}

/** サーバーの応答の 1 つ分を送信の記録へ反映する。`deferred` のときだけ true を返す（次の要求で同じチャンクを先に送るため） */
export async function applyOutcome(item: PendingItem, outcome: ChunkOutcome, nowMs: number): Promise<boolean> {
  const conv = item.conv;
  const rec = conv.record;
  switch (outcome.result) {
    case "stored":
    case "duplicate":
      if (item.kind === "gap" && item.gapReason === "paused") {
        // 送らない範囲は会話ログの中に残っているので、世代を進めずにその後ろから続ける（直前の 4 KB の要約値は、マーカーの後なのでサーバーが照合しない）
        rec.sent_offset = outcome.next_offset;
        rec.tail_sha256 = conv.fetched === undefined ? await safeTailDigest(conv.path, rec.sent_offset, "") : "";
      } else if (item.kind === "gap" && outcome.next_offset < item.gapEnd) {
        // 欠落範囲の残りを、次の要求で続きのマーカーとして送る（世代はまだ進めない）
        rec.sent_offset = outcome.next_offset;
      } else if (item.kind === "gap") {
        advanceGeneration(conv);
      } else {
        // 送信済みのオフセットは、サーバーの値を正とする
        const previousOffset = rec.sent_offset;
        rec.sent_offset = outcome.next_offset;
        rec.tail_sha256 =
          conv.fetched === undefined ? await safeTailDigest(conv.path, outcome.next_offset, rec.tail_sha256) : sentTail(item, previousOffset, outcome.next_offset);
      }
      rec.last_sent_at = nowMs;
      return false;
    case "offset_gap":
      rec.sent_offset = outcome.expected_offset;
      // 開発コンテナの会話ログは、次の回に収集コンテナが返す直前の要約値で埋め直す
      rec.tail_sha256 = conv.fetched === undefined ? await safeTailDigest(conv.path, outcome.expected_offset, "") : "";
      return false;
    case "log_changed":
      advanceGeneration(conv);
      return false;
    case "deferred":
      return true;
  }
}

/**
 * 開発コンテナの会話ログの、送った後の直前の 4 KB の要約値。送ったバイト列だけで決まるとき（4 KB 以上送った・頭から送った）はそれで求め、
 * 決まらなければ空にして、次の回に収集コンテナが返す値で埋め直す
 */
function sentTail(item: PendingItem, offset: number, nextOffset: number): string {
  if (nextOffset !== offset + item.bytes.length) return "";
  if (item.bytes.length >= TAIL_BYTES) return sha256Hex(item.bytes.subarray(item.bytes.length - TAIL_BYTES));
  return offset === 0 ? sha256Hex(item.bytes) : "";
}

async function safeTailDigest(path: string | null, end: number, fallback: string): Promise<string> {
  if (path === null) return fallback;
  try {
    return await tailDigest(path, end);
  } catch {
    return fallback;
  }
}

// ---- 開発コンテナ ----

/** 開発コンテナのセッションファイル 1 件（置き場の名前つき） */
type ContainerNotice = SessionNotice & { containerName?: string };

export type ContainerScan = {
  reported: ContainerNotice[];
  convs: Conv[];
  /** 読めて形の合う status（送った値と比べる前のもの。比べるのは呼ぶ側） */
  statuses: ChangedStatus[];
  rejected: RejectedSession[];
  noOrganizer: boolean;
  containers: CollectResult["containers"];
  /** `relay: false` のセッションファイルが指す会話ログのパス（`carryOverContainers` で外す） */
  noRelayPaths: string[];
  /** `relay: false` のセッション（`nd-runtime status` に出す） */
  quiet: ContainerNotice[];
  /** 会話（`keyOf`）ごとの、アカウントの使用率（%） */
  usage: Map<string, number>;
};

/**
 * 収集コンテナの結果から、開発コンテナの手元の会話を決める。セッションファイルの中身はホストのものと同じ関数で確かめ直し、
 * 会話ログの記録はホストと同じ `records` に、コンテナの ID・ラッパーの ID・実パスの組で持つ。新しく見つけた会話ログは、次の回の
 * `cursors` に送信済みの位置（無ければ 0）から入る
 */
export function scanContainers(result: CollectResult, env: { records: TranscriptRecord[]; onRecordsChanged: () => void }): ContainerScan {
  const names = new Map(result.containers.map((c) => [c.container_id, c.container_name ?? undefined]));
  const scan: ContainerScan = { reported: [], convs: [], statuses: [], rejected: [], noOrganizer: true, containers: result.containers, noRelayPaths: [], quiet: [], usage: new Map() };
  const reportedKeys = new Set<string>();
  for (const session of result.sessions) {
    if ("skipped" in session) {
      scan.rejected.push({ containerId: session.container_id, sessionId: "", reason: session.skipped, scope: "session" });
      continue;
    }
    const id = typeof session.file["session_id"] === "string" ? session.file["session_id"] : "";
    const entry = parseSessionFile(session.file, id, session.container_id);
    if (isSkipped(entry)) {
      scan.rejected.push({ containerId: entry.containerId, sessionId: entry.sessionId, reason: entry.skipped, scope: "session" });
      continue;
    }
    if (entry.role === "organizer") scan.noOrganizer = false;
    const containerName = names.get(entry.containerId);
    if (entry.noRelay === true) {
      scan.noRelayPaths.push(entry.transcriptPath);
      scan.quiet.push({ ...entry, ...(containerName === undefined ? {} : { containerName }) });
      continue;
    }
    scan.reported.push({ ...entry, ...(containerName === undefined ? {} : { containerName }) });
    reportedKeys.add(keyOf(entry.containerId, entry.sessionId));
    const body = containerConv(env, entry, entry.transcriptPath, result.reads);
    scan.convs.push(body);
    for (const log of session.subagents) {
      scan.convs.push(containerConv(env, entry, log.path, result.reads, { agentId: log.agent_id, parent: body.record, toolUseId: log.tool_use_id }));
    }
  }
  for (const status of result.statuses) {
    if (!reportedKeys.has(keyOf(status.container_id, status.session_id))) continue;
    if ("skipped" in status) {
      scan.rejected.push({ containerId: status.container_id, sessionId: status.session_id, reason: status.skipped, scope: "status" });
      continue;
    }
    const parsed = parseLocalSessionStatus(status.status);
    if (parsed === null) {
      scan.rejected.push({ containerId: status.container_id, sessionId: status.session_id, reason: "status_invalid", scope: "status" });
      continue;
    }
    scan.usage.set(keyOf(status.container_id, status.session_id), usageOf(parsed));
    scan.statuses.push({
      containerId: status.container_id,
      sessionId: status.session_id,
      sha256: sha256Hex(JSON.stringify(status.status)),
      item: { container_id: status.container_id, session_id: status.session_id, status: status.status as StatusItem["status"] },
    });
  }
  return scan;
}

function containerConv(
  env: { records: TranscriptRecord[]; onRecordsChanged: () => void },
  notice: SessionNotice,
  path: string,
  reads: CollectResult["reads"],
  sub?: SubagentLink,
): Conv {
  const read = reads.find((r) => r.path === path);
  const key = keyOf(notice.containerId, notice.sessionId, sub?.agentId);
  const baseOf = (record: TranscriptRecord) => ({
    key,
    containerId: notice.containerId,
    sessionId: notice.sessionId,
    role: notice.role,
    notice,
    ...(sub === undefined ? {} : { sub }),
    path,
    root: null,
    idPrefix: record.file_id.split("-")[0] ?? sha256Hex(path).slice(0, 16),
    record,
  });
  const own = env.records.filter(recordOf(notice, sub?.agentId));
  let record = own.find((r) => r.path === path);
  if (record === undefined) {
    // 同じラッパーの前の会話ログ（別のアカウントの projects からコピーされた元など）の送信済みの範囲を、新しい会話ログがそのまま頭に持つなら記録を引き継ぐ。
    // ホストからは会話ログを開けないので、前の記録の送信済みの位置を `cursors` に入れて収集コンテナに直前の要約値を返させ、次の回に照合する
    const previous = own.filter((r) => r.path !== path && r.sent_offset > 0).sort((a, b) => b.last_sent_at - a.last_sent_at)[0];
    if (previous !== undefined && previous.tail_sha256 === "") {
      // 4 KB 未満の追記を送った直後は、前の記録の要約値が空になっている。同じ回に前のパスを読んだ結果があれば、それで埋める
      const oldRead = reads.find((r) => r.path === previous.path);
      const unknown = previous.dev === 0 && previous.ino === 0;
      if (oldRead === undefined) {
        // 前のパスをまだ読めていない。新しい記録を作らずに前の会話ログを追い、次の回の `cursors` で前のパスの要約値を受ける
        return { ...baseOf(previous), path: previous.path, dev: previous.dev, ino: previous.ino, size: previous.sent_offset, fetched: null };
      }
      const sameFile = unknown || (oldRead.device === previous.dev && oldRead.inode === previous.ino);
      if (oldRead.offset === previous.sent_offset && sameFile && oldRead.prev_tail_sha256 !== "") {
        previous.tail_sha256 = oldRead.prev_tail_sha256;
        env.onRecordsChanged();
      }
    }
    // 前のパスが消えた・置き換わったなどで要約値を埋められなければ、照合できないので新しい記録で 0 から送る
    if (previous !== undefined && previous.tail_sha256 !== "") {
      const missing = read === undefined || (read.device === 0 && read.inode === 0 && read.size === 0);
      if (missing || read.offset !== previous.sent_offset) {
        // まだ照合できない。記録に入れない仮の記録で、前の記録の送信済みの位置を次の回の `cursors` に入れる（この回は何も送らない）
        const probe: TranscriptRecord = { ...previous, path, dev: 0, ino: 0 };
        return { ...baseOf(probe), dev: 0, ino: 0, size: probe.sent_offset, fetched: null };
      }
      if (read.prev_tail_sha256 === previous.tail_sha256) {
        // 前の会話ログの ID・世代・送信済みのオフセットを新しいパスへ引き継ぐ（サーバーから見ると同じ会話ログの続き）
        record = { ...previous, path, dev: read.device, ino: read.inode };
        env.records.splice(env.records.indexOf(previous), 1, record);
        env.onRecordsChanged();
      }
    }
  }
  if (record === undefined) {
    // 同一性（device と inode）は、最初に収集コンテナが読んだときに取り込む
    const idPrefix = sha256Hex(path).slice(0, 16);
    record = {
      container_id: notice.containerId,
      path,
      session_id: notice.sessionId,
      ...(sub === undefined ? {} : { agent_id: sub.agentId }),
      file_id: `${idPrefix}-0`,
      generation: 0,
      dev: 0,
      ino: 0,
      sent_offset: 0,
      tail_sha256: "",
      last_sent_at: 0,
    };
    env.records.push(record);
    env.onRecordsChanged();
  }
  const base = baseOf(record);
  if (read === undefined) return { ...base, dev: record.dev, ino: record.ino, size: record.sent_offset, fetched: null };
  if (read.offset === record.sent_offset && read.device === record.dev && read.inode === record.ino && read.prev_tail_sha256 !== "") record.tail_sha256 = read.prev_tail_sha256;
  return {
    ...base,
    dev: read.device,
    ino: read.inode,
    size: read.size,
    fetched: { offset: read.offset, bytes: new Uint8Array(Buffer.from(read.body, "base64")), prevTail: read.prev_tail_sha256 },
  };
}

/**
 * 開発コンテナの、前の回にあって今の回に無い会話ログのうち、送っていないバイト列が残るものを返す（ホストの `carryOver` に当たる）。
 * ラッパーは終わるときにセッションファイルを消すが、それまでに書かれた分は会話ログに残っているので、送り切るまで送る側に残し、
 * 次の回も `cursors` に入れる。送る範囲の終端は、終わった後に収集コンテナが最初に読めた大きさで固定する（`drainEnd`）。
 * 消えた・置き換わった会話ログ、引き継いだ・無くなった記録、今 `relay: false` のセッションが指す会話ログは外す。
 * この回に読めなかった（読む量の上限に届いた・一時的に読めなかった）ものは、終端を決めずに残し、読めた回に終端を決める
 */
export function carryOverContainers(
  previous: readonly Conv[],
  current: readonly Conv[],
  records: readonly TranscriptRecord[],
  reads: CollectResult["reads"],
  noRelayPaths: readonly string[] = [],
): Conv[] {
  const live = new Set(current.map(slotOf));
  const quiet = new Set(noRelayPaths);
  const kept = new Map<string, Conv>();
  for (const conv of previous) {
    const slot = slotOf(conv);
    if (conv.fetched === undefined || conv.path === null || live.has(slot) || kept.has(slot)) continue;
    // サブエージェントの会話は、本体を送らないなら送らない
    if (quiet.has(conv.path) || (conv.sub !== undefined && quiet.has(conv.sub.parent.path)) || !records.includes(conv.record)) continue;
    const rec = conv.record;
    const read = reads.find((r) => r.path === conv.path);
    if (read === undefined) {
      // 読む量の上限や一時的な失敗で読めなかった。終わった後の大きさがまだ分からないので、終端を決めずに次の回も `cursors` に残す
      // （前の回の大きさが送信済みの位置以下でも、その後に最後の応答が書き足されているかもしれない）
      if (conv.drainEnd !== undefined && conv.drainEnd <= rec.sent_offset) continue;
      kept.set(slot, { ...conv, size: Math.max(conv.size, rec.sent_offset), fetched: null });
      continue;
    }
    // 消えた会話ログ・置き換わった会話ログには、送り切る続きが無い
    if (read.device === 0 && read.inode === 0 && read.size === 0) continue;
    const known = rec.dev !== 0 || rec.ino !== 0;
    if (rec.sent_offset > 0 && known && (rec.dev !== read.device || rec.ino !== read.inode)) continue;
    const end = conv.drainEnd ?? read.size;
    const size = Math.min(read.size, end);
    if (size <= rec.sent_offset) continue;
    const fetched = { offset: read.offset, bytes: drainBytes(read, end), prevTail: read.prev_tail_sha256 };
    // 終わった会話ログの、改行の無い末尾は待たない
    if (read.offset === rec.sent_offset && fetched.bytes.length === 0) continue;
    if (read.offset === rec.sent_offset && known && read.prev_tail_sha256 !== "") rec.tail_sha256 = read.prev_tail_sha256;
    kept.set(slot, { ...conv, dev: read.device, ino: read.inode, size, drainEnd: end, fetched });
  }
  return [...kept.values()];
}

/** 収集コンテナが読んだ増えた分を、送る範囲の終端（`drainEnd`）までにし、最後の改行で切る */
function drainBytes(read: CollectResult["reads"][number], end: number): Uint8Array {
  return cutAtLine(Buffer.from(read.body, "base64"), end - read.offset);
}

/** バイト列を `limit` までにし、最後の改行で切る。改行が無ければ、チャンクの上限に届く長い行だけをバイトで切る */
function cutAtLine(bytes: Uint8Array, limit: number): Uint8Array {
  if (limit <= 0) return new Uint8Array();
  if (bytes.length <= limit) return new Uint8Array(bytes);
  const cut = bytes.subarray(0, limit);
  const lastNewline = cut.lastIndexOf(0x0a);
  if (lastNewline >= 0) return new Uint8Array(cut.subarray(0, lastNewline + 1));
  return cut.length >= CHUNK_LIMIT ? new Uint8Array(cut) : new Uint8Array();
}
