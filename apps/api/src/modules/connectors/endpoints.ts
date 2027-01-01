import { type Connector, isConnectorEndpoint, isCustomConnector, type OauthConnector } from "@nd-factory/contracts/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import { callHttp, type HttpPolicyName, type OutboundResult } from "@nd-factory/core/outbound";
import { createPublicFetch, RefusedDestinationError, ResponseTooLargeError } from "@nd-factory/core/public-fetch";
import type { PeerClient } from "./clients.ts";
import type { ConnectorRelayDeps } from "./ports.ts";

// 中継が送る先を、宣言に書いた URL だけに縛る（docs/nd-factory/connectors.md の「コネクタの中継」）

type EndpointUse = OauthConnector["endpoints"][number]["use"];

export const hasEndpoint = ({ endpoints }: Pick<OauthConnector, "endpoints">, use: EndpointUse): boolean => endpoints.some((one) => one.use === use);

/** 宣言にある、その用途の URL。server は、MCP サーバーが道具ごとに違う種類の、送る先の名前 */
export function endpointOf({ id, endpoints }: OauthConnector, use: EndpointUse, server?: string): string {
  const endpoint = endpoints.find((one) => one.use === use && one.server === server);
  if (endpoint === undefined) throw new Error(`宣言に ${use} の URL が無い: ${id}`);
  return endpoint.url;
}

export class UndeclaredEndpointError extends Error {
  override name = "UndeclaredEndpointError";
}

type Fetch = NonNullable<ConnectorRelayDeps["fetch"]>;

// 接続を使い回すため、実行環境ごとに 1 つだけ作る
const publicFetch = createPublicFetch();

/** その種類の相手への送信。自分で足したコネクタへは、どの用でも、内側のネットワークへ送らない守りを通す。用意した種類で差し替えが無ければ undefined */
export const fetchTo = (connector: Pick<Connector, "flag">, { fetch, customFetch }: Pick<ConnectorRelayDeps, "fetch" | "customFetch">): Fetch | undefined => (isCustomConnector(connector) ? (customFetch ?? publicFetch) : fetch);

export type PeerDeps = Pick<ConnectorRelayDeps, "log" | "clock" | "fetch" | "customFetch">;
/** 相手への要求の期限。人が応答を待つ操作は http-connector-connect、ほかは http-connector-token */
export type PeerPolicy = Extract<HttpPolicyName, "http-connector-token" | "http-connector-connect">;

async function post(deps: PeerDeps, connector: Pick<Connector, "flag">, url: string, headers: Readonly<Record<string, string>>, body: string, idempotent: boolean, policy: PeerPolicy): Promise<OutboundResult> {
  const { log, clock } = deps;
  const fetch = fetchTo(connector, deps);
  try {
    return await callHttp(
      { method: "post", url, headers: { accept: "application/json", ...headers }, body, idempotent, peer: "connector" },
      policy,
      { log, clock, ...(fetch === undefined ? {} : { fetch: async (request: Request) => fetch(request.url, { method: request.method, headers: request.headers, body: await request.text(), redirect: "manual", signal: request.signal }) }) },
    );
  } catch (error) {
    // 守りが断った送信は、相手に届かなかったのと同じに扱う。投げたままだと、呼び手の後始末（途中の行を戻す・行を消す）が動かない
    if (!(error instanceof RefusedDestinationError || error instanceof ResponseTooLargeError)) throw error;
    log.warn("自分で足したコネクタへの送信を守りが断った", { error: errorNameOf(error) });
    return { status: 0, headers: {}, body: null, class: "rejected" };
  }
}

/** 相手の token の受け取り・更新・取り消しの URL へ、アプリの ID と秘密を添えて、フォームの形で送る */
export function postForm(deps: PeerDeps, connector: Pick<OauthConnector, "client_auth" | "flag">, url: string, client: PeerClient, form: Record<string, string>, idempotent: boolean, policy: PeerPolicy = "http-connector-token"): Promise<OutboundResult> {
  const isBasic = connector.client_auth === "basic";
  const authorization: Record<string, string> = isBasic ? { authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret ?? ""}`).toString("base64")}` } : {};
  return post(deps, connector, url, { "content-type": "application/x-www-form-urlencoded", ...authorization }, new URLSearchParams(isBasic ? form : { ...form, ...client }).toString(), idempotent, policy);
}

/** アプリの自動の登録の URL へ、JSON の形で送る */
export const postJson = (deps: PeerDeps, connector: Pick<Connector, "flag">, url: string, body: object, policy: PeerPolicy): Promise<OutboundResult> => post(deps, connector, url, { "content-type": "application/json" }, JSON.stringify(body), false, policy);

/** 転送の応答を失敗にする fetch */
export const directFetch =
  (connector: Pick<Connector, "id">, fetch: Fetch): Fetch =>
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
