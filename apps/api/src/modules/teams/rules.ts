import { type Capacity, type CapacityCode, capacityFor, type CapacityUnit } from "@nd-factory/contracts/capacity";
import type { InvitationRow, SeatRow } from "@nd-factory/contracts/rows/teams";
import type { Id } from "@nd-factory/core/ids";

// 持ち主・招待・メールの照合の純粋な判定（詳細設計「チームのモジュール」）。表にも時計にも触れない

// 招待の期限（7 日）
export const INVITATION_TTL_MS = 604_800_000;

type SeatRoleName = SeatRow["role"];

export type SeatChange = { readonly kind: "role" | "delete"; readonly userId: Id<"usr">; readonly role?: SeatRoleName };

// 変えた後に持ち主が 1 人以上残るか。対象がメンバーか、役割を持ち主にする変更なら常に真。
// 対象が持ち主で、メンバーにするか外すときは、ほかの持ち主が 1 人以上いるときだけ真
export function ownersRemainAfter(seats: readonly SeatRow[], change: SeatChange): boolean {
  const target = seats.find((s) => s.user_id === change.userId);
  if (target === undefined || target.role !== "owner") return true;
  if (change.kind === "role" && change.role === "owner") return true;
  return seats.some((s) => s.user_id !== change.userId && s.role === "owner");
}

export type InvitationState = "open" | "accepted" | "withdrawn" | "expired";

// 招待の状態。受け済みと取り下げ済みを期限より先に判定する。期限と同じ時刻は期限切れ
export function invitationStateOf(row: Pick<InvitationRow, "accepted_at" | "withdrawn_at" | "expires_at">, nowMs: number): InvitationState {
  if (row.accepted_at !== undefined) return "accepted";
  if (row.withdrawn_at !== undefined) return "withdrawn";
  if (Date.parse(row.expires_at) <= nowMs) return "expired";
  return "open";
}

// 検証済みのログインのうち 1 つでもメールが一致するか。大文字小文字と前後の空白は無視する。最初に一致したところで終える
export function emailMatches(invitationEmail: string, logins: readonly { readonly accountLabel?: string; readonly emailVerified: boolean }[]): boolean {
  const wanted = invitationEmail.trim().toLowerCase();
  for (const login of logins) {
    if (login.emailVerified && login.accountLabel !== undefined && login.accountLabel.trim().toLowerCase() === wanted) return true;
  }
  return false;
}

// 一覧のページ送り。鍵の昇順に並べ、cursor（前のページの最後の鍵）より後から limit 件を返す。限りが無ければ next_cursor は null
export const DEFAULT_PAGE_LIMIT = 50;

export function pageOf<T>(rows: readonly T[], keyOf: (row: T) => string, opts: { readonly limit?: number | undefined; readonly cursor?: string | undefined }): { items: T[]; next_cursor: string | null } {
  const limit = opts.limit ?? DEFAULT_PAGE_LIMIT;
  const sorted = [...rows].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  const after = opts.cursor === undefined ? sorted : sorted.filter((r) => keyOf(r) > (opts.cursor as string));
  const items = after.slice(0, limit);
  const last = items.at(-1);
  return { items, next_cursor: after.length > limit && last !== undefined ? keyOf(last) : null };
}

export type Failed = { readonly ok: false; readonly status: number; readonly reason: string; readonly capacity?: Capacity };

// 要素の失敗の結果（操作の契約の理由のコードをそのまま返す）。待っても通らない上限で断るときは、今の値・上限・減らし方を渡す
export const failed = (status: number, reason: string, capacity?: Capacity): Failed => ({ ok: false, status, reason, ...(capacity === undefined ? {} : { capacity }) });

/** 待っても通らない上限で断る要素の失敗の結果。減らし方と単位は、契約の表（CAPACITY_RULES）から引く */
export const failedAtLimit = <C extends CapacityCode>(status: number, code: C, now: number, limit: number, unit?: CapacityUnit<C>): Failed => failed(status, code, capacityFor(code, now, limit, unit));
