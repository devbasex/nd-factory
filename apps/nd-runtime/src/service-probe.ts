import { lookup } from "node:dns/promises";
import { connect as connectTcp } from "node:net";
import { connect as connectTls } from "node:tls";
import { type NetworkFailure, networkFailureOf } from "./network-failure.ts";

// 登録した接続先に届くかを、名前の解決・接続（TLS）・HTTPS の GET の 3 つの段階で 1 回ずつ確かめる（docs/nd-factory/pc-diagnosis.md の「調べ方」）。
// 認証の情報も PC の ID も付けず、リダイレクトに従わず、応答の状態コードと `Date` だけを見る

/** 1 つの段階を打ち切る長さ（ミリ秒） */
const STAGE_MS = 5_000;

type ProbeStage = "lookup" | "connect" | "response";
export type ProbeResult =
  | { readonly stage: ProbeStage; readonly failure: NetworkFailure }
  /** `skewMs` は PC の時計と応答の `Date` との差。`Date` を読めなければ null */
  | { readonly stage: "done"; readonly status: number; readonly skewMs: number | null };

export type ProbeDeps = { nowMs: () => number; lookup?: (hostname: string) => Promise<unknown> };

/** 名前の解決は途中でやめられないので、上限を過ぎたら待つのをやめる */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return await Promise.race([work, new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }))]);
}

/** つないで、すぐに切る。https なら証明書も検証する */
async function connectOnce(url: URL, signal: AbortSignal): Promise<void> {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const isTls = url.protocol === "https:";
  const port = Number(url.port) || (isTls ? 443 : 80);
  const socket = isTls ? connectTls({ host, port, servername: /^[\d.]+$|:/.test(host) ? "" : host }) : connectTcp({ host, port });
  try {
    await untilAborted(
      new Promise<void>((resolve, reject) => {
        socket.once(isTls ? "secureConnect" : "connect", resolve);
        // 切った後に届く誤りも受けて、プロセスを落とさない
        socket.on("error", reject);
        socket.once("close", () => reject(new Error("closed")));
      }),
      signal,
    );
  } finally {
    socket.destroy();
  }
}

export async function probeService(api: string, { nowMs, lookup: resolve = lookup }: ProbeDeps): Promise<ProbeResult> {
  const url = new URL(api);
  let stage: ProbeStage = "lookup";
  try {
    await untilAborted(resolve(url.hostname.replace(/^\[(.*)\]$/, "$1")), AbortSignal.timeout(STAGE_MS));
    stage = "connect";
    await connectOnce(url, AbortSignal.timeout(STAGE_MS));
    stage = "response";
    // 横断の部品の `callHttp` は 5xx を自動で繰り返すので通さない。1 回だけ送り、状態コードをそのまま見る
    // eslint-disable-next-line no-restricted-globals -- 届くかを 1 回だけ確かめる要求で、繰り返しも認証も要らない
    const response = await fetch(url.origin, { redirect: "manual", signal: AbortSignal.timeout(STAGE_MS) });
    const at = nowMs();
    await response.body?.cancel();
    const date = Date.parse(response.headers.get("date") ?? "");
    return { stage: "done", status: response.status, skewMs: Number.isNaN(date) ? null : Math.abs(at - date) };
  } catch (error) {
    return { stage, failure: networkFailureOf(error) };
  }
}
