import { z } from "zod";
import { utcDateTime } from "../../values.ts";
import { sha256Hex, uuid } from "../common.ts";

// 会話の量の上限の延長（docs/nd-factory/context-extension.md）。切り替えの前に NDF が待つ間の、待ちと答えと結果。セッションのコンテナの行が最新の 1 つを持つ

// 待ちの ID は、nd ランタイムがコンテナの ID と待ちの始まった時刻から作る SHA-256。until は NDF が決めた期限で、どこでも数え直さない
export const contextExtensionWait = z.strictObject({ wait_id: sha256Hex, until: utcDateTime });
// extend 延長する・decline 延長しない
export const contextExtensionAnswer = z.enum(["extend", "decline"]);
export type ContextExtensionAnswer = z.infer<typeof contextExtensionAnswer>;
// extended 延ばした・declined 延ばさずに切り替えを始めた・late 期限を過ぎていて延ばせなかった
export const contextExtensionResult = z.enum(["extended", "declined", "late"]);
// 答えるまで answer は null、NDF に渡した結果を受けるまで result は null。answered は、答えの ID（nd ランタイムとの受け渡しに使う）を添えて行に持つ
export const contextExtension = z.strictObject({
  ...contextExtensionWait.shape,
  answered: z.strictObject({ answer_id: uuid, answer: contextExtensionAnswer }).nullable(),
  result: contextExtensionResult.nullable(),
});
export type ContextExtension = z.infer<typeof contextExtension>;
