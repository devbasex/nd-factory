import type { OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { ApiSender, SessionOwner } from "./api-transport.ts";
import type { CacheStore } from "./cache-store.ts";
import type { DeviceDb, HoldReason } from "./db.ts";
import type { Owner } from "./guarded-commit.ts";
import type { Outbox, OutboxItem } from "./outbox.ts";
import { dateOf, readApiTime } from "./resend-time.ts";
import { retryUntilFrom, type SendWait } from "./send-wait.ts";

// 送る列を送る 1 回（段 2）の形と、件の結果によらず使う処理（操作の定義・知らせ・API の時刻・待機の期限）

export type SendEvent = {
  kind: "confirmed" | "rejected" | "unknown" | "expired";
  answerTag: string;
  operation: string;
  reason?: string;
};

export type Round = {
  owner: Owner;
  mismatchProjectIds: ReadonlySet<string>;
  // この回で最後に受けた応答の Date
  apiNow: number | null;
  // 拒まれた「キャッシュして送る」の対象を読み直し、先映しを取り消す。読み直した値を返す（読めなければ null）
  revert(item: OutboxItem): Promise<unknown>;
  // 403・404 の後に projects.list と teams.list を読み直して確かめる
  reconfirm(): Promise<void>;
  onAuth(owner: SessionOwner): void;
  report(event: SendEvent): void;
};

export type SendDeps = {
  db: DeviceDb;
  outbox: Outbox;
  wait: SendWait;
  cache: CacheStore;
  send: ApiSender;
  // 取り下げのアイテムを組むときに、件の識別子を作る
  clock: Clock;
  ops?: readonly OperationDef[];
  perfNow: () => number;
  wallNow: () => number;
  log: Pick<Logger, "info" | "warn">;
  notify: () => void;
};

export type TimeRead = { apiNow: number | null; since: { perf: number; wall: number } };
export type Next = "next" | "stop";

export const defOf = (d: SendDeps, operation: string) =>
  (d.ops ?? (OPERATIONS as readonly OperationDef[])).find((op) => op.name === operation);
export const idempotentOf = (d: SendDeps, operation: string) => defOf(d, operation)?.idempotencyKey === true;

export function report(d: SendDeps, round: Round, item: OutboxItem, kind: SendEvent["kind"], reason?: string): void {
  round.report({ kind, answerTag: item.answerTag, operation: item.operation, reason });
  d.log.info("送る列の件を扱った", { operation: item.operation, result: kind, reason });
}

// 偽なら、応答を待つ間に別のタブでセッションが替わったので書いていない。その応答は反映しない
export async function note(d: SendDeps, round: Round, date: string | null): Promise<boolean> {
  const ms = dateOf(date);
  if (ms === null) return true;
  if (!(await d.wait.writeApiTime(round.owner, ms))) return false;
  round.apiNow = ms;
  return true;
}

// 待機の期限は、その 429 を受けたセッションの照合と同じトランザクションで書く
export async function rateLimit(d: SendDeps, round: Round, retryAfter: string | null, date: string | null): Promise<void> {
  const current = await d.wait.read();
  await d.wait.write(round.owner, retryUntilFrom(retryAfter, date, d.wallNow(), current?.backoffMs ?? 0));
}

// 件ごとに送る直前に API の今の時刻を読む。この回で前に受けた Date は使わない
export async function readTime(d: SendDeps, round: Round): Promise<TimeRead | null> {
  const { reply, apiNow, since } = await readApiTime(d.send, { round: round.owner, perfNow: d.perfNow, wallNow: d.wallNow });
  if (reply.kind !== "response") return null;
  if (reply.status === 401) round.onAuth(reply.owner);
  if (reply.status === 429) await rateLimit(d, round, reply.retryAfter, reply.date);
  if (reply.status !== 200 || !reply.result.ok) return null;
  if (!(await note(d, round, reply.date))) return null;
  return { apiNow, since };
}

export async function giveUp(d: SendDeps, round: Round, item: OutboxItem, why: "expired" | "unknown"): Promise<void> {
  const reason: HoldReason = why === "expired" ? "expired" : "unknown-result";
  await d.outbox.settle(item, { kind: "hold", reason });
  report(d, round, item, why);
  if (why === "unknown" && item.kind === "queued") await round.revert(item);
}
