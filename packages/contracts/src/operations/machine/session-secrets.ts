import { z } from "zod";
import { idOf } from "../../ids.ts";
import { secretKind, secretName } from "../../rows/secrets.ts";
import { ownedBy } from "../marks.ts";
import { sealedRequest, sealedResponse } from "./shared.ts";

const { self } = ownedBy("#754");

export const SESSION_SECRETS_OPERATIONS = [
  // どのセッションへどのシークレットを渡したかを、操作の記録に残す
  self("machine", "machine.session_secrets.list", "write", { auditKeys: ["machine_id", "session_id", "secret_ids"] }),
] as const;

// after は、分けて届く組の続きを求めるときの、前の応答の next_after
export const sessionSecretsRequest = z.strictObject({ ...sealedRequest, after: idOf("sec").optional() });
// 包む前の平文（JSON）。値はこの中にだけある。コンテナの置き場の一覧も同じ形で、ミッションのセッションでは分けて届いた全部が並ぶので、件数の上限を持たない
export const sessionSecrets = z.array(z.strictObject({ name: secretName, kind: secretKind, value: z.string().min(1) }));
export type SessionSecrets = z.infer<typeof sessionSecrets>;
// next_after は、1 回に届ける量か件数に収まらず、続きがあるときだけ付く（ミッションのセッションだけ）
export const sessionSecretsResponse = z.strictObject({ ...sealedResponse, revision: z.int().min(0).optional(), next_after: idOf("sec").optional() });
