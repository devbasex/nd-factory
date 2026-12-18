import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { createClock } from "@nd-factory/core/clock";
import { dynamoDocumentClient } from "@nd-factory/core/db";
import { createEditorStore } from "@nd-factory/core/editor-tickets";
import { createLogger } from "@nd-factory/core/log";
import { relay, type RelayDeps, type RelayResult } from "../modules/editors/relay.ts";
import { createConnectionApi, type ConnectionApi } from "../modules/local/wake.ts";

// セッションのエディターの中継の関数（docs/nd-factory/detail/session-editor.md の「セッションのエディター」）。$connect・$disconnect・$default を受ける。
// ロールは、中継の API の接続の管理と、チケットの表の読み書きだけを持つ。操作の記録は書かない（チケットと接続の ID を残さない）

/** 中継の関数の環境変数の名前 */
export const EDITOR_RELAY_ENV = { table: API_ENV_NAMES.editorTable, origin: API_ENV_NAMES.editorOrigin } as const;

export type EditorRelayEvent = {
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
  readonly requestContext: { readonly routeKey: string; readonly connectionId: string; readonly domainName?: string; readonly stage?: string };
};

export function createEditorRelayHandler(deps: Omit<RelayDeps, "connections"> & { readonly connectionsFor: (endpoint: string) => ConnectionApi }): (event: EditorRelayEvent) => Promise<RelayResult> {
  const apis = new Map<string, ConnectionApi>();
  return async (event) => {
    const { routeKey, connectionId, domainName, stage } = event.requestContext;
    // 管理 API の端点は、要求のドメインとステージから組む（関数が API の URL を持つと、合成で互いを参照して循環する）
    const endpoint = `https://${domainName ?? ""}/${stage ?? ""}`;
    let connections = apis.get(endpoint);
    if (connections === undefined) {
      connections = deps.connectionsFor(endpoint);
      apis.set(endpoint, connections);
    }
    // バイナリーのフレームは運ばない（両端は base64 の文字だけを送る）
    const body = event.isBase64Encoded === true ? null : (event.body ?? null);
    return await relay({ route: routeKey, connectionId, headers: event.headers ?? {}, body }, { ...deps, connections });
  };
}

function handlerOf(env: NodeJS.ProcessEnv): (event: EditorRelayEvent) => Promise<RelayResult> {
  const store = createEditorStore(dynamoDocumentClient(), env[EDITOR_RELAY_ENV.table] ?? "");
  return createEditorRelayHandler({
    store,
    editorOrigin: env[EDITOR_RELAY_ENV.origin] ?? "",
    clock: createClock(),
    log: createLogger({ request_id: "editor-relay", fn: "editor-relay-fn", endpoint: "editor-relay" }),
    connectionsFor: (endpoint) => createConnectionApi(endpoint),
  });
}

// 実行環境ごとに 1 回組む
export const handler = handlerOf(process.env);
