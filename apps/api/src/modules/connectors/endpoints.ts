import { isConnectorEndpoint, type OauthConnector } from "@nd-factory/contracts/connectors";
import { callHttp, type HttpPolicyName, type OutboundResult } from "@nd-factory/core/outbound";
import type { PeerClient } from "./clients.ts";
import type { ConnectorRelayDeps } from "./ports.ts";

// 中継が送る先を、宣言に書いた URL だけに縛る（docs/nd-factory/connectors.md の「コネクタの中継」）

type EndpointUse = OauthConnector["endpoints"][number]["use"];

export const hasEndpoint = ({ endpoints }: Pick<OauthConnector, "endpoints">, use: EndpointUse): boolean => endpoints.some((one) => one.use === use);

/** 宣言にある、その用途の URL */
export function endpointOf({ id, endpoints }: OauthConnector, use: EndpointUse): string {
  const endpoint = endpoints.find((one) => one.use === use);
  if (endpoint === undefined) throw new Error(`宣言に ${use} の URL が無い: ${id}`);
  return endpoint.url;
}

export class UndeclaredEndpointError extends Error {
  override name = "UndeclaredEndpointError";
}

export type PeerDeps = Pick<ConnectorRelayDeps, "log" | "clock" | "fetch">;
/** 相手への要求の期限。人が応答を待つ操作は http-connector-connect、ほかは http-connector-token */
export type PeerPolicy = Extract<HttpPolicyName, "http-connector-token" | "http-connector-connect">;

const post = ({ log, clock, fetch }: PeerDeps, url: string, headers: Readonly<Record<string, string>>, body: string, idempotent: boolean, policy: PeerPolicy): Promise<OutboundResult> =>
  callHttp(
    { method: "post", url, headers: { accept: "application/json", ...headers }, body, idempotent, peer: "connector" },
    policy,
    { log, clock, ...(fetch === undefined ? {} : { fetch: async (request: Request) => fetch(request.url, { method: request.method, headers: request.headers, body: await request.text(), redirect: "manual", signal: request.signal }) }) },
  );

/** 相手の token の受け取り・更新・取り消しの URL へ、アプリの ID と秘密を添えて、フォームの形で送る */
export function postForm(deps: PeerDeps, { client_auth }: Pick<OauthConnector, "client_auth">, url: string, client: PeerClient, form: Record<string, string>, idempotent: boolean, policy: PeerPolicy = "http-connector-token"): Promise<OutboundResult> {
  const isBasic = client_auth === "basic";
  const authorization: Record<string, string> = isBasic ? { authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret ?? ""}`).toString("base64")}` } : {};
  return post(deps, url, { "content-type": "application/x-www-form-urlencoded", ...authorization }, new URLSearchParams(isBasic ? form : { ...form, ...client }).toString(), idempotent, policy);
}

/** アプリの自動の登録の URL へ、JSON の形で送る */
export const postJson = (deps: PeerDeps, url: string, body: object, policy: PeerPolicy): Promise<OutboundResult> => post(deps, url, { "content-type": "application/json" }, JSON.stringify(body), false, policy);

type Fetch = NonNullable<ConnectorRelayDeps["fetch"]>;

/** 転送の応答を失敗にする fetch */
export const directFetch =
  (connector: OauthConnector, fetch: Fetch): Fetch =>
  async (url, init) => {
    const response = await fetch(url, { ...init, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    throw new UndeclaredEndpointError(`転送には従わない: ${connector.id}`);
  };

/** 宣言に無い URL へ送らず、転送の応答を失敗にする fetch。MCP の SDK は同じオリジンの転送に従うので、SDK へ渡す前にここで止める */
export function declaredFetch(connector: OauthConnector, fetch: Fetch): Fetch {
  const send = directFetch(connector, fetch);
  return async (url, init) => {
    if (!isConnectorEndpoint(connector, String(url))) throw new UndeclaredEndpointError(`宣言に無い URL へは送らない: ${connector.id}`);
    return send(url, init);
  };
}
