import { RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import { flushAudits } from "@nd-factory/core/audit-folds";
import type { MachineEndpointDeps } from "../modules/machines/machine-auth.ts";
import { header } from "../modules/machines/endpoint.ts";
import { socketConnect } from "../modules/machines/socket.ts";
import { machineEndpointDepsOf } from "./api-fn.ts";

// WebSocket の関数。$connect はエンドポイント machine と同じ照合を通し、接続の行を作る。$default（9 分ごとの ping）は何もせずに 200 を返す。
// 想定の外の障害は 503 にする（nd ランタイムは待ってつなぎ直す）

export type WebSocketEvent = {
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly requestContext: { readonly routeKey: string; readonly connectionId: string; readonly requestId?: string; readonly domainName?: string; readonly stage?: string };
};

export function createSocketHandler(deps: MachineEndpointDeps): (event: WebSocketEvent) => Promise<{ statusCode: number; headers?: Record<string, string> }> {
  return async (event) => {
    try {
      const route = event.requestContext.routeKey;
      if (route !== "$connect") return { statusCode: 200 };
      const bearer = /^Bearer\s+(\S+)$/i.exec(header(event, "authorization") ?? "")?.[1] ?? "";
      const { domainName, stage } = event.requestContext;
      const url = deps.socketUrl ?? `wss://${domainName ?? header(event, "host") ?? ""}/${stage ?? ""}`;
      const requestId = event.requestContext.requestId ?? event.requestContext.connectionId;
      const result = await socketConnect(
        {
          token: bearer,
          proof: header(event, "dpop"),
          requestNonce: header(event, "nd-request-nonce"),
          url,
          connectionId: event.requestContext.connectionId,
          runtimeVersion: header(event, RUNTIME_VERSION_HEADER) ?? undefined,
          requestId,
        },
        deps,
      );
      await flushAudits(deps.db, deps.clock, deps.logFor({ request_id: requestId, fn: "machine-socket-fn", endpoint: "machine" }));
      return result.headers === undefined ? { statusCode: result.status } : { statusCode: result.status, headers: { ...result.headers } };
    } catch {
      return { statusCode: 503 };
    }
  };
}

// 実行環境ごとに 1 回組む
export const handler = createSocketHandler(machineEndpointDepsOf(process.env));
