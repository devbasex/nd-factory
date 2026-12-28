import { z } from "zod";
import { FEATURE_DISABLED } from "../../feature-flags.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import type { missionTokenPlain } from "./mission-tokens.ts";
import { sealedRequest, sealedResponse } from "./shared.ts";

const { self } = ownedBy("#2537");

export const CONNECTOR_PROOFS_OPERATIONS = [
  // どのセッションへコネクタの証明を発行したかを、操作の記録に残す
  self("machine", "machine.connector_proofs.create", "write", { auditKeys: ["machine_id", "session_id"], reasons: [FEATURE_DISABLED] }),
] as const;

export type MissionToken = z.infer<typeof missionTokenPlain>;

// 始める途中か動いているセッション 1 つに渡す、コネクタの証明の発行（docs/nd-factory/connectors.md の「コネクタの証明」）。
// 要求と応答はクラウドの証明の受け取りと同じ形で、包む用途だけを分ける。フィーチャートグル connectors が Off の間は 404 feature_disabled
export const connectorProofsRequest = z.strictObject(sealedRequest);
export const connectorProofsResponse = z.strictObject(sealedResponse);
// 包む前の平文（JSON）。証明はこの中にだけある。証明は意味の無い 32 バイトの乱数（base64url）。relay_url は、証明を示すコネクタの中継の関数の URL
export const connectorProofPlain = z.strictObject({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expires_at: utcDateTime, relay_url: z.url({ protocol: /^https$/ }) });
export type ConnectorProof = z.infer<typeof connectorProofPlain>;
