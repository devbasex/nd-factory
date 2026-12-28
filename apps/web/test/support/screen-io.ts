import { act } from "react";
import type { ScreenIo } from "../../src/app/operations.ts";
import { NOW } from "./render.tsx";

// フロントのファイルに渡す、端末と通信の口の作り物

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

// 端末のデータの口の作り物。写しは持たず、書き込みの記録だけを受ける
const DEVICE = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
};

export const io = {
  online: () => true,
  readTime: async () => null,
  device: DEVICE,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

/** 操作の名前ごとの答えを返す呼び手と、呼ばれた記録 */
export function clientOf(handlers: Record<string, (item: Row) => unknown>) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [await handlers[name]!(items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  return { client, calls };
}

// 送信中の記録のロックの名前などの要約値（crypto.subtle）は別のスレッドで計算し、負荷が高いと遅れる。終わりを待てるように覚えておく
const digests: Promise<unknown>[] = [];
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (...args) => {
  const made = digest(...args);
  digests.push(made);
  return made;
};
const realImmediate = globalThis.setImmediate;

/** 始まっている要約値の計算と、その続きの処理を終わらせる。偽の時計の間も使える */
export const digested = () =>
  act(async () => {
    await Promise.allSettled(digests.splice(0));
    await new Promise((resolve) => realImmediate(resolve));
  });

/** 読み出しと描き直しが落ち着くまで待つ。jsdom が遅れて知らせる出来事（`toggle` など）はタイマーで届くので、1 回ずつ譲る */
export const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await digested();
  }
};
