import { z } from "zod";
import { idOf } from "../../ids.ts";

// NDF の質問の ID
export const askQuestionId = z.string().regex(/^[0-9a-f]{32}$/);

// 形に合わず、依頼にできない質問か検証依頼 1 件（docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」）。質問の本文と値は持たない。
// question_id は、ID も形に合わなければ null。fields は合わない項目の名前で、入れ子は点でつなぐ（request.steps）
export const MALFORMED_ASKS_MAX = 50;
export const MALFORMED_FIELDS_MAX = 20;
export const malformedAsk = z.object({
  container_id: idOf("ses"),
  question_id: askQuestionId.nullable(),
  kind: z.enum(["ask", "verify"]),
  fields: z.array(z.string().regex(/^[a-z_]+(\.[a-z_]+)*$/).max(64)).max(MALFORMED_FIELDS_MAX),
});
export type MalformedAsk = z.infer<typeof malformedAsk>;
