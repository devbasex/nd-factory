import { z } from "zod";
import { idOf } from "../../ids.ts";
import { uuid } from "../../rows/common.ts";
import { contextExtensionAnswer, contextExtensionResult, contextExtensionWait } from "../../rows/local/context-extension.ts";

// 会話の量の上限の延長（#2333。docs/nd-factory/context-extension.md の「nd ランタイムと API」）。待ちはセッションの中継の会話のものだけで、
// セッションの ID だけで指す。バトラー・ワーカー・レフェリーの会話を指す項目は無い
export const contextExtensionReport = z.strictObject({ session_id: idOf("ses"), wait: contextExtensionWait.nullable() });
export type ContextExtensionReport = z.infer<typeof contextExtensionReport>;
const contextExtensionAnswerIdent = { session_id: idOf("ses"), wait_id: contextExtensionWait.shape.wait_id, answer_id: uuid };
export const contextExtensionOutcome = z.strictObject({ ...contextExtensionAnswerIdent, result: contextExtensionResult });
export type ContextExtensionOutcome = z.infer<typeof contextExtensionOutcome>;
export const contextExtensionAnswered = z.strictObject({ ...contextExtensionAnswerIdent, answer: contextExtensionAnswer });
export type ContextExtensionAnswered = z.infer<typeof contextExtensionAnswered>;
