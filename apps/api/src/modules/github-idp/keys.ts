import { createHash, createPublicKey } from "node:crypto";
import type { HttpResponse } from "@nd-factory/core/dispatch";
import { jsonResponse } from "./http.ts";
import type { EndpointDeps } from "./ports.ts";

// 公開鍵の端点。利用者プールが ID token の署名を検証するために読む。
// kid は公開鍵の指紋にし、鍵の資源の ID（ARN）を公開しない

export type PublicJwk = {
  readonly kty: "RSA";
  readonly use: "sig";
  readonly alg: "RS256";
  readonly n: string;
  readonly e: string;
  readonly kid: string;
};

// KMS の公開鍵（DER の SubjectPublicKeyInfo）を RSA の JWK にする。kid は DER の SHA-256 の base64url
export function publicJwkOf(spkiDer: Uint8Array): PublicJwk {
  const { n, e } = createPublicKey({ key: Buffer.from(spkiDer), format: "der", type: "spki" }).export({ format: "jwk" });
  if (typeof n !== "string" || typeof e !== "string") throw new Error("RSA の公開鍵ではない");
  return { kty: "RSA", use: "sig", alg: "RS256", n, e, kid: createHash("sha256").update(spkiDer).digest("base64url") };
}

// 設定のすべての枠の公開鍵を返す。差し替えの間は 2 つの枠を並べ、どちらの kid の ID token も検証できるようにする
export async function jwksEndpoint(deps: EndpointDeps): Promise<HttpResponse> {
  try {
    const keys = await Promise.all(deps.config.signingKeys.map(async (key) => publicJwkOf(await deps.signer.publicKey(key.slot))));
    return jsonResponse(200, { keys });
  } catch {
    // KMS に届かないか権限が無い。例外の文は出さず、振り分けのログの状態 503 で残す
    return jsonResponse(503, { error: "temporarily_unavailable" });
  }
}
