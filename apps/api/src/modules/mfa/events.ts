import type { AuditMfa } from "@nd-factory/contracts/rows/audit";
import type { MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import { refused, refusal } from "./refusal.ts";

// 多要素認証のできごとの記録（docs/nd-factory/mfa.md の「知らせと記録」）。手段の追加・削除と、追加認証の成功・失敗・コードを止めたことは、どれもここを通す。
// 操作の記録に渡すのは手段の種類と ID だけで、コード・キー・パスキーの応答は渡さない。本人への知らせも、ここに足す（まだ無い）

/** できごとを、操作の記録に残す答えにする */
export const recorded = (event: AuditMfa, output: HandlerOutput): HandlerOutput => ({ ...output, auditMfa: event });

/** まとめの行に書く最後の変更 */
export const lastChange = (kind: NonNullable<MfaSummaryRow["last_change"]>["kind"], at: string): MfaSummaryRow["last_change"] => ({ kind, at });

/**
 * 答えが違うときの断り。断った要求なので、操作と理由だけが記録に残り、続く分は件数にまとまる。
 * writes は断っても確定する書き込み（使った問いを消すなど）
 */
export const answerRefused = (writes: readonly TransactItem[] = []): HandlerOutput => ({ ...refused("code_invalid"), writes, conflicts: writes.map(() => refusal("code_invalid")) });
