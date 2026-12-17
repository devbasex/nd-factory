import type { HttpResponse } from "@nd-factory/core/dispatch";
import { publicJwkOf } from "../oidc-signing/keys.ts";
import { jsonResponse, unavailableResponse } from "./http.ts";
import type { EndpointDeps } from "./ports.ts";

// 公開鍵の端点。利用者プールが ID token の署名を検証するために読む。JWK への変換は署名の部品（oidc-signing）が持つ

// 設定のすべての枠の公開鍵を返す。差し替えの間は 2 つの枠を並べ、どちらの kid の ID token も検証できるようにする
export async function jwksEndpoint(deps: EndpointDeps): Promise<HttpResponse> {
  try {
    const keys = await Promise.all(deps.config.signingKeys.map(async (key) => publicJwkOf(await deps.signer.publicKey(key.slot))));
    return jsonResponse(200, { keys });
  } catch {
    // KMS に届かないか権限が無い。例外の文は出さず、振り分けのログの状態 503 で残す
    return unavailableResponse();
  }
}
