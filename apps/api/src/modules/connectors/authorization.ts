import { createHash } from "node:crypto";
import { CONNECTOR_RETURN_PATH, type OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorFlowRow } from "@nd-factory/contracts/rows/connectors";
import { z } from "zod";
import type { ConnectorTokens } from "./cipher.ts";
import type { PeerClient } from "./clients.ts";
import { endpointOf, hasEndpoint, type PeerDeps, postForm, postJson } from "./endpoints.ts";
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

/** token を使う相手（RFC 8707）。MCP の仕様が求めるもので、REST API の種類には付けない */
const resourceOf = (connector: OauthConnector): { resource?: string } => (hasEndpoint(connector, "mcp") ? { resource: connector.resource ?? endpointOf(connector, "mcp") } : {});

type Flow = Pick<ConnectorFlowRow, "state" | "code_verifier" | "access"> & { readonly clientId: string };

/** 本人のブラウザーが開く、相手の許可のページの URL。求める権限を相手が決める種類（宣言の権限が空）では、scope を付けない */
export function authorizeUrlOf(connector: OauthConnector, { state, code_verifier, access, clientId }: Flow, webOrigin: string): string {
  const url = new URL(endpointOf(connector, "authorize"));
  const scopes = connector.scopes[access];
  // 相手が示した許可のページの URL は、問い合わせの文字列を持ちうる
  url.search = new URLSearchParams({
    ...Object.fromEntries(url.searchParams),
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

/** 本人が持ち帰った認可コードと、始めたときの PKCE の値 */
export type ReturnedCode = Pick<ConnectorFlowRow, "code_verifier"> & { readonly code: string };
export type Exchange = { readonly kind: "issued"; readonly tokens: ConnectorTokens; readonly expiresIn: number | undefined } | { readonly kind: "rejected" } | { readonly kind: "unreachable" };

/** 認可コードを token に交換する。コードは 1 回しか使えないので、冪等でない要求として送る */
export async function exchangeCode(deps: PeerDeps, connector: OauthConnector, client: PeerClient, { code, code_verifier }: ReturnedCode, webOrigin: string): Promise<Exchange> {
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
  const { access_token, refresh_token, expires_in } = response.data;
  return { kind: "issued", tokens: { access_token, ...(refresh_token === undefined ? {} : { refresh_token }) }, expiresIn: expires_in };
}
