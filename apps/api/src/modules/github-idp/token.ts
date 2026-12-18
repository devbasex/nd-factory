import type { HttpResponse } from "@nd-factory/core/dispatch";
import { signIdToken } from "../oidc-signing/id-token.ts";
import type { GithubIdpConfig } from "./config.ts";
import { errorResponse, jsonResponse, unavailableResponse } from "./http.ts";
import type { EndpointDeps, ExchangeResult } from "./ports.ts";

// token の端点。利用者プールが認可コードを換える。コードと access token は GitHub のものをそのまま通し、仲介は ID token を足す。
// 主体は GitHub の数値の利用者 ID にし、変えられる login は使わない（docs/nd-factory/detail/signin.md の「GitHub の仲介の端点」）

const ID_TOKEN_TTL_S = 300;

type ExchangeFailure = Exclude<ExchangeResult, { kind: "ok" }>;
type TokenError = { readonly status: 400 | 503; readonly error: "invalid_client" | "invalid_grant" | "temporarily_unavailable" };

// GitHub との交換の失敗と RFC 6749 の誤りの対応
const EXCHANGE_ERRORS: Readonly<Record<ExchangeFailure["kind"], TokenError>> = {
  client_rejected: { status: 400, error: "invalid_client" },
  grant_rejected: { status: 400, error: "invalid_grant" },
  unavailable: { status: 503, error: "temporarily_unavailable" },
};

export function tokenErrorOf(result: ExchangeFailure): TokenError {
  return EXCHANGE_ERRORS[result.kind];
}

type ExchangeSuccess = Extract<ExchangeResult, { kind: "ok" }>;
type TokenRequest = { readonly code: string; readonly clientSecret: string; readonly codeVerifier: string | undefined };

// 要求の検証。外れたら後ろの照合をせず、GitHub へも送らない
function validateTokenRequest(
  form: ReadonlyMap<string, string>,
  config: GithubIdpConfig,
): { readonly ok: true; readonly request: TokenRequest } | { readonly ok: false; readonly response: HttpResponse } {
  if (form.get("grant_type") !== "authorization_code") return { ok: false, response: errorResponse(400, "unsupported_grant_type") };
  const clientSecret = form.get("client_secret");
  if (form.get("client_id") !== config.clientId || !clientSecret) return { ok: false, response: errorResponse(400, "invalid_client") };
  const code = form.get("code");
  if (!code) return { ok: false, response: errorResponse(400, "invalid_request") };
  if (form.get("redirect_uri") !== config.redirectUri) return { ok: false, response: errorResponse(400, "invalid_grant") };
  return { ok: true, request: { code, clientSecret, codeVerifier: form.get("code_verifier") } };
}

// 交換に成功した後の、使ったコードの印の書き込みから ID token の署名まで
async function issueTokens(exchange: ExchangeSuccess, code: string, deps: EndpointDeps): Promise<HttpResponse> {
  const { config } = deps;
  try {
    // 印は交換に成功した後にだけ書く（偽の要求で行を作らせない）。GitHub が同じコードに 2 回成功を返しても、行を書けた 1 つだけが先へ進む
    if ((await deps.marks.markUsed(code)) === "already_used") return errorResponse(400, "invalid_grant");
    const user = await deps.github.readUser(exchange.accessToken);
    if (user.kind === "token_rejected") return errorResponse(400, "invalid_grant");
    if (user.kind === "unavailable") return unavailableResponse();
    const iat = Math.floor(deps.clock.epochMs() / 1000);
    const claims = { iss: config.issuer, sub: String(user.value.id), aud: config.clientId, iat, exp: iat + ID_TOKEN_TTL_S };
    const idToken = await signIdToken(claims, deps.signer, config.activeSlot);
    return jsonResponse(200, { access_token: exchange.accessToken, token_type: "Bearer", id_token: idToken, scope: "openid" });
  } catch {
    // 印の行か KMS に届かないなど。例外の文は出さず、振り分けのログの状態 503 で残す
    return unavailableResponse();
  }
}

// 事前条件: form は readParams が読んだ本文
// 事後条件: id_token を返すのは、GitHub との交換と利用者の読みに成功し、使ったコードの印を書けたときだけ。
// ログには交換の失敗の種類と GitHub の誤りの符号だけを書き、要求の値・token・利用者 ID を出さない
export async function tokenEndpoint(form: ReadonlyMap<string, string>, deps: EndpointDeps): Promise<HttpResponse> {
  const { config } = deps;
  const validated = validateTokenRequest(form, config);
  if (!validated.ok) return validated.response;
  const { code, clientSecret, codeVerifier } = validated.request;

  // client secret の正しさは仲介が持たず、GitHub の交換の結果で決まる
  const exchange = await deps.github.exchangeCode({
    code,
    clientId: config.clientId,
    clientSecret,
    redirectUri: config.redirectUri,
    ...(codeVerifier === undefined ? {} : { codeVerifier }),
  });
  if (exchange.kind !== "ok") {
    deps.log.warn("GitHub との認可コードの交換に失敗した", {
      kind: exchange.kind,
      github_error: "error" in exchange ? exchange.error : undefined,
    });
    const { status, error } = tokenErrorOf(exchange);
    return errorResponse(status, error);
  }
  return issueTokens(exchange, code, deps);
}
