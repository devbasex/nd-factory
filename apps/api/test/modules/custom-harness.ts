import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConnectionWriterOf, type ConnectorConnectionRow, connectorValueCodec, type ConnectorValueRow } from "@nd-factory/contracts/rows/connectors";
import type { Principal } from "@nd-factory/core/auth";
import { createPublicFetch } from "@nd-factory/core/public-fetch";
import { expect } from "vitest";
import { AGENT, CONNECTED, ME, setup } from "./connection-harness.ts";
import { MCP_URL, STORED, textsOf, TOKEN_URL } from "./connector-harness.ts";
import type { Result } from "./world.ts";

// 自分で足したコネクタのテストが共有する世界。偽の相手は、許可の先の情報を出す所だけをここで作り、登録・token・道具は偽の Notion に任せる

export const URL_HERE = "https://mcp.example.com/mcp";
export const RESOURCE_METADATA = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
export const ISSUER = "https://auth.example.com";
export const SERVER_METADATA = `${ISSUER}/.well-known/oauth-authorization-server`;
export const [REGISTER, TOKEN, REVOKE] = ["https://register.example.com/register", "https://token.example.com/token", "https://revoke.example.com/revoke"];
export const ON = ["connectors", "connectors.custom", "account_groups"];

type Answers = Record<string, () => Response>;

export function customWorld({ on = ON }: { on?: readonly string[] } = {}) {
  const sent: string[] = [];
  const resource = { resource: URL_HERE, authorization_servers: [ISSUER], scopes_supported: ["pages"] };
  const server = {
    issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize?tenant=acme`, token_endpoint: TOKEN, registration_endpoint: REGISTER, revocation_endpoint: REVOKE,
    response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
  };
  // 決まった答えを替える URL と、名前を解決すると私的なアドレスになるホスト
  const answers: Answers = {};
  const internal = new Set<string>();
  const guarded = createPublicFetch({ lookup: (_host, _options, callback) => callback(null, [{ address: "10.0.0.1", family: 4 }]) });
  const w = setup({
    on,
    custom: (notion) => async (input, init) => {
      const url = String(input);
      if (internal.has(new URL(url).hostname)) return guarded(url, init);
      sent.push(url);
      const answer = answers[url];
      if (answer !== undefined) return answer();
      if (url === RESOURCE_METADATA) return Response.json(resource);
      if (url === SERVER_METADATA) return Response.json(server);
      if (url === REGISTER) return notion("https://mcp.notion.com/register", init);
      if (url === TOKEN || url === REVOKE) return notion(TOKEN_URL, init);
      if (url === URL_HERE) {
        if (new Headers(init?.headers).has("authorization")) return notion(MCP_URL, init);
        return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${RESOURCE_METADATA}"` } });
      }
      return new Response(null, { status: 404 });
    },
  });
  const begin = (item: object = {}, by: Principal = ME): Promise<Result> => w.call(by, "connections.create", { url: URL_HERE, ...item });
  const add = async (item: object = {}, by: Principal = ME) => {
    const started = await begin(item, by);
    expect(started).toEqual(CONNECTED);
    const result = await w.finish(w.approve(started), by === AGENT ? ME : by);
    expect(result).toEqual(CONNECTED);
    return result.item["connection_id"] as string;
  };
  /** 後の操作が、本人に道具を認めさせた形にする */
  const accept = (connection_id: string) => {
    const row = w.row(connection_id)!;
    const next: ConnectorConnectionRow = { ...row, tools: STORED, tools_read_at: w.clock.iso(), custom: { ...row.custom!, tools: STORED.map(({ name }) => ({ name, access: "read" })) } };
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(next), next));
  };
  const expire = () => {
    const value = w.rows("VALUE#")[0] as unknown as ConnectorValueRow;
    w.table.seed("connectors", writeRow(connectorValueCodec, { ...value, token_expires_at: w.clock.iso() }));
  };
  const search = async (connection_id: string) => textsOf(await (await w.session()).callTool({ name: "connectors_call", arguments: { connector: w.row(connection_id)!.connector, tool: "notion-search", arguments: {} } }));
  return { ...w, asked: sent, resource, server, answers, internal, begin, add, accept, expire, search };
}
