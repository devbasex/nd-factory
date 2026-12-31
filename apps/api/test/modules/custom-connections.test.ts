import { customConnectorOf } from "@nd-factory/contracts/connectors";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConnectionWriterOf, type ConnectorConnectionRow, connectorValueCodec, type ConnectorValueRow } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { createPublicFetch, ResponseTooLargeError } from "@nd-factory/core/public-fetch";
import { describe, expect, it } from "vitest";
import { isIssuer } from "../../src/modules/connectors/authorization.ts";
import { purgeConnectors } from "../../src/modules/connectors/purge.ts";
import { AGENT, AI, AT, base, CONNECTED, ME, NOT_FOUND, OFF, OPEN_PRJ, PRJ_B, SCOPE, setup, TAKEN } from "./connection-harness.ts";
import { MCP_URL, STORED, textsOf, TOKEN_URL } from "./connector-harness.ts";
import { id, OWNER, PRJ, refusal, type Result } from "./world.ts";

// URL から足すコネクタの、つなぐ・つなぎ直す・切断する操作（docs/nd-factory/connector-connections.md の「守りの作り」、plugins.md の
// 「URL を自分で足すコネクタの守り」）。偽の相手は、許可の先の情報を出す所だけをここで作り、登録・token・道具は偽の Notion に任せる

const URL_HERE = "https://mcp.example.com/mcp";
const RESOURCE_METADATA = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
const ISSUER = "https://auth.example.com";
const SERVER_METADATA = `${ISSUER}/.well-known/oauth-authorization-server`;
const [REGISTER, TOKEN, REVOKE] = ["https://register.example.com/register", "https://token.example.com/token", "https://revoke.example.com/revoke"];
const ON = ["connectors", "connectors.custom", "account_groups"];
const [UNSUPPORTED, UNREACHABLE, ITEM_INVALID] = [refusal(409, "connector_url_unsupported"), refusal(503, "connector_unreachable"), refusal(400, "item_invalid")];

type Answers = Record<string, () => Response>;

function customWorld({ on = ON }: { on?: readonly string[] } = {}) {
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

describe("URL からつなぐ", () => {
  it("許可の先の発見・アプリの自動の登録・token の交換を経て接続ができ、切断すると相手へ両方の token の取り消しが届く", async () => {
    const w = customWorld();
    const started = await w.begin();
    const url = new URL(started.item["authorize_url"] as string);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ tenant: "acme", client_id: "client-1", scope: "pages", resource: URL_HERE, code_challenge_method: "S256", state: started.item["state"] });
    expect(w.held()).toEqual([]);

    const result = await w.finish({ ...w.approve(started), iss: ISSUER });
    expect(result).toEqual(CONNECTED);
    expect(w.asked).toEqual([URL_HERE, RESOURCE_METADATA, SERVER_METADATA, REGISTER, TOKEN]);
    expect(w.upstream.exchanged).toMatchObject([{ client_id: "client-1", resource: URL_HERE }]);
    const connection_id = result.item["connection_id"] as string;
    expect(await w.list()).toMatchObject([{ connection_id, state: "connected", access: "read" }]);

    expect(await w.remove(connection_id)).toMatchObject({ ok: true, item: { revoked: true } });
    expect(w.asked.slice(5)).toEqual([REVOKE, REVOKE]);
    expect(new Set(w.upstream.revoked)).toEqual(new Set(Object.values(w.upstream.issued[0]!)));
    expect(w.held()).toEqual([]);
  });

  it("相手が情報の置き場を示さなければ、決まった置き場から見つける", async () => {
    const w = customWorld();
    w.answers[URL_HERE] = () => new Response(null, { status: 401 });
    expect(await w.begin()).toEqual(CONNECTED);
  });

  it("作った接続は、本人がまだ道具を認めていないので、セッションへ道具を 1 つも出さず、呼んでも相手へ送らない", async () => {
    const w = customWorld();
    const { connector, custom } = w.row(await w.add())!;
    expect(custom!.tools).toEqual([]);
    const before = w.asked.length;
    const client = await w.session();
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["connectors_list", "connectors_call"]);
    const [found] = JSON.parse(textsOf(await client.callTool({ name: "connectors_list" })));
    expect(found).toMatchObject({ connector, tools: [], unavailable: [{ text: expect.stringContaining("has not accepted any tool") }] });
    expect(await client.callTool({ name: `${connector}__notion-search` })).toMatchObject({ isError: true });
    expect(w.asked).toHaveLength(before);
  });

  it("同じ URL は 2 つつなげず、断片だけが違う URL も同じとみなす。相手へは送らない", async () => {
    const w = customWorld();
    await w.add();
    const before = w.asked.length;
    expect(await w.begin({ url: `${URL_HERE}#other` })).toEqual(TAKEN);
    expect(w.asked).toHaveLength(before);
  });

  it("つなぎ直すと、許可の先を見つけ直し、認めた道具と ID を残す", async () => {
    const w = customWorld();
    const connection_id = await w.add();
    w.accept(connection_id);
    const { connector, custom } = w.row(connection_id)!;
    w.server.revocation_endpoint = `${ISSUER}/revoke-2`;
    const started = await w.start({ connector, connection_id });
    expect(await w.finish(w.approve(started))).toMatchObject({ ok: true, item: { connection_id } });
    expect(w.row(connection_id)!.custom).toEqual({ ...custom, authorization: { ...custom!.authorization, revoke_url: `${ISSUER}/revoke-2` } });
    expect(await w.search(connection_id)).toContain("page body");
  });

  it("期限が近い token を、見つけた token の URL で更新する", async () => {
    const w = customWorld();
    const connection_id = await w.add();
    w.accept(connection_id);
    w.expire();
    w.upstream.refresh = "issued-refresh-1";
    expect(await w.search(connection_id)).toContain("page body");
    expect(w.upstream.refreshes).toEqual(["issued-refresh-1"]);
  });

  it.each<[string, object]>([
    ["https でない URL", { url: "http://mcp.example.com/mcp" }],
    ["443 番でない URL", { url: "https://mcp.example.com:8443/mcp" }],
    ["認証の欄を持つ URL", { url: "https://user:pass@mcp.example.com/mcp" }],
    ["URL でない文字列", { url: "mcp" }],
    ["種類と URL の両方", { connector: "notion" }],
    ["どちらも無いもの", { url: undefined }],
    ["種類だけを指した、自分で足したコネクタ", { url: undefined, connector: "custom_a1" }],
  ])("%sは受けず、相手へ送らない", async (_name, item) => {
    const w = customWorld();
    expect(await w.begin(item)).toMatchObject(ITEM_INVALID);
    expect(w.asked).toEqual([]);
  });
});

describe("つなげない相手", () => {
  it.each<[string, (w: ReturnType<typeof customWorld>) => unknown]>([
    ["許可サーバーの情報が無い", (w) => (w.answers[SERVER_METADATA] = () => new Response(null, { status: 404 }))],
    ["情報が JSON でない", (w) => (w.answers[SERVER_METADATA] = () => new Response("<html>"))],
    ["アプリの自動の登録ができない", (w) => Object.assign(w.server, { registration_endpoint: undefined })],
    ["PKCE の S256 に対応しない", (w) => (w.server.code_challenge_methods_supported = ["plain"])],
    ["秘密を持たないアプリを受けない", (w) => Object.assign(w.server, { token_endpoint_auth_methods_supported: ["client_secret_basic"] })],
    ["発行元が、読んだ先と違う", (w) => (w.server.issuer = "https://honest.example.com")],
    ["ほかの相手のための token を求める", (w) => (w.resource.resource = "https://other.example.com/mcp")],
    ["https でない token の URL を示す", (w) => (w.server.token_endpoint = "http://token.example.com/token")],
  ])("%sなら 409 で断り、アプリを登録しない", async (_name, arrange) => {
    const w = customWorld();
    arrange(w);
    expect(await w.begin()).toEqual(UNSUPPORTED);
    expect(w.asked).not.toContain(REGISTER);
    expect(w.rows("FLOW#")).toEqual([]);
  });

  it("相手が落ちていれば 503 で、やり直せる", async () => {
    const w = customWorld();
    w.answers[SERVER_METADATA] = () => new Response(null, { status: 500 });
    expect(await w.begin()).toEqual(UNREACHABLE);
    delete w.answers[SERVER_METADATA];
    expect(await w.begin()).toEqual(CONNECTED);
  });

  it("戻りの発行元は、見つけた発行元と丸ごと照らす", async () => {
    const w = customWorld();
    expect(await w.finish({ ...w.approve(await w.begin()), iss: `${ISSUER}/other` })).toEqual(refusal(409, "connection_code_rejected"));
    expect(w.asked).not.toContain(TOKEN);
    const connector = customConnectorOf({ connector: "custom_a1", custom: { url: URL_HERE, authorization: { issuer: `${ISSUER}/tenant`, token_url: TOKEN } } })!;
    expect([`${ISSUER}/tenant`, ISSUER].map((iss) => isIssuer(connector, iss))).toEqual([true, false]);
  });
});

describe("私的なアドレスと、そこへの転送", () => {
  // どの段も、相手の名前を解決した先が私的なアドレスのときと、私的なアドレスへ転送されたときを見る
  type Block = (w: ReturnType<typeof customWorld>, url: string) => unknown;
  const HOW: [string, Block][] = [
    ["名前の先が私的なアドレス", (w, url) => w.internal.add(new URL(url).hostname)],
    ["私的なアドレスへの転送", (w, url) => (w.answers[url] = () => new Response(null, { status: 307, headers: { location: "https://10.0.0.1/" } }))],
    ["同じホストの別の道への転送", (w, url) => (w.answers[url] = () => new Response(null, { status: 307, headers: { location: "/moved" } }))],
  ];
  const wentAstray = (w: ReturnType<typeof customWorld>) => w.asked.filter((url) => url.includes("10.0.0.1") || url.endsWith("/moved"));

  it.each(HOW.flatMap(([how, block]) => [["入れた URL", URL_HERE, UNSUPPORTED], ["許可サーバー", SERVER_METADATA, UNSUPPORTED], ["アプリの登録", REGISTER, UNREACHABLE]].map(([where, url, expected]) => [how, where, url, expected, block] as [string, string, string, Result, Block])))("%s: 足すときの%sでは断り、途中の行を残さない", async (_how, _where, url, expected, block) => {
    const w = customWorld();
    block(w, url);
    expect(await w.begin()).toEqual(expected);
    expect([wentAstray(w), w.rows("FLOW#")]).toEqual([[], []]);
  });

  it.each(HOW)("%s: 許可を受けるときの token の交換では断り、接続を作らない", async (_how, block) => {
    const w = customWorld();
    const back = w.approve(await w.begin());
    block(w, TOKEN);
    expect(await w.finish(back)).toMatchObject({ ok: false });
    expect([wentAstray(w), w.held(), w.upstream.exchanged]).toEqual([[], [], []]);
  });

  it("守りが token の交換を断っても、途中の行は残り、相手が直れば同じ戻りで終えられる", async () => {
    const w = customWorld();
    const back = w.approve(await w.begin());
    w.internal.add(new URL(TOKEN).hostname);
    expect(await w.finish(back)).toEqual(UNREACHABLE);
    w.internal.clear();
    expect(await w.finish(back)).toEqual(CONNECTED);
  });

  it("大きすぎる答えも、相手が答えないのと同じに断る", async () => {
    const w = customWorld();
    w.answers[REGISTER] = () => new Response(new ReadableStream({ pull: (controller) => controller.error(new ResponseTooLargeError("too large")) }));
    expect(await w.begin()).toEqual(UNREACHABLE);
  });

  it.each(HOW)("%s: token の更新では断り、更新用の token を送らない", async (_how, block) => {
    const w = customWorld();
    const connection_id = await w.add();
    w.accept(connection_id);
    w.expire();
    block(w, TOKEN);
    expect(await w.search(connection_id)).toContain("could not be reached");
    expect([wentAstray(w), w.upstream.refreshes]).toEqual([[], []]);
  });

  it.each(HOW)("%s: 切断と定期の削除の取り消しでは断り、行は消す", async (_how, block) => {
    const w = customWorld();
    const [first, second] = [await w.add(), await w.add({ url: `${URL_HERE}/` })];
    block(w, REVOKE);
    expect(await w.remove(first)).toMatchObject({ ok: true, item: { revoked: false } });
    expect(w.row(second)).toBeDefined();
    w.table.remove("users", { pk: `USER#${OWNER}`, sk: "USER" });
    await purgeConnectors({ db: w.db, cipher: w.cipher, clock: w.clock, log: w.log, customFetch: w.customFetch! }, () => false);
    expect([wentAstray(w), w.held(), w.upstream.revoked]).toEqual([[], [], []]);
  });

  it("定期の削除も、見つけた取り消しの URL へ送る", async () => {
    const w = customWorld();
    await w.add();
    w.table.remove("users", { pk: `USER#${OWNER}`, sk: "USER" });
    await purgeConnectors({ db: w.db, cipher: w.cipher, clock: w.clock, log: w.log, customFetch: w.customFetch! }, () => false);
    expect([w.upstream.revoked.length, w.held()]).toEqual([2, []]);
  });

  it("送信を差し替えなくても守りを通り、用意した種類の送信は使わない", async () => {
    const w = setup({ on: ON });
    for (const url of ["https://127.0.0.1/mcp", "https://169.254.169.254/mcp", "https://[::1]/mcp"]) expect(await w.call(ME, "connections.create", { url })).toEqual(UNSUPPORTED);
    expect(w.upstream.requests).toEqual([]);
  });
});

describe("トグル connectors.custom が Off", () => {
  it.each([[["connectors", "connectors.notion"]], [["connectors"]], [["connectors.custom"]]])("On が %j だけなら、URL で足せず、相手へ送らない", async (on) => {
    const w = customWorld({ on });
    expect(await w.begin()).toEqual(OFF);
    expect(w.asked).toEqual([]);
  });

  it("始めた後に Off にすると、戻りを受け取らず、つなぎ直し・変更・切断も断り、行も相手も変わらない", async () => {
    const w = customWorld({ on: [...ON, "connectors.notion"] });
    const connection_id = await w.add();
    const back = w.approve(await w.begin({ url: "https://mcp.example.com/mcp/" }));
    w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "connectors.custom", on: false, updated_at: AT }));
    w.now.ms += 60_000;
    const before = [w.asked.length, w.held()];
    const results = [await w.finish(back), await w.start({ connector: w.row(connection_id)!.connector, connection_id }), await w.update(connection_id, { enabled: false }), await w.remove(connection_id)];
    expect(results).toEqual(results.map(() => OFF));
    expect(await w.list()).toEqual([]);
    expect([w.asked.length, w.held()]).toEqual(before);
  });
});

describe("使うプロジェクト", () => {
  it("本人は足すときに選べ、公開のリポジトリを含むプロジェクトも、選んだものだけで使う", async () => {
    const w = customWorld();
    const connection_id = await w.add({ project_ids: [OPEN_PRJ] });
    expect(await w.list()).toMatchObject([{ project_ids: [OPEN_PRJ], future_projects: false }]);
    expect(w.row(connection_id)!.chosen_project_ids).toEqual([OPEN_PRJ]);
    expect(await w.update(connection_id, { add_project_ids: [PRJ], remove_project_ids: [OPEN_PRJ] })).toEqual(CONNECTED);
    expect(await w.list()).toMatchObject([{ project_ids: [PRJ] }]);
  });

  it("選ばなければ、公開のリポジトリを含まないプロジェクトで使い、選んだものには数えない", async () => {
    const w = customWorld();
    const connection_id = await w.add();
    expect(await w.list()).toMatchObject([{ project_ids: [PRJ, PRJ_B] }]);
    expect(w.row(connection_id)!.chosen_project_ids).toBeUndefined();
  });

  it("見えないプロジェクトは 404、用意した種類かつなぎ直しと一緒に選ぶと 400", async () => {
    const w = customWorld({ on: [...ON, "connectors.notion"] });
    expect(await w.begin({ project_ids: [id("prj", 0x99)] })).toEqual(NOT_FOUND);
    expect(await w.start({ project_ids: [PRJ] })).toEqual(ITEM_INVALID);
    expect(w.asked).toEqual([]);
    const connection_id = await w.add();
    expect(await w.start({ connector: w.row(connection_id)!.connector, connection_id, project_ids: [PRJ] })).toEqual(ITEM_INVALID);
  });

  it.each([["委任", AGENT], ["ミッションの証明", AI]] as const)("%sからは、足すときも後からも選べず、行も相手も変わらない", async (_name, by) => {
    const w = customWorld();
    expect(await w.begin({ project_ids: [PRJ] }, by)).toEqual(SCOPE);
    expect(w.asked).toEqual([]);

    const connection_id = await w.add();
    const before = w.held();
    for (const change of [{ add_project_ids: [PRJ] }, { remove_project_ids: [PRJ] }, { future_projects: false }]) expect(await w.update(connection_id, change, by)).toEqual(SCOPE);
    expect(w.held()).toEqual(before);
  });

  it("委任とミッションの証明が、選ばずに足しても、使うプロジェクトに選んだものには数えない", async () => {
    for (const by of [AGENT, AI]) {
      const w = customWorld();
      expect(w.row(await w.add({}, by))!.chosen_project_ids).toBeUndefined();
      expect((await w.list())[0]!["project_ids"]).not.toContain(OPEN_PRJ);
    }
  });
});
