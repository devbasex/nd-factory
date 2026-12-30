import { type CallToolResult, Client, ProtocolError, type RequestOptions, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type Connector, connectorToolOf, isCustomConnector } from "@nd-factory/contracts/connectors";
import { type ConnectorConnectionRow, connectorStoredTool, type ConnectorStoredTool } from "@nd-factory/contracts/rows/connectors";
import { fetchStream } from "@nd-factory/core/outbound";
import { createPublicFetch } from "@nd-factory/core/public-fetch";
import type { ConnectorTokens } from "./cipher.ts";
import { declaredFetch, endpointOf } from "./endpoints.ts";
import type { ConnectorRelayDeps } from "./ports.ts";
import type { ConnectorTokenSource } from "./tokens.ts";

// 相手の MCP サーバーへの送信。1 回の用ごとにつなぎ、token はここから外へ出さない

// 1 回の用（つなぐ・token を読んで更新する・要求を送る）の期限。関数の上限の 5 分の中に、一覧の読み直しと呼び出しの両方と、
// 記録を書いて答える間が収まるようにする
const LIST_TIMEOUT_MS = 60_000;
export const CALL_TIMEOUT_MS = 180_000;

const REDACTED = "[redacted]";

/** 相手が応答に載せて返した token を伏せる。JSON の文字列にしてから替え、値がどこにあっても残さない */
export function withoutTokens<T>(value: T, seen: readonly ConnectorTokens[]): T {
  const secrets = seen.flatMap(({ access_token, refresh_token }) => (refresh_token === undefined ? [access_token] : [access_token, refresh_token]));
  return JSON.parse(secrets.reduce((text, secret) => text.replaceAll(JSON.stringify(secret).slice(1, -1), REDACTED), JSON.stringify(value))) as T;
}

/** 相手の JSON-RPC の誤り。文は相手が書いたもので、token は伏せてある */
export class UpstreamProtocolError extends Error {
  override name = "UpstreamProtocolError";
}

export type Upstream = {
  callTool(connector: Connector, connection: ConnectorConnectionRow, name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  /** 相手の道具のうち、宣言にあるもの */
  listTools(connector: Connector, connection: ConnectorConnectionRow): Promise<ConnectorStoredTool[]>;
};

// 接続を使い回すため、実行環境ごとに 1 つだけ作る
const publicFetch = createPublicFetch();

export function createUpstream(deps: Pick<ConnectorRelayDeps, "fetch" | "customFetch">, tokens: ConnectorTokenSource): Upstream {
  async function exchange<T>(connector: Connector, connection: ConnectorConnectionRow, timeout: number, run: (client: Client, options: RequestOptions) => Promise<T>): Promise<T> {
    const seen: ConnectorTokens[] = [];
    // SDK は要求のたびに token を求める。1 回の用では、初めに読んだ token と、401 の後に替えた token の 2 つだけを使う
    let current: Promise<ConnectorTokens> | undefined;
    let replaced: Promise<ConnectorTokens> | undefined;
    const read = () => (current ??= tokens.current(connector, connection, seen));
    // つなぐ時から数える。SDK の期限（timeout）は要求ごとに数え直し、応答を待たない知らせの送信には掛からない
    const options = { timeout, signal: AbortSignal.timeout(timeout) };
    const send = declaredFetch(connector, isCustomConnector(connector) ? (deps.customFetch ?? publicFetch) : (deps.fetch ?? fetchStream));
    const transport = new StreamableHTTPClientTransport(new URL(endpointOf(connector, "mcp")), {
      fetch: (url, init) => send(url, { ...init, signal: AbortSignal.any([options.signal, ...(init?.signal ? [init.signal] : [])]) }),
      authProvider: {
        token: async () => (await (replaced ?? read())).access_token,
        onUnauthorized: async () => {
          replaced ??= read().then(({ access_token }) => tokens.replace(connector, connection, seen, access_token));
          await replaced;
        },
      },
    });
    const client = new Client({ name: "nd-factory-connectors", version: "1.0.0" });
    try {
      await client.connect(transport, options);
      return withoutTokens(await run(client, options), seen);
    } catch (error) {
      // 更新した token も断られた
      if (error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpAuthentication) throw await tokens.requireReauth(connection);
      if (error instanceof ProtocolError) throw new UpstreamProtocolError(withoutTokens(error.message, seen));
      throw error;
    } finally {
      await client.close();
    }
  }

  return {
    callTool: (connector, connection, name, args) => exchange(connector, connection, CALL_TIMEOUT_MS, (client, options) => client.callTool({ name, arguments: args }, options)),
    listTools: async (connector, connection) => {
      const { tools } = await exchange(connector, connection, LIST_TIMEOUT_MS, (client, options) => client.listTools(undefined, options));
      return tools.flatMap(({ name, description = "", inputSchema }) => {
        const tool = connectorStoredTool.safeParse({ name, description, input_schema: inputSchema });
        return tool.success && connectorToolOf(connector, name) !== null ? [tool.data] : [];
      });
    },
  };
}
