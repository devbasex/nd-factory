import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { CONNECTORS, GWSCLI_TOKEN_PATH, type OauthConnector } from "@nd-factory/contracts/connectors";
import { connectorCompanyKey } from "@nd-factory/contracts/rows/connectors";
import { UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import definition from "../../../../packages/contracts/data/feature-flags/connectors.google_workspace.json" with { type: "json" };
import { AI, CONNECTED, FLOW_INVALID, HIM, ME, MISSION, OFF, OPEN_PRJ, PRJ_B, setup, TAKEN } from "./connection-harness.ts";
import { textsOf } from "./connector-harness.ts";
import { refusal, type Result, TEAM } from "./world.ts";

// Google Workspace のコネクタを、アプリの登録・許可・中継からの読み取り・切断まで通す結合テスト（docs/nd-factory/google-connection.md）。
// 偽にするのは表の中身・KMS・Lambda の呼び出し・Google だけで、偽の Google の MCP サーバーは SDK の本物のサーバーである

const ID = "google_workspace";
const APP = { client_id: "google-client", client_secret: "google-secret" };
const [TOKEN, REVOKE] = ["https://oauth2.googleapis.com/token", "https://oauth2.googleapis.com/revoke"];
const PREFIX = "https://www.googleapis.com/auth/";
const SCOPES = ["drive.readonly", "drive.metadata.readonly", "documents.readonly", "spreadsheets.readonly", "presentations.readonly", "drive.file"].map((name) => `${PREFIX}${name}`);
const ALL_SCOPES = ["openid", `${PREFIX}userinfo.email`, ...SCOPES];
// チームの会社のドメインと、その会社のアカウント
const DOMAINS = ["example.com", "example.org"];
const ACCOUNT = { hd: "example.com", email: "me@example.com" };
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
    granted: ALL_SCOPES as readonly string[] | undefined,
    // 許可したアカウントの ID token の中身。undefined なら ID token を返さない
    account: ACCOUNT as object | undefined,
    calls: [] as { server: string; name: string }[],
    revoked: [] as string[],
    // 止まっている MCP サーバー
    down: new Set<string>(),
    // 更新で求められた権限。求めなければ null
    asked: [] as (string | null)[],
    // 更新への、いつもと違う答え
    onRefresh: undefined as ((asked: string | null) => Response | { readonly scope: string | undefined }) | undefined,
    // access token ごとの権限
    scopes: new Map<string, string>(),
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
  const issue = (scope = google.granted?.join(" ")) => {
    const n = (google.issued += 1);
    const tokens = { access_token: `google-access-${n}`, refresh_token: `google-refresh-${n}` };
    for (const token of Object.values(tokens)) google.live.add(token);
    google.scopes.set(tokens.access_token, scope ?? "");
    return Response.json({ ...tokens, token_type: "Bearer", expires_in: 3_599, ...(scope === undefined ? {} : { scope }), ...(google.account === undefined ? {} : { id_token: new UnsecuredJWT({ ...google.account }).encode() }) });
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
    if (form.get("grant_type") === "refresh_token") {
      const asked = form.get("scope");
      google.asked.push(asked);
      if (!google.live.has(form.get("refresh_token")!)) return invalid("invalid_grant");
      const special = google.onRefresh?.(asked);
      if (special instanceof Response) return special;
      const answer = issue(asked ?? undefined);
      return special === undefined ? answer : Response.json({ ...((await answer.json()) as object), scope: special.scope });
    }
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
  expect(await w.call(ME, "connector_apps.create", { team_id: TEAM, connector: ID, ...APP, company_domains: DOMAINS })).toEqual(CONNECTED);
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
  // セッションの gwscli の入口が、打たれるたびに token を求める
  const gwscli = (over: Partial<SessionContainerRow> = {}) => {
    const { proof, invoke } = w.relayFor(over);
    return async (authorization = `Bearer ${proof}`) => {
      const response = await invoke(`https://relay.example.com${GWSCLI_TOKEN_PATH}`, { method: "POST", headers: { authorization } });
      const text = await response.text();
      return { status: response.status, text, ...(text === "" ? {} : (JSON.parse(text) as { access_token?: string; message?: string })) };
    };
  };
  const limit = (value: "read_only" | "stopped") => w.read(ME, "connector_limits.update", { team_id: TEAM, connector: ID, limit: value, version: null });
  return { ...w, google, start, approve, connected, use, gwscli, limit };
}

describe("許可から読み取りまで", () => {
  it("許可の URL は、ファイルの 6 つとアカウントを見分ける 2 つの権限と、更新用の token を求め、前の許可をまとめない", async () => {
    const w = await world();
    const page = new URL((await w.start()).item["authorize_url"] as string);
    expect(`${page.origin}${page.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(page.searchParams)).toEqual({
      response_type: "code",
      client_id: APP.client_id,
      redirect_uri: "https://app.example.com/connectors/return",
      scope: ALL_SCOPES.join(" "),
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

  it.each([
    ["「書く」を選べば「書く」", { access: "write" }, "write"],
    ["「読むだけ」を選べば「読むだけ」", { access: "read" }, "read"],
    ["選ばなければ「書く」", {}, "write"],
  ])("本人が始めるときに、%sで保存する", async (_name, chosen, access) => {
    const w = await world();
    expect(await w.finish(w.approve(await w.start({ team_id: TEAM, ...chosen })))).toEqual(CONNECTED);
    expect(w.rows("CONNECTION#")).toMatchObject([{ access }]);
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
    ["一部の権限を外して許可した", ALL_SCOPES.filter((one) => one !== SCOPES[0]), [SCOPES[0]!]],
    ["許可した権限を Google が返さない", undefined, ALL_SCOPES],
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
    w.google.granted = ALL_SCOPES.slice(0, -1);
    expect(await w.finish(w.approve(await w.start({ connection_id })))).toMatchObject({ reason: "connection_scope_missing" });
    expect(w.google.revoked).toEqual([]);
    expect((await w.use(await w.session(), "search_files")).isError).toBe(false);
  });
});

describe("許可したアカウントの会社", () => {
  const mismatch = (account: string | null) => ({ ...refusal(409, "connection_company_mismatch"), account, company_domains: DOMAINS });
  const DOMAIN_MISSING = refusal(409, "domain_missing");
  const saved = (w: Awaited<ReturnType<typeof world>>) => [...w.rows("CONNECTION#"), ...w.rows("VALUE#cnn_")];
  const OTHER = { hd: "example.net", email: "me@example.net" };

  it.each<[string, object | undefined, string | null]>([
    ["別の会社の", OTHER, OTHER.email],
    ["会社のサブドメインの", { hd: "sub.example.com", email: "me@sub.example.com" }, "me@sub.example.com"],
    ["会社に属さない（hd が無い）", { email: "me@example.com" }, "me@example.com"],
    ["hd が空の", { hd: "", email: "me@example.com" }, "me@example.com"],
    ["ID token が返らない", undefined, null],
  ])("%sアカウントなら、選んだアカウントと使える会社を返し、接続も token も残さない", async (_name, account, email) => {
    const w = await world();
    w.google.account = account;
    expect(await w.finish(w.approve(await w.start()))).toEqual(mismatch(email));
    expect(saved(w)).toEqual([]);
    // 記録とログに、個人のアカウントも token も書かない
    expect(JSON.stringify([w.lines, w.table.rows("audit")])).not.toMatch(/google-(?:access|refresh|secret)|me@/);
  });

  it.each(DOMAINS)("会社のドメインのどれか 1 つ（%s）に合えばつなぎ、つないだ会社を接続に残す", async (hd) => {
    const w = await world();
    w.google.account = { hd, email: `me@${hd}` };
    await w.connected();
    expect(saved(w)).toMatchObject([{ company_domain: hd }, {}]);
  });

  const NO_DOMAINS: [string, unknown][] = [["null", null], ["空の文字列", ""], ["空の文字列だけの一覧", [""]], ["空の一覧", []]];
  const ACCOUNTS: [string, object | undefined][] = [["登録していた会社の", ACCOUNT], ["別の会社の", OTHER], ["hd が空の", { hd: "" }], ["hd が無い", { email: "me@example.com" }], ["ID token が返らない", undefined]];
  it.each(NO_DOMAINS.flatMap(([name, value]) => ACCOUNTS.map(([who, account]) => [name, who, value, account] as const)))("会社のドメインが%sのチームでは、%sアカウントでも domain_missing を返し、接続も token も残さない", async (_name, _who, company_domains, account) => {
    const w = await world();
    w.table.seed("connectors", { ...w.table.row("connectors", connectorCompanyKey({ holder_id: TEAM }))!, company_domains });
    w.google.account = account;
    expect(await w.finish(w.approve(await w.start()))).toEqual(DOMAIN_MISSING);
    expect(saved(w)).toEqual([]);
  });

  it("会社をまだ決めていないチームでも、domain_missing を返し、接続も token も残さない", async () => {
    const w = await world();
    w.table.remove("connectors", connectorCompanyKey({ holder_id: TEAM }));
    expect(await w.finish(w.approve(await w.start()))).toEqual(DOMAIN_MISSING);
    expect(saved(w)).toEqual([]);
  });

  it("つなぎ直しで会社が合わなければ、前の接続と token が変わらずに残り、そのまま使える", async () => {
    const w = await world();
    const connection_id = await w.connected();
    const before = structuredClone(saved(w));
    expect(before).toHaveLength(2);
    w.google.account = OTHER;
    expect(await w.finish(w.approve(await w.start({ connection_id })))).toEqual(mismatch(OTHER.email));
    expect(saved(w)).toEqual(before);
    expect(w.google.revoked).toEqual([]);
    expect((await w.use(await w.session(), "search_files")).isError).toBe(false);
  });

  it("チームの別の会社のアカウントでつなぎ直すと、接続に残す会社も替わる", async () => {
    const w = await world();
    const connection_id = await w.connected();
    w.google.account = { hd: "example.org", email: "me@example.org" };
    expect(await w.finish(w.approve(await w.start({ connection_id })))).toEqual(CONNECTED);
    expect(w.rows("CONNECTION#")).toMatchObject([{ connection_id, company_domain: "example.org" }]);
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

describe("gwscli に渡す token", () => {
  const CONNECT_URL = `https://app.example.com/connect/google-workspace?team=${TEAM}`;
  const [READS, WRITE] = [SCOPES.slice(0, 5), `${PREFIX}drive.file`];
  const GMAIL = `${PREFIX}gmail.messages.readonly`;

  it("つないだ本人のセッションに、ファイルの組の権限の access token だけを渡す。最初の許可だけで、新しいファイルも作れる", async () => {
    const w = await world();
    await w.connected();
    const given = await w.gwscli()();
    expect(given).toEqual({ status: 200, text: JSON.stringify({ access_token: "google-access-1" }), access_token: "google-access-1" });
    expect(w.google.scopes.get("google-access-1")?.split(" ")).toEqual(ALL_SCOPES);
    expect(w.google.issued).toBe(1);
    expect(w.rows("CONNECTION#")).toMatchObject([{ access: "write" }]);
  });

  it("アカウントを見分ける権限を求める前につないだ接続でも、呼ぶたびに更新せず、期限まで同じ token を渡す", async () => {
    const w = await world();
    await w.connected();
    const ask = w.gwscli();
    w.now.ms += 58 * 60_000;
    w.google.onRefresh = () => ({ scope: SCOPES.join(" ") });
    const given = await ask();
    expect(given).toMatchObject({ status: 200, access_token: "google-access-2" });
    expect(await ask()).toEqual(given);
    expect(w.google.issued).toBe(2);
  });

  it("期限が近ければ更新して新しい token を渡し、更新用の token は応答にもログにも操作の記録にも出さない", async () => {
    const w = await world();
    await w.connected();
    const ask = w.gwscli();
    w.now.ms += 58 * 60_000;
    const given = await ask();
    expect(given).toMatchObject({ status: 200, access_token: "google-access-2" });
    expect(given.text).not.toContain("refresh");
    expect(w.google.asked).toEqual([null]);
    expect(JSON.stringify([w.lines, w.table.rows("audit")])).not.toMatch(/google-(?:access|refresh|secret)/);
  });

  it("ミッションのセッションの AI がつなぎ始めた接続は、「読むだけ」から始まる", async () => {
    const w = await world();
    w.relayFor({ ...MISSION, connector_team_id: TEAM });
    const started = await w.call(AI, "connections.create", { connector: ID, team_id: TEAM });
    expect(await w.finish(w.approve(started), AI)).toEqual(CONNECTED);
    expect(w.rows("CONNECTION#")).toMatchObject([{ access: "read" }]);
  });

  it("渡したことを、だれの・どのセッションかと一緒に操作の記録に残す", async () => {
    const w = await world();
    await w.connected();
    await w.gwscli()();
    expect(w.table.rows("audit").filter((row) => row["operation"] === "connectors.call")).toMatchObject([{ connector: { connector: ID, tool: "gwscli", outcome: "done" }, feature: "connectors.google_workspace" }]);
  });

  it.each<[string, string | undefined]>([
    ["範囲の外の権限（Gmail）を含む", [...SCOPES, GMAIL].join(" ")],
    ["権限の範囲が分からない", undefined],
  ])("「書く」でも、更新で返った token が%sなら渡さない", async (_name, scope) => {
    const w = await world();
    await w.connected();
    const ask = w.gwscli();
    w.now.ms += 58 * 60_000;
    w.google.onRefresh = () => ({ scope });
    const given = await ask();
    expect(given).toMatchObject({ status: 403, message: expect.stringContaining("confirmed") });
    expect(given.text).not.toContain("google-access");
  });

  type World = Awaited<ReturnType<typeof world>>;
  // 始めた時刻は替えず、状態だけを止める
  const stopSession = (w: World) => w.table.seed("local", { ...w.table.rows("local").find((row) => String(row["sk"]).startsWith("CONTAINER#"))!, state: "stopped" });
  const READ_ONLY: [string, (w: World, connection_id: string) => Promise<unknown>][] = [
    ["チームの上限", (w) => w.limit("read_only")],
    ["本人の選択", (w, connection_id) => w.update(connection_id, { access: "read" })],
  ];

  it.each(READ_ONLY)("%sが「読むだけ」なら、書き込みの権限を除いて更新した token を渡し、次からは使い回す", async (_name, restrict) => {
    const w = await world();
    await restrict(w, await w.connected());
    const ask = w.gwscli();
    expect(await ask()).toMatchObject({ status: 200, access_token: "google-access-2" });
    expect(w.google.asked).toEqual([READS.join(" ")]);
    expect(w.google.scopes.get("google-access-2")).toBe(READS.join(" "));
    expect(await ask()).toMatchObject({ status: 200, access_token: "google-access-2" });
  });

  it.each(
    READ_ONLY.flatMap(([limit, restrict]) =>
      [
        ["書き込みの権限を含む token を返した", () => ({ scope: SCOPES.join(" ") })],
        ["権限の範囲を返さない", () => ({ scope: undefined })],
        ["絞り込みを断った", () => Response.json({ error: "invalid_scope" }, { status: 400 })],
      ].map(([name, onRefresh]) => [limit, name, restrict, onRefresh] as [string, string, typeof restrict, NonNullable<World["google"]["onRefresh"]>]),
    ),
  )("%sが「読むだけ」で、Google が%sときは、理由だけを返し、コネクタの道具は使い続けられる", async (_limit, _name, restrict, onRefresh) => {
    const w = await world();
    await restrict(w, await w.connected());
    w.google.onRefresh = onRefresh;
    const given = await w.gwscli()();
    expect(given).toMatchObject({ status: 403, message: expect.stringContaining("read only") });
    expect(given.text).not.toMatch(/google-access|\/connect\//);
    expect((await w.use(await w.session(), "search_files")).isError).toBe(false);
  });

  it("「読むだけ」から「書く」に戻すと、書ける token に替えて渡す", async () => {
    const w = await world();
    const connection_id = await w.connected();
    await w.update(connection_id, { access: "read" });
    const ask = w.gwscli();
    await ask();
    await w.update(connection_id, { access: "write" });
    expect(w.google.scopes.get((await ask()).access_token!)).toContain(WRITE);
  });

  it("つないでいなければ、理由とつなぐ URL を返す", async () => {
    const w = await world();
    expect(await w.gwscli()()).toMatchObject({ status: 403, message: expect.stringMatching(new RegExp(`not connected.*${CONNECT_URL.replace("?", "\\?")}$`)) });
  });

  it("Google が更新を断ったら、つなぎ直す URL を返す", async () => {
    const w = await world();
    await w.connected();
    const ask = w.gwscli();
    w.now.ms += 58 * 60_000;
    w.google.live.clear();
    for (const _turn of ["断られた回", "次の回"]) expect(await ask()).toMatchObject({ status: 403, message: expect.stringContaining(CONNECT_URL) });
  });

  it.each(["つないだ", "つないでいない"])("公開のリポジトリを含むか、非公開と確かめられないプロジェクトでは、%sときも、つなぐ URL を出さずに理由だけを返す", async (state) => {
    const w = await world();
    if (state === "つないだ") await w.connected();
    w.publish("acme/other");
    for (const project_id of [OPEN_PRJ, PRJ_B]) {
      const given = await w.gwscli({ project_id })();
      expect(given).toMatchObject({ status: 403, message: expect.stringContaining("public repository") });
      expect(given.text).not.toMatch(/https?:|google-access/);
    }
  });

  it("公開のリポジトリを含むプロジェクトでも、本人が使うと選べば渡す", async () => {
    const w = await world();
    const connection_id = await w.connected();
    expect(await w.update(connection_id, { add_project_ids: [OPEN_PRJ] })).toEqual(CONNECTED);
    expect(await w.gwscli({ project_id: OPEN_PRJ })()).toMatchObject({ status: 200 });
  });

  it.each<[string, number, (w: World, connection_id: string) => unknown]>([
    ["切断した", 403, (w, connection_id) => w.remove(connection_id)],
    ["チームが止めた", 403, (w) => w.limit("stopped")],
    ["セッションを止めた", 401, (w) => stopSession(w)],
  ])("%s後は、次の要求から渡さない", async (_name, status, end) => {
    const w = await world();
    const connection_id = await w.connected();
    const ask = w.gwscli();
    expect((await ask()).status).toBe(200);
    await end(w, connection_id);
    const given = await ask();
    expect(given.status).toBe(status);
    expect(given.text).not.toContain("google-access");
  });

  it.each([
    ["種類", 404, ["connectors", "connectors.notion"]],
    ["コネクタの全体", 401, ["connectors.google_workspace"]],
  ])("%sのトグルが Off なら、入口が本物をそのまま動かす答え（%i）を返す", async (_name, status, on) => {
    const { proof, invoke } = setup({ on }).relayFor();
    expect((await invoke(`https://relay.example.com${GWSCLI_TOKEN_PATH}`, { method: "POST", headers: { authorization: `Bearer ${proof}` } })).status).toBe(status);
  });

  it("証明が違えば、401 だけを返す", async () => {
    const w = await world();
    await w.connected();
    expect(await w.gwscli()("Bearer wrong")).toEqual({ status: 401, text: "" });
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
