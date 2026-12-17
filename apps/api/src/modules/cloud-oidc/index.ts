import type { HttpResponse } from "@nd-factory/core/dispatch";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from "aws-lambda";
import { publicJwks } from "../oidc-signing/keys.ts";
import type { CloudOidcConfig } from "./config.ts";
import type { CloudOidcDeps } from "./ports.ts";

// クラウドの 1 時間の証明の発行者の公開の端点（発見の文書と公開鍵）の振り分け。利用者のクラウド（AWS の IAM と
// Google Cloud の STS）が、証明の署名を検証するために読む。証明はここから出さない（マシンの API の要求にだけ出す）。
// 要求ごとのログは端点の名前・結果の種類・状態・時間だけを書き、要求の値と例外の文を出さない

// 関数の名前（ログの文脈の fn）
const FN = "cloud-oidc-fn";

// 答えた中身はクラウドの側が控えてよい。読み直しを妨げないよう 5 分に留める。誤りは控えさせない
const CACHED = { "cache-control": "max-age=300" } as const;
const NO_STORE = { "cache-control": "no-store" } as const;

function jsonResponse(status: number, body: unknown, cache: Record<string, string>): HttpResponse {
  return { statusCode: status, headers: { ...cache, "content-type": "application/json" }, body: JSON.stringify(body) };
}

const errorResponse = (status: number, error: string): HttpResponse => jsonResponse(status, { error }, NO_STORE);
const unavailableResponse = (): HttpResponse => errorResponse(503, "temporarily_unavailable");

// 発見の文書。AWS と Google Cloud は issuer と jwks_uri を読む。認可と token の端点は持たない
function discoveryDocument(config: CloudOidcConfig): Record<string, unknown> {
  const { issuer } = config;
  return {
    issuer,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ["id_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti", "team_id", "project_id", "user_id", "session_id"],
  };
}

type Route = {
  readonly endpoint: string;
  readonly run: (deps: CloudOidcDeps, config: CloudOidcConfig) => Promise<HttpResponse>;
};

// 鍵は「HTTP メソッド パス」。完全に一致する経路だけを通す
const ROUTES: ReadonlyMap<string, Route> = new Map([
  [
    "GET /oidc/cloud/.well-known/openid-configuration",
    { endpoint: "discovery", run: async (_deps, config) => jsonResponse(200, discoveryDocument(config), CACHED) },
  ],
  ["GET /oidc/cloud/jwks", { endpoint: "jwks", run: async (deps, config) => jsonResponse(200, await publicJwks(deps.signer, config.signingKeys), CACHED) }],
]);

// ログに出す結果の種類。失敗は本文の error の符号
function outcomeOf(response: HttpResponse): string {
  if (response.statusCode < 400) return "ok";
  try {
    const { error } = JSON.parse(response.body) as { error?: unknown };
    return typeof error === "string" ? error : "error";
  } catch {
    return "error";
  }
}

async function answer(route: Route | undefined, deps: CloudOidcDeps): Promise<HttpResponse> {
  const { config } = deps;
  if (config === null) return unavailableResponse();
  if (route === undefined) return errorResponse(404, "not_found");
  try {
    return await route.run(deps, config);
  } catch {
    // KMS に届かないか権限が無い。例外の文は出さず、要求ごとの行の状態 503 で残す
    return unavailableResponse();
  }
}

// 事前条件: deps.config が null でも作れる（要求のたびに 503）。500 を返さない
export function createCloudOidcHandler(deps: CloudOidcDeps): (event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2> {
  return async (event) => {
    try {
      const startedAt = deps.clock.epochMs();
      const route = ROUTES.get(`${event.requestContext.http.method} ${event.rawPath}`);
      const log = deps.log({ request_id: event.requestContext.requestId, fn: FN, endpoint: route?.endpoint ?? "unknown" });
      const response = await answer(route, deps);
      const status = response.statusCode;
      log[status >= 500 ? "error" : "info"]("発行者の公開の端点の要求に答えた", {
        outcome: outcomeOf(response),
        status,
        duration_ms: deps.clock.epochMs() - startedAt,
      });
      return response;
    } catch {
      // 要求を読めない（形の違うイベント）か、振り分けの外で投げた。値を出さずに 503 にする
      return unavailableResponse();
    }
  };
}
