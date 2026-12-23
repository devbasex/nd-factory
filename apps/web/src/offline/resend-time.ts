import { type ApiReply, type ApiSender, DEADLINE_MS, type SessionOwner } from "./api-transport.ts";

// 送り直しの直前の API の時刻の読み出しと、冪等キーの保持期間の判定（#28 の詳細設計の「送り直しの期限」）。
// 送信の口は引数で受け、自分では作らない

const API_DEADLINE_MS = DEADLINE_MS - 2 * 60 * 1000;
// 冪等キーの 24 時間の保持期間より、1 時間手前で送り直しをやめる
/** @internal */
export const KEY_RESEND_MS = 23 * 60 * 60 * 1000;

// 期限の判定に要る件の値。送る列の件（OutboxItem）はこの型を満たす。direct はフロントから直に送った件
export type DeadlineInput = {
  kind: "queued" | "confirm" | "direct";
  pressedAt: number;
  pressedFloor: number | null;
  sendStarted: boolean;
  sentAt: number | null;
  sentPerf?: number;
};

export function dateOf(header: string | null): number | null {
  const ms = header === null ? Number.NaN : Date.parse(header);
  return Number.isNaN(ms) ? null : ms;
}

// 送り直しの直前に projects.list の最初のページを読み、応答の Date から API の時刻を得る。
// 401・429・時刻の保存は呼び手が扱う。読めなければ apiNow は null で、前に受けた Date は使わない
export async function readApiTime(
  send: ApiSender,
  d: { round?: SessionOwner; perfNow: () => number; wallNow: () => number },
): Promise<{ reply: ApiReply; apiNow: number | null; since: { perf: number; wall: number } }> {
  const since = { perf: d.perfNow(), wall: d.wallNow() };
  const reply = await send({ name: "projects.list", items: [{}], ...(d.round === undefined ? {} : { round: d.round }) });
  const apiNow = reply.kind === "response" && reply.status === 200 && reply.result.ok ? dateOf(reply.date) : null;
  return { reply, apiNow, since };
}

// apiNowMs は件ごとに読み直した API の時刻。送り直しでない「キャッシュして送る」には呼ばない
export function checkDeadline(
  t: DeadlineInput,
  apiNowMs: number | null,
  wallNowMs: number,
  perfNowMs?: number,
): "send" | "expired" | "unknown" {
  if (t.kind === "confirm") {
    const late =
      wallNowMs - t.pressedAt >= DEADLINE_MS ||
      t.pressedFloor === null ||
      apiNowMs === null ||
      apiNowMs - t.pressedFloor >= API_DEADLINE_MS;
    if (late) return t.sendStarted ? "unknown" : "expired";
  }
  if (!t.sendStarted) return "send";
  if (t.sentAt === null || apiNowMs === null) return "unknown";
  if (t.kind === "direct") {
    // 直に送った件は、端末の時計と performance.now() の両方の経過を見る（スリープで片方が止まっても期限を越えない）
    const perfLate = t.sentPerf === undefined || perfNowMs === undefined || perfNowMs - t.sentPerf >= KEY_RESEND_MS;
    return perfLate || wallNowMs - t.sentAt >= KEY_RESEND_MS ? "unknown" : "send";
  }
  return apiNowMs - t.sentAt >= KEY_RESEND_MS ? "unknown" : "send";
}
