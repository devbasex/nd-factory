import { z } from "zod";
import { overLimit } from "./capacity.ts";
import { REASON_CODE, type ReasonDef } from "./reasons.ts";

// 断った・待たせた・減らした結果の形（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）

// 決めた項目だけの形。自由な文と、相手が見られないものの名前を載せられないようにする
const refusalDetail = z.union([
  // 上限に当たったときの、今の値と上限
  overLimit,
  // 減らしたときの、残りの数
  z.strictObject({ remaining: z.int().nonnegative() }),
]);

export const refusal = z.strictObject({
  // refused は断った、held は待たせている、reduced は減らした。もう終わっている（closed）は含めない
  result: z.enum(["refused", "held", "reduced"]),
  // 契約の理由の表（reasons.ts と操作ごとの reasons）のコード
  reason: z.string().regex(REASON_CODE),
  // fix は直して出し直す、unblock は人が妨げを除けば出し直さずに続く、wait は待てば続く、update は更新する、register は登録・接続する、reduce は減らす、none はできることが無い
  next: z.enum(["fix", "unblock", "wait", "update", "register", "reduce", "none"]),
  detail: refusalDetail.optional(),
});

// 待たせている結果だけの形
export const heldRefusal = refusal.extend({ result: z.literal("held") });
// 断った結果だけの形
export const refusedRefusal = refusal.extend({ result: z.literal("refused") });

type RefusalForm = z.infer<typeof refusal>;

// 通さない理由を、理由の表の行で渡す形。待てば通る理由（ground が wait）では断れない（docs/nd-factory/refusal-rules.md の決まり 3）
export type RefusalCause = Omit<RefusalForm, "result" | "reason"> &
  (
    | { readonly result: "refused"; readonly reason: ReasonDef & { readonly ground: Exclude<ReasonDef["ground"], "wait"> } }
    | { readonly result: Exclude<RefusalForm["result"], "refused">; readonly reason: ReasonDef }
  );
