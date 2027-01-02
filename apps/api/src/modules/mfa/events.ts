import type { AuditMfa } from "@nd-factory/contracts/rows/audit";
import { MFA_RECENT_CHANGES_MAX, type MfaChange, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { noticeCodec, noticeExpireAt, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId } from "@nd-factory/core/ids";
import type { Loaded } from "../projects/rows.ts";
import { refused, refusal } from "./refusal.ts";
import { signInOf } from "./sign-in-rows.ts";

// 多要素認証のできごとの記録と、本人への知らせ（docs/nd-factory/mfa.md の「知らせと記録」）。手段の追加・削除と、追加認証の成功・失敗・コードを止めたことは、どれもここを通す。
// 操作の記録に渡すのは手段の種類と ID、依頼の操作と PC の種類だけで、コード・番号・キー・パスキーの問いと応答は渡さない。知らせるのは、手段の追加・削除、控えのコードの使用・作り直し、24 時間以上の停止だけで、
// どれも withChange でまとめの行（ほかのブラウザーの帯）に、reported で通知の行（通知先）に、同じ変更を書く。追加認証の成功・失敗・15 分の停止・スマートフォンで確かめる依頼は recorded だけを通す

/** できごとを、操作の記録に残す答えにする。本人には知らせない */
export const recorded = (event: AuditMfa, output: HandlerOutput): HandlerOutput => ({ ...output, auditMfa: event });

/** まとめの行に書く、この変更を足した直近の変更 */
export const withChange = (ctx: HandlerContext, summary: Loaded<MfaSummaryRow> | null, change: MfaChange): Pick<MfaSummaryRow, "recent_changes"> => ({
  recent_changes: [{ at: ctx.clock.iso(), session_id: signInOf(ctx).sessionId, change }, ...(summary?.row.recent_changes ?? [])].slice(0, MFA_RECENT_CHANGES_MAX),
});

/** 本人への通知の行を作る件 */
export function noticeWrite(ctx: HandlerContext, material: Pick<NoticeRow, "kind" | "mfa">): TransactItem {
  const { userId } = signInOf(ctx);
  const occurred_at = ctx.clock.iso();
  const columns = { version: 1, notice_id: newId("ntc", ctx.clock), user_id: userId, target_id: userId, ...material, occurred_at, deliveries: {}, expire_at: noticeExpireAt({ occurred_at }) };
  return putIfAbsent({ table: "notices", item: rowToCreate(noticeCodec, columns), onConflict: "rebuild" });
}

/** できごとを操作の記録に残し、通知の行を同じトランザクションで作る答えにする。行ができると、送る関数（notices/deliver.ts）が登録済みの通知先へ送る */
export function reported(ctx: HandlerContext, event: AuditMfa, change: MfaChange, output: HandlerOutput): HandlerOutput {
  // conflicts は writes と同じ並びなので、末尾に足す
  return recorded(event, { ...output, writes: [...output.writes, noticeWrite(ctx, { kind: "mfa", mfa: change })] });
}

/**
 * 答えが違うときの断り。断った要求なので、操作と理由だけが記録に残り、続く分は件数にまとまる。
 * writes は断っても確定する書き込み（使った問いを消すなど）
 */
export const answerRefused = (writes: readonly TransactItem[] = []): HandlerOutput => ({ ...refused("code_invalid"), writes, conflicts: writes.map(() => refusal("code_invalid")) });
