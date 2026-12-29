import { CHUNK_LIMIT, TAIL_BYTES, type ChunkItem, type ChunkResponse, type StatusItem } from "@nd-factory/contracts/machine-endpoint";
import { type LocalSessionStatus, parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { type localRole } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import type { CollectResult } from "./collect.ts";
import { isSkipped, parseSessionFile, type SessionNotice } from "./sessions.ts";
import { nextPause, rangeKeyOf, type NextPause } from "./pause-ranges.ts";
import { type BatchChunk } from "./schedule.ts";
import { sha256Hex } from "./tail.ts";
import type { PausedRange, TranscriptRecord } from "./state.ts";

// 収集コンテナの結果（collectOnce）から、手元の会話（コンテナの ID・ラッパーの ID の組）を決め、
// 送っていないバイト列を 1 つずつのチャンクにし、サーバーの応答を送信の記録へ反映する。
// PC のシェルで始めた会話は扱わない。共有ディレクトリにも会話ログにも書かない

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
  /** 会話ログの、コンテナの中の実パス */
  path: string;
  dev: number;
  ino: number;
  size: number;
  /** 実パスの SHA-256 の先頭 16 字（新しい記録の会話ログの ID の前半） */
  idPrefix: string;
  record: TranscriptRecord;
  /**
   * 終わった会話ログ（`carryOverContainers`）の送る範囲の終端。セッションファイルが消えたか別の会話ログを指すようになったのを
   * 最初に見つけたときの大きさで固定し、その後に書き足された分（別のラッパーで再開した会話）は送らない
   */
  drainEnd?: number;
  /** その回の `collectOnce` で受けた増えた分（受けていなければ null）。PC から会話ログを開けないので、`readPending` はこの値を使う */
  fetched: { offset: number; bytes: Uint8Array; prevTail: string } | null;
};

export type ChangedStatus = { containerId: string; sessionId: string; sha256: string; item: Omit<StatusItem, "read_at"> };

/** 読まなかったもの。`scope` が `session` のものだけが、ハートビートの `rejected_sessions` の件数に入る（status のファイルとサブエージェントの会話ログの読めなさは数えない） */
type RejectedSession = { containerId: string; sessionId: string; reason: string; scope: "session" | "status" | "subagent" };

export const keyOf = (containerId: string, sessionId: string, agentId?: string): string => `${containerId}\u0000${sessionId}\u0000${agentId ?? ""}`;

/** アカウントの使用率（%）。5 時間と 7 日の窓のうち高い方。届いていなければ 0 */
const usageOf = (status: LocalSessionStatus): number => Math.max(status.rate_limits?.five_hour_used_percentage ?? 0, status.rate_limits?.seven_day_used_percentage ?? 0);

/** 同じ手元の会話（置き場・ラッパー・エージェントの組。本体はエージェントを持たない）の記録か */
const recordOf =
  (notice: SessionNotice, agentId?: string) =>
  (r: TranscriptRecord): boolean =>
    r.container_id === notice.containerId && r.session_id === notice.sessionId && r.agent_id === agentId;

/** 手元の会話の会話ログ 1 つを区別する値（同じ手元の会話でも、会話ログが替わると別の値になる） */
export const slotOf = (conv: Conv): string => `${conv.key}\u0000${conv.record.path}`;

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

/** 送信済みのオフセットから `gapEnd` までの「欠落範囲」のマーカー。契約の上限ごとに分ける */
function gapItem({ record: rec }: Conv, base: PendingBase, gapReason: PendingItem["gapReason"], gapEnd: number): PendingItem {
  return {
    ...base,
    kind: "gap",
    gapReason,
    offset: rec.sent_offset,
    bytes: new Uint8Array(),
    length: 0,
    gapLength: Math.min(gapEnd - rec.sent_offset, CHUNK_LIMIT),
    gapEnd,
    prevTail: rec.tail_sha256,
  };
}

/** 送信済みのオフセットから `end` まで（会話ログの今の大きさまで）の、一時停止の「欠落範囲」のマーカー。送る範囲が無ければ null */
function pausedGap(conv: Conv, base: PendingBase, end: number): PendingItem | null {
  const gapEnd = Math.min(end, conv.size);
  return gapEnd <= conv.record.sent_offset ? null : gapItem(conv, base, "paused", gapEnd);
}

/** 送らない範囲の手前まで読んでも送れる行が無い（行の途中から送らない範囲に入る）とき、その行の頭からを送らない範囲に含める */
const crossingGap = (conv: Conv, base: PendingBase, pause: NextPause): PendingItem | null =>
  pause.kind === "until" && pause.end !== null && conv.size > pause.limit ? pausedGap(conv, base, pause.end) : null;

/**
 * 手元の会話の次のチャンクを用意する。送るものが無ければ null。収集コンテナが読んだ増えた分を使い、
 * 読めない範囲（消えた・短くなった・置き換わった）は「欠落範囲」のマーカー（`missing`）に、一時停止で送らない範囲は
 * マーカー（`paused`）にする。`ranges` は一時停止で送らない範囲の全体
 */
export function readPending(conv: Conv, deferred: boolean, nowMs: number, ranges: readonly PausedRange[]): PendingItem | null {
  const rec = conv.record;
  const base: PendingBase = { key: conv.key, lastSentAt: rec.last_sent_at, deferred, conv, readAt: new Date(nowMs).toISOString() };
  // 読めない範囲は、送信済みのオフセットから今のファイルの大きさまで（短くなった・消えたときは 1 バイト）
  const gap = (): PendingItem => gapItem(conv, base, "missing", Math.max(conv.size, rec.sent_offset + 1));
  if (rec.dev !== conv.dev || rec.ino !== conv.ino) {
    // 同一性がまだ分からない記録（0）は、収集コンテナが最初に読んだ値を取り込む
    const unknown = rec.dev === 0 && rec.ino === 0;
    if (rec.sent_offset > 0 && !unknown) return gap();
    rec.dev = conv.dev;
    rec.ino = conv.ino;
  }
  if (conv.size < rec.sent_offset) return gap();
  const { fetched } = conv;
  // この回に読めていない会話ログの大きさは分からないので、送らない範囲も読めた回に扱う
  if (fetched === null) return null;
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
export function applyOutcome(item: PendingItem, outcome: ChunkOutcome, nowMs: number): boolean {
  const conv = item.conv;
  const rec = conv.record;
  switch (outcome.result) {
    case "stored":
    case "duplicate":
      if (item.kind === "gap" && item.gapReason === "paused") {
        // 送らない範囲は会話ログの中に残っているので、世代を進めずにその後ろから続ける（直前の 4 KB の要約値は、マーカーの後なのでサーバーが照合しない）
        rec.sent_offset = outcome.next_offset;
        rec.tail_sha256 = "";
      } else if (item.kind === "gap" && outcome.next_offset < item.gapEnd) {
        // 欠落範囲の残りを、次の要求で続きのマーカーとして送る（世代はまだ進めない）
        rec.sent_offset = outcome.next_offset;
      } else if (item.kind === "gap") {
        advanceGeneration(conv);
      } else {
        // 送信済みのオフセットは、サーバーの値を正とする
        const previousOffset = rec.sent_offset;
        rec.sent_offset = outcome.next_offset;
        rec.tail_sha256 = sentTail(item, previousOffset, outcome.next_offset);
      }
      rec.last_sent_at = nowMs;
      return false;
    case "offset_gap":
      rec.sent_offset = outcome.expected_offset;
      // 次の回に収集コンテナが返す直前の要約値で埋め直す
      rec.tail_sha256 = "";
      return false;
    case "log_changed":
      advanceGeneration(conv);
      return false;
    case "deferred":
      return true;
  }
}

/**
 * 送った後の直前の 4 KB の要約値。送ったバイト列だけで決まるとき（4 KB 以上送った・頭から送った）はそれで求め、
 * 決まらなければ空にして、次の回に収集コンテナが返す値で埋め直す
 */
function sentTail(item: PendingItem, offset: number, nextOffset: number): string {
  if (nextOffset !== offset + item.bytes.length) return "";
  if (item.bytes.length >= TAIL_BYTES) return sha256Hex(item.bytes.subarray(item.bytes.length - TAIL_BYTES));
  return offset === 0 ? sha256Hex(item.bytes) : "";
}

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
 * 収集コンテナの結果から、コンテナの中の会話を決める。セッションファイルの中身を確かめ直し、
 * 会話ログの記録は `records` に、コンテナの ID・ラッパーの ID・実パスの組で持つ。新しく見つけた会話ログは、次の回の
 * `cursors` に送信済みの位置（無ければ 0）から入る
 */
export function scanContainers(result: CollectResult, env: ScanEnv): ContainerScan {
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

type ScanEnv = { records: TranscriptRecord[]; onRecordsChanged: () => void };
type LogRead = CollectResult["reads"][number];

/** 新しい会話ログの記録の決め方。`record` は使う記録、`waiting` は照合を待つ間に追う記録（この回は何も送らない）。どちらでもなければ null（新しい記録で 0 から送る） */
type Resumed = { readonly record: TranscriptRecord } | { readonly waiting: TranscriptRecord } | null;

function containerConv(env: ScanEnv, notice: SessionNotice, path: string, reads: CollectResult["reads"], sub?: SubagentLink): Conv {
  const read = reads.find((r) => r.path === path);
  const own = env.records.filter(recordOf(notice, sub?.agentId));
  const known = own.find((r) => r.path === path);
  const resumed = known === undefined ? resumePrevious(env, own, path, reads) : { record: known };
  if (resumed !== null && "waiting" in resumed) return { ...convBase(notice, resumed.waiting, sub), ...unread(resumed.waiting) };
  const record = resumed?.record ?? addRecord(env, notice, path, sub);
  const base = convBase(notice, record, sub);
  if (read === undefined) return { ...base, ...unread(record) };
  if (continuesRecord(read, record) && read.device === record.dev && read.inode === record.ino) record.tail_sha256 = read.prev_tail_sha256;
  return {
    ...base,
    dev: read.device,
    ino: read.inode,
    size: read.size,
    fetched: { offset: read.offset, bytes: new Uint8Array(Buffer.from(read.body, "base64")), prevTail: read.prev_tail_sha256 },
  };
}

/** 記録から決まる会話の値。会話ログのパスは、記録のパスである */
const convBase = (notice: SessionNotice, record: TranscriptRecord, sub: SubagentLink | undefined) => ({
  key: keyOf(notice.containerId, notice.sessionId, sub?.agentId),
  containerId: notice.containerId,
  sessionId: notice.sessionId,
  role: notice.role,
  notice,
  ...(sub === undefined ? {} : { sub }),
  path: record.path,
  idPrefix: record.file_id.split("-")[0] ?? sha256Hex(record.path).slice(0, 16),
  record,
});

/** この回に読めていない会話ログの値。送信済みの位置までとみなし、何も送らない */
const unread = (record: TranscriptRecord) => ({ dev: record.dev, ino: record.ino, size: record.sent_offset, fetched: null });

/** 記録の送信済みの位置から読み、直前の要約値を持つか */
const continuesRecord = (read: LogRead, record: TranscriptRecord): boolean => read.offset === record.sent_offset && read.prev_tail_sha256 !== "";

/**
 * 同じラッパーの前の会話ログ（別のアカウントの projects からコピーされた元など）の送信済みの範囲を、新しい会話ログがそのまま頭に持つなら記録を引き継ぐ。
 * ホストからは会話ログを開けないので、前の記録の送信済みの位置を `cursors` に入れて収集コンテナに直前の要約値を返させ、次の回に照合する
 */
function resumePrevious(env: ScanEnv, own: readonly TranscriptRecord[], path: string, reads: CollectResult["reads"]): Resumed {
  const previous = own.filter((r) => r.sent_offset > 0).sort((a, b) => b.last_sent_at - a.last_sent_at)[0];
  if (previous === undefined) return null;
  if (previous.tail_sha256 === "") {
    // 4 KB 未満の追記を送った直後は、前の記録の要約値が空になっている。同じ回に前のパスを読んだ結果があれば、それで埋める
    const oldRead = reads.find((r) => r.path === previous.path);
    // 前のパスをまだ読めていない。新しい記録を作らずに前の会話ログを追い、次の回の `cursors` で前のパスの要約値を受ける
    if (oldRead === undefined) return { waiting: previous };
    // 前のパスが消えた・置き換わったなどで要約値を埋められなければ、照合できないので新しい記録で 0 から送る
    if (!continuesRecord(oldRead, previous) || !isSameFile(oldRead, previous)) return null;
    previous.tail_sha256 = oldRead.prev_tail_sha256;
    env.onRecordsChanged();
  }
  const read = reads.find((r) => r.path === path);
  // まだ照合できない。記録に入れない仮の記録で、前の記録の送信済みの位置を次の回の `cursors` に入れる（この回は何も送らない）
  if (read === undefined || isMissing(read) || read.offset !== previous.sent_offset) return { waiting: { ...previous, path, dev: 0, ino: 0 } };
  if (read.prev_tail_sha256 !== previous.tail_sha256) return null;
  // 前の会話ログの ID・世代・送信済みのオフセットを新しいパスへ引き継ぐ（サーバーから見ると同じ会話ログの続き）
  const record = { ...previous, path, dev: read.device, ino: read.inode };
  env.records.splice(env.records.indexOf(previous), 1, record);
  env.onRecordsChanged();
  return { record };
}

/** 記録と同じファイルを読んだか。記録の device と inode がまだ分からなければ、同じとみなす */
const isSameFile = (read: LogRead, record: TranscriptRecord): boolean => (record.dev === 0 && record.ino === 0) || (read.device === record.dev && read.inode === record.ino);

/** 収集コンテナが読もうとしたときに、会話ログが無かったか */
const isMissing = (read: LogRead): boolean => read.device === 0 && read.inode === 0 && read.size === 0;

/** 新しい記録を足す。同一性（device と inode）は、最初に収集コンテナが読んだときに取り込む */
function addRecord(env: ScanEnv, notice: SessionNotice, path: string, sub: SubagentLink | undefined): TranscriptRecord {
  const record: TranscriptRecord = {
    container_id: notice.containerId,
    path,
    session_id: notice.sessionId,
    ...(sub === undefined ? {} : { agent_id: sub.agentId }),
    file_id: `${sha256Hex(path).slice(0, 16)}-0`,
    generation: 0,
    dev: 0,
    ino: 0,
    sent_offset: 0,
    tail_sha256: "",
    last_sent_at: 0,
  };
  env.records.push(record);
  env.onRecordsChanged();
  return record;
}

/**
 * 開発コンテナの、前の回にあって今の回に無い会話ログのうち、送っていないバイト列が残るものを返す。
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
    if (live.has(slot) || kept.has(slot)) continue;
    // サブエージェントの会話は、本体を送らないなら送らない
    if (quiet.has(conv.path) || (conv.sub !== undefined && quiet.has(conv.sub.parent.path)) || !records.includes(conv.record)) continue;
    const read = reads.find((r) => r.path === conv.path);
    const carried = read === undefined ? carryUnread(conv) : carryRead(conv, read);
    if (carried !== null) kept.set(slot, carried);
  }
  return [...kept.values()];
}

/**
 * 読む量の上限や一時的な失敗で、この回に読めなかった終わった会話ログ。終わった後の大きさがまだ分からないので、終端を決めずに次の回も `cursors` に残す
 * （前の回の大きさが送信済みの位置以下でも、その後に最後の応答が書き足されているかもしれない）
 */
function carryUnread(conv: Conv): Conv | null {
  const rec = conv.record;
  if (conv.drainEnd !== undefined && conv.drainEnd <= rec.sent_offset) return null;
  return { ...conv, size: Math.max(conv.size, rec.sent_offset), fetched: null };
}

/** この回に読めた終わった会話ログ。送り切る続きが残れば、終端を固定して残す */
function carryRead(conv: Conv, read: CollectResult["reads"][number]): Conv | null {
  const rec = conv.record;
  // 消えた会話ログ・置き換わった会話ログには、送り切る続きが無い
  if (isMissing(read)) return null;
  const known = rec.dev !== 0 || rec.ino !== 0;
  if (rec.sent_offset > 0 && known && (rec.dev !== read.device || rec.ino !== read.inode)) return null;
  const end = conv.drainEnd ?? read.size;
  const size = Math.min(read.size, end);
  if (size <= rec.sent_offset) return null;
  const fetched = { offset: read.offset, bytes: drainBytes(read, end), prevTail: read.prev_tail_sha256 };
  // 終わった会話ログの、改行の無い末尾は待たない
  if (read.offset === rec.sent_offset && fetched.bytes.length === 0) return null;
  if (read.offset === rec.sent_offset && known && read.prev_tail_sha256 !== "") rec.tail_sha256 = read.prev_tail_sha256;
  return { ...conv, dev: read.device, ino: read.inode, size, drainEnd: end, fetched };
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
