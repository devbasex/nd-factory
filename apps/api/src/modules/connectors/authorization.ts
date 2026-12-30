import { createHash } from "node:crypto";
import { CONNECTOR_RETURN_PATH, type OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorFlowRow } from "@nd-factory/contracts/rows/connectors";
import { z } from "zod";
import type { ConnectorTokens } from "./cipher.ts";
import { endpointOf, type PeerDeps, postForm, postJson } from "./endpoints.ts";
import { tokenResponse } from "./tokens.ts";

// 相手の許可を受けるまでの、相手とのやり取り（OAuth 2.1 の認可コードと PKCE）: アプリの自動の登録・許可のページの URL・認可コードの交換

const returnUrlOf = (webOrigin: string): string => `${webOrigin}${CONNECTOR_RETURN_PATH}`;

const registered = z.object({ client_id: z.string().min(1).max(2_048) });

/** 相手へアプリを自動で登録し（RFC 7591）、クライアントの ID を返す。秘密を持たない公開のクライアントにする。相手が答えないか断れば null */
export async function registerClient(deps: PeerDeps, connector: OauthConnector, webOrigin: string): Promise<string | null> {
  const { status, body } = await postJson(
    deps,
    endpointOf(connector, "register"),
    { client_name: "nd-factory", redirect_uris: [returnUrlOf(webOrigin)], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    "http-connector-connect",
  );
  const client = registered.safeParse(body);
  return (status === 200 || status === 201) && client.success ? client.data.client_id : null;
}

type Flow = Pick<ConnectorFlowRow, "state" | "code_verifier" | "access"> & { readonly clientId: string };

/** 本人のブラウザーが開く、相手の許可のページの URL */
export function authorizeUrlOf(connector: OauthConnector, { state, code_verifier, access, clientId }: Flow, webOrigin: string): string {
  const url = new URL(endpointOf(connector, "authorize"));
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: returnUrlOf(webOrigin),
    scope: connector.scopes[access].join(" "),
    state,
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: endpointOf(connector, "mcp"),
  }).toString();
  return url.href;
}

/** 戻りに付いた発行元（RFC 9207）が、つなぐ相手か。相手が付けなければ照らさない */
export const isIssuer = (connector: OauthConnector, iss: string | undefined): boolean => iss === undefined || iss === new URL(endpointOf(connector, "authorize")).origin;

type Exchange = { readonly kind: "issued"; readonly tokens: ConnectorTokens; readonly expiresIn: number | undefined } | { readonly kind: "rejected" } | { readonly kind: "unreachable" };

/** 認可コードを token に交換する。コードは 1 回しか使えないので、冪等でない要求として送る */
export async function exchangeCode(deps: PeerDeps, connector: OauthConnector, flow: Flow, code: string, webOrigin: string): Promise<Exchange> {
  const { status, body } = await postForm(
    deps,
    endpointOf(connector, "token"),
    { grant_type: "authorization_code", code, client_id: flow.clientId, redirect_uri: returnUrlOf(webOrigin), code_verifier: flow.code_verifier, resource: endpointOf(connector, "mcp") },
    false,
    "http-connector-connect",
  );
  if (status === 0 || status === 429 || status >= 500) return { kind: "unreachable" };
  const response = tokenResponse.safeParse(body);
  if (status !== 200 || !response.success) return { kind: "rejected" };
  const { access_token, refresh_token, expires_in } = response.data;
  return { kind: "issued", tokens: { access_token, ...(refresh_token === undefined ? {} : { refresh_token }) }, expiresIn: expires_in };
}
