import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { createMcpHandler, Server, type Tool } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import definition from "../../../../packages/contracts/data/feature-flags/connectors.hubspot.json" with { type: "json" };
import { CONNECTED, ME, OFF, setup, SES_B, TAKEN } from "./connection-harness.ts";
import { textsOf } from "./connector-harness.ts";
import { refusal, type Result, TEAM } from "./world.ts";

// HubSpot のコネクタを、アプリの登録・つなぐ操作・中継からの読み書き・切断まで通す結合テスト（docs/nd-factory/connector-services.md の「HubSpot」）。
// 偽にするのは表の中身・KMS・Lambda の呼び出し・HubSpot だけで、偽の HubSpot は SDK の本物の MCP サーバーである

const SECRET = "hubspot-secret";
const APP = { client_id: "hubspot-client", client_secret: SECRET };
const MCP = "https://mcp.hubspot.com/";
const TOKEN = "https://mcp.hubspot.com/oauth/v3/token";
const REVOKE = "https://api.hubapi.com/oauth/2026-09/token/revoke";
const MINUTES_30 = 1_800;
const OBJECTS = ["contacts", "companies", "deals"] as const;
const tool = (name: string): Tool => ({ name, description: `HubSpot ${name}`, inputSchema: { type: "object" } });
// manage_pipelines は、相手にはあるが宣言に無い道具
const TOOLS = ["search_crm_objects", "get_crm_objects", "manage_crm_objects", "manage_pipelines"].map(tool);

function fakeHubspot() {
  const hubspot = {
    codes: new Map<string, string>(),
    valid: new Set<string>(),
    issued: 0,
    requests: [] as { url: string; text: string }[],
    calls: [] as { name: string; args: unknown }[],
    onExchange: async (): Promise<void> => {},
    onRevoke: (): Response | null => null,
  };
  const mcp = createMcpHandler(() => {
    const server = new Server({ name: "fake-hubspot", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ({ tools: TOOLS }));
    server.setRequestHandler("tools/call", ({ params }) => {
      hubspot.calls.push({ name: params.name, args: params.arguments });
      return { content: [{ type: "text", text: "crm record" }] };
    });
    return server;
  });
  const issue = () => {
    const n = (hubspot.issued += 1);
    hubspot.valid.add(`hubspot-access-${n}`);
    return Response.json({ access_token: `hubspot-access-${n}`, refresh_token: `hubspot-refresh-${n}`, token_type: "bearer", expires_in: MINUTES_30 });
  };
  async function fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const request = new Request(input, { ...init, signal: null });
    const { url } = request;
    const text = await request.clone().text();
    hubspot.requests.push({ url, text: `${JSON.stringify([...request.headers])} ${text}` });
    if (url === MCP) return hubspot.valid.has(request.headers.get("authorization")?.replace("Bearer ", "") ?? "") ? mcp.fetch(request) : new Response("denied", { status: 401 });
    const form = new URLSearchParams(text);
    if (form.get("client_id") !== APP.client_id || form.get("client_secret") !== SECRET) return Response.json({ status: "error" }, { status: 400 });
    if (url === REVOKE) return hubspot.onRevoke() ?? new Response(null, { status: 200 });
    if (url !== TOKEN) return new Response(null, { status: 404 });
    if (form.get("grant_type") === "refresh_token") return form.get("refresh_token") === `hubspot-refresh-${hubspot.issued}` ? issue() : Response.json({ status: "error" }, { status: 400 });
    await hubspot.onExchange();
    const challenge = hubspot.codes.get(form.get("code")!);
    hubspot.codes.delete(form.get("code")!);
    return challenge === createHash("sha256").update(form.get("code_verifier")!).digest("base64url") ? issue() : Response.json({ status: "error" }, { status: 400 });
  }
  return { hubspot, fetch };
}

const ALL_ON = ["connectors", "connectors.hubspot", "account_groups"];

function world(on: readonly string[] = ALL_ON) {
  const { hubspot, fetch } = fakeHubspot();
  const w = setup({ on, peer: fetch });
  const responses: unknown[] = [];
  const kept = async <T>(answer: Promise<T>): Promise<T> => {
    const result = await answer;
    responses.push(result);
    return result;
  };
  const register = () => kept(w.call(ME, "connector_apps.create", { team_id: TEAM, connector: "hubspot", ...APP }));
  const start = (item: object = {}) => kept(w.call(ME, "connections.create", { connector: "hubspot", team_id: TEAM, ...item }));
  const approve = (started: Result) => {
    const query = new URL(started.item["authorize_url"] as string).searchParams;
    const code = `hubspot-code-${hubspot.codes.size + 1}`;
    hubspot.codes.set(code, query.get("code_challenge")!);
    return { state: query.get("state")!, code };
  };
  const finish = (back: object) => kept(w.finish(back));
  const connected = async (item: object = {}) => {
    const result = await finish(approve(await start(item)));
    expect(result).toEqual(CONNECTED);
    return result.item["connection_id"] as string;
  };
  const ask = async (client: Client, args: object) => {
    const result = await kept(client.callTool({ name: "connectors_call", arguments: { ...args } }));
    return { isError: result.isError === true, text: textsOf(result) };
  };
  const use = (client: Client, name: string, args: object = {}) => ask(client, { connector: "hubspot", tool: name, arguments: args });
  /** 秘密を載せた要求の宛先 */
  const secretSentTo = () => [...new Set(hubspot.requests.filter(({ text }) => text.includes(SECRET)).map(({ url }) => url))];
  const revoked = () => hubspot.requests.filter(({ url }) => url === REVOKE).map(({ text }) => /token=(hubspot-[a-z]+-\d+)/.exec(text)![1]);
  return { ...w, hubspot, responses, register, start, approve, finish, connected, ask, use, secretSentTo, revoked };
}

describe("つなぐ所から読み書きまで", () => {
  it("チームのアプリでつなぎ、顧客・会社・取引を読み、本人の確認の後にだけ作成・更新が届く", async () => {
    const w = world();
    expect(await w.register()).toEqual(CONNECTED);
    const started = await w.start();
    const page = new URL(started.item["authorize_url"] as string);
    expect(`${page.origin}${page.pathname}`).toBe("https://mcp.hubspot.com/oauth/authorize/user");
    // 求める権限は HubSpot が決めるので、scope は付けない
    expect(Object.fromEntries(page.searchParams)).toEqual({
      response_type: "code",
      client_id: APP.client_id,
      redirect_uri: "https://app.example.com/connectors/return",
      state: expect.any(String),
      code_challenge: expect.any(String),
      code_challenge_method: "S256",
      resource: "https://mcp.hubspot.com",
    });
    const done = await w.finish(w.approve(started));
    expect(done).toEqual(CONNECTED);
    expect(await w.update(done.item["connection_id"] as string, { access: "write" })).toEqual(CONNECTED);

    const client = await w.session();
    const reads = OBJECTS.flatMap((objectType) => [
      { name: "search_crm_objects", args: { objectType, query: "acme" } },
      { name: "get_crm_objects", args: { objectType, objectIds: ["1"] } },
    ]);
    for (const { name, args } of reads) expect(await w.use(client, name, args)).toEqual({ isError: false, text: expect.stringContaining("crm record") });
    expect(w.hubspot.calls).toEqual(reads);
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["connectors_list", "connectors_call", "hubspot__search_crm_objects", "hubspot__get_crm_objects", "hubspot__manage_crm_objects"]);

    w.hubspot.calls.length = 0;
    const writes = OBJECTS.flatMap((objectType) => [{ createRequest: { objectType, properties: { name: "Acme" } } }, { updateRequest: { objectType, objectId: "1", properties: { name: "Acme" } } }]);
    for (const [sent, args] of writes.entries()) {
      const confirmation_id = /cnf_[0-9a-f-]+/.exec((await w.use(client, "manage_crm_objects", args)).text)![0];
      expect((await w.ask(client, { confirmation_id })).text).toContain("Still waiting");
      expect(w.hubspot.calls).toHaveLength(sent);
      expect(await w.read(ME, "connector_confirmations.answer", { confirmation_id, answer: "approve" })).toEqual(CONNECTED);
      expect(await w.ask(client, { confirmation_id })).toEqual({ isError: false, text: expect.stringContaining("crm record") });
    }
    expect(w.hubspot.calls).toEqual(writes.map((args) => ({ name: "manage_crm_objects", args })));
  });

  it("宣言に無い道具は、HubSpot に届かない", async () => {
    const w = world();
    await w.register();
    await w.connected();
    expect((await w.use(await w.session(), "manage_pipelines")).isError).toBe(true);
    expect(w.hubspot.calls).toEqual([]);
  });

  it("別のアカウントグループを選んだセッションからは使えない", async () => {
    const w = world();
    const b = await w.addGroup("取引先 B");
    await w.register();
    await w.connected({ account_group: "default" });
    const other = await w.session({ session_id: SES_B, account_group: b });
    expect(await w.use(other, "search_crm_objects")).toEqual({ isError: true, text: expect.stringContaining("not connected") });
    expect(w.hubspot.calls).toEqual([]);
    expect((await w.use(await w.session(), "search_crm_objects")).isError).toBe(false);
  });

  it("アプリが未登録なら断り、途中の行も接続の行も増やさない", async () => {
    const w = world();
    expect(await w.start()).toEqual(refusal(409, "connector_app_missing"));
    expect([...w.rows("FLOW#"), ...w.rows("CONNECTION#")]).toEqual([]);
    expect(w.hubspot.requests).toEqual([]);
  });
});

describe("アプリの秘密と取り消し", () => {
  it("秘密は token の受け取り・更新・取り消しにだけ送り、応答・ログ・操作の記録・行の平文に出さない", async () => {
    const w = world();
    await w.register();
    const connection_id = await w.connected();
    w.now.ms += MINUTES_30 * 1000;
    expect((await w.use(await w.session(), "search_crm_objects")).isError).toBe(false);
    expect(w.hubspot.issued).toBe(2);
    expect(w.secretSentTo()).toEqual([TOKEN]);
    const removed = await w.remove(connection_id);
    expect(removed.item).toMatchObject({ revoked: true });
    // 更新の後の、新しい token を取り消す
    expect(w.revoked().toSorted()).toEqual(["hubspot-access-2", "hubspot-refresh-2"]);
    expect(w.secretSentTo()).toEqual([TOKEN, REVOKE]);
    expect(w.rows("CONNECTION#")).toEqual([]);

    const plain = (value: unknown) => JSON.stringify(value, (_key, one: unknown) => (one instanceof Uint8Array ? Buffer.from(one).toString("utf8") : one));
    expect(w.table.rows("audit").length).toBeGreaterThan(0);
    expect(plain([w.responses, removed, w.lines, w.table.rows("audit"), w.table.rows("connectors")])).not.toMatch(/hubspot-(?:secret|access|refresh)/);
  });

  it("取り消しを HubSpot が受けなくても行を消し、届かなかったことを返す", async () => {
    const w = world();
    await w.register();
    const connection_id = await w.connected();
    w.hubspot.onRevoke = () => Response.json({ status: "error" }, { status: 400 });
    expect((await w.remove(connection_id)).item).toMatchObject({ revoked: false });
    expect(w.rows("CONNECTION#")).toEqual([]);
  });

  it("交換している間に同じ種類がつながったら、保存しない token を、秘密を添えて取り消す", async () => {
    const w = world();
    await w.register();
    const [first, second] = [w.approve(await w.start()), w.approve(await w.start())];
    w.hubspot.onExchange = async () => {
      w.hubspot.onExchange = async () => {};
      expect(await w.finish(first)).toEqual(CONNECTED);
    };
    expect(await w.finish(second)).toEqual(TAKEN);
    // 1 つ目が先に交換を終えるので、残さない 2 つ目の token は 2 番になる
    expect(w.revoked().toSorted()).toEqual(["hubspot-access-2", "hubspot-refresh-2"]);
    expect(w.rows("CONNECTION#")).toHaveLength(1);
  });
});

describe("種類のトグル", () => {
  it("既定は Off で、Off にする理由を持つ", () => {
    expect(definition).toMatchObject({ defaultValue: false, offReason: expect.stringMatching(/./) });
  });

  it("Off なら、全体が On でも、接続・アプリの登録を断り、一覧にもセッションの道具にも出さない", async () => {
    const w = world(["connectors", "connectors.figma"]);
    expect(await w.start()).toEqual(OFF);
    expect(await w.register()).toEqual(OFF);
    expect((await w.read(ME, "connector_limits.list", { team_id: TEAM })).items.map(({ connector }) => connector)).toEqual(["figma"]);
    const client = await w.session();
    expect(JSON.stringify((await client.listTools()).tools)).not.toMatch(/hubspot/i);
    expect(textsOf(await client.callTool({ name: "connectors_list", arguments: {} }))).not.toMatch(/hubspot/i);
    expect(w.rows("")).toEqual(expect.not.arrayContaining([expect.objectContaining({ connector: "hubspot" })]));
  });
});
