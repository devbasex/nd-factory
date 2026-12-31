import { z } from "zod";
import { idOf } from "../../ids.ts";
import { secretCheckResult } from "../../rows/local.ts";
import { secretName, secretToolId } from "../../rows/secrets.ts";
import { ownedBy } from "../marks.ts";
import { containerIdent, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2186");

export const SECRET_CHECKS_OPERATIONS = [
  // シークレットの接続の確認の依頼を読み、結果の種類を返す。どの依頼かだけを操作の記録に残し、名前と結果は残さない
  self("machine", "machine.secret_checks.list", "write", { auditKeys: ["machine_id", "check_ids"] }),
  self("machine", "machine.secret_checks.update", "write", { auditKeys: ["machine_id", "check_id"] }),
] as const;

// ---- シークレットの接続の確認（#2186。docs/nd-factory/mission-scenario-checks.md の「接続の確認」） ----

// 1 回に渡す依頼の数の上限。残りは次の回に渡す
export const SECRET_CHECK_BATCH_MAX = 4;
export const secretChecksRequest = z.strictObject({});
// 確認 1 回。打つ操作はツールの ID で決まり、値は session_id のコンテナに置いてあるものを読む。name は値の環境変数の名前。1 回だけ渡す
export const secretCheckOrder = z.strictObject({ check_id: idOf("sck"), ...containerIdent, tool: secretToolId, name: secretName });
export type SecretCheckOrder = z.infer<typeof secretCheckOrder>;
export const secretChecksResponse = z.strictObject({ checks: z.array(secretCheckOrder).max(SECRET_CHECK_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
// 結果の種類だけを返す。値・相手の応答・コマンドの出力の欄は形の上で持たない
export const secretCheckResultRequest = z.strictObject({ check_id: idOf("sck"), result: secretCheckResult });
export type SecretCheckResultRequest = z.infer<typeof secretCheckResultRequest>;
// closed は、このマシンへ渡していないか、期限を過ぎたか、もう結果を受けた依頼
export const secretCheckResultResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
