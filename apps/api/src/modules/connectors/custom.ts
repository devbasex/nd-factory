import { createHash } from "node:crypto";
import { checkResourceAllowed, discoverOAuthServerInfo, extractWWWAuthenticateParams, IssuerMismatchError, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/client";
import { customConnectorOf, type OauthConnector } from "@nd-factory/contracts/connectors";
import { type ConnectorFlowRow, customConnectorUrl } from "@nd-factory/contracts/rows/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import { RefusedDestinationError } from "@nd-factory/core/public-fetch";
import { z } from "zod";
import { directFetch, fetchTo, type PeerDeps, UndeclaredEndpointError } from "./endpoints.ts";

// 自分で足したコネクタの、許可の先の発見（docs/nd-factory/connector-connections.md の「守りの作り」）。本人が入れた URL から、
// 保護された資源の情報（RFC 9728）と許可サーバーの情報（RFC 8414）を読む。どの要求も public-fetch の守りを通し、転送には従わない

// api-fn の上限の 10 秒の中に、この後のアプリの登録（http-connector-connect の 5 秒）も収める
const DISCOVERY_TIMEOUT_MS = 4_000;

type CustomFlow = NonNullable<ConnectorFlowRow["custom"]>;
/** connector は、許可のページと登録の URL も持つ、始めるときだけの宣言。custom は、途中の行に残す分 */
type Discovery = { readonly kind: "found"; readonly connector: OauthConnector; readonly custom: CustomFlow } | { readonly kind: "unsupported" } | { readonly kind: "unreachable" };

/** 相手へ送る形にそろえた URL。断片は相手へ届かないので除く */
export function customUrlOf(given: string): string {
  const url = new URL(given);
  url.hash = "";
  return url.href;
}

/** 種類の ID。同じ URL なら同じ ID にし、用意した種類と同じく、1 つのアカウントグループに 1 つだけつなげるようにする */
export const customIdOf = (url: string): string => `custom_${createHash("sha256").update(url).digest("hex").slice(0, 32)}`;

// 使える許可サーバーの条件。秘密を持たない公開のクライアントとして自動で登録し、PKCE の S256 を使う
const usableServer = z.object({
  issuer: z.string().min(1).max(2_048),
  authorization_endpoint: customConnectorUrl,
  token_endpoint: customConnectorUrl,
  registration_endpoint: customConnectorUrl,
  revocation_endpoint: customConnectorUrl.optional(),
  code_challenge_methods_supported: z.array(z.string()).refine((methods) => methods.includes("S256")),
  token_endpoint_auth_methods_supported: z.array(z.string()).refine((methods) => methods.includes("none")).optional(),
});

// 相手の情報の形が違うか、送ってはいけない先を示した。待っても通らない
const isUnsupported = (error: unknown): boolean =>
  [RefusedDestinationError, UndeclaredEndpointError, IssuerMismatchError, SyntaxError].some((kind) => error instanceof kind) || errorNameOf(error) === "ZodError";

/** 許可を求める答えと、相手の決まった置き場から、許可の先を読む */
async function readServer(url: string, fetchFn: (to: string | URL, init?: RequestInit) => Promise<Response>) {
  // 情報の置き場は、許可を求める答えに付くことがある。付かなければ、決まった置き場を読む
  const probe = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "nd-factory-connectors", version: "1.0.0" } } }),
  });
  await probe.body?.cancel();
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(probe);
  const { authorizationServerMetadata, resourceMetadata } = await discoverOAuthServerInfo(url, { fetchFn, ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }) });
  return { server: usableServer.safeParse(authorizationServerMetadata), resource: resourceMetadata?.resource, scopes: scope?.split(" ") ?? resourceMetadata?.scopes_supported ?? [] };
}

export async function discoverCustom(deps: PeerDeps, id: string, url: string): Promise<Discovery> {
  const bare = customConnectorOf({ connector: id, custom: { url } })!;
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const direct = directFetch(bare, fetchTo(bare, deps)!);
  try {
    const { server, resource, scopes } = await readServer(url, (to, init) => direct(to, { ...init, signal }));
    // ほかの相手のための token を受け取らない
    if (!server.success || (resource !== undefined && !checkResourceAllowed({ requestedResource: url, configuredResource: resource }))) return { kind: "unsupported" };
    const { issuer, authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint } = server.data;
    const authorization = { issuer, token_url: token_endpoint, ...(resource === undefined ? {} : { resource }), ...(revocation_endpoint === undefined ? {} : { revoke_url: revocation_endpoint }) };
    const connector = customConnectorOf({ connector: id, custom: { url, authorization } })!;
    return {
      kind: "found",
      custom: { url, authorization },
      connector: { ...connector, endpoints: [...connector.endpoints, { use: "authorize", url: authorization_endpoint }, { use: "register", url: registration_endpoint }], scopes: { read: scopes, write: scopes } },
    };
  } catch (error) {
    // 例外の文は相手の応答を含みうるので、名前だけを残す
    deps.log.warn("自分で足したコネクタの許可の先を見つけられない", { error: errorNameOf(error) });
    return { kind: isUnsupported(error) ? "unsupported" : "unreachable" };
  }
}
