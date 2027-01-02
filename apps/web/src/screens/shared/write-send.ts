import type { Capacity } from "@nd-factory/contracts/capacity";
import type { CallOptions, ScreenIo } from "../../app/operations.ts";
import type { ApiReply } from "../../offline/api-transport.ts";
import { checkDeadline } from "../../offline/resend-time.ts";
import { capacityOf, type ConnectionDetails, connectionDetailsOf, handleAuthReply } from "./reply-verdict.ts";

// フロントの書き込み（write.ts）が API へ送る所と、その応答の分け方

// 認証の取り直しの後に、同じ送信を送り直す回数
const AUTH_RETRY = 1;
// 送り直し 1 回あたりの時刻の読み出しの回数（時刻の新しさの照合で送らなかったときに 1 度読み直す）
const TIME_READS = 2;

export type ItemResult = { ok: true; item?: unknown } | ({ ok: false; status: number; reason: string; capacity?: Capacity } & ConnectionDetails);

// ---- 応答の分け方 ----

// 直の送信の応答の分け方。scope は拒否がアイテムか要求全体か。next は確定したか分からないときの続け方
// （again は間を空けて送り直す、wait は Retry-After まで待って送り直す、stop は送り直しをやめて読み直す）
export type DirectVerdict =
  | { kind: "confirmed"; item: Record<string, unknown> }
  | ({ kind: "rejected"; scope: "item" | "request"; status: number; reason: string; retryAfter: string | null; capacity?: Capacity } & ConnectionDetails)
  | {
      kind: "unknown";
      next: "again" | "wait" | "stop";
      resent: boolean;
      scope: "item" | "request" | "none";
      status: number | null;
      reason: string | null;
      retryAfter: string | null;
      date: string | null;
    }
  | { kind: "auth" };

const REJECTABLE = new Set([400, 403, 404, 409, 422]);
// 503 でも、API が書く前に断ったと決まっている理由。上限が空くまで長くて 1 時間かかり、すぐ送り直しても通らない
const REFUSED_BEFORE_WRITE = "github_rate_limited";

export function classifyDirect(reply: Exclude<ApiReply, { kind: "aborted" }>, resent: boolean): DirectVerdict {
  const unknown = (next: "again" | "wait" | "stop", scope: "item" | "request" | "none", status: number | null, reason: string | null) =>
    ({
      kind: "unknown",
      next,
      resent,
      scope,
      status,
      reason,
      retryAfter: reply.kind === "response" ? reply.retryAfter : null,
      date: reply.kind === "response" ? reply.date : null,
    }) as const;
  if (reply.kind === "network") return unknown("again", "none", null, null);
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 401) return { kind: "auth" };
    if (reply.status === 429) {
      // API Gateway が流量の上限で直に返す 429 は、本文が決めたエラーの形でなく、理由を読めない
      const reason = result.reason === "response_invalid" ? "too_many_requests" : result.reason;
      return resent
        ? unknown("wait", "request", 429, reason)
        : { kind: "rejected", scope: "request", status: 429, reason, retryAfter: reply.retryAfter };
    }
    // HTTP 200 の response_invalid（status 0）と 5xx は、サーバーで済んだかを確かめられない
    if (result.status === 0 || reply.status >= 500 || result.status >= 500) return unknown("again", "request", result.status, result.reason);
    if (resent) return unknown("stop", "request", result.status, result.reason);
    return { kind: "rejected", scope: "request", status: result.status, reason: result.reason, retryAfter: reply.retryAfter, ...capacityOf(result) };
  }
  const item = result.results[0] as ItemResult | undefined;
  if (item === undefined) return unknown("again", "none", null, null);
  if (item.ok) return { kind: "confirmed", item: item as Record<string, unknown> };
  if (item.reason === "in_progress") return unknown("again", "item", item.status, item.reason);
  if (!REJECTABLE.has(item.status) && item.reason !== REFUSED_BEFORE_WRITE) return unknown("again", "item", item.status, item.reason);
  // 送り直しには今の認可が掛かるので、送り直しの拒否は 1 回目の結果を示さない
  if (resent) return unknown("stop", "item", item.status, item.reason);
  return { kind: "rejected", scope: "item", status: item.status, reason: item.reason, retryAfter: null, ...capacityOf(item), ...connectionDetailsOf(item) };
}

// ---- 送る ----

type Row = Record<string, unknown>;
export type Caller = (name: string, items: readonly unknown[], options?: CallOptions) => Promise<ApiReply>;
export const callerOf = (client: unknown): Caller => (client as { call: Caller }).call.bind(client);

/** 送るのに使うもの。returnTo はサインインの後に戻る先 */
export type SendPort = { readonly call: Caller; readonly io: ScreenIo; readonly returnTo: string; readonly perfNow: () => number };
/** 初回に送った時刻と、そのときの端末の経過時間 */
type SentTimes = { readonly sentAt: number | null; readonly sentPerf: number | null };

// 401 を共通の関数で扱い、取り直せたら同じ本文で 1 回だけ送り直す。サインインへ移るか前のセッションなら null
export async function send({ call, io, returnTo }: SendPort, name: string, items: readonly Row[], callOptions?: CallOptions): Promise<ApiReply | null> {
  let reply = await call(name, items, callOptions);
  for (let attempt = 0; reply.kind !== "aborted" && classifyDirect(reply, false).kind === "auth"; attempt++) {
    const handled = await handleAuthReply(reply, io.auth, returnTo);
    if (handled !== "retry" || attempt >= AUTH_RETRY) return null;
    reply = await call(name, items, callOptions);
  }
  return reply;
}

// 期限の内と確かめてから、時刻の読み出しを始めた時点（timed）を添えて送る。送信の口が時刻の新しさの照合で
// 送らなかった（stale-time）ときは、時刻を読み直して 1 度だけ送り直す（send.ts の送る列と同じ回数）。
// 期限の外か期限を確かめられなければ expired
export async function sendTimed(port: SendPort, name: string, item: Row, { sentAt, sentPerf }: SentTimes): Promise<ApiReply | null | "expired"> {
  const { io, perfNow } = port;
  let reply: ApiReply | null = null;
  for (let read = 0; read < TIME_READS; read++) {
    const time = await io.readTime();
    const deadline = checkDeadline(
      { kind: "direct", pressedAt: sentAt ?? 0, pressedFloor: null, sendStarted: true, sentAt, sentPerf: sentPerf ?? undefined },
      time?.apiNow ?? null,
      io.clock.epochMs(),
      perfNow(),
    );
    if (deadline !== "send" || time === null) return "expired";
    reply = await send(port, name, [item], { timed: { since: time.since } });
    if (reply === null || reply.kind !== "aborted" || reply.reason !== "stale-time") return reply;
  }
  return reply;
}
