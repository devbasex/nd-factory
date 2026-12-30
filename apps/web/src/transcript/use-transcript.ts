import { createLogger, type Logger } from "@nd-factory/core/log";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { startDeadline } from "../offline/deadline.ts";
import { apiFailureRecorder } from "../offline/front-failures.ts";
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
type TaskWaiter = Waiter & { reject: (error: unknown) => void };
type Task = { request: Extract<WorkerRequest, { type: "append" | "prepend" | "reset" | "close" }>; waiters: TaskWaiter[] };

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

type UnitsReply = Extract<WorkerReply, { type: "units" }>;
type Direct = Extract<WorkerRequest, { type: "image" | "source" }>;

/** 流れごとの表示単位と、それを見ている側への知らせ */
function createViewStore() {
  const listeners = new Set<() => void>();
  const views = new Map<string, StreamView>();
  let epoch = 0;
  let failed = false;
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    notify() {
      for (const listener of listeners) listener();
    },
    view: (stream: string) => views.get(stream) ?? EMPTY_VIEW,
    epoch: () => epoch,
    failed: () => failed,
    unitCount: () => [...views.values()].reduce((sum, v) => sum + v.units.length, 0),
    put({ stream, units, oldestSeq, hasOlder, trimmedBefore, trimmedAfter }: UnitsReply) {
      views.set(stream, { units: keepSame(views.get(stream)?.units ?? [], units), oldestSeq, hasOlder, trimmedBefore, trimmedAfter });
      failed = false;
    },
    /** 流れを空にする。渡さなければすべて */
    clear(stream?: string) {
      if (stream === undefined) views.clear();
      else views.delete(stream);
    },
    /** Worker が落ちた。持っている単位を捨て、読み直しを求める */
    lose() {
      views.clear();
      epoch += 1;
      failed = true;
    },
    dispose() {
      views.clear();
      listeners.clear();
    },
  };
}

/** 要求の列。前の答えを受けてから次を送る（連番の順を崩さない） */
function createTaskQueue(send: (request: Task["request"]) => Promise<WorkerReply | null>) {
  const queue: Task[] = [];
  let busy = false;

  // 列の先頭の要求を送り、答えを待って次へ進む
  async function pump(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
        try {
          const reply = await send(task.request);
          for (const waiter of task.waiters) waiter.resolve(reply);
        } catch (error) {
          // 待っている側へ失敗を返し、列の次の要求へ進む
          apiFailureRecorder(`transcript_worker.${task.request.type}`)({ status: 0, reason: "send_failed" });
          for (const waiter of task.waiters) waiter.reject(error);
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    enqueue(request: Task["request"]): Promise<WorkerReply | null> {
      return new Promise((resolve, reject) => {
        const waiter: TaskWaiter = { resolve, reject };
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
    },
    /** まだ送っていない要求を、空の答えで終える */
    cancel() {
      for (const task of queue.splice(0)) for (const waiter of task.waiters) waiter.resolve(null);
    },
  };
}

/** 送った要求の答えを待つもの。列の要求は 1 つずつ、ほかの要求は番号で引き当てる */
function createWaiters() {
  const byId = new Map<number, Waiter>();
  let inFlight: Waiter | null = null;

  function take(reply: WorkerReply): Waiter | null | undefined {
    if (reply.type === "units") {
      const waiter = inFlight;
      inFlight = null;
      return waiter;
    }
    if (reply.id === undefined) return undefined;
    const waiter = byId.get(reply.id);
    byId.delete(reply.id);
    return waiter;
  }

  return {
    /** 答えを待つ。番号を渡さなければ、列の要求の答え */
    wait: (id?: number) =>
      new Promise<WorkerReply | null>((resolve) => {
        if (id === undefined) inFlight = { resolve };
        else byId.set(id, { resolve });
      }),
    settle: (reply: WorkerReply) => take(reply)?.resolve(reply),
    /** 待っているものを、空の答えで終える */
    end() {
      for (const waiter of [inFlight, ...byId.values()]) waiter?.resolve(null);
      inFlight = null;
      byId.clear();
    },
  };
}

type LinkDeps = { makeWorker: () => WorkerLike | null; log: Logger; views: ReturnType<typeof createViewStore>; cancelQueued: () => void };

/** Worker とのつなぎ。落ちるか、期限までに答えなければ作り直し、2 回続いた後と作れない環境では、同じ関数をフロントの側で動かす */
function createWorkerLink({ makeWorker, log, views, cancelQueued }: LinkDeps) {
  // 表示の形へ分けられない行は、1 つの会話につき 1 回だけ、件数と理由をログに出す
  const reportRaw = createRawReporter(log);
  let crashes = 0;
  let worker: WorkerLike | null = null;
  let inline: TranscriptEngine | null = null;
  const waiters = createWaiters();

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
      if (worker === mine) crash("worker_crashed");
    };
  }

  function deliver(reply: WorkerReply): void {
    if (reply.type === "units") {
      views.put(reply);
      reportRaw(reply.units);
      views.notify();
    }
    waiters.settle(reply);
  }

  // Worker へ送り、答えを待つ。期限までに答えなければ、落ちたときと同じく作り直す
  function request(message: WorkerRequest, id?: number): Promise<WorkerReply | null> {
    const asked = worker;
    // 答えを待ち始める前に送る。送れずに例外になったら、期限と待ち手を残さない
    asked?.postMessage(message);
    // 残すのは要求の種類の名前だけ。会話の中身と ID は渡さない
    const record = apiFailureRecorder(`transcript_worker.${message.type}`);
    const deadline = startDeadline(() => {
      if (worker !== asked) return;
      record({ status: 0, reason: "timeout" });
      crash("worker_timeout");
    });
    return waiters.wait(id).finally(deadline.stop);
  }

  function crash(code: "worker_crashed" | "worker_timeout"): void {
    log.warn(code === "worker_crashed" ? "会話の Worker が落ちた" : "会話の Worker が答えない", { code, units: views.unitCount() });
    worker?.terminate();
    worker = null;
    crashes += 1;
    waiters.end();
    cancelQueued();
    views.lose();
    if (crashes >= 2) {
      log.warn("会話の Worker を使わず、フロントの側で動かす", { code: "worker_unavailable" });
      inline = createInlineTranscript();
    } else {
      attach();
    }
    views.notify();
  }

  return {
    /** 列の要求を 1 つ送る。流れを空にする要求は、答えを待たない */
    send(message: Task["request"]): Promise<WorkerReply | null> {
      ensure();
      if (message.type === "reset" || message.type === "close") {
        views.clear(message.stream);
        if (inline !== null) inline.handle(message);
        else worker?.postMessage(message);
        views.notify();
        return Promise.resolve(null);
      }
      if (inline !== null) {
        const reply = inline.handle(message);
        if (reply !== null) deliver(reply);
        return Promise.resolve(reply);
      }
      return request(message);
    },
    /** 列に並べずに送り、番号で答えを引き当てる */
    ask(message: Direct): Promise<WorkerReply | null> {
      ensure();
      if (inline !== null) return Promise.resolve(inline.handle(message));
      return request(message, message.id);
    },
    dispose() {
      worker?.terminate();
      worker = null;
      inline = null;
      waiters.end();
    },
  };
}

/** フロントの側で動く Worker のつなぎ。要求は 1 本の列にして送り、前の units を受けてから次を送る（連番の順を崩さない） */
function createTranscriptController(options: TranscriptOptions = {}): TranscriptController {
  const views = createViewStore();
  const queue = createTaskQueue((request) => link.send(request));
  const link = createWorkerLink({ makeWorker: options.createWorker ?? defaultWorker, log: createLogger({ request_id: "-", fn: "web", endpoint: "web" }), views, cancelQueued: queue.cancel });
  let nextId = 1;

  return {
    subscribe: views.subscribe,
    view: views.view,
    epoch: views.epoch,
    failed: views.failed,
    async append(stream, chunks, caughtUp) {
      const reply = await queue.enqueue({ type: "append", stream, chunks, ...(caughtUp === true ? { caughtUp } : {}) });
      return reply?.type === "units" ? reply.reload : [];
    },
    async prepend(stream, chunks) {
      await queue.enqueue({ type: "prepend", stream, chunks });
    },
    async reset(stream) {
      await queue.enqueue(stream === undefined ? { type: "reset" } : { type: "reset", stream });
    },
    closeStream(stream) {
      // 送れなかったことは、列が失敗の記録に残す
      void queue.enqueue({ type: "close", stream }).catch(() => {});
    },
    async image(stream, ref) {
      const reply = await link.ask({ type: "image", stream, ref, id: nextId++ });
      if (reply?.type === "image") return reply.blob;
      throw new Error("画像を読めない");
    },
    async source(stream, ref) {
      const reply = await link.ask({ type: "source", stream, ref, id: nextId++ });
      return reply?.type === "source" ? reply.lines : null;
    },
    dispose() {
      link.dispose();
      views.dispose();
      queue.cancel();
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
