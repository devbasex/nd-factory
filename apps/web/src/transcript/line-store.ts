import { concatBytes, decodeLine } from "./read-chunk.ts";
import type { ChunkIn, GapReason, SourceLine } from "./types.ts";

// 会話ログの ID と世代ごとの残りのバイト列と、読み終えた行の並びを持つ入れ物（決定 10・15・17）。
// バイト列が続いているかは、連番でなく、同じ会話ログの ID の開始オフセットと長さで判定する（サーバーは連番を飛ばして振る）。
// 行の文は元の会話ログのバイト列を UTF-8 で読んだまま持ち、変えない（受け入れ条件 7）

// 持つ行のバイト数の合計の既定の上限（design-detail-frontend.md の「内部のデータと定数」）
const LINE_STORE_MAX_BYTES = 24 * 1024 * 1024;

const NEWLINE = 0x0a;
const EMPTY = new Uint8Array(0);

export type LineStore = {
  // 新しい方のチャンクを連番の順に足す。reload は、バイト列が続かず読み直しが要る会話ログの ID の並び
  append(chunks: readonly ChunkIn[]): { added: readonly SourceLine[]; reload: readonly string[] };
  // 古い方のページのチャンクを前に足し、前に持っていた頭の切れ端をつないで行にする
  prepend(chunks: readonly ChunkIn[]): { added: readonly SourceLine[] };
  // 持つ行のバイト数の合計が上限を超えたら、読み込んだ向きと反対の端から落とす。今読み込んだ範囲の行は落とさない。
  // droppedBefore は残った最も古い行が始まるチャンクの連番（古い方を読み直すときは、この連番のチャンクから読む）。
  // droppedAfter は残った最も新しい行が終わるチャンクの連番（新しい方を読み直すときは、この連番のチャンクから読む）
  trim(keep: "newer" | "older"): { droppedBefore: number | null; droppedAfter: number | null };
  // 持っている行の並び（古い順）
  lines(): readonly SourceLine[];
};

// 会話ログの ID ごとの読み取りの状態
type FileState = {
  fileId: string;
  generation: number;
  continued: boolean;
  // 持っているバイト列の最初のオフセット（頭の切れ端の始まり）と、受けたバイト列の終わりのオフセット
  start: number;
  end: number;
  // 頭の切れ端（start が 0 より大きいときの、最初の改行の前まで。改行を含まない）。前のページとつなぐまで行にしない。
  // null なら切れ端は無い。headComplete は切れ端の終わり（改行か欠落範囲）が来たこと、headEnd は切れ端の後ろのオフセット
  head: Uint8Array | null;
  headComplete: boolean;
  headEnd: number;
  headSeq: number;
  // 改行がまだ来ていない末尾のバイト列
  pending: Uint8Array;
  pendingStart: number;
  pendingSeq: number;
  // trim で端を落とした印。落とした端では、読み直したチャンクと持っている範囲の重なりを許して重なった分を除く
  trimmedStart: boolean;
  trimmedEnd: boolean;
};

// 持つ 1 行。SourceLine に、落とすときと読み直すときに要る位置を足したもの
type Held = {
  fileId: string;
  generation: number;
  continued: boolean;
  body: { text: string } | { gap: true; reason: GapReason };
  startSeq: number;
  endSeq: number;
  startOffset: number;
  endOffset: number;
  bytes: number;
  line: number;
};

type Draft = Omit<Held, "line">;

function newState(chunk: ChunkIn): FileState {
  return {
    fileId: chunk.fileId,
    generation: chunk.generation,
    continued: chunk.continued === true,
    start: chunk.startOffset,
    end: chunk.startOffset,
    head: chunk.startOffset > 0 ? EMPTY : null,
    headComplete: false,
    headEnd: chunk.startOffset,
    headSeq: chunk.seq,
    pending: EMPTY,
    pendingStart: chunk.startOffset,
    pendingSeq: chunk.seq,
    trimmedStart: false,
    trimmedEnd: false,
  };
}

function textDraft(state: FileState, bytes: Uint8Array, at: { startSeq: number; endSeq: number; startOffset: number; endOffset: number }): Draft {
  return { fileId: state.fileId, generation: state.generation, continued: state.continued, body: { text: decodeLine(bytes) }, bytes: bytes.length + 1, ...at };
}

// 1 つのチャンク（重なりを除いた後）を状態に足し、そろった行を out に足す
function feed(state: FileState, chunk: ChunkIn, out: Draft[]): void {
  const end = chunk.startOffset + chunk.length;
  if (chunk.body === null) {
    // 欠落範囲。その会話ログの ID の残りのバイト列（行の後ろが欠けた行）を捨てる。後ろのバイト列は欠落範囲の終わりから読む
    out.push({
      fileId: state.fileId,
      generation: state.generation,
      continued: state.continued,
      body: { gap: true, reason: chunk.gapReason ?? "missing" },
      startSeq: chunk.seq,
      endSeq: chunk.seq,
      startOffset: chunk.startOffset,
      endOffset: end,
      bytes: 0,
    });
    if (state.head !== null && !state.headComplete) {
      state.headComplete = true;
      state.headEnd = chunk.startOffset;
    }
    state.pending = EMPTY;
    state.pendingStart = end;
    state.pendingSeq = chunk.seq;
    state.end = end;
    return;
  }
  let bytes = chunk.body;
  let offset = chunk.startOffset;
  if (state.head !== null && !state.headComplete) {
    const idx = bytes.indexOf(NEWLINE);
    if (idx === -1) {
      state.head = concatBytes(state.head, bytes);
      state.headEnd = end;
      state.end = end;
      return;
    }
    state.head = concatBytes(state.head, bytes.subarray(0, idx));
    state.headComplete = true;
    state.headEnd = offset + idx + 1;
    bytes = bytes.subarray(idx + 1);
    offset += idx + 1;
    state.pendingStart = offset;
    state.pendingSeq = chunk.seq;
  }
  if (state.pending.length === 0) {
    state.pendingStart = offset;
    state.pendingSeq = chunk.seq;
  }
  let lineStart = 0;
  let joinedPending = state.pending;
  for (let i = bytes.indexOf(NEWLINE); i !== -1; i = bytes.indexOf(NEWLINE, lineStart)) {
    const lineBytes = concatBytes(joinedPending, bytes.subarray(lineStart, i));
    const startOffset = state.pendingStart;
    const endOffset = offset + i + 1;
    if (lineBytes.length > 0) out.push(textDraft(state, lineBytes, { startSeq: state.pendingSeq, endSeq: chunk.seq, startOffset, endOffset }));
    joinedPending = EMPTY;
    lineStart = i + 1;
    state.pendingStart = endOffset;
    state.pendingSeq = chunk.seq;
  }
  state.pending = concatBytes(joinedPending, bytes.subarray(lineStart)).slice();
  state.end = end;
}

// チャンクのうち、オフセットが from より前の分を除く（重なった分を 2 回読まない）
function clipFront(chunk: ChunkIn, from: number): ChunkIn | null {
  const end = chunk.startOffset + chunk.length;
  if (end <= from) return null;
  if (chunk.startOffset >= from) return chunk;
  const skip = from - chunk.startOffset;
  return { ...chunk, startOffset: from, length: end - from, body: chunk.body === null ? null : chunk.body.subarray(skip) };
}

// チャンクのうち、オフセットが to より後の分を除く
function clipBack(chunk: ChunkIn, to: number): ChunkIn | null {
  if (chunk.startOffset >= to) return null;
  const end = chunk.startOffset + chunk.length;
  if (end <= to) return chunk;
  const keep = to - chunk.startOffset;
  return { ...chunk, length: keep, body: chunk.body === null ? null : chunk.body.subarray(0, keep) };
}

// trim で古い側を落とした後の、持っているバイト列の始まり。rest は残った行
function cutStart(state: FileState, rest: readonly Held[]): void {
  // 残った最も古い行の始まりにする（そこは行の境目なので、頭の切れ端は無い）
  state.start = rest[0]?.startOffset ?? (state.pending.length > 0 ? state.pendingStart : state.end);
  state.head = null;
  state.headComplete = false;
}

// trim で新しい側を落とした後の、受けたバイト列の終わり。rest は残った行
function cutEnd(state: FileState, rest: readonly Held[]): void {
  // 残った最も新しい行の終わりにする
  const fallback = state.head !== null && state.headComplete ? state.headEnd : state.start;
  state.end = rest.at(-1)?.endOffset ?? fallback;
  if (rest.length === 0 && state.head !== null && !state.headComplete) state.head = EMPTY;
  state.pending = EMPTY;
  state.pendingStart = state.end;
}

function toSource(held: Held): SourceLine {
  // 同じ会話ログの書き換え（世代が進んだもの）の先頭は、会話の始まりではない
  const opens = held.continued && held.generation === 0 && held.startOffset === 0;
  const base = { line: held.line, seq: held.startSeq, fileId: held.fileId, generation: held.generation, ...(opens ? { opens } : {}) };
  return "text" in held.body ? { ...base, text: held.body.text } : { ...base, gap: true, reason: held.body.reason };
}

function bySeq(chunks: readonly ChunkIn[]): ChunkIn[] {
  return [...chunks].sort((a, b) => a.seq - b.seq);
}

// ページのチャンク（頭は start）を読み、ページの状態にする。ページの中でバイト列が続かなければ、そこまでの末尾を 1 行として出し、続きから読む
function readPage(start: ChunkIn, clipped: readonly ChunkIn[], out: Draft[]): FileState {
  const page = newState(start);
  for (const chunk of clipped) {
    if (chunk.startOffset !== page.end && chunk !== start) {
      if (page.pending.length > 0) out.push(textDraft(page, page.pending, { startSeq: page.pendingSeq, endSeq: page.pendingSeq, startOffset: page.pendingStart, endOffset: page.end }));
      page.pending = EMPTY;
      page.pendingStart = chunk.startOffset;
      page.pendingSeq = chunk.seq;
    }
    feed(page, chunk, out);
  }
  return page;
}

// 読んだページ（最後のチャンクの seq は lastSeq）を、持っている状態の前につなぐ
function joinPage(existing: FileState, page: FileState, lastSeq: number, out: Draft[]): void {
  const contiguous = page.end === existing.start;
  if (contiguous && existing.head !== null && page.head !== null && !page.headComplete) {
    // ページに改行が無く、ページ全体が持っている頭の切れ端と同じ行の途中にある。行頭がまだ届いていないので行にせず、
    // ページのバイト列を切れ端の前につないで持ち越す（1 行が 3 ページ以上にまたがっても途中のバイト列を欠かない）
    existing.head = concatBytes(page.head, existing.head);
    existing.start = page.start;
    existing.headSeq = page.headSeq;
    existing.trimmedStart = false;
    return;
  }
  if (contiguous) joinTail(existing, page, out);
  else splitTail(existing, page, lastSeq, out);
  existing.start = page.start;
  existing.head = page.head;
  existing.headComplete = page.headComplete;
  existing.headEnd = page.headEnd;
  existing.headSeq = page.headSeq;
  existing.trimmedStart = false;
}

// ページの末尾が、持っている頭の切れ端に続く
function joinTail(existing: FileState, page: FileState, out: Draft[]): void {
  if (existing.head === null) return;
  if (existing.headComplete) {
    // 頭の切れ端を、ページの末尾とつないで 1 行にする
    const joined = concatBytes(page.pending, existing.head);
    if (joined.length > 0) {
      out.push(textDraft(page, joined, { startSeq: page.pendingSeq, endSeq: existing.headSeq, startOffset: page.pendingStart, endOffset: existing.headEnd }));
    }
    return;
  }
  // 持っているバイト列に改行がまだ無い。ページの末尾と合わせて、まだ行にならないバイト列として持つ
  existing.pending = concatBytes(concatBytes(page.pending, existing.head), existing.pending);
  existing.pendingStart = page.pendingStart;
  existing.pendingSeq = page.pendingSeq;
}

// 頭の切れ端がつながらない。ページの末尾と切れ端を、それぞれ 1 行として出す（読めない行として見える）
function splitTail(existing: FileState, page: FileState, lastSeq: number, out: Draft[]): void {
  if (page.pending.length > 0) out.push(textDraft(page, page.pending, { startSeq: page.pendingSeq, endSeq: lastSeq, startOffset: page.pendingStart, endOffset: page.end }));
  if (existing.head !== null && existing.head.length > 0) {
    out.push(textDraft(existing, existing.head, { startSeq: existing.headSeq, endSeq: existing.headSeq, startOffset: existing.start, endOffset: existing.headEnd }));
  }
}

export function createLineStore(limits: { maxBytes: number } = { maxBytes: LINE_STORE_MAX_BYTES }): LineStore {
  const states = new Map<string, FileState>();
  let held: Held[] = [];
  let nextNewer = 0;
  let nextOlder = -1;
  // 直前の append か prepend で足した行の番号の範囲（trim で落とさない）
  let protectedRange: { lo: number; hi: number } | null = null;

  function append(chunks: readonly ChunkIn[]): { added: readonly SourceLine[]; reload: readonly string[] } {
    const drafts: Draft[] = [];
    const reload: string[] = [];
    for (const raw of bySeq(chunks)) {
      let state = states.get(raw.fileId);
      let chunk: ChunkIn | null = raw;
      if (state === undefined) {
        state = newState(raw);
        states.set(raw.fileId, state);
      } else if (raw.startOffset !== state.end) {
        if (!(state.trimmedEnd && raw.startOffset < state.end)) {
          // 読み出しの取りこぼし。その会話ログの ID の残りのバイト列を捨て、読み直しを頼む
          states.delete(raw.fileId);
          if (!reload.includes(raw.fileId)) reload.push(raw.fileId);
          continue;
        }
        // trim で新しい方を落とした後の読み直し。持っている範囲と重なった分を除く
        chunk = clipFront(raw, state.end);
        if (chunk === null) continue;
      }
      state.trimmedEnd = false;
      feed(state, chunk, drafts);
    }
    const added = drafts.map((draft) => ({ ...draft, line: nextNewer++ }));
    held = [...held, ...added];
    protectedRange = added.length > 0 ? { lo: added[0]?.line ?? 0, hi: added.at(-1)?.line ?? 0 } : null;
    return { added: added.map(toSource), reload };
  }

  // 1 つの会話ログの ID のページを読み、持っている頭の切れ端とつなぐ
  function prependFile(fileChunks: readonly ChunkIn[], out: Draft[]): void {
    const first = fileChunks[0];
    if (first === undefined) return;
    const existing = states.get(first.fileId);
    const limit = existing?.trimmedStart === true ? existing.start : Number.POSITIVE_INFINITY;
    const clipped = fileChunks.map((chunk) => clipBack(chunk, limit)).filter((chunk): chunk is ChunkIn => chunk !== null);
    const start = clipped[0];
    if (start === undefined) return;
    const page = readPage(start, clipped, out);
    if (existing === undefined) states.set(page.fileId, page);
    else joinPage(existing, page, clipped.at(-1)?.seq ?? start.seq, out);
  }

  function prepend(chunks: readonly ChunkIn[]): { added: readonly SourceLine[] } {
    // 会話ログの ID ごとに、ページの中で最初に現れた順に読む（1 つの会話の流れでは、会話ログの ID は順に切り替わる）
    const groups = new Map<string, ChunkIn[]>();
    for (const chunk of bySeq(chunks)) {
      const group = groups.get(chunk.fileId) ?? [];
      group.push(chunk);
      groups.set(chunk.fileId, group);
    }
    const drafts: Draft[] = [];
    for (const group of groups.values()) prependFile(group, drafts);
    const base = nextOlder - drafts.length + 1;
    const added = drafts.map((draft, i) => ({ ...draft, line: base + i }));
    nextOlder = base - 1;
    held = [...added, ...held];
    protectedRange = added.length > 0 ? { lo: base, hi: nextOlder + drafts.length } : null;
    return { added: added.map(toSource) };
  }

  function isProtected(item: Held): boolean {
    return protectedRange !== null && item.line >= protectedRange.lo && item.line <= protectedRange.hi;
  }

  // 上限に収まるか、守る範囲に当たるまで、残さない側の端から行を落とす。返すのは落とした行
  function dropOver(keep: "newer" | "older"): Held[] {
    let total = held.reduce((sum, item) => sum + item.bytes, 0);
    const dropped: Held[] = [];
    const edge = keep === "newer" ? () => held[0] : () => held.at(-1);
    for (let item = edge(); total > limits.maxBytes && item !== undefined && !isProtected(item); item = edge()) {
      if (keep === "newer") held.shift();
      else held.pop();
      total -= item.bytes;
      dropped.push(item);
    }
    return dropped;
  }

  function trim(keep: "newer" | "older"): { droppedBefore: number | null; droppedAfter: number | null } {
    const dropped = dropOver(keep);
    if (dropped.length === 0) return { droppedBefore: null, droppedAfter: null };
    for (const fileId of new Set(dropped.map((item) => item.fileId))) {
      const state = states.get(fileId);
      if (state === undefined) continue;
      const rest = held.filter((item) => item.fileId === fileId);
      if (keep === "newer") cutStart(state, rest);
      else cutEnd(state, rest);
    }
    // 境目のチャンクは丸ごと読み直すので、行を落としていない会話ログの ID とも重なる。どの ID でも重なった分を除く
    for (const state of states.values()) {
      if (keep === "newer") state.trimmedStart = true;
      else state.trimmedEnd = true;
    }
    return keep === "newer" ? { droppedBefore: held[0]?.startSeq ?? null, droppedAfter: null } : { droppedBefore: null, droppedAfter: held.at(-1)?.endSeq ?? null };
  }

  return { append, prepend, trim, lines: () => held.map(toSource) };
}
