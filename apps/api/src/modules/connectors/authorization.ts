import { createHash } from "node:crypto";
import { CONNECTOR_RETURN_PATH, type OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorFlowRow } from "@nd-factory/contracts/rows/connectors";
import { decodeJwt } from "jose";
import { z } from "zod";
import type { ConnectorTokens } from "./cipher.ts";
import type { PeerClient } from "./clients.ts";
import { endpointOf, type PeerDeps, postForm, postJson } from "./endpoints.ts";
import { tokenResponse } from "./tokens.ts";

// 相手の許可を受けるまでの、相手とのやり取り（OAuth 2.1 の認可コードと PKCE）: アプリの自動の登録・許可のページの URL・認可コードの交換

const returnUrlOf = (webOrigin: string): string => `${webOrigin}${CONNECTOR_RETURN_PATH}`;

const registered = z.object({ client_id: z.string().min(1).max(2_048) });

/** 相手へアプリを自動で登録し（RFC 7591）、クライアントの ID を返す。秘密を持たない公開のクライアントにする。相手が答えないか断れば null */
export async function registerClient(deps: PeerDeps, connector: OauthConnector, webOrigin: string): Promise<string | null> {
  const { status, body } = await postJson(
    deps,
    connector,
    endpointOf(connector, "register"),
    { client_name: "nd-factory", redirect_uris: [returnUrlOf(webOrigin)], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    "http-connector-connect",
  );
  const client = registered.safeParse(body);
  return (status === 200 || status === 201) && client.success ? client.data.client_id : null;
}

/** token を使う相手（RFC 8707）。MCP の仕様が求めるもので、REST API の種類と、1 つの token を複数の MCP サーバーで使う種類には付けない */
const resourceOf = (connector: OauthConnector): { resource?: string } => (connector.endpoints.filter(({ use }) => use === "mcp").length === 1 ? { resource: connector.resource ?? endpointOf(connector, "mcp") } : {});

type Flow = Pick<ConnectorFlowRow, "state" | "code_verifier" | "access"> & { readonly clientId: string };

/** 本人のブラウザーが開く、相手の許可のページの URL。求める権限を相手が決める種類（宣言の権限が空）では、scope を付けない */
export function authorizeUrlOf(connector: OauthConnector, { state, code_verifier, access, clientId }: Flow, webOrigin: string): string {
  const url = new URL(endpointOf(connector, "authorize"));
  const scopes = connector.scopes[access];
  // 相手が示した許可のページの URL は、問い合わせの文字列を持ちうる
  url.search = new URLSearchParams({
    ...Object.fromEntries(url.searchParams),
    ...connector.authorize_params,
    response_type: "code",
    client_id: clientId,
    redirect_uri: returnUrlOf(webOrigin),
    ...(scopes.length === 0 ? {} : { scope: scopes.join(" ") }),
    state,
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...resourceOf(connector),
  }).toString();
  return url.href;
}

/** 戻りに付いた発行元（RFC 9207）が、つなぐ相手か。相手が付けなければ照らさない */
export const isIssuer = (connector: OauthConnector, iss: string | undefined): boolean => iss === undefined || iss === (connector.issuer ?? new URL(endpointOf(connector, "authorize")).origin);

/** 本人が持ち帰った認可コードと、始めたときの PKCE の値・求めた範囲 */
export type ReturnedCode = Pick<ConnectorFlowRow, "code_verifier" | "access"> & { readonly code: string };
/** 許可したアカウント。相手が返さない値は null。会社は、会社のアカウントでなければ（個人の Gmail など）null */
export const connectorAccount = z.object({ company: z.string().nullable(), email: z.string().nullable() });
export type ConnectorAccount = z.infer<typeof connectorAccount>;
/** account は、会社を見分ける種類（宣言の company_claim）だけが持つ */
export type Exchange = { readonly kind: "issued"; readonly tokens: ConnectorTokens; readonly expiresIn: number | undefined; readonly account?: ConnectorAccount | undefined } | { readonly kind: "insufficient"; readonly missing: string[] } | { readonly kind: "rejected" } | { readonly kind: "unreachable" };

/** 求めた権限のうち、返った scope に無いもの。権限を 1 つずつ外せる相手でだけ見る。scope が返らなければ、どれも許可されたと確かめられない */
function missingScopes({ partial_grants, scopes }: OauthConnector, access: ConnectorFlowRow["access"], scope = ""): string[] {
  const granted = new Set(scope.split(" "));
  return partial_grants === true ? scopes[access].filter((one) => !granted.has(one)) : [];
}

const claim = z.string().min(1).nullable().catch(null);

/** ID token が示すアカウント。token の URL から TLS で直に受け取った値なので、署名は確かめない（OpenID Connect Core の 3.1.3.7）。読めなければ、会社は分からないとする */
function accountOf(companyClaim: string, idToken: string | undefined): ConnectorAccount {
  try {
    const claims = decodeJwt(idToken ?? "");
    return { company: claim.parse(claims[companyClaim])?.toLowerCase() ?? null, email: claim.parse(claims["email"]) };
  } catch {
    return { company: null, email: null };
  }
}

/** 認可コードを token に交換する。コードは 1 回しか使えないので、冪等でない要求として送る */
export async function exchangeCode(deps: PeerDeps, connector: OauthConnector, client: PeerClient, { code, code_verifier, access }: ReturnedCode, webOrigin: string): Promise<Exchange> {
  const { status, body } = await postForm(
    deps,
    connector,
    endpointOf(connector, "token"),
    client,
    { grant_type: "authorization_code", code, redirect_uri: returnUrlOf(webOrigin), code_verifier, ...resourceOf(connector) },
    false,
    "http-connector-connect",
  );
  if (status === 0 || status === 429 || status >= 500) return { kind: "unreachable" };
  const response = tokenResponse.safeParse(body);
  if (status !== 200 || !response.success) return { kind: "rejected" };
  const { access_token, refresh_token, expires_in, scope, id_token } = response.data;
  const missing = missingScopes(connector, access, scope);
  if (missing.length > 0) return { kind: "insufficient", missing };
  return { kind: "issued", tokens: { access_token, ...(refresh_token === undefined ? {} : { refresh_token }), ...(scope === undefined ? {} : { scope }) }, expiresIn: expires_in, ...(connector.company_claim === undefined ? {} : { account: accountOf(connector.company_claim, id_token) }) };
}
