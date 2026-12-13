import type { HttpResponse } from "@nd-factory/core/dispatch";
import { errorResponse, jsonResponse, unavailableResponse } from "./http.ts";
import type { EndpointDeps } from "./ports.ts";

// userInfo の端点。利用者プールが GitHub の access token で呼ぶ。
// 主体は GitHub の数値の利用者 ID にし、変えられる login は使わない（docs/nd-factory/detail/signin.md の「GitHub の仲介の端点」）

// RFC 6750 の b64token の字だけを通す（空白や改行を持つ値を GitHub への要求の頭書きに載せない）
const BEARER = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i;

export function bearerTokenOf(header: string | undefined): string | null {
  return BEARER.exec(header ?? "")?.[1] ?? null;
}

function failureOf(kind: "token_rejected" | "unavailable"): HttpResponse {
  if (kind === "unavailable") return unavailableResponse();
  return errorResponse(401, "invalid_token", { "www-authenticate": 'Bearer error="invalid_token"' });
}

export async function userinfoEndpoint(authorization: string | undefined, deps: EndpointDeps): Promise<HttpResponse> {
  const token = bearerTokenOf(authorization);
  if (token === null) return failureOf("token_rejected");
  const user = await deps.github.readUser(token);
  if (user.kind !== "ok") return failureOf(user.kind);
  const email = await deps.github.readPrimaryEmail(token);
  if (email.kind !== "ok") return failureOf(email.kind);
  const sub = String(user.value.id);
  // 主のアドレスが得られないときも email_verified: false を返す。利用者プールは送られない属性を消さないため、
  // 何も返さないと以前の「検証済み」が残る
  if (email.value === null) return jsonResponse(200, { sub, email_verified: false });
  return jsonResponse(200, { sub, email: email.value.email, email_verified: email.value.verified });
}
