import { type CallToolResult, createMcpHandler, Server } from "@modelcontextprotocol/server";
import { GWSCLI_TOKEN_PATH } from "@nd-factory/contracts/connectors";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorCompanyKey, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorValueCodec } from "@nd-factory/contracts/rows/connectors";
import { expect } from "vitest";
import { AT, base, CONNECTED, ME, setup } from "./connection-harness.ts";
import { CNN } from "./connector-harness.ts";
import { OWNER, TEAM } from "./world.ts";

// 会社を見分ける前につないだ Google の接続が、token と一緒に残っている世界。偽の Google は、読み取りと token の更新だけに答え、届いた要求を記録する

const ID = "google_workspace";
const READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

/** over は、残っている接続の列。domains が undefined なら、チームは会社のドメインをまだ決めていない */
export async function seedOldGoogle(over: Partial<ConnectorConnectionRow>, domains: readonly string[] | undefined) {
  const google = { reached: [] as string[], scopes: new Map<string, string>() };
  const peer = createMcpHandler(() => {
    const server = new Server({ name: "fake-google", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ({ tools: [{ name: "search_files", description: "Search", inputSchema: { type: "object" as const } }] }));
    server.setRequestHandler("tools/call", (): CallToolResult => ({ content: [{ type: "text", text: "drive body" }] }));
    return server;
  });
  const w = setup({
    on: ["connectors", "connectors.google_workspace"],
    peer: async (input, init = {}) => {
      const request = new Request(input, { ...init, signal: null });
      google.reached.push(request.url);
      if (!request.url.startsWith("https://oauth2.googleapis.com/")) return peer.fetch(request);
      const scope = new URLSearchParams(await request.text()).get("scope") ?? READ_SCOPE;
      const access_token = `google-access-${google.reached.length}`;
      google.scopes.set(access_token, scope);
      return Response.json({ access_token, token_type: "Bearer", expires_in: 3_599, scope });
    },
  });
  const app = await w.call(ME, "connector_apps.create", { team_id: TEAM, connector: ID, client_id: "google-client", client_secret: "google-secret", company_domains: domains ?? ["example.com"] });
  expect(app).toEqual(CONNECTED);
  // ドメインが要るようになる前に登録したチームには、会社の行が無い
  if (domains === undefined) w.table.remove("connectors", connectorCompanyKey({ holder_id: TEAM }));
  const app_id = w.rows("APP#")[0]!["app_id"] as `cap_${string}`;
  w.table.seed("connectors", writeRow(connectorConnectionWriterOf(over), { ...base, connection_id: CNN, holder_id: OWNER, connector: ID, app: { kind: "team", team_id: TEAM, app_id }, access: "write", state: "connected", connected_at: AT, updated_at: AT, ...over }));
  const ref = { holder_id: OWNER, target_id: CNN } as const;
  const ciphertext = await w.cipher.seal({ access_token: "google-access-0", refresh_token: "google-refresh-0", scope: READ_SCOPE }, { ...ref, connector: ID });
  w.table.seed("connectors", writeRow(connectorValueCodec, { ...base, ...ref, ciphertext, token_expires_at: new Date(w.now.ms + 3_600_000).toISOString(), updated_at: AT }));
  /** セッションから読み取れたか */
  const canRead = async (): Promise<boolean> => (await (await w.session()).callTool({ name: "connectors_call", arguments: { connector: ID, tool: "search_files", arguments: {} } })).isError !== true;
  /** セッションの gwscli が受け取る token の権限 */
  const gwscliScopes = async (): Promise<string> => {
    const { proof, invoke } = w.relayFor();
    const response = await invoke(`https://relay.example.com${GWSCLI_TOKEN_PATH}`, { method: "POST", headers: { authorization: `Bearer ${proof}` } });
    const { access_token } = (await response.json()) as { access_token: string };
    return google.scopes.get(access_token)!;
  };
  return { ...w, google, connection: CNN as string, canRead, gwscliScopes };
}
