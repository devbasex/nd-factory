import type { Duplex } from "node:stream";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import type { EditorExec } from "../editor.ts";

// 開いたままの `docker exec -i` と、端末の口のあるシェルと、ログインの CLI。通り道は要求と応答だけなので、番号を付けて持ち、読む側が続きを頼むたびに 1 かたまりずつ返す。
// 頼まれるまで読まないので、読むのが遅い相手のために中身を溜め込まない

/** 1 つの通り道で同時に開いておける実行の数。マシンで開けるターミナルの上限（MACHINE_TERMINALS_MAX）に、エディターと手元の Chrome の分を足した数より多くする */
const STREAMS_MAX = 1_024;

/** `data` が null なら終わり。`code` は `openProcess` で起こしたものの終了コードで、読めなければ null */
type StreamChunk = { readonly data: Buffer | null; readonly code?: number | null };

/** 終了コードを読め、終えるのに手順の要る実行。`resize` は端末の口のあるものだけが持つ */
export type HeldProcess = {
  readonly stream: Duplex;
  resize?(size: TerminalSize): Promise<void>;
  exitCode(): Promise<number | null>;
  /** 子のプロセスとコンテナまで終える。終え残したら投げる */
  end(): Promise<void>;
};

export type ExecStreams = {
  /** 打って、番号を返す。多すぎれば null。打てなければ投げる */
  open(args: readonly string[]): Promise<number | null>;
  /** `start` で実行を起こして、番号を返す。多すぎれば null。起こせなければ投げる */
  openProcess(start: () => Promise<HeldProcess>): Promise<number | null>;
  /** 標準入力へ書き終えるのを待つ。`end` なら閉じる。その番号の実行が無ければ偽 */
  write(id: number, data: Buffer, end: boolean): Promise<boolean>;
  /** 標準出力の続き。その番号の実行が無ければ undefined */
  read(id: number): Promise<StreamChunk | undefined>;
  /** 端末の大きさを変える。その番号のシェルが無ければ偽 */
  resize(id: number, size: TerminalSize): Promise<boolean>;
  /** 止めるのを待つ。シェルか子のプロセスを終え残したら投げる */
  close(id: number): Promise<void>;
};

type Held = { readonly stream: Duplex; readonly process: HeldProcess | null; stop(): Promise<void> | void };

/** `signal` は通り道が閉じた合図。開いている実行をすべて止める */
export function createExecStreams(exec: (args: readonly string[]) => Promise<EditorExec>, signal: AbortSignal): ExecStreams {
  const opened = new Map<number, Held & { readonly chunks: AsyncIterator<Buffer> }>();
  let opening = 0;
  let lastId = 0;
  const close = async (id: number): Promise<void> => {
    const one = opened.get(id);
    opened.delete(id);
    await one?.stop();
  };
  signal.addEventListener("abort", () => [...opened.keys()].forEach((id) => void close(id).catch(() => undefined)), { once: true });
  const hold = async (start: () => Promise<Held>): Promise<number | null> => {
    if (opened.size + opening >= STREAMS_MAX) return null;
    opening += 1;
    try {
      const started = await start();
      if (signal.aborted) {
        await started.stop();
        signal.throwIfAborted();
      }
      lastId += 1;
      opened.set(lastId, { ...started, chunks: started.stream[Symbol.asyncIterator]() as AsyncIterator<Buffer> });
      return lastId;
    } finally {
      opening -= 1;
    }
  };
  return {
    open: async (args) =>
      await hold(async () => {
        const { stream, kill } = await exec(args);
        return { stream, process: null, stop: kill };
      }),
    openProcess: async (start) =>
      await hold(async () => {
        const process = await start();
        return { stream: process.stream, process, stop: async () => await process.end().finally(() => process.stream.destroy()) };
      }),
    write: async (id, data, end) => {
      const stream = opened.get(id)?.stream;
      if (stream === undefined) return false;
      const failed = await new Promise<unknown>((resolve) => stream.write(data, resolve));
      if (failed instanceof Error) return false;
      if (end) stream.end();
      return true;
    },
    read: async (id) => {
      const one = opened.get(id);
      if (one === undefined) return undefined;
      // 途中で切れたのは、終わりと同じに扱う
      const next = await one.chunks.next().catch(() => ({ done: true as const, value: undefined }));
      if (next.done !== true) return { data: next.value };
      // シェルが自分で終わっても子が残りうるので、閉じる操作で終えるまで番号を持つ
      if (one.process !== null) return { data: null, code: await one.process.exitCode().catch(() => null) };
      await close(id);
      return { data: null };
    },
    resize: async (id, size) => {
      const process = opened.get(id)?.process;
      if (process?.resize === undefined) return false;
      await process.resize(size);
      return true;
    },
    close,
  };
}
