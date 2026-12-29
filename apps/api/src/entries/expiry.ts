import { readRow, RowCodecError } from "@nd-factory/contracts/row-codec";
import { expireAfterDays } from "@nd-factory/contracts/rows/common";
import { noticeExpireAt, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { usageDayExpireAt, type UsageDayRow } from "@nd-factory/contracts/rows/saas";
import { invitationExpireAt, type InvitationRow } from "@nd-factory/contracts/rows/teams";
import { DELEGATION_KEEP_DAYS, DELEGATION_LONG_KEEP_DAYS, delegationCodec, delegationExpireAt, delegationKey, type DelegationRow, type DelegationUsedRow } from "@nd-factory/contracts/rows/users";
import type { TablePurpose } from "@nd-factory/contracts/tables";
import { utcDateTime } from "@nd-factory/contracts/values";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import type { Context } from "aws-lambda";
import { addReasons, addToCount, checkStartEvent, type MigrateDeps, type RefusedByReason, rewriteRow, rowKindOf, scanTable, type StableReads, waitsForStable } from "./migrate.ts";

// 期限の無い行に期限を足す移し（docs/nd-factory/detail/database.md の「既にある行に期限を足す」）。足すのは TTL の列だけで、ほかの列は変えない。
// 期限が過去になる行は、足すとすぐ TTL で消えて戻せない。だから、スケジュールからは起こさず、apply が true の起動のほかは数えるだけにする。
// Lambda の起点は migrate-fn.ts

// 期限を決める材料。shortRecordsSince は、操作の記録を 90 日にした版（#3339）がその環境に届いた時刻
type RuleDeps = { readonly db: Db; readonly shortRecordsSince: string };
type ExpiryRule = (row: Record<string, unknown>, deps: RuleDeps) => number | Promise<number>;

// 届く前に作った委任の記録は 1 年残るので、名前を引けるよう委任も 1 年残す
function delegationExpiry(row: DelegationRow, { shortRecordsSince }: RuleDeps): number {
  if (row.expire_at !== undefined) return row.expire_at;
  return delegationExpireAt(row, Date.parse(row.created_at) < Date.parse(shortRecordsSince) ? DELEGATION_LONG_KEEP_DAYS : DELEGATION_KEEP_DAYS);
}

// 使った時刻の行は、委任の行と一緒に消す。委任の行が無ければ名前は引けないので、最後に使った時刻から短い方だけ残す
async function delegationUsedExpiry(row: DelegationUsedRow, deps: RuleDeps): Promise<number> {
  const raw = await deps.db.get("users", delegationKey(row as unknown as DelegationRow), true);
  if (raw === null) return expireAfterDays(row.last_used_at, DELEGATION_KEEP_DAYS);
  const read = readRow(delegationCodec, raw);
  if (!read.ok) throw new RowCodecError("row_invalid", "委任の行を読めない");
  return delegationExpiry(read.row, deps);
}

// 期限を足す行の種類（tables.ts の行の種類の名前）
const RULES: Partial<Record<TablePurpose, Readonly<Record<string, ExpiryRule>>>> = {
  users: {
    delegation: (row, deps) => delegationExpiry(row as DelegationRow, deps),
    delegation_used: (row, deps) => delegationUsedExpiry(row as DelegationUsedRow, deps),
  },
  teams: { invitation: (row) => invitationExpireAt(row as InvitationRow) },
  notices: { notice: (row) => noticeExpireAt(row as NoticeRow) },
  saas: { usage_day: (row) => usageDayExpireAt(row as UsageDayRow) },
};

// missing: 期限の無い行・past: そのうち、足す期限が過去になる行（足すとすぐ消える）・written: 期限を足した行
type ExpiryCount = "missing" | "past" | "written";
type ExpiryCounts = Readonly<Record<string, Readonly<Partial<Record<ExpiryCount, number>>>>>;
type MutableCounts = Record<string, Partial<Record<ExpiryCount, number>>>;

function addCount(counts: MutableCounts, kind: string, column: ExpiryCount, n: number): void {
  addToCount((counts[kind] ??= {}), column, n);
}

export type ExpiryEvent = {
  readonly purpose: TablePurpose;
  readonly expiry_id: string;
  // true のときだけ書く。ほかは数えるだけ
  readonly apply?: boolean;
  // 表の用途 users では必ず渡す（UTC の ISO 8601）。遅い時刻を渡すほど、委任を長く残す
  readonly short_records_since?: string;
  // 続きの起動だけが渡す
  readonly cursor?: RowKey | null;
  readonly counts?: ExpiryCounts;
  readonly refusedByReason?: RefusedByReason;
};

export type ExpiryHandlerDeps = Omit<MigrateDeps, "remainingMs"> & StableReads & { readonly reinvoke: (event: ExpiryEvent) => Promise<void> };

// 移しの関数の起動のうち、期限を足す移しの起動か。スケジュールの起動（{ scheduled: "saas" }）と版の移しの起動は expiry_id を持たない
export function isExpiryEvent(event: object | null): event is ExpiryEvent {
  return event !== null && "expiry_id" in event;
}

// 起動イベントから、その表の規則と材料を決める。外れれば、外れた欄の名前を返す
function planOf(event: ExpiryEvent): { readonly rules: Readonly<Record<string, ExpiryRule>>; readonly shortRecordsSince: string } | "purpose" | "short_records_since" {
  const rules = RULES[event.purpose];
  if (rules === undefined) return "purpose";
  const since = event.short_records_since;
  if (event.purpose !== "users") return { rules, shortRecordsSince: "" };
  return utcDateTime.safeParse(since).success ? { rules, shortRecordsSince: since as string } : "short_records_since";
}

// 期限の無い行を数え、apply なら期限を足す。何度起こしても、期限のある行には触れないので結果は同じ。
// 終わったら expiry_done を 1 行残す。時間切れの前に、続きの位置とここまでの数を持って自分を起こし直す（createMigrateHandler と同じ）
export function createExpiryHandler(deps: ExpiryHandlerDeps): (event: ExpiryEvent, context: Pick<Context, "getRemainingTimeInMillis">) => Promise<void> {
  return async (event, context) => {
    const checked = checkStartEvent(event, "expiry_id", "expiry", deps.log);
    if (checked === null) return;
    const { log, purpose } = checked;
    const plan = planOf(event);
    if (typeof plan === "string") {
      log.error("expiry_invalid_event", { reason: plan });
      return;
    }
    const apply = event.apply === true;
    if (apply && waitsForStable({ ...deps, log }, "expiry", purpose)) return;
    const spec = deps.tables[purpose];
    const nowSeconds = deps.clock.epochMs() / 1000;
    const counts: MutableCounts = Object.fromEntries(Object.entries(event.counts ?? {}).map(([kind, byColumn]) => [kind, { ...byColumn }]));
    const refused: Record<string, number> = {};

    const visit = async (first: StoredRow): Promise<void> => {
      const kind = rowKindOf(spec, first);
      const rule = kind === null ? undefined : plan.rules[kind.name];
      if (kind === null || rule === undefined) return;
      let expiry: number | null = null;
      const outcome = await rewriteRow(purpose, kind, first, deps, async (raw, row) => {
        expiry = row["expire_at"] === undefined ? await rule(row, { db: deps.db, shortRecordsSince: plan.shortRecordsSince }) : null;
        return apply && expiry !== null ? { ...raw, expire_at: expiry } : null;
      });
      if (outcome.kind === "refused") {
        addToCount(refused, outcome.reason, 1);
        log.error("expiry_refused", { purpose, row_kind: outcome.rowKind, reason: outcome.reason });
        return;
      }
      if (outcome.kind === "skipped" || expiry === null) return;
      addCount(counts, kind.name, "missing", 1);
      if (expiry <= nowSeconds) addCount(counts, kind.name, "past", 1);
      if (outcome.kind === "rewritten") addCount(counts, kind.name, "written", 1);
    };

    const scanned = await scanTable({ purpose, cursor: event.cursor ?? null }, { db: deps.db, remainingMs: () => context.getRemainingTimeInMillis() }, visit);
    const refusedByReason = addReasons(event.refusedByReason ?? {}, refused as RefusedByReason);
    if (!scanned.done) {
      await deps.reinvoke({ ...event, cursor: scanned.cursor, counts, refusedByReason });
      log.info("expiry_continued", { purpose, apply });
      return;
    }
    const fields = { purpose, apply, counts, refusedByReason };
    if (Object.keys(refusedByReason).length > 0) log.error("expiry_done", fields);
    else log.info("expiry_done", fields);
  };
}
