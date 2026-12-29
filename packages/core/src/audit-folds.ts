import type { OperationDef } from "@nd-factory/contracts/operation";
import { appendAuditItem, auditItem, isAuditFolded, type AuditEntry } from "./audit.ts";
import type { Clock } from "./clock.ts";
import { type TransactItem, writeAtomically, WriteUnavailableError } from "./conditional-write.ts";
import type { Db, Row } from "./db.ts";
import { errorNameOf, type Logger } from "./log.ts";

// 同じ要求の続きを、関数の実行環境ごとに 1 分 1 行の件数へまとめる（docs/nd-factory/detail/audit-records.md の「件数にまとめた行」）。
// 初めの 1 件は呼び手がすぐ書き、続く分はメモリで数えて、後の要求の終わりに flushAudits が書く

const WINDOW_MS = 60_000;
// 覚えておく「同じ要求」の種類の上限。超えた種類は、まとめずに 1 件ずつ書く
export const AUDIT_FOLDS_MAX = 1000;
// 1 回の要求の終わりに書く行の上限。残りは次の要求が書く
const FLUSH_MAX = 20;
// 件数の行を待つ時間の上限（ミリ秒）。読むだけの要求を、記録のテーブルの遅れで待たせない
const FLUSH_WAIT_MS = 1000;

// item は、まとめた最初の要求の行
type Pending = { readonly item: TransactItem; readonly openedMs: number; count: number };
type Fold = { lastMs: number; pending: Pending | null };
type Folds = { readonly kinds: Map<string, Fold>; due: Pending[]; retryAtMs: number };

// 実行環境は Db を 1 回だけ組むので、Db ごとに持てば実行環境ごとになる
const foldsByDb = new WeakMap<Db, Folds>();

function foldsOf(db: Db): Folds {
  const known = foldsByDb.get(db);
  if (known !== undefined) return known;
  const folds: Folds = { kinds: new Map(), due: [], retryAtMs: 0 };
  foldsByDb.set(db, folds);
  return folds;
}

// 要求ごとに変わる列のほかがすべて同じ行を、同じ要求とみなす。列を足しても、違う要求が 1 行に混ざらない
function kindOf(item: TransactItem): string {
  const { sk: _sk, audit_id: _id, request_id: _request, at: _at, expire_at: _expire, ...same } = item.item as Row;
  return JSON.stringify(same);
}

function closeWindow(folds: Folds, fold: Fold): void {
  if (fold.pending !== null) folds.due.push(fold.pending);
  fold.pending = null;
}

function countOne(folds: Folds, fold: Fold, item: TransactItem, nowMs: number): void {
  if (fold.pending !== null && nowMs - fold.pending.openedMs >= WINDOW_MS) closeWindow(folds, fold);
  if (fold.pending === null) fold.pending = { item, openedMs: nowMs, count: 1 };
  else fold.pending.count += 1;
  fold.lastMs = nowMs;
}

function startFold(folds: Folds, kind: string, nowMs: number): void {
  const fold = folds.kinds.get(kind);
  if (fold !== undefined) {
    closeWindow(folds, fold);
    fold.lastMs = nowMs;
  } else if (folds.kinds.size < AUDIT_FOLDS_MAX) folds.kinds.set(kind, { lastMs: nowMs, pending: null });
}

/** 書く記録。item が null なら続く分なので書かない。呼び手は、item を確定した後（null ならほかの書き込みを確定した後）に written を呼ぶ */
export type AuditWrite = { readonly item: TransactItem | null; readonly written: () => void };

/** 記録 1 件を、すぐ書くか、続く分として数えるかに分ける。isRefused は、断っただけで何も変えていない要求か要素 */
export function auditWriteOf(db: Db, entry: AuditEntry, op: OperationDef | null, clock: Clock, isRefused: boolean): AuditWrite {
  const item = auditItem(entry, op, clock);
  if (!isAuditFolded(entry, op, isRefused)) return { item, written: () => {} };
  const folds = foldsOf(db);
  const kind = kindOf(item);
  const nowMs = clock.epochMs();
  const fold = folds.kinds.get(kind);
  // 1 分途切れたら、続きでなく新しい初めの 1 件にする
  if (fold !== undefined && nowMs - fold.lastMs < WINDOW_MS) return { item: null, written: () => countOne(folds, fold, item, nowMs) };
  return { item, written: () => startFold(folds, kind, nowMs) };
}

/** 状態を書かない要求の記録を書くか数える。初めの 1 件を書けなければ AuditUnavailableError */
export async function recordAudit(db: Db, entry: AuditEntry, op: OperationDef | null, clock: Clock, isRefused: boolean): Promise<void> {
  const { item, written } = auditWriteOf(db, entry, op, clock, isRefused);
  if (item !== null) await appendAuditItem(db, item);
  written();
}

// 1 分を過ぎた分を書く側へ回し、途切れた種類を忘れる
function collectDue(folds: Folds, nowMs: number): void {
  for (const [kind, fold] of folds.kinds) {
    if (fold.pending !== null && nowMs - fold.pending.openedMs >= WINDOW_MS) closeWindow(folds, fold);
    if (fold.pending === null && nowMs - fold.lastMs >= WINDOW_MS) folds.kinds.delete(kind);
  }
}

const countedItem = ({ item, count }: Pending): TransactItem => (count === 1 ? item : { ...item, item: { ...(item.item as Row), count } });

async function writeDue(db: Db, folds: Folds, nowMs: number, log: Logger): Promise<void> {
  const batch = folds.due.splice(0, FLUSH_MAX);
  const errors: string[] = [];
  const unreached: Pending[] = [];
  await Promise.all(
    batch.map(async (pending) => {
      try {
        // 外れるのは、届かないと見えた前の回で書けていたときだけなので、結果は見ない
        await writeAtomically(db, [countedItem(pending)]);
      } catch (error) {
        errors.push(errorNameOf(error));
        // 表が断った行は、書き直しても通らない
        if (error instanceof WriteUnavailableError) unreached.push(pending);
      }
    }),
  );
  if (errors.length === 0) return;
  folds.due = [...unreached, ...folds.due].slice(0, AUDIT_FOLDS_MAX);
  folds.retryAtMs = nowMs + WINDOW_MS;
  log.warn("件数にまとめた記録の行を書けない", { count: errors.length, error: errors[0] ?? "unknown" });
}

/** 1 分を過ぎた件数の行を書く。要求の終わりに呼ぶ。書けなくても投げず、要求の結果を変えない。waitMs を過ぎたら、終わりを待たずに返す */
export async function flushAudits(db: Db, clock: Clock, log: Logger, waitMs: number = FLUSH_WAIT_MS): Promise<void> {
  const folds = foldsByDb.get(db);
  const nowMs = clock.epochMs();
  if (folds === undefined || waitMs <= 0 || nowMs < folds.retryAtMs) return;
  collectDue(folds, nowMs);
  if (folds.due.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.min(waitMs, FLUSH_WAIT_MS));
  });
  try {
    await Promise.race([writeDue(db, folds, nowMs, log), expired]);
  } finally {
    clearTimeout(timer);
  }
}
