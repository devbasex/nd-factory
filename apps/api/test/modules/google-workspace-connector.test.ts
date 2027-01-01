import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { CONNECTORS, type OauthConnector } from "@nd-factory/contracts/connectors";
import { describe, expect, it } from "vitest";
import definition from "../../../../packages/contracts/data/feature-flags/connectors.google_workspace.json" with { type: "json" };
import { CONNECTED, FLOW_INVALID, HIM, ME, OFF, OPEN_PRJ, PRJ_B, setup, TAKEN } from "./connection-harness.ts";
import { textsOf } from "./connector-harness.ts";
import { refusal, type Result, TEAM } from "./world.ts";

// Google Workspace のコネクタを、アプリの登録・許可・中継からの読み取り・切断まで通す結合テスト（docs/nd-factory/google-connection.md）。
// 偽にするのは表の中身・KMS・Lambda の呼び出し・Google だけで、偽の Google の MCP サーバーは SDK の本物のサーバーである

const ID = "google_workspace";
const APP = { client_id: "google-client", client_secret: "google-secret" };
const [TOKEN, REVOKE] = ["https://oauth2.googleapis.com/token", "https://oauth2.googleapis.com/revoke"];
const PREFIX = "https://www.googleapis.com/auth/";
const SCOPES = ["drive.readonly", "drive.metadata.readonly", "documents.readonly", "spreadsheets.readonly", "presentations.readonly", "drive.file"].map((name) => `${PREFIX}${name}`);
const DENIED = refusal(409, "connection_denied");
// 書く道具は、相手にはあるが宣言に無い。read_doc は、ドキュメントでないサーバーも同じ名前で出してくる
const SERVERS: Readonly<Record<string, readonly string[]>> = {
  drive: ["search_files", "read_file_content", "create_file", "read_doc"],
  docs: ["read_doc", "update_doc"],
  sheets: ["get_values", "update_values"],
  slides: ["read_presentation", "update_presentation"],
};
const serverOf = (url: string): string | undefined => /^https:\/\/(\w+)mcp\.googleapis\.com\/mcp\/v1self$/.exec(url)?.[1];

function fakeGoogle() {
  const google = {
    codes: new Map<string, string>(),
    // 生きている token。取り消しは、どの token で求めても、本人のものをすべて無効にする
    live: new Set<string>(),
    issued: 0,
    // 利用者が許可した権限。undefined なら応答に scope を付けない
    granted: SCOPES as readonly string[] | undefined,
    calls: [] as { server: string; name: string }[],
    revoked: [] as string[],
    // 止まっている MCP サーバー
    down: new Set<string>(),
    onExchange: async (): Promise<void> => {},
  };
  const peers = Object.fromEntries(
    Object.entries(SERVERS).map(([server, names]) => [
      server,
      createMcpHandler(() => {
        const mcp = new Server({ name: `fake-${server}`, version: "1.0.0" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler("tools/list", () => ({ tools: names.map((name) => ({ name, description: `${server} ${name}`, inputSchema: { type: "object" as const } })) }));
        mcp.setRequestHandler("tools/call", ({ params }) => {
          google.calls.push({ server, name: params.name });
          return { content: [{ type: "text", text: `${server} body` }] };
        });
        return mcp;
      }),
    ]),
  );
  const issue = () => {
    const n = (google.issued += 1);
    const tokens = { access_token: `google-access-${n}`, refresh_token: `google-refresh-${n}` };
    for (const token of Object.values(tokens)) google.live.add(token);
    return Response.json({ ...tokens, token_type: "Bearer", expires_in: 3_599, ...(google.granted === undefined ? {} : { scope: google.granted.join(" ") }) });
  };
  const invalid = (error: string) => Response.json({ error }, { status: 400 });
  async function fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const request = new Request(input, { ...init, signal: null });
    const server = serverOf(request.url);
    if (server !== undefined) {
      if (google.down.has(server)) return new Response("disabled", { status: 403 });
      return google.live.has(request.headers.get("authorization")?.replace("Bearer ", "") ?? "") ? peers[server]!.fetch(request) : new Response("denied", { status: 401 });
    }
    const form = new URLSearchParams(await request.text());
    if (request.url === REVOKE) {
      if (!google.live.has(form.get("token")!)) return invalid("invalid_token");
      google.revoked.push(form.get("token")!);
      google.live.clear();
      return new Response(null, { status: 200 });
    }
    if (request.url !== TOKEN || form.get("client_id") !== APP.client_id || form.get("client_secret") !== APP.client_secret) return invalid("invalid_client");
    await google.onExchange();
    const challenge = google.codes.get(form.get("code")!);
    google.codes.delete(form.get("code")!);
    return challenge === createHash("sha256").update(form.get("code_verifier")!).digest("base64url") ? issue() : invalid("invalid_grant");
  }
  return { google, fetch };
}

async function world() {
  const { google, fetch } = fakeGoogle();
  const w = setup({ on: ["connectors", "connectors.google_workspace", "account_groups"], peer: fetch });
  expect(await w.call(ME, "connector_apps.create", { team_id: TEAM, connector: ID, ...APP })).toEqual(CONNECTED);
  const start = (item: object = { team_id: TEAM }) => w.call(ME, "connections.create", { connector: ID, ...item });
  const approve = (started: Result) => {
    const query = new URL(started.item["authorize_url"] as string).searchParams;
    const code = `google-code-${google.codes.size + 1}`;
    google.codes.set(code, query.get("code_challenge")!);
    return { state: query.get("state")!, code };
  };
  const connected = async () => {
    const result = await w.finish(approve(await start()));
    expect(result).toEqual(CONNECTED);
    return result.item["connection_id"] as string;
  };
  const use = async (client: Client, tool: string) => {
    const result = await client.callTool({ name: "connectors_call", arguments: { connector: ID, tool, arguments: {} } });
    return { isError: result.isError === true, text: textsOf(result) };
  };
  return { ...w, google, start, approve, connected, use };
}

describe("許可から読み取りまで", () => {
  it("許可の URL は、6 つの権限と更新用の token を求め、前の許可をまとめない", async () => {
    const w = await world();
    const page = new URL((await w.start()).item["authorize_url"] as string);
    expect(`${page.origin}${page.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(page.searchParams)).toEqual({
      response_type: "code",
      client_id: APP.client_id,
      redirect_uri: "https://app.example.com/connectors/return",
      scope: SCOPES.join(" "),
      state: expect.any(String),
      code_challenge: expect.any(String),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
    });
  });

  it("許可すれば接続を保存し、続けてセッションから、道具ごとの MCP サーバーで読める", async () => {
    const w = await world();
    await w.connected();
    const client = await w.session();
    const reads = [["drive", "search_files"], ["docs", "read_doc"], ["sheets", "get_values"], ["slides", "read_presentation"]] as const;
    for (const [server, name] of reads) expect(await w.use(client, name)).toEqual({ isError: false, text: expect.stringContaining(`${server} body`) });
    expect(w.google.calls).toEqual(reads.map(([server, name]) => ({ server, name })));
  });

  it("始めるときに「書く」を選べば、その範囲で保存する。選ばなければ「読むだけ」にする", async () => {
    const w = await world();
    await w.connected();
    expect(w.rows("CONNECTION#")).toMatchObject([{ access: "read" }]);
    const chosen = await world();
    expect(await chosen.finish(chosen.approve(await chosen.start({ team_id: TEAM, access: "write" })))).toEqual(CONNECTED);
    expect(chosen.rows("CONNECTION#")).toMatchObject([{ access: "write" }]);
  });

  it("つなぎ直すときに範囲を指すと断る", async () => {
    const w = await world();
    const connection_id = await w.connected();
    expect(await w.start({ connection_id, access: "write" })).toEqual(refusal(400, "item_invalid"));
  });

  it("書く道具は出さず、呼んでも Google に届かない", async () => {
    const w = await world();
    await w.connected();
    const client = await w.session();
    await w.use(client, "search_files");
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["connectors_list", "connectors_call", ...["search_files", "read_file_content", "read_doc", "get_values", "read_presentation"].map((name) => `${ID}__${name}`)]);
    w.google.calls.length = 0;
    expect((await w.use(client, "create_file")).isError).toBe(true);
    expect(w.google.calls).toEqual([]);
  });

  it("MCP サーバーの 1 つが使えなくても、ほかは読める。使えるようになれば、次の呼び出しで読める", async () => {
    const w = await world();
    await w.connected();
    w.google.down.add("slides");
    const client = await w.session();
    expect((await w.use(client, "search_files")).isError).toBe(false);
    expect((await w.use(client, "read_presentation")).isError).toBe(true);
    w.google.down.clear();
    expect((await w.use(client, "read_presentation")).isError).toBe(false);
  });
});

describe("接続を保存しない戻り", () => {
  type World = Awaited<ReturnType<typeof world>>;
  type Back = { state: string; code: string };
  it.each<[string, (w: World, back: Back) => Promise<Result>, object]>([
    ["許可しなかった", (w, { state }) => w.finish({ state, error: "access_denied" }), DENIED],
    ["期限が切れた", (w, back) => ((w.now.ms += 10 * 60_000), w.finish(back)), FLOW_INVALID],
    ["始めた本人でない", (w, back) => w.finish(back, HIM), FLOW_INVALID],
    ["始めた本人でない人が、許可しなかった戻りを送る", (w, { state }) => w.finish({ state, error: "access_denied" }, HIM), FLOW_INVALID],
    ["認可コードも誤りも無い", (w, { state }) => w.finish({ state }), refusal(400, "item_invalid")],
  ])("%sとき、理由を返し、接続も token も残さない", async (_name, send, expected) => {
    const w = await world();
    expect(await send(w, w.approve(await w.start()))).toEqual(expected);
    expect(w.rows("CONNECTION#")).toEqual([]);
    expect(w.google.issued).toBe(0);
  });

  it("許可しなかった戻りの後は、同じ state の認可コードも受け取らない", async () => {
    const w = await world();
    const back = w.approve(await w.start());
    await w.finish({ state: back.state, error: "access_denied" });
    expect(await w.finish(back)).toEqual(FLOW_INVALID);
  });

  it.each<[string, readonly string[] | undefined, readonly string[]]>([
    ["一部の権限を外して許可した", SCOPES.slice(1), [SCOPES[0]!]],
    ["許可した権限を Google が返さない", undefined, SCOPES],
  ])("%sとき、足りない権限の名前を返し、接続も token も残さない", async (_name, granted, missing_scopes) => {
    const w = await world();
    w.google.granted = granted;
    expect(await w.finish(w.approve(await w.start()))).toEqual({ ...refusal(409, "connection_scope_missing"), missing_scopes });
    expect(w.rows("CONNECTION#")).toEqual([]);
    expect(JSON.stringify([w.lines, w.table.rows("audit")])).not.toMatch(/google-(?:access|refresh|secret)/);
  });

  it("つなぎ直しで権限が足りなくても、前の接続は使える", async () => {
    const w = await world();
    const connection_id = await w.connected();
    w.google.granted = SCOPES.slice(1);
    expect(await w.finish(w.approve(await w.start({ connection_id })))).toMatchObject({ reason: "connection_scope_missing" });
    expect(w.google.revoked).toEqual([]);
    expect((await w.use(await w.session(), "search_files")).isError).toBe(false);
  });
});

describe("使わせないプロジェクト", () => {
  it.each<[string, "公開" | "公開に変わった"]>([["公開のリポジトリを含む", "公開"], ["非公開と確かめられなくなった", "公開に変わった"]])("%sプロジェクトのセッションには、本人が選ぶまで道具の結果を渡さない", async (_name, kind) => {
    const w = await world();
    const connection_id = await w.connected();
    if (kind === "公開に変わった") w.publish("acme/other");
    const project_id = kind === "公開" ? OPEN_PRJ : PRJ_B;
    const client = await w.session({ project_id });
    expect(await w.use(client, "search_files")).toEqual({ isError: true, text: expect.stringContaining("turned off") });
    expect(w.google.calls).toEqual([]);
    expect(await w.update(connection_id, { add_project_ids: [project_id] })).toEqual(CONNECTED);
    expect(await w.use(client, "search_files")).toEqual({ isError: false, text: expect.stringContaining("drive body") });
  });
});

describe("取り消し", () => {
  it("切断すると、1 回の取り消しですべてを無効にし、届いたことを返す", async () => {
    const w = await world();
    const connection_id = await w.connected();
    expect((await w.remove(connection_id)).item).toMatchObject({ revoked: true });
    expect(w.google.revoked).toEqual(["google-refresh-1"]);
    expect(w.rows("CONNECTION#")).toEqual([]);
  });

  it("交換している間に同じ種類がつながったら、保存しない token の取り消しを求めず、つながった接続を残す", async () => {
    const w = await world();
    const [first, second] = [w.approve(await w.start()), w.approve(await w.start())];
    w.google.onExchange = async () => {
      w.google.onExchange = async () => {};
      expect(await w.finish(first)).toEqual(CONNECTED);
    };
    expect(await w.finish(second)).toEqual(TAKEN);
    expect(w.google.revoked).toEqual([]);
    expect((await w.use(await w.session(), "search_files")).isError).toBe(false);
  });
});

describe("宣言とトグル", () => {
  it("道具はどれも読むだけで、既定は Off", () => {
    const { tools } = CONNECTORS.find(({ id }) => id === ID) as OauthConnector;
    expect(new Set(tools.map(({ access }) => access))).toEqual(new Set(["read"]));
    expect(definition).toMatchObject({ defaultValue: false, offReason: expect.stringMatching(/./) });
  });

  it("種類のトグルが Off なら、全体が On でもつなげない", async () => {
    const w = setup({ on: ["connectors", "connectors.notion"] });
    expect(await w.call(ME, "connections.create", { connector: ID, team_id: TEAM })).toEqual(OFF);
  });
});
