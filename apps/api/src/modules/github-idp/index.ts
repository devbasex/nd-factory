import { decodeHttpBody, type HttpResponse } from "@nd-factory/core/dispatch";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from "aws-lambda";
import { createEndpointHandler } from "../oidc-signing/endpoint-handler.ts";
import { authorizeEndpoint } from "./authorize.ts";
import type { GithubIdpConfig } from "./config.ts";
import { errorResponse, jsonResponse, readParams, unavailableResponse } from "./http.ts";
import { jwksEndpoint } from "./keys.ts";
import type { EndpointDeps, GithubIdpDeps } from "./ports.ts";
import { tokenEndpoint } from "./token.ts";
import { userinfoEndpoint } from "./userinfo.ts";

// GitHub のサインインの仲介の振り分け。利用者プールとブラウザーが呼ぶ端点で、操作の表（/v1/<操作>）の外に置く。
// 要求ごとのログは端点の名前・結果の種類・状態・時間だけを書き、要求の値（問い合わせ・本文・頭書き・パス）と例外の文を出さない

// 関数の名前（ログの文脈の fn）
const FN = "github-idp-fn";

type Route = {
  readonly endpoint: string;
  readonly run: (event: APIGatewayProxyEventV2, deps: EndpointDeps) => HttpResponse | Promise<HttpResponse>;
};

export function discoveryDocument(config: GithubIdpConfig): Record<string, unknown> {
  const { issuer } = config;
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["client_secret_post"],
    claims_supported: ["sub", "email", "email_verified"],
  };
}

// 問い合わせ・本文の引数を readParams で読み、読めれば run に渡し、読めなければ 400 invalid_request を返す
function withParams(
  raw: string | undefined,
  run: (params: ReadonlyMap<string, string>) => HttpResponse | Promise<HttpResponse>,
): HttpResponse | Promise<HttpResponse> {
  const read = readParams(raw);
  return read.ok ? run(read.params) : errorResponse(400, "invalid_request");
}

// 鍵は「HTTP メソッド パス」。完全に一致する経路だけを通す
const ROUTES: ReadonlyMap<string, Route> = new Map([
  [
    "GET /idp/github/.well-known/openid-configuration",
    { endpoint: "discovery", run: (_event, deps) => jsonResponse(200, discoveryDocument(deps.config)) },
  ],
  [
    "GET /idp/github/authorize",
    {
      endpoint: "authorize",
      run: (event, deps) => withParams(event.rawQueryString, (query) => authorizeEndpoint(query, deps.config)),
    },
  ],
  [
    "POST /idp/github/token",
    {
      endpoint: "token",
      run: (event, deps) => withParams(decodeHttpBody(event), (form) => tokenEndpoint(form, deps)),
    },
  ],
  [
    "GET /idp/github/userinfo",
    { endpoint: "userinfo", run: (event, deps) => userinfoEndpoint(event.headers["authorization"], deps) },
  ],
  ["GET /idp/github/jwks", { endpoint: "jwks", run: (_event, deps) => jwksEndpoint(deps) }],
]);

// 事前条件: deps.config が null でも作れる（要求のたびに 503）。どの応答も Cache-Control: no-store を持ち、500 を返さない
export function createGithubIdpHandler(deps: GithubIdpDeps): (event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2> {
  return createEndpointHandler({
    fn: FN,
    message: "仲介の要求に答えた",
    routes: ROUTES,
    config: deps.config,
    clock: deps.clock,
    log: deps.log,
    run: (route, event, config, log) => route.run(event, { ...deps, config, log }),
    notFound: () => errorResponse(404, "not_found"),
    unavailable: unavailableResponse,
  });
}
