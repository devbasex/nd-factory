import { REASON_CODE } from "@nd-factory/contracts/reasons";
import type { refusal } from "@nd-factory/contracts/refusal";
import { z } from "zod";
import { NEXT_TEXTS } from "./refusal-notices.ts";

// API が 4xx で断った要求の、理由と次にすること。会話への知らせと、コンテナの中のコマンドの結果が、同じ決まりで使う
// （docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）

type Next = z.infer<typeof refusal>["next"];
/** API の返し。reason は、本文に無いか形が違えば、コードでないことがある */
type Rejected = { readonly status: number; readonly reason: string };

/** client.ts が、本文に理由の無い返しに付ける値 */
const NO_REASON = "unknown";
const reasonCode = z.string().max(100).regex(REASON_CODE);

/** 理由のコード。読めなければ null */
export const reasonCodeOf = ({ reason }: Rejected): string | null => (reason === NO_REASON ? null : (reasonCode.safeParse(reason).data ?? null));

/** 出した側が中身を直せる要求の、次にすること。400 は形、422 は中身の誤りで、ほかは直しても通らない */
export const nextOfRejected = ({ status }: Pick<Rejected, "status">): Next => (status === 400 || status === 422 ? "fix" : "none");

/** コマンドの結果のファイルの、API が要求を受けなかった形。reason は理由のコードで、読めなければ無い */
export const failedFile = z.strictObject({ result: z.literal("failed"), status: z.int(), reason: reasonCode.optional() });
export type FailedOutcome = z.infer<typeof failedFile>;

export function failedOf(rejected: Rejected): FailedOutcome {
  const reason = reasonCodeOf(rejected);
  return { result: "failed", status: rejected.status, ...(reason === null ? {} : { reason }) };
}

export const nextText = (next: Next): string => `次にすること: ${NEXT_TEXTS[next]}`;

/** コマンドが出す文 */
export const rejectedText = ({ status, reason }: Pick<FailedOutcome, "status" | "reason">): string =>
  `サーバーが受けませんでした（${status}${reason === undefined ? "。理由は分かりません" : ` ${reason}`}）。${nextText(nextOfRejected({ status }))}`;
