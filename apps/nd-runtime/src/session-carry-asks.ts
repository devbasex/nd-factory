import type { z } from "zod";
import type { MachineRoute } from "./client.ts";

// 再開用のコピーを作る側（session-carry-sender.ts）と受け取る側（session-carry-receiver.ts）の、API への要求を並べる列。
// nd ランタイムの要求は 1 本ずつ送るので、裏の処理はここに並べて答えを待ち、run/areas/session-carry.ts が先頭から送る

/** `sessionId` は、どのセッションのコピーのための要求か */
type Send = <T>(sessionId: string, route: MachineRoute, body: unknown, shape: z.ZodType<T>) => Promise<{ readonly data: T | null; /** 受けたか拒んだので、もう送らない */ readonly settled: boolean }>;

type Deferred<T> = { readonly promise: Promise<T>; readonly resolve: (value: T) => void };
export function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>["resolve"] = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** `work` を待つ。先に止める合図が来たら、待たずに投げる */
export async function orAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // 待たずに投げた後の失敗は、だれも受けない
  work.catch(() => undefined);
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason as Error);
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export type CarryAsks = ReturnType<typeof createCarryAsks>;

/** onDue は、送る要求ができたときに呼ぶ */
export function createCarryAsks(onDue: () => void) {
  const queue: { readonly attempt: (send: Send) => Promise<void> }[] = [];
  return {
    /** 要求を列に並べ、答えを待つ。拒まれたら null。止める合図が来たら、列から外して投げる */
    ask: async <T>(sessionId: string, route: MachineRoute, body: unknown, shape: z.ZodType<T>, signal: AbortSignal): Promise<T | null> => {
      const answered = deferred<T | null>();
      const item = {
        attempt: async (send: Send): Promise<void> => {
          const { data, settled } = await send(sessionId, route, body, shape);
          if (settled) answered.resolve(data);
        },
      };
      queue.push(item);
      onDue();
      try {
        return await orAbort(answered.promise, signal);
      } finally {
        queue.splice(queue.indexOf(item), 1);
      }
    },
    due: (): boolean => queue.length > 0,
    /** 列の先頭の要求を 1 本送る */
    exchange: async (send: Send): Promise<void> => await queue[0]?.attempt(send),
  };
}
