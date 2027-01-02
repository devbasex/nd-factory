import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import type { InvokeWithResponseStreamCommand } from "@aws-sdk/client-lambda";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { connectorConnectionKey, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorProofCodec } from "@nd-factory/contracts/rows/connectors";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import type { Principal } from "@nd-factory/core/auth";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { expect } from "vitest";
import { API_FN_CONNECTOR_GRANTS, CONNECTOR_FN_GRANTS, MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createArgumentsOpener, createCodeExchanger, createDisconnector, createTokenRevoker, createToolsReader } from "../../src/entries/connector-disconnect.ts";
import { createConnectorCipher } from "../../src/modules/connectors/cipher.ts";
import type { ConnectorBrowser } from "../../src/modules/connectors/ports.ts";
import type { ConnectionApi } from "../../src/modules/local/wake.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { fakeKms, fakeNotion, flagRows, MCP_URL, nextTurn, textsOf } from "./connector-harness.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OWNER, type PRJ, refusal, type Result, SES, TEAM, uuid, world } from "./world.ts";

// コネクタの接続の操作と書き込みの確認のテストが共有する世界。振り分け・ハンドラー・中継の起点は本物で、偽にするのは表の中身・KMS・相手（Notion）・
// Lambda の呼び出しだけである

// Lambda の実行環境だけが持つ口。起点を読み込む前に置く
Object.assign(globalThis, { awslambda: { streamifyResponse: (handler: unknown) => handler } });
const { createConnectorHandler, disconnectConnection, exchangeTeamCode, openConfirmationArguments, readConnectionTools, revokeTeamTokens } = await import("../../src/entries/connector-fn.ts");

export const AT = "2026-12-01T00:00:00.000Z";
export const base = { schema_version: 1, version: 1, incarnation: INC } as const;
export const [ME, HIM, AI, AGENT] = [human(OWNER), human(MEMBER), mission(OWNER), delegation(OWNER)];
export const SES_B = `ses_${uuid(0x52)}` as const;
export const [PRJ_B, OPEN_PRJ] = [id("prj", 0x21), id("prj", 0x22)];
/** joinTeamB で席を持つ 2 つ目のチームと、そのプロジェクト */
export const [TEAM_B, TEAM_B_PRJ] = [id("team", 0x2b), id("prj", 0x2b)];
/** ミッションのセッションの列。コネクタに使うチームは connector_team_id で足す */
export const MISSION = { consultation: { theme_id: `thm_${uuid(1)}`, mission: true } as never } as const;
const FLAGS = ["connectors", "connectors.notion", "account_groups"];
export const [NOT_FOUND, OFF, SCOPE, TAKEN, FLOW_INVALID] = [refusal(404, "not_found"), refusal(404, "feature_disabled"), refusal(403, "scope_insufficient"), refusal(409, "connection_taken"), refusal(409, "connection_flow_invalid")];
export const CONNECTED = expect.objectContaining({ ok: true });

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** 操作・中継・偽の相手を 1 つにつないだ世界。peer は、Notion の代わりにつなぐ偽の相手。custom は、偽の Notion を使って、自分で足したコネクタの相手を作る */
export function setup({ on = FLAGS, peer, custom, browser, connections, wait = nextTurn }: { on?: readonly string[]; peer?: Fetch; custom?: (notion: Fetch) => Fetch; browser?: ConnectorBrowser; connections?: ConnectionApi; wait?: (ms: number) => Promise<unknown> } = {}) {
  const cipher = createConnectorCipher("acme-key", fakeKms());
  const { upstream, fetch: notion } = fakeNotion({ access_token: "unused", refresh_token: "unused" });
  const fetch = peer ?? notion;
  const customFetch = custom === undefined ? {} : { customFetch: custom(notion) };
  const lines: string[] = [];
  const logFor = (requestId: string) => createLogger({ request_id: requestId, fn: "test", endpoint: "mcp" }, (line) => lines.push(line));
  // 中継の関数の側。スタックが許す表と操作の外は拒む
  const hidden = new Set<string>(); // 公開に変えたリポジトリ
  const privateRepositories = () => async (row: { readonly github_repo: string }) => !row.github_repo.startsWith("acme-open/") && !hidden.has(row.github_repo);
  const relayDeps = () => ({ privateRepositories, db: grantedDb(w.db, CONNECTOR_FN_GRANTS), flags: featureFlagsOf(w.db, w.clock, w.log), cipher, webOrigin: "https://app.example.com", clock: w.clock, logFor, fetch, ...customFetch, wait, browser });
  const lambda = {
    send: async ({ input }: InvokeWithResponseStreamCommand) => {
      const event = JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array));
      const answer = "read_tools" in event ? await readConnectionTools(relayDeps(), event, "req-2") : "open_arguments" in event ? await openConfirmationArguments(relayDeps(), event) : "exchange_code" in event ? await exchangeTeamCode(relayDeps(), event, "req-2") : "revoke_tokens" in event ? await revokeTeamTokens(relayDeps(), event, "req-2") : await disconnectConnection(relayDeps(), event, "req-2");
      return { EventStream: (async function* () { yield { PayloadChunk: { Payload: new TextEncoder().encode(JSON.stringify(answer)) } }; yield { InvokeComplete: {} }; })() };
    },
  };
  const w = world({
    logSink: (line) => lines.push(line),
    // アカウントグループの操作は、シークレットのモジュールが持つ
    encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }),
    sealAppSecret: cipher.sealAppSecret,
    ...(connections === undefined ? {} : { connections }),
    connectors: { fetch, ...customFetch, seal: cipher.seal, sealCookies: cipher.sealCookies, exchangeTeamCode: createCodeExchanger("acme-test-connector-fn", lambda as never), revokeTeamTokens: createTokenRevoker("acme-test-connector-fn", lambda as never), disconnect: createDisconnector("acme-test-connector-fn", lambda as never), readTools: createToolsReader("acme-test-connector-fn", lambda as never), openArguments: createArgumentsOpener("acme-test-connector-fn", lambda as never), privateRepositories },
  });
  for (const flag of flagRows(on)) w.table.seed("saas", flag);
  const project = (project_id: typeof PRJ, repo: string, n: number, team = TEAM) => {
    w.project(project_id, team);
    w.table.seed("projects", writeRow(repositoryCodec, { ...base, repo_id: id("repo", n), project_id, github_repo: repo, installation_id: 1001, primary: true, added_at: AT }));
  };
  project(PRJ_B, "acme/other", 0x21);
  project(OPEN_PRJ, "acme-open/tools", 0x22);

  // api-fn の側。表 connectors は、スタックが許す操作の外を拒む。hook は、当たる書き込みの直前に 1 回だけ割り込む
  const hook: { when?: (items: readonly TransactItem[]) => boolean; run?: () => Promise<unknown> } = {};
  const everything = Object.fromEntries(["users", "teams", "projects", "saas", "audit", "idempotency", "secrets", "local"].map((name) => [name, [...MACHINE_API_GRANTS.local!]]));
  const granted = grantedDb(w.db, { ...everything, connectors: API_FN_CONNECTOR_GRANTS });
  const db: Db = {
    ...granted,
    transactWrite: async (items) => {
      const { when, run } = hook;
      if (when?.(items as never) === true) {
        delete hook.when;
        await run!();
      }
      return granted.transactWrite(items);
    },
  };
  Object.assign(w.deps, { db });
  const beforeWriting = (table: string, sk: string, run: () => Promise<unknown>) => Object.assign(hook, { when: (items: readonly { table: string }[]) => items.some((item) => item.table === table && JSON.stringify(item).includes(sk)), run });

  const start = (item: object = {}, by: Principal = ME) => w.call(by, "connections.create", { connector: "notion", ...item });
  // 許可のページで「許可」を押す。戻りに付く値を返す
  let codes = 0;
  const approve = (started: Result) => {
    const query = new URL(started.item["authorize_url"] as string).searchParams;
    const code = `code-${(codes += 1)}`;
    upstream.codes.set(code, { clientId: query.get("client_id")!, challenge: query.get("code_challenge")! });
    return { state: query.get("state")!, code };
  };
  const finish = (back: object, by: Principal = ME) => w.call(by, "connections.complete", back);
  const connect = async (item: object = {}, by: Principal = ME) => {
    const started = await start(item, by);
    return started.ok ? finish(approve(started)) : started;
  };
  const connected = async (item: object = {}, by: Principal = ME) => {
    const result = await connect(item, by);
    expect(result).toEqual(CONNECTED);
    return result.item["connection_id"] as string;
  };
  const rows = (prefix: string) => w.table.rows("connectors").filter((row) => String(row["sk"]).startsWith(prefix));
  // 接続と、預けた token の行
  const held = () => structuredClone([...rows("CONNECTION#"), ...rows("VALUE#")]);
  const row = (connection_id: string) => w.table.row("connectors", connectorConnectionKey({ holder_id: OWNER, connection_id: connection_id as ConnectorConnectionRow["connection_id"] })) as unknown as ConnectorConnectionRow | undefined;
  const list = async (by: Principal = ME, item: object = {}) => (await w.read(by, "connections.list", item)).items;
  const update = (connection_id: string, over: object, by: Principal = ME) => w.read(by, "connections.update", { connection_id, version: row(connection_id)!.version, ...over });
  const remove = (connection_id: string, by: Principal = ME) => w.call(by, "connections.delete", { connection_id });
  /** 本人が 2 つ目のチームにも席を持つ */
  const joinTeamB = () => {
    w.table.seed("teams", writeRow(teamCodec, { ...base, team_id: TEAM_B, name: "acme-b", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
    w.seat(TEAM_B, OWNER, "owner");
    project(TEAM_B_PRJ, "acme/b", 0x2b, TEAM_B);
  };
  /** 接続を、チームで分ける前につないだ形に戻す。預けた token は残る */
  const makeOld = (connection_id: string, over: Partial<ConnectorConnectionRow> = {}) => {
    const { team_id: _none, ...before } = w.table.row("connectors", connectorConnectionKey({ holder_id: OWNER, connection_id: connection_id as ConnectorConnectionRow["connection_id"] })) as unknown as ConnectorConnectionRow;
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(over), { ...before, ...over }));
  };
  const addGroup = async (name: string) => (await w.call(ME, "account_groups.create", { name })).item["account_group"] as `acg_${string}`;
  const dropGroup = (account_group: string) => w.read(ME, "account_groups.delete", { account_group });

  /** 動いているセッションと証明を置き、中継の起点を呼ぶ fetch を返す */
  function relayFor(over: Partial<SessionContainerRow> = {}) {
    const session_id = over.session_id ?? SES;
    w.session(over);
    const proof = `proof-${session_id}`;
    const expires = w.now.ms + 3_600_000;
    w.table.seed("connectors", writeRow(connectorProofCodec, { schema_version: 1, incarnation: INC, proof_sha256: createHash("sha256").update(proof).digest("hex"), user_id: OWNER, session_id, machine_id: MCH, session_started_at: w.table.rows("local").find((one) => one["sk"] === `CONTAINER#${session_id}`)!["created_at"] as string, expires_at: new Date(expires).toISOString(), expire_at: expireAtSeconds(expires) }));
    const handler = createConnectorHandler(relayDeps);
    const invoke = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
      const { pathname, search } = new URL(url);
      const event = { rawPath: pathname, rawQueryString: search.slice(1), headers: Object.fromEntries(new Headers(init.headers)), ...(init.body == null ? {} : { body: String(init.body) }), isBase64Encoded: false, requestContext: { requestId: "req-3", domainName: "relay.example.com", http: { method: init.method ?? "GET" } } };
      let head: { statusCode: number; headers: Record<string, string> } | undefined;
      const chunks: Buffer[] = [];
      await handler(event as unknown as LambdaFunctionURLEvent, (given) => ((head = given), new Writable({ write: (chunk: Buffer, _encoding, done) => (chunks.push(Buffer.from(chunk)), done()) })), () => 300_000);
      return new Response(chunks.every((chunk) => chunk.length === 0) ? null : Buffer.concat(chunks), { status: head!.statusCode, headers: head!.headers });
    };
    return { proof, invoke };
  }
  /** 定期のスケジュールが、中継の関数を起こす */
  const purge = () => createConnectorHandler(relayDeps)({ scheduled: "purge" }, () => new Writable({ write: (_chunk, _encoding, done) => done() }), () => 300_000);
  // セッションの Claude Code が、中継を通して呼ぶ
  async function session(over: Partial<SessionContainerRow> = {}): Promise<Client> {
    const { proof, invoke } = relayFor(over);
    const client = new Client({ name: "session", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://relay.example.com/mcp"), { requestInit: { headers: { authorization: `Bearer ${proof}` } }, fetch: invoke }));
    return client;
  }
  const use = async (client: Client, tool = "notion-search") => textsOf(await client.callTool({ name: "connectors_call", arguments: { connector: "notion", tool, arguments: {} } }));
  // 相手の MCP サーバーへ届いた要求の token
  const sent = () => upstream.requests.filter(({ url }) => url === MCP_URL).map(({ authorization }) => authorization);
  return { ...w, ...customFetch, upstream, lines, cipher, start, approve, finish, connect, connected, rows, held, row, list, update, remove, joinTeamB, makeOld, addGroup, dropGroup, relayFor, purge, session, use, sent, beforeWriting, addProject: project, publish: (repo: string) => hidden.add(repo) };
}
