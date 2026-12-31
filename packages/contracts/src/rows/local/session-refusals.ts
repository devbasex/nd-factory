import { z } from "zod";
import { refusal } from "../../refusal.ts";
import { utcDateTime } from "../../values.ts";

// API が断り、nd ランタイムがセッションの会話へ知らせたこと（docs/nd-factory/refusal-rules.md の「理由を出す相手」、#3830）。
// 決めた項目だけを持ち、セッションの AI が出した中身と自由な文は持たない

// told_at は会話へ知らせた時刻
export const sessionRefusal = z.strictObject({ reason: refusal.shape.reason.max(100), next: refusal.shape.next, told_at: utcDateTime });
export type SessionRefusal = z.infer<typeof sessionRefusal>;

// 1 つのセッションの行に残す、理由と次にすることの組の数の上限。超えたら、知らせた時刻の古いものから捨てる
export const SESSION_REFUSALS_MAX = 20;
export const sessionRefusals = z.array(sessionRefusal).min(1).max(SESSION_REFUSALS_MAX);
