import { z } from "zod";
import { awsRoleArn } from "../../cloud-federation.ts";
import { idOf } from "../../ids.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { sealedRequest, sealedResponse } from "./shared.ts";

const { self } = ownedBy("#1019");

export const CLOUD_TOKENS_OPERATIONS = [
  self("machine", "machine.cloud_tokens.list", "write", { auditKeys: ["machine_id", "session_id", "project_id", "token_ids"] }),
] as const;

// 始める途中か動いているセッション 1 つに渡す、クラウドの 1 時間の証明の受け取り（docs/nd-factory/detail/secrets.md の「渡し方」）。
// 要求と応答はシークレットの受け取りと同じ形で、包む用途だけを分ける。期限の前に、同じ要求で次の証明を受け取る
export const cloudTokensRequest = z.strictObject(sealedRequest);
export const cloudTokensResponse = z.strictObject(sealedResponse);

// 包む前の平文（JSON）。証明はこの中にだけある
export const cloudTokens = z.strictObject({
  expires_at: utcDateTime,
  aws: z.strictObject({ token: z.string().min(1), role_arn: awsRoleArn, session_name: idOf("ses") }).optional(),
  // credentials は、外部アカウントの設定のファイルの中身（JSON の文）
  gcp: z.strictObject({ token: z.string().min(1), credentials: z.string().min(1) }).optional(),
});
export type CloudTokens = z.infer<typeof cloudTokens>;
