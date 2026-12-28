import { createLogger } from "@nd-factory/core/log";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ImageLoader } from "../screens/local/image-view.tsx";
import type { SourceLoader } from "../screens/local/unit-view.tsx";
import { createRawReporter } from "./fold.ts";
import { keepSame } from "./keep-same.ts";
import { createTranscriptEngine, MAIN_STREAM, type TranscriptEngine, type WorkerReply, type WorkerRequest } from "./engine.ts";
import type { ChunkIn, DisplayUnit } from "./types.ts";

// 会話ごとに Web Worker を作り、解析した表示単位の並びを受けて状態にする（docs/nd-factory/detail/local-conversation.md の「表示の流れ」）。
// Worker を作れない環境（古いブラウザ・jsdom）と、2 回続けて落ちた後は、同じ関数をフロントの側で動かす

/** 表示単位の並びと、その流れの読み込みの状態 */
type StreamView = {
  units: readonly DisplayUnit[];
  // 持っているチャンクの最も古い連番（古い分を読むときのカーソル）
  oldestSeq: number | null;
  hasOlder: boolean;
  // 上限で古い方・新しい方を落とした印（読み直すときに最初に読むチャンクの連番。このチャンクを含めて読む）
  trimmedBefore: number | null;
  trimmedAfter: number | null;
};

const EMPTY_VIEW: StreamView = { units: [], oldestSeq: null, hasOlder: false, trimmedBefore: null, trimmedAfter: null };

/** 開いたサブエージェントの会話の流れ */
export type TranscriptStream = {
  subscribe(onUnits: (units: readonly DisplayUnit[]) => void): () => void;
  view(): StreamView;
  append(chunks: readonly ChunkIn[], caughtUp?: boolean): Promise<readonly string[]>;
  prepend(chunks: readonly ChunkIn[]): Promise<void>;
  reset(): Promise<void>;
  close(): void;
};

/** Worker の最小の形（テストの偽の Worker もこの形で渡す） @internal */
export type WorkerLike = {
  postMessage(message: WorkerRequest): void;
  terminate(): void;
  onmessage: ((event: { data: WorkerReply }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

export type TranscriptOptions = {
  // 無ければ Vite が束ねる Worker を作る。作れなければ null を返す（フロントの側で動かす）
  createWorker?: () => WorkerLike | null;
};

function defaultWorker(): WorkerLike | null {
  if (typeof Worker === "undefined") return null;
  return new Worker(new URL("./transcript.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike;
}

type Waiter = { resolve: (reply: WorkerReply | null) => void };
type Task = { request: Extract<WorkerRequest, { type: "append" | "prepend" | "reset" | "close" }>; waiters: Waiter[] };

type TranscriptController = {
  subscribe(listener: () => void): () => void;
  view(stream: string): StreamView;
  epoch(): number;
  failed(): boolean;
  append(stream: string, chunks: readonly ChunkIn[], caughtUp?: boolean): Promise<readonly string[]>;
  prepend(stream: string, chunks: readonly ChunkIn[]): Promise<void>;
  reset(stream?: string): Promise<void>;
  closeStream(stream: string): void;
  image(stream: string, ref: Parameters<ImageLoader["load"]>[0]): Promise<Blob>;
  source(stream: string, ref: Parameters<SourceLoader["load"]>[0]): Promise<readonly string[] | null>;
  dispose(): void;
};

/** フロントの側で動く Worker のつなぎ。要求は 1 本の列にして送り、前の units を受けてから次を送る（連番の順を崩さない） */
function createTranscriptController(options: TranscriptOptions = {}): TranscriptController {
  const makeWorker = options.createWorker ?? defaultWorker;
  const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });
  // 表示の形へ分けられない行は、1 つの会話につき 1 回だけ、件数と理由をログに出す
  const reportRaw = createRawReporter(log);
  const listeners = new Set<() => void>();
  const views = new Map<string, StreamView>();
  let epoch = 0;
  let crashes = 0;
  let failed = false;

  let worker: WorkerLike | null = null;
  let inline: TranscriptEngine | null = null;
  let nextId = 1;
  const waiting = new Map<number, Waiter>();
  let inFlight: Waiter | null = null;
  const queue: Task[] = [];
  let busy = false;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  // 最初に使うときに作る（外した後に使われたら作り直す。開発のときの StrictMode が効果を 2 度走らせても動く）
  function ensure(): void {
    if (worker === null && inline === null) attach();
  }

  function attach(): void {
    worker = makeWorker();
    if (worker === null) {
      inline = createInlineTranscript();
      return;
    }
    const mine = worker;
    mine.onmessage = (event) => {
      if (worker === mine) deliver(event.data);
    };
    mine.onerror = () => {
      if (worker === mine) crash();
    };
  }

  function deliver(reply: WorkerReply): void {
    if (reply.type === "units") {
      views.set(reply.stream, { units: keepSame(views.get(reply.stream)?.units ?? [], reply.units), oldestSeq: reply.oldestSeq, hasOlder: reply.hasOlder, trimmedBefore: reply.trimmedBefore, trimmedAfter: reply.trimmedAfter });
      failed = false;
      reportRaw(reply.units);
      notify();
      const waiter = inFlight;
      inFlight = null;
      waiter?.resolve(reply);
      return;
    }
    const id = reply.id;
    if (id === undefined) return;
    const waiter = waiting.get(id);
    waiting.delete(id);
    waiter?.resolve(reply);
  }

  function crash(): void {
    log.warn("会話の Worker が落ちた", { code: "worker_crashed", units: [...views.values()].reduce((sum, v) => sum + v.units.length, 0) });
    worker?.terminate();
    worker = null;
    crashes += 1;
    for (const waiter of [inFlight, ...waiting.values()]) waiter?.resolve(null);
    inFlight = null;
    waiting.clear();
    for (const task of queue.splice(0)) for (const waiter of task.waiters) waiter.resolve(null);
    views.clear();
    epoch += 1;
    failed = true;
    if (crashes >= 2) {
      log.warn("会話の Worker を使わず、フロントの側で動かす", { code: "worker_unavailable" });
      inline = createInlineTranscript();
    } else {
      attach();
    }
    notify();
  }

  // 列の先頭の要求を送り、答えを待って次へ進む
  async function pump(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
        const reply = await roundTrip(task.request);
        for (const waiter of task.waiters) waiter.resolve(reply);
      }
    } finally {
      busy = false;
    }
  }

  function roundTrip(request: Task["request"]): Promise<WorkerReply | null> {
    ensure();
    if (request.type === "reset" || request.type === "close") {
      if (request.type === "reset") {
        if (request.stream === undefined) views.clear();
        else views.delete(request.stream);
      } else views.delete(request.stream);
      if (inline !== null) inline.handle(request);
      else worker?.postMessage(request);
      notify();
      return Promise.resolve(null);
    }
    if (inline !== null) {
      const reply = inline.handle(request);
      if (reply !== null) deliver(reply);
      return Promise.resolve(reply);
    }
    return new Promise((resolve) => {
      inFlight = { resolve };
      worker?.postMessage(request);
    });
  }

  function enqueue(request: Task["request"]): Promise<WorkerReply | null> {
    return new Promise((resolve) => {
      const waiter: Waiter = { resolve };
      const last = queue.at(-1);
      // 待っている間に来た append は 1 つにまとめて送る
      if (request.type === "append" && last?.request.type === "append" && last.request.stream === request.stream) {
        last.request = { ...last.request, chunks: [...last.request.chunks, ...request.chunks], caughtUp: last.request.caughtUp === true || request.caughtUp === true };
        last.waiters.push(waiter);
      } else {
        queue.push({ request, waiters: [waiter] });
      }
      void pump();
    });
  }

  function direct(request: Extract<WorkerRequest, { type: "image" | "source" }>): Promise<WorkerReply | null> {
    ensure();
    if (inline !== null) return Promise.resolve(inline.handle(request));
    return new Promise((resolve) => {
      waiting.set(request.id, { resolve });
      worker?.postMessage(request);
    });
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    view: (stream) => views.get(stream) ?? EMPTY_VIEW,
    epoch: () => epoch,
    failed: () => failed,
    async append(stream, chunks, caughtUp) {
      const reply = await enqueue({ type: "append", stream, chunks, ...(caughtUp === true ? { caughtUp } : {}) });
      return reply?.type === "units" ? reply.reload : [];
    },
    async prepend(stream, chunks) {
      await enqueue({ type: "prepend", stream, chunks });
    },
    async reset(stream) {
      await enqueue(stream === undefined ? { type: "reset" } : { type: "reset", stream });
    },
    closeStream(stream) {
      void enqueue({ type: "close", stream });
    },
    async image(stream, ref) {
      const reply = await direct({ type: "image", stream, ref, id: nextId++ });
      if (reply?.type === "image") return reply.blob;
      throw new Error("画像を読めない");
    },
    async source(stream, ref) {
      const reply = await direct({ type: "source", stream, ref, id: nextId++ });
      return reply?.type === "source" ? reply.lines : null;
    },
    dispose() {
      worker?.terminate();
      worker = null;
      inline = null;
      views.clear();
      listeners.clear();
      for (const waiter of [inFlight, ...waiting.values()]) waiter?.resolve(null);
      for (const task of queue.splice(0)) for (const waiter of task.waiters) waiter.resolve(null);
    },
  };
}

/** Worker と同じ要求と返す値を、フロントの側の関数呼び出しで行う（Worker を作れない環境の入れ物） */
function createInlineTranscript(): TranscriptEngine {
  return createTranscriptEngine();
}

export type UseTranscript = {
  units: readonly DisplayUnit[];
  hasOlder: boolean;
  oldestSeq: number | null;
  trimmedBefore: number | null;
  trimmedAfter: number | null;
  // Worker を作り直した回数。変わったら、フロントは端末のキャッシュとサーバーから読み直す
  epoch: number;
  // 返すのは、バイト列が続かず読み直しが要る会話ログの ID（空なら続いている）
  append(chunks: readonly ChunkIn[], caughtUp?: boolean): Promise<readonly string[]>;
  prepend(chunks: readonly ChunkIn[]): Promise<void>;
  // 本体の流れを空にし、最新のページから読み直せるようにする
  reset(): Promise<void>;
  images: ImageLoader;
  // 開いているサブエージェントの会話の画像。行の番号は流れごとに付くので、本体の images では引けない
  imagesOf(agentId: string): ImageLoader;
  sources: SourceLoader;
  openStream(agentId: string): TranscriptStream;
  // Worker が落ちて読み直している間は真
  failed: boolean;
};

/** 会話ごとに Worker を作って渡し、単位の並びを受けて状態にする。sessionKey が変わったら作り直し、アンマウントで terminate する */
export function useTranscript(sessionKey: string, options: TranscriptOptions = {}): UseTranscript {
  const { createWorker } = options;
  // sessionKey ごとに作る。変わると前のものは捨てて前の単位が消え、外れるときは Worker を terminate する
  const active = useMemo(() => createTranscriptController(createWorker === undefined ? {} : { createWorker }), [sessionKey, createWorker]);
  useEffect(() => () => active.dispose(), [active]);
  const subscribe = useMemo(() => (listener: () => void) => active.subscribe(listener), [active]);
  const main = useSyncExternalStore(subscribe, () => active.view(MAIN_STREAM));
  const epoch = useSyncExternalStore(subscribe, () => active.epoch());
  const failed = useSyncExternalStore(subscribe, () => active.failed());

  // 画像と元の行の読み手は、単位が届いても作り直さない。描いた単位を描き直さずに済むようにする（#1144）
  const loaders = useMemo<{ images: ImageLoader; sources: SourceLoader }>(() => ({ images: { load: (ref) => active.image(MAIN_STREAM, ref) }, sources: { load: (ref) => active.source(MAIN_STREAM, ref) } }), [active]);

  return useMemo<UseTranscript>(
    () => ({
      ...main,
      ...loaders,
      epoch,
      failed,
      append: (chunks, caughtUp) => active.append(MAIN_STREAM, chunks, caughtUp),
      prepend: (chunks) => active.prepend(MAIN_STREAM, chunks),
      reset: () => active.reset(MAIN_STREAM),
      imagesOf: (agentId) => ({ load: (ref) => active.image(agentId, ref) }),
      openStream: (agentId) => {
        const listeners = new Set<(units: readonly DisplayUnit[]) => void>();
        const off = active.subscribe(() => {
          for (const listener of listeners) listener(active.view(agentId).units);
        });
        return {
          subscribe(onUnits) {
            listeners.add(onUnits);
            onUnits(active.view(agentId).units);
            return () => {
              listeners.delete(onUnits);
              if (listeners.size === 0) {
                off();
                active.closeStream(agentId);
              }
            };
          },
          view: () => active.view(agentId),
          append: (chunks, caughtUp) => active.append(agentId, chunks, caughtUp),
          prepend: (chunks) => active.prepend(agentId, chunks),
          reset: () => active.reset(agentId),
          close: () => {
            off();
            active.closeStream(agentId);
          },
        };
      },
    }),
    [active, loaders, main, epoch, failed],
  );
}
