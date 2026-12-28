import { z } from "zod";
import { missionToken } from "../../tokens.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { sealedRequest, sealedResponse } from "./shared.ts";

const { self } = ownedBy("#2498");

export const MISSION_TOKENS_OPERATIONS = [
  // どのセッションへミッションの証明を発行したかを、操作の記録に残す
  self("machine", "machine.mission_tokens.create", "write", { auditKeys: ["machine_id", "session_id"] }),
] as const;

// 動いているミッションのセッション 1 つに渡す、ミッションの証明の発行（docs/nd-factory/mission-freedom.md の「証明の発行」）。
// 要求と応答はクラウドの証明の受け取りと同じ形で、包む用途だけを分ける。期限の前に、同じ要求で次の証明を受け取る。
// フィーチャートグル mission_token が Off の間は 404 feature_disabled
export const missionTokensRequest = z.strictObject(sealedRequest);
export const missionTokensResponse = z.strictObject(sealedResponse);
// 包む前の平文（JSON）。証明はこの中にだけある
export const missionTokenPlain = z.strictObject({ token: missionToken, expires_at: utcDateTime });
