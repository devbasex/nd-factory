import type { EditorExec } from "../editor.ts";

// 開いたままの `docker exec -i`。通り道は要求と応答だけなので、番号を付けて持ち、読む側が続きを頼むたびに 1 かたまりずつ返す。
// 頼まれるまで読まないので、読むのが遅い相手のために中身を溜め込まない

/** 1 つの通り道で同時に開いておける実行の数 */
const STREAMS_MAX = 64;

export type ExecStreams = {
  /** 打って、番号を返す。多すぎれば null。打てなければ投げる */
  open(args: readonly string[]): Promise<number | null>;
  /** 標準入力へ書き終えるのを待つ。`end` なら閉じる。その番号の実行が無ければ偽 */
  write(id: number, data: Buffer, end: boolean): Promise<boolean>;
  /** 標準出力の続き。終わったら null。その番号の実行が無ければ undefined */
  read(id: number): Promise<Buffer | null | undefined>;
  close(id: number): void;
};

/** `signal` は通り道が閉じた合図。開いている実行をすべて止める */
export function createExecStreams(exec: (args: readonly string[]) => Promise<EditorExec>, signal: AbortSignal): ExecStreams {
  const opened = new Map<number, { exec: EditorExec; chunks: AsyncIterator<Buffer> }>();
  let opening = 0;
  let lastId = 0;
  const close = (id: number): void => {
    opened.get(id)?.exec.kill();
    opened.delete(id);
  };
  signal.addEventListener("abort", () => [...opened.keys()].forEach(close), { once: true });
  return {
    open: async (args) => {
      if (opened.size + opening >= STREAMS_MAX) return null;
      opening += 1;
      try {
        const started = await exec(args);
        if (signal.aborted) {
          started.kill();
          signal.throwIfAborted();
        }
        lastId += 1;
        opened.set(lastId, { exec: started, chunks: started.stream[Symbol.asyncIterator]() as AsyncIterator<Buffer> });
        return lastId;
      } finally {
        opening -= 1;
      }
    },
    write: async (id, data, end) => {
      const stream = opened.get(id)?.exec.stream;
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
      if (next.done !== true) return next.value;
      close(id);
      return null;
    },
    close,
  };
}
