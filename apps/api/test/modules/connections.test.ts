import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import type { InvokeWithResponseStreamCommand } from "@aws-sdk/client-lambda";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { connectorConnectionKey, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorLimitCodec, connectorProofCodec } from "@nd-factory/contracts/rows/connectors";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import { API_FN_CONNECTOR_GRANTS, CONNECTOR_FN_GRANTS, MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createDisconnector } from "../../src/entries/connector-disconnect.ts";
import { createConnectorCipher } from "../../src/modules/connectors/cipher.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { fakeKms, fakeNotion, MCP_URL, nextTurn, textsOf } from "./connector-harness.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OTHER_TEAM, OWNER, PRJ, refusal, type Result, SES, T0, TEAM, uuid, world } from "./world.ts";

// コネクタの接続の操作（docs/nd-factory/connector-connections.md の「接続の操作」、plugins.md の「委任の範囲」、work-teams.md の「取り違えない守り」）。
// 振り分け・ハンドラー・中継の起点は本物で、偽にするのは表の中身・KMS・相手（Notion）・Lambda の呼び出しだけである

vi.hoisted(() => {
  Object.assign(globalThis, { awslambda: { streamifyResponse: (handler: unknown) => handler } });
});
const { createConnectorHandler, disconnectConnection } = await import("../../src/entries/connector-fn.ts");

const AT = "2026-12-01T00:00:00.000Z";
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const [ME, HIM, AI, AGENT] = [human(OWNER), human(MEMBER), mission(OWNER), delegation(OWNER)];
const SES_B = `ses_${uuid(0x52)}` as const;
const [PRJ_B, OPEN_PRJ] = [id("prj", 0x21), id("prj", 0x22)];
const FLAGS = ["connectors", "connectors.notion", "account_groups"];
const [NOT_FOUND, OFF, SCOPE, TAKEN, FLOW_INVALID] = [refusal(404, "not_found"), refusal(404, "feature_disabled"), refusal(403, "scope_insufficient"), refusal(409, "connection_taken"), refusal(409, "connection_flow_invalid")];
const CONNECTED = expect.objectContaining({ ok: true });

function setup({ on = FLAGS }: { on?: readonly string[] } = {}) {
  const cipher = createConnectorCipher("acme-key", fakeKms());
  const { upstream, fetch } = fakeNotion({ access_token: "unused", refresh_token: "unused" });
  const lines: string[] = [];
  const logFor = (requestId: string) => createLogger({ request_id: requestId, fn: "test", endpoint: "mcp" }, (line) => lines.push(line));
  // 中継の関数の側。スタックが許す表と操作の外は拒む
  const hidden = new Set<string>(); // 公開に変えたリポジトリ
  const privateRepositories = () => async (row: { readonly github_repo: string }) => !row.github_repo.startsWith("acme-open/") && !hidden.has(row.github_repo);
  const relayDeps = () => ({ privateRepositories, db: grantedDb(w.db, CONNECTOR_FN_GRANTS), flags: featureFlagsOf(w.db, w.clock, w.log), cipher, webOrigin: "https://app.example.com", clock: w.clock, logFor, fetch, wait: nextTurn });
  const lambda = {
    send: async ({ input }: InvokeWithResponseStreamCommand) => {
      const answer = await disconnectConnection(relayDeps(), JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array)), "req-2");
      return { EventStream: (async function* () { yield { PayloadChunk: { Payload: new TextEncoder().encode(JSON.stringify(answer)) } }; yield { InvokeComplete: {} }; })() };
    },
  };
  const w = world({
    logSink: (line) => lines.push(line),
    // アカウントグループの操作は、シークレットのモジュールが持つ
    encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }),
    connectors: { fetch, seal: cipher.seal, disconnect: createDisconnector("acme-test-connector-fn", lambda as never), privateRepositories },
  });
  for (const name of on) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT }));
  const project = (project_id: typeof PRJ, repo: string, n: number) => {
    w.project(project_id, TEAM);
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
  const addGroup = async (name: string) => (await w.call(ME, "account_groups.create", { name })).item["account_group"] as `acg_${string}`;
  const dropGroup = (account_group: string) => w.read(ME, "account_groups.delete", { account_group });

  // セッションの Claude Code が、中継を通して呼ぶ
  async function session(over: Partial<SessionContainerRow> = {}): Promise<Client> {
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
    const client = new Client({ name: "session", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://relay.example.com/mcp"), { requestInit: { headers: { authorization: `Bearer ${proof}` } }, fetch: invoke }));
    return client;
  }
  const use = async (client: Client, tool = "notion-search") => textsOf(await client.callTool({ name: "connectors_call", arguments: { connector: "notion", tool, arguments: {} } }));
  // 相手の MCP サーバーへ届いた要求の token
  const sent = () => upstream.requests.filter(({ url }) => url === MCP_URL).map(({ authorization }) => authorization);
  return { ...w, upstream, lines, cipher, start, approve, finish, connect, connected, rows, held, row, list, update, remove, addGroup, dropGroup, session, use, sent, beforeWriting, addProject: project, publish: (repo: string) => hidden.add(repo) };
}

describe("つなぐ", () => {
  it("つないだ Notion の検索とページの読み取りを、どのセッションからも使える", async () => {
    const w = setup();
    w.upstream.tools = [...w.upstream.tools, { name: "notion-fetch", description: "Fetch a page", inputSchema: { type: "object" } }];
    await w.connected();
    for (const client of [await w.session(), await w.session({ session_id: SES_B, project_id: PRJ_B })]) {
      expect(await w.use(client)).toContain("page body");
      expect(await w.use(client, "notion-fetch")).toContain("page body");
    }
    expect(w.upstream.calls.map(({ name }) => name)).toEqual(["notion-search", "notion-fetch", "notion-search", "notion-fetch"]);
  });

  it("許可のページの URL は、登録したクライアント・戻り先・PKCE を持ち、終えるまで接続の行は増えない", async () => {
    const w = setup();
    const started = await w.start();
    const url = new URL(started.item["authorize_url"] as string);
    const back = "https://app.example.com/connectors/return";
    expect(url.origin + url.pathname).toBe("https://mcp.notion.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: "client-1", redirect_uri: back, scope: "default", state: started.item["state"], code_challenge_method: "S256", resource: MCP_URL });
    expect(w.upstream.registered).toMatchObject([{ redirect_uris: [back], token_endpoint_auth_method: "none" }]);
    expect(w.held()).toEqual([]);
    expect(w.rows("FLOW#")).toHaveLength(1);
  });

  it("相手の token・認可コード・PKCE の値は、応答・ログ・操作の記録・平文の行に出ない", async () => {
    const w = setup();
    const result = await w.connect();
    const out = JSON.stringify([result, w.lines, w.table.rows("audit"), w.table.rows("connectors"), w.table.rows("idempotency")]);
    for (const secret of [...Object.values(w.upstream.issued[0]!), "code-1", w.upstream.exchanged[0]!["code_verifier"]!]) expect(out).not.toContain(secret);
  });

  it("本人がつなぐと、公開のリポジトリを含むプロジェクトだけを外し、外したプロジェクトのセッションからは使えない", async () => {
    const w = setup();
    await w.connected();
    expect(await w.list()).toMatchObject([{ access: "read", enabled: true, project_ids: [PRJ, PRJ_B], future_projects: true, owner_only: false, account_group: "default" }]);
    expect(await w.use(await w.session({ project_id: OPEN_PRJ }))).toContain("turned off");
    expect(w.sent()).toEqual([]);
  });

  // 作り物の世界で、つないだ後に起きること。どれも、公開のリポジトリを含むプロジェクトを 1 つ見えるようにする
  const LATER = id("prj", 0x23);
  it.each<[string, { project_id: typeof PRJ; team_id: typeof TEAM }, (w: ReturnType<typeof setup>) => unknown]>([
    ["作った", { project_id: LATER, team_id: TEAM }, (w) => w.addProject(LATER, "acme-open/later", 0x23)],
    [
      "チームに入って見えるようになった",
      { project_id: LATER, team_id: OTHER_TEAM },
      (w) => {
        w.addProject(LATER, "acme-open/later", 0x23);
        w.project(LATER, OTHER_TEAM);
        w.seat(OTHER_TEAM, OWNER, "member");
      },
    ],
    ["公開に変わった", { project_id: PRJ_B, team_id: TEAM }, (w) => w.publish("acme/other")],
  ])("つないだ後に%s、公開のリポジトリを含むプロジェクトでは、本人が選ぶまで使えない", async (_name, { project_id, team_id }, happen) => {
    const w = setup();
    const connection = await w.connected();
    await happen(w);
    const used = async () => (await w.list())[0]!["project_ids"];
    const client = await w.session({ project_id, team_id });
    expect(await w.use(client)).toContain("turned off");
    expect(w.sent()).toEqual([]);
    expect(await used()).not.toContain(project_id);

    expect(await w.update(connection, { add_project_ids: [project_id] })).toEqual(CONNECTED);
    expect(await w.use(client)).toContain("page body");
    expect(await used()).toContain(project_id);

    // 外せば、もう一度選ぶまで使えない
    expect(await w.update(connection, { remove_project_ids: [project_id] })).toEqual(CONNECTED);
    expect(await w.use(client)).toContain("turned off");
  });

  it("つないだ後に作った、公開のリポジトリを含まないプロジェクトでは、選ばなくても使える", async () => {
    const w = setup();
    await w.connected();
    w.addProject(LATER, "acme/later", 0x23);
    expect(await w.use(await w.session({ project_id: LATER }))).toContain("page body");
    expect((await w.list())[0]!["project_ids"]).toContain(LATER);
  });

  it("選んだプロジェクトは、つなぎ直しても、ほかの項目を変えても、選んだままである", async () => {
    const w = setup();
    const connection = await w.connected();
    await w.update(connection, { add_project_ids: [OPEN_PRJ] });
    await w.update(connection, { enabled: true });
    await w.connected({ connection_id: connection });
    expect(await w.use(await w.session({ project_id: OPEN_PRJ }))).toContain("page body");
  });

  it("相手が登録に答えなければ 503、途中の行も残らない", async () => {
    const w = setup();
    w.upstream.onConnect = () => new Response(null, { status: 500 });
    expect(await w.start()).toEqual(refusal(503, "connector_unreachable"));
    expect(w.rows("")).toEqual([]);
  });

  it("同じ種類を 2 つはつなげない。同じときに始めた 2 つを終えても 1 つだけが残り、保存しない token は相手で取り消す", async () => {
    const w = setup();
    const [first, second] = [w.approve(await w.start()), w.approve(await w.start())];
    // 2 つ目が、コードを交換している間に 1 つ目が終わる
    w.upstream.onConnect = async () => {
      w.upstream.onConnect = () => null;
      expect(await w.finish(first)).toEqual(CONNECTED);
      return null;
    };
    expect(await w.finish(second)).toEqual(TAKEN);
    expect(w.held()).toHaveLength(2);
    expect(w.upstream.revoked.toSorted()).toEqual(Object.values(w.upstream.issued[1]!).toSorted());
    expect(await w.start()).toEqual(TAKEN);
  });

  it("2 つを終える書き込みが並んでも、1 つだけが残る", async () => {
    const w = setup();
    const [first, second] = [w.approve(await w.start()), w.approve(await w.start())];
    let winner: Result | undefined;
    w.beforeWriting("connectors", "CONNECTION#", async () => (winner = await w.finish(first)));
    expect(await w.finish(second)).toEqual(TAKEN);
    expect(winner).toEqual(CONNECTED);
    expect(w.rows("CONNECTION#")).toHaveLength(1);
  });
});

describe("許可のページからの戻り", () => {
  it.each([
    ["始めた本人と違う人が送る", (w, back) => w.finish(back, HIM), FLOW_INVALID],
    ["期限が切れてから送る", (w, back) => ((w.now.ms = T0 + 10 * 60_000), w.finish(back)), FLOW_INVALID],
    ["始めていない state を送る", (w, back) => w.finish({ ...back, state: uuid(0xee) }), FLOW_INVALID],
    ["ほかの発行元が付いている", (w, back) => w.finish({ ...back, iss: "https://evil.example.com" }), refusal(409, "connection_code_rejected")],
    ["相手の出していないコードを送る", (w, back) => w.finish({ ...back, code: "forged" }), refusal(409, "connection_code_rejected")],
  ] satisfies [string, (w: ReturnType<typeof setup>, back: { state: string; code: string }) => Promise<Result>, object][])("%s と、断って行を変えない", async (_name, send, expected) => {
    const w = setup();
    const back = w.approve(await w.start());
    expect(await send(w, back)).toEqual(expected);
    expect(w.held()).toEqual([]);
  });

  it("委任から送ると 403 で断り、本人はその後で終えられる", async () => {
    const w = setup();
    const back = w.approve(await w.start({}, AGENT));
    expect(await w.finish(back, AGENT)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.held()).toEqual([]);
    expect(await w.finish({ ...back, iss: "https://mcp.notion.com" })).toEqual(CONNECTED);
  });

  it("2 回目に別の要求として送ると断り、行を変えない。並んで送っても、相手へコードを送るのは 1 回だけ", async () => {
    const w = setup();
    const back = w.approve(await w.start());
    const both = await Promise.all([w.finish(back), w.finish(back)]);
    expect(both.map(({ ok }) => ok).toSorted()).toEqual([false, true]);
    const before = w.held();
    expect(await w.finish(back)).toEqual(FLOW_INVALID);
    expect(w.held()).toEqual(before);
    expect(w.upstream.exchanged).toHaveLength(1);
  });

  it("相手が答えなければ 503 で、同じ戻りからやり直せる", async () => {
    const w = setup();
    const back = w.approve(await w.start());
    w.upstream.onConnect = () => new Response(null, { status: 503 });
    expect(await w.finish(back)).toEqual(refusal(503, "connector_unreachable"));
    expect(w.held()).toEqual([]);
    w.upstream.onConnect = () => null;
    expect(await w.finish(back)).toEqual(CONNECTED);
  });
});

describe("アカウントグループ", () => {
  it("2 つ以上の人が省いてつなぐと 400、同じ種類があるグループへ移すと 409 で、行は変わらない", async () => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    expect(await w.start()).toEqual(refusal(400, "account_group_required"));
    expect(w.rows("")).toEqual([]);
    await w.connected({ account_group: "default" });
    const inB = await w.connected({ account_group: b });
    const before = w.held();
    expect(await w.update(inB, { account_group: "default" })).toEqual(TAKEN);
    expect(await w.start({ account_group: b })).toEqual(TAKEN);
    expect(await w.start({ account_group: `acg_${uuid(0xdead)}` })).toEqual(NOT_FOUND);
    expect(w.held()).toEqual(before);
  });

  it("2 つのグループに 1 つずつつなげ、セッションのグループの接続の token だけが相手へ付く", async () => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    const [inA, inB] = [await w.connected({ account_group: "default" }), await w.connected({ account_group: b })];
    expect((await w.list()).map((one) => [one["connection_id"], one["account_group"]])).toEqual([[inA, "default"], [inB, b]]);
    expect((await w.list(ME, { account_group: b })).map((one) => one["connection_id"])).toEqual([inB]);
    expect(await w.use(await w.session())).toContain("page body");
    expect(new Set(w.sent())).toEqual(new Set(["Bearer issued-access-1"]));
    w.upstream.requests.length = 0;
    expect(await w.use(await w.session({ session_id: SES_B, account_group: b }))).toContain("page body");
    expect(new Set(w.sent())).toEqual(new Set(["Bearer issued-access-2"]));
  });

  it("B だけにつないだ人が A のセッションから呼ぶと、相手へ届かず、つないでいないとだけ答え、つなぐ場所は「プラグイン」のページを指す", async () => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    await w.connected({ account_group: b });
    const text = await w.use(await w.session());
    expect(text).toBe("Notion is not connected. Ask the user to connect it at https://app.example.com/me?item=plugins");
    expect(w.sent()).toEqual([]);
  });

  it("移すと、次の呼び出しから移した先のセッションだけで使える", async () => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    const connection = await w.connected({ account_group: "default" });
    const [inA, inB] = [await w.session(), await w.session({ session_id: SES_B, account_group: b })];
    expect(await w.update(connection, { account_group: b })).toMatchObject({ ok: true, item: { account_group: b, version: 2 } });
    expect(await w.use(inA)).toContain("is not connected");
    expect(await w.use(inB)).toContain("page body");
  });

  // 消す側と入れる側のどちらが先に確定しても、片方だけが通る
  it.each(["つなぐ", "移す"])("%s のと並んで、先のグループを消すと、どちらか一方だけが通り、消えたグループに接続が残らない", async (how) => {
    for (const first of ["enter", "drop"]) {
      const w = setup();
      const b = await w.addGroup("取引先 B");
      const moving = how === "移す" ? await w.connected({ account_group: "default" }) : null;
      const back = moving === null ? w.approve(await w.start({ account_group: b })) : null;
      const enter = () => (moving === null ? w.finish(back!) : w.update(moving, { account_group: b }));
      const drop = () => w.dropGroup(b);
      let winner: Result | undefined;
      let loser: Result;
      if (first === "drop") {
        w.beforeWriting("connectors", "CONNECTION#", async () => (winner = await drop()));
        loser = await enter();
        expect(w.rows("CONNECTION#").filter((row) => row["account_group"] === b)).toEqual([]);
        expect(loser).toEqual(moving === null ? FLOW_INVALID : NOT_FOUND);
      } else {
        w.beforeWriting("users", "ACCOUNT_GROUPS", async () => (winner = await enter()));
        loser = await drop();
        expect(loser).toEqual(refusal(409, "account_group_in_use"));
        expect(w.rows("CONNECTION#").filter((row) => row["account_group"] === b)).toHaveLength(1);
      }
      expect(winner).toEqual(CONNECTED);
    }
  });

  it("ミッションのセッションの AI は、別のグループへも「どのグループでも使う」へも移せず、指したグループが在っても無くても同じ答えになる", async () => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    const [inA, inB] = [await w.connected({ account_group: "default" }), await w.connected({ account_group: b })];
    w.session();
    const before = w.held();
    for (const account_group of [b, `acg_${uuid(0xdead)}`, "any"]) expect(await w.update(inA, { account_group }, AI)).toEqual(NOT_FOUND);
    // 別のグループの接続は、無いものと同じに扱う
    expect((await w.list(AI)).map((one) => one["connection_id"])).toEqual([inA]);
    expect(await w.update(inB, { enabled: false }, AI)).toEqual(NOT_FOUND);
    expect(await w.remove(inB, AI)).toEqual(NOT_FOUND);
    expect(w.held()).toEqual(before);
    expect(w.upstream.revoked).toEqual([]);
  });
});

describe("つなぎ直す", () => {
  it.each(["connected", "reauth_required"] as const)("%s の接続は、行を増やさず、ID とグループのまま、次の呼び出しから新しい token を使う", async (state) => {
    const w = setup();
    const b = await w.addGroup("取引先 B");
    const connection = await w.connected({ account_group: b });
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({ account_group: b }), { ...w.row(connection)!, state }));
    const client = await w.session({ account_group: b });
    if (state === "reauth_required") expect(await w.use(client)).toContain("needs to be reconnected. Ask the user to reconnect it at https://app.example.com/me?item=plugins");
    expect(await w.connect({ connection_id: connection })).toMatchObject({ ok: true, item: { connection_id: connection, account_group: b, state: "connected" } });
    expect(w.held()).toHaveLength(2);
    w.upstream.requests.length = 0;
    expect(await w.use(client)).toContain("page body");
    expect(new Set(w.sent())).toEqual(new Set(["Bearer issued-access-2"]));
  });

  it("グループを一緒に指すと断り、始めた後に切断していれば、戻りを断って接続を作らない", async () => {
    const w = setup();
    const connection = await w.connected();
    expect(await w.start({ connection_id: connection, account_group: "default" })).toMatchObject({ status: 400 });
    const back = w.approve(await w.start({ connection_id: connection }));
    expect(await w.remove(connection)).toEqual(CONNECTED);
    expect(await w.finish(back)).toEqual(FLOW_INVALID);
    expect(w.held()).toEqual([]);
  });
});

describe("切断する", () => {
  it("相手へ両方の token の取り消しを求めてから行を消し、次の呼び出しから使えない", async () => {
    const w = setup();
    const connection = await w.connected();
    const client = await w.session();
    expect(await w.use(client)).toContain("page body");
    let heldAtRevocation = 0;
    w.upstream.onConnect = () => ((heldAtRevocation = w.held().length), null);
    expect(await w.remove(connection)).toEqual({ ok: true, item: { connection_id: connection, connector: "notion", revoked: true } });
    expect(heldAtRevocation).toBe(2);
    expect(w.upstream.revoked.toSorted()).toEqual(Object.values(w.upstream.issued[0]!).toSorted());
    expect(w.held()).toEqual([]);
    expect(await w.use(client)).toContain("is not connected");
    expect(await w.remove(connection)).toEqual(NOT_FOUND);
  });

  it("取り消しが相手へ届かなくても行は消え、届かなかったことを返す", async () => {
    const w = setup();
    const connection = await w.connected();
    w.upstream.onConnect = () => new Response(null, { status: 400 });
    expect(await w.remove(connection)).toMatchObject({ ok: true, item: { revoked: false } });
    expect(w.held()).toEqual([]);
  });

  it("確かめた後に本人が範囲を広げたら、委任からの切断は取り消しも削除もしない", async () => {
    const w = setup();
    const connection = await w.connected({}, AGENT);
    // 冪等キーの借りを照らす書き込み（中継の関数へ頼む直前）に割り込む
    w.beforeWriting("idempotency", '"op":"check"', () => w.update(connection, { future_projects: true }));
    expect(await w.remove(connection, AGENT)).toEqual(SCOPE);
    expect(w.held()).toHaveLength(2);
    expect(w.upstream.revoked).toEqual([]);
  });
});

describe("委任", () => {
  it("委任からつなぐと、使うのは、委任の範囲で本人に見え、公開のリポジトリを含まないプロジェクトだけになる", async () => {
    const w = setup();
    const wide = { ...AGENT, scope: { projectIds: [PRJ, OPEN_PRJ, id("prj", 0x99)], operations: "manage" } } as Principal;
    const connection = await w.connected({}, wide);
    expect(w.row(connection)!.scope).toEqual({ kind: "selected", project_ids: [PRJ] });
    expect(await w.use(await w.session())).toContain("page body");
    expect(await w.use(await w.session({ session_id: SES_B, project_id: PRJ_B }))).toContain("turned off");
    // 分けていることと、使う範囲の形は返さない
    expect(await w.list(wide)).toMatchObject([{ account_group: null, project_ids: [PRJ], future_projects: null, owner_only: false }]);
    expect(await w.update(connection, { enabled: false }, wide)).toMatchObject({ ok: true, item: { enabled: false, account_group: null } });
  });

  it.each([
    ["プロジェクトが無い", []],
    ["公開のリポジトリを含むプロジェクトだけの", [OPEN_PRJ]],
  ])("%s委任からは、つなげない", async (_name, projectIds) => {
    const w = setup();
    expect(await w.start({}, { ...AGENT, scope: { projectIds, operations: "manage" } } as Principal)).toMatchObject({ status: 403, reason: "scope_insufficient" });
    expect(w.rows("")).toEqual([]);
  });

  it("範囲の外でも使う接続の切り替え・つなぎ直し・切断は、一覧に出れば 403、出なければ 404 で、行も相手も変わらない", async () => {
    const w = setup();
    const connection = await w.connected();
    const attempts = () => [w.update(connection, { enabled: false }, AGENT), w.start({ connection_id: connection }, AGENT), w.remove(connection, AGENT)];
    expect(await w.list(AGENT)).toMatchObject([{ connection_id: connection, owner_only: true, project_ids: [PRJ] }]);
    let before = w.held();
    for (const attempt of attempts()) expect(await attempt).toEqual(SCOPE);
    expect(await w.update(connection, { future_projects: true }, AGENT)).toEqual(SCOPE);
    expect(w.held()).toEqual(before);

    expect(await w.update(connection, { remove_project_ids: [PRJ] })).toEqual(CONNECTED);
    before = w.held();
    expect(await w.list(AGENT)).toEqual([]);
    for (const attempt of attempts()) expect(await attempt).toEqual(NOT_FOUND);
    expect(w.held()).toEqual(before);
    expect(w.rows("FLOW#")).toEqual([]);
    expect(w.upstream.revoked).toEqual([]);
  });

  it("委任がつないだものも、「すべて」の形にはできない", async () => {
    const w = setup();
    const connection = await w.connected({}, AGENT);
    expect(await w.update(connection, { future_projects: true }, AGENT)).toEqual(refusal(403, "scope_insufficient"));
    expect(await w.list()).toMatchObject([{ future_projects: false }]);
  });

  it("範囲の中のプロジェクトだけを入れるか外せ、アカウントグループは指せない", async () => {
    const w = setup();
    const connection = await w.connected();
    expect(await w.update(connection, { remove_project_ids: [PRJ_B] }, AGENT)).toEqual(NOT_FOUND);
    expect(await w.update(connection, { account_group: "any" }, AGENT)).toEqual(NOT_FOUND);
    expect(await w.update(connection, { remove_project_ids: [PRJ] }, AGENT)).toEqual(CONNECTED);
    expect(await w.list()).toMatchObject([{ project_ids: [PRJ_B], future_projects: true }]);
  });
});

describe("一覧とトグル", () => {
  it("種類を止めているチームを、本人に返す", async () => {
    const w = setup();
    await w.connected();
    w.table.seed("connectors", writeRow(connectorLimitCodec, { ...base, holder_id: TEAM, connector: "notion", limit: "stopped", updated_by: OWNER, updated_at: AT }));
    expect(await w.list()).toMatchObject([{ stopped_teams: [{ team_id: TEAM, name: "acme" }] }]);
    expect(await w.list(HIM)).toEqual([]);
  });

  it.each([[["connectors", "account_groups"]], [["connectors.notion", "account_groups"]], [["account_groups"]]])("On が %j だけなら、どの操作も 404 feature_disabled で、行も相手も変わらない", async (on) => {
    const w = setup({ on });
    const connection_id = `cnn_${uuid(0x61)}` as const;
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({}), { ...base, connection_id, holder_id: OWNER, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "read", state: "connected", connected_at: AT, updated_at: AT }));
    const before = w.held();
    const results = [await w.read(ME, "connections.list", {}), await w.start(), await w.start({ connection_id }), await w.finish({ state: uuid(1), code: "code-1" }), await w.update(connection_id, { enabled: false }), await w.remove(connection_id)];
    expect(results).toEqual(results.map(() => OFF));
    expect(w.held()).toEqual(before);
    expect(w.upstream.requests).toEqual([]);
  });
});

describe("中継の関数への依頼", () => {
  const target = { holder_id: OWNER, connection_id: `cnn_${uuid(0x61)}`, version: 1, incarnation: INC } as const;
  const answering = (...events: object[]) => createDisconnector("acme-test-connector-fn", { send: async () => ({ EventStream: (async function* () { yield* events; })() }) } as never);
  const chunk = (text: string) => ({ PayloadChunk: { Payload: new TextEncoder().encode(text) } });

  it("分かれて届いた答えをつないで読む", async () => {
    expect(await answering(chunk('"revo'), chunk('ked"'), { InvokeComplete: {} })(target)).toBe("revoked");
  });

  it("関数が失敗したか、答えを読めなければ、消えたことにせずに投げる", async () => {
    await expect(answering(chunk('"revoked"'), { InvokeComplete: { ErrorCode: "Unhandled" } })(target)).rejects.toThrow();
    await expect(answering(chunk('"unknown"'))(target)).rejects.toThrow();
    await expect(createDisconnector(undefined, {} as never)(target)).rejects.toThrow();
  });
});
