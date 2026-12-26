import { type Connector, isConnectorEndpoint } from "@nd-factory/contracts/connectors";
import { callHttp, type OutboundResult } from "@nd-factory/core/outbound";
import type { ConnectorRelayDeps } from "./ports.ts";

// 中継が送る先を、宣言に書いた URL だけに縛る（docs/nd-factory/connectors.md の「コネクタの中継」）

/** 宣言にある、その用途の URL */
export function endpointOf({ id, endpoints }: Connector, use: Connector["endpoints"][number]["use"]): string {
  const endpoint = endpoints.find((one) => one.use === use);
  if (endpoint === undefined) throw new Error(`宣言に ${use} の URL が無い: ${id}`);
  return endpoint.url;
}

export class UndeclaredEndpointError extends Error {
  override name = "UndeclaredEndpointError";
}

/** 相手の token の更新と取り消しの URL へ、フォームの形で送る */
export const postForm = ({ log, clock, fetch }: Pick<ConnectorRelayDeps, "log" | "clock" | "fetch">, url: string, form: Record<string, string>, idempotent: boolean): Promise<OutboundResult> =>
  callHttp(
    { method: "post", url, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(form).toString(), idempotent, peer: "connector" },
    "http-connector-token",
    { log, clock, ...(fetch === undefined ? {} : { fetch: async (request: Request) => fetch(request.url, { method: request.method, headers: request.headers, body: await request.text(), redirect: "manual", signal: request.signal }) }) },
  );

type Fetch = NonNullable<ConnectorRelayDeps["fetch"]>;

/** 宣言に無い URL へ送らず、転送の応答を失敗にする fetch。MCP の SDK は同じオリジンの転送に従うので、SDK へ渡す前にここで止める */
export const declaredFetch =
  (connector: Connector, fetch: Fetch): Fetch =>
  async (url, init) => {
    if (!isConnectorEndpoint(connector, String(url))) throw new UndeclaredEndpointError(`宣言に無い URL へは送らない: ${connector.id}`);
    const response = await fetch(url, { ...init, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    throw new UndeclaredEndpointError(`転送には従わない: ${connector.id}`);
  };
