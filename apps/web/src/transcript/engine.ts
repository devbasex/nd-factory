import { classifyLine } from "./classify.ts";
import { foldEntries } from "./fold.ts";
import { createLineStore, type LineStore } from "./line-store.ts";
import type { ChunkIn, DisplayUnit, ImageRef, LineEntry } from "./types.ts";

// 会話ログの行を持ち、解析して表示単位の並びを返す入れ物（docs/nd-factory/detail/local-conversation.md の「表示の流れ」）。
// DOM を使わないので、Web Worker の中でもフロントの側（createInlineTranscript）でも、単体テストの中でも同じコードで動く

/** 持つ行のバイト数の合計の上限（本体の流れ） */
const TRANSCRIPT_MAX_BYTES = 24 * 1024 * 1024;
/** 同時に開けるサブエージェントの会話の流れ @internal */
export const OPEN_SUBAGENTS_MAX = 3;
// サブエージェントの会話の流れ 1 つが持つ量は、本体の 1/8（3 つ開いても本体の上限の 4 分の 3 に収まる）
const SUBAGENT_SHARE = 8;

/** 本体の流れの名前。サブエージェントの会話の流れは agent_id */
export const MAIN_STREAM = "main";

type SourceRef = Extract<DisplayUnit, { kind: "human" }>["source"];

export type WorkerRequest =
  // caughtUp は、読んだページが最新の端まで届いたこと（新しい方を落としていた印を外す）
  | { type: "append"; stream: string; chunks: readonly ChunkIn[]; caughtUp?: boolean }
  | { type: "prepend"; stream: string; chunks: readonly ChunkIn[] }
  | { type: "image"; stream: string; ref: ImageRef; id: number }
  | { type: "source"; stream: string; ref: SourceRef; id: number }
  | { type: "close"; stream: string }
  // stream を渡せばその流れだけを、渡さなければすべての流れを空にする
  | { type: "reset"; stream?: string };

type WorkerErrorCode = "bad_image" | "unknown_stream" | "worker_crashed" | "worker_unavailable";

export type WorkerReply =
  | {
      type: "units";
      stream: string;
      units: readonly DisplayUnit[];
      // 持っているチャンクの最も古い連番（古い分を読むときのカーソル）。何も持たなければ null
      oldestSeq: number | null;
      // 持っている範囲より前にまだ読める分があるか（先頭が会話ログの先頭でない・上限で古い方を落とした）
      hasOlder: boolean;
      // 上限で古い方・新しい方を落とした印。どちらも、読み直すときに最初に読むチャンクの連番（この連番のチャンクを含めて読む）
      trimmedBefore: number | null;
      trimmedAfter: number | null;
      // バイト列が続かず、読み直しが要る会話ログの ID
      reload: readonly string[];
    }
  | { type: "image"; id: number; blob: Blob }
  | { type: "source"; id: number; lines: readonly string[] | null }
  | { type: "error"; code: WorkerErrorCode; id?: number };

export type TranscriptEngine = { handle(request: WorkerRequest): WorkerReply | null };

type Stream = {
  store: LineStore;
  entries: Map<number, LineEntry>;
  oldestSeq: number | null;
  // 持っている最も古いチャンクが、会話ログの先頭（オフセット 0）から始まるか
  startsAtHead: boolean;
  trimmedBefore: number | null;
  trimmedAfter: number | null;
};

function newStream(maxBytes: number): Stream {
  return { store: createLineStore({ maxBytes }), entries: new Map(), oldestSeq: null, startsAtHead: false, trimmedBefore: null, trimmedAfter: null };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// 画像のブロックを、元の行の JSON から ImageRef の path でたどる
function imageData(text: string, path: readonly number[]): string | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(root) || !isObject(root["message"])) return null;
  let node: unknown = root["message"]["content"];
  path.forEach((index, depth) => {
    if (depth > 0) node = isObject(node) ? node["content"] : undefined;
    node = Array.isArray(node) ? node[index] : undefined;
  });
  if (!isObject(node) || !isObject(node["source"])) return null;
  const data = node["source"]["data"];
  return typeof data === "string" ? data : null;
}

function base64Blob(data: string, mediaType: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mediaType });
}

// 流れの行を解析して、表示単位の返答にする。解析した行は次の返答でも使い、落ちた行の分は忘れる
function unitsReply(stream: Stream, name: string, reload: readonly string[]): WorkerReply {
  const lines = stream.store.lines();
  const live = new Set<number>();
  const entries: LineEntry[] = [];
  for (const line of lines) {
    live.add(line.line);
    let entry = stream.entries.get(line.line);
    if (entry === undefined) {
      entry = classifyLine(line);
      stream.entries.set(line.line, entry);
    }
    entries.push(entry);
  }
  for (const key of [...stream.entries.keys()]) if (!live.has(key)) stream.entries.delete(key);
  return {
    type: "units",
    stream: name,
    units: foldEntries(entries),
    oldestSeq: stream.trimmedBefore ?? stream.oldestSeq,
    hasOlder: stream.trimmedBefore !== null || !stream.startsAtHead,
    trimmedBefore: stream.trimmedBefore,
    trimmedAfter: stream.trimmedAfter,
    reload,
  };
}

function noteOldest(stream: Stream, chunks: readonly ChunkIn[]): void {
  for (const chunk of chunks) {
    if (stream.oldestSeq === null || chunk.seq < stream.oldestSeq) {
      stream.oldestSeq = chunk.seq;
      stream.startsAtHead = chunk.startOffset === 0;
    }
  }
}

function imageReply(stream: Stream | undefined, request: Extract<WorkerRequest, { type: "image" }>): WorkerReply {
  const bad: WorkerReply = { type: "error", code: "bad_image", id: request.id };
  const line = stream?.store.lines().find((l) => l.line === request.ref.line);
  if (line === undefined || !("text" in line)) return bad;
  const data = imageData(line.text, request.ref.path);
  if (data === null) return bad;
  try {
    return { type: "image", id: request.id, blob: base64Blob(data, request.ref.mediaType) };
  } catch {
    return bad;
  }
}

function sourceReply(stream: Stream | undefined, request: Extract<WorkerRequest, { type: "source" }>): WorkerReply {
  if (stream === undefined) return { type: "source", id: request.id, lines: null };
  const held = new Map(stream.store.lines().map((l) => [l.line, l]));
  const texts: string[] = [];
  for (const index of request.ref.lines) {
    const line = held.get(index);
    if (line === undefined || !("text" in line)) return { type: "source", id: request.id, lines: null };
    texts.push(line.text);
  }
  return { type: "source", id: request.id, lines: texts };
}

export function createTranscriptEngine(limits: { maxBytes: number } = { maxBytes: TRANSCRIPT_MAX_BYTES }): TranscriptEngine {
  const streams = new Map<string, Stream>();
  // 開いた順（4 つ目を開くと、最も前に開いた流れを閉じる）
  const opened: string[] = [];

  function streamOf(name: string): Stream {
    const found = streams.get(name);
    if (found !== undefined) return found;
    if (name !== MAIN_STREAM) {
      if (opened.length >= OPEN_SUBAGENTS_MAX) {
        const oldest = opened.shift();
        if (oldest !== undefined) streams.delete(oldest);
      }
      opened.push(name);
    }
    const made = newStream(name === MAIN_STREAM ? limits.maxBytes : Math.max(1, Math.floor(limits.maxBytes / SUBAGENT_SHARE)));
    streams.set(name, made);
    return made;
  }

  function append(request: Extract<WorkerRequest, { type: "append" }>): WorkerReply {
    const stream = streamOf(request.stream);
    noteOldest(stream, request.chunks);
    const { reload } = stream.store.append(request.chunks);
    const trimmed = stream.store.trim("newer");
    if (trimmed.droppedBefore !== null) stream.trimmedBefore = trimmed.droppedBefore;
    if (request.caughtUp === true) stream.trimmedAfter = null;
    // 落とした新しい方を 1 ページ読み直した。足したチャンクは最後まで読み終えているので、次はその後ろのチャンクから読む
    else if (stream.trimmedAfter !== null && request.chunks.length > 0) stream.trimmedAfter = Math.max(...request.chunks.map((c) => c.seq)) + 1;
    return unitsReply(stream, request.stream, reload);
  }

  function prepend(request: Extract<WorkerRequest, { type: "prepend" }>): WorkerReply {
    const stream = streamOf(request.stream);
    if (stream.trimmedBefore !== null) {
      // 古い方を落とした後の読み足しは、足したページの最も古いチャンクが新しい頭になる
      stream.oldestSeq = null;
      stream.trimmedBefore = null;
    }
    noteOldest(stream, request.chunks);
    stream.store.prepend(request.chunks);
    const trimmed = stream.store.trim("older");
    if (trimmed.droppedAfter !== null) stream.trimmedAfter = trimmed.droppedAfter;
    return unitsReply(stream, request.stream, []);
  }

  // 流れを 1 つ忘れる。名前が無ければ、すべてを忘れる
  function forget(name: string | undefined): null {
    if (name === undefined) {
      streams.clear();
      opened.length = 0;
      return null;
    }
    streams.delete(name);
    const at = opened.indexOf(name);
    if (at >= 0) opened.splice(at, 1);
    return null;
  }

  function handle(request: WorkerRequest): WorkerReply | null {
    switch (request.type) {
      case "append":
        return append(request);
      case "prepend":
        return prepend(request);
      case "reset":
      case "close":
        return forget(request.stream);
      case "image":
        return imageReply(streams.get(request.stream), request);
      case "source":
        return sourceReply(streams.get(request.stream), request);
    }
  }

  return { handle };
}

/** Worker の中の振り分け */
export function handleWorkerMessage(engine: TranscriptEngine, message: WorkerRequest): WorkerReply | null {
  return engine.handle(message);
}
