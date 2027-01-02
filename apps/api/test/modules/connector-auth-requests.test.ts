import type { Client } from "@modelcontextprotocol/client";
import { AUTH_WAIT_PATH } from "@nd-factory/contracts/connectors";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorLimitCodec } from "@nd-factory/contracts/rows/connectors";
import { connectionCodec, localSessionCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { AGENT, AI, AT, base, CONNECTED, HIM, ME, NOT_FOUND, OFF, OPEN_PRJ, SES_B, setup as connections, TEAM_B, TEAM_B_PRJ } from "./connection-harness.ts";
import { textsOf } from "./connector-harness.ts";
import { customWorld } from "./custom-harness.ts";
import { seedOldGoogle } from "./google-harness.ts";
import { fakeConnections } from "./machine-harness.ts";
import { INC, MCH, OWNER, PRJ, SES, TEAM, uuid } from "./world.ts";

// 認証の依頼（docs/nd-factory/connector-auth-requests.md）。セッションの AI は中継を通して呼び、本人は操作で読んで答える。
// 偽にするのは表の中身・KMS・相手・Lambda の呼び出しだけである

const ON = ["connectors", "connectors.notion", "connectors.figma"];
const REQUEST_ID = /car_[0-9a-f-]+/;

function setup(options: Parameters<typeof connections>[0] = { on: ON }) {
  const w = connections(options);
  const requests = async (by: Principal = ME) => (await w.read(by, "connector_auth_requests.list", {})).items as { request_id: string; connection_id: string | null; waiting: { session_id: string }[] }[];
  const waiting = async () => (await requests()).map((one) => one.waiting.map(({ session_id }) => session_id));
  const get = (request_id: string, by: Principal = ME) => w.read(by, "connector_auth_requests.get", { request_id });
  const decline = (request_id: string, by: Principal = ME) => w.read(by, "connector_auth_requests.decline", { request_id });
  /** 認証の要る呼び出しをして、依頼の ID を受け取る */
  const ask = async (client: Client) => REQUEST_ID.exec(await w.use(client))![0];
  /** 保存した行の列を、操作を通さずに変える */
  const change = (table: "local" | "connectors", sk: string, over: object) => w.table.seed(table, { ...w.table.rows(table).find((row) => String(row["sk"]).startsWith(sk))!, ...over } as never);
  const expire = () => change("connectors", "CONNECTION#", { state: "reauth_required" });
  /** セッションのオーガナイザーの会話を置く */
  const talk = (session_id: string, over: object = {}) =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session_id, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 30 * 86_400, ...over } as never));
  /** 会話へ送った文。セッションごと */
  const told = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#")).map(({ container_id, answers, origin }) => ({ session: container_id, text: (answers as string[])[0]!, origin })).sort((a, b) => String(a.session).localeCompare(String(b.session)));
  const notices = () => w.table.rows("notices").map(({ user_id, kind, target_id, connector }) => ({ user_id, kind, target_id, connector }));
  const end = (session_id: string) => change("local", `CONTAINER#${session_id}`, { state: "stopped" });
  return { ...w, requests, waiting, get, decline, ask, change, expire, talk, told, notices, end };
}

/** チームの止めた種類の行 */
const STOPPED = writeRow(connectorLimitCodec, { ...base, holder_id: TEAM, connector: "notion", limit: "stopped", updated_by: OWNER, updated_at: AT });

describe("依頼を作る", () => {
  it("2 つのセッションが同じ接続を使おうとすると、依頼は 1 件で、両方が並ぶ", async () => {
    const w = setup();
    const [a, b] = [await w.session(), await w.session({ session_id: SES_B })];
    const id = await w.ask(a);
    expect(await w.ask(b)).toBe(id);
    // 同じセッションが呼び直しても増えない
    expect(await w.ask(a)).toBe(id);
    const item = { request_id: id, connector: "notion", team_id: TEAM, connection_id: null, host: null, created_at: expect.any(String), waiting: [{ session_id: SES, asked_at: expect.any(String) }, { session_id: SES_B, asked_at: expect.any(String) }] };
    expect(await w.requests()).toEqual([item]);
    expect(await w.get(id)).toMatchObject({ ok: true, item });
  });

  it("2 つのセッションが同時に呼んでも、依頼は 1 件で、どちらも並ぶ", async () => {
    const w = setup();
    const clients = [await w.session(), await w.session({ session_id: SES_B })];
    const ids = await Promise.all(clients.map((client) => w.ask(client)));
    expect(new Set(ids).size).toBe(1);
    expect((await w.waiting()).map((one) => one.sort())).toEqual([[SES, SES_B].sort()]);
  });

  it("ツールの結果の文で依頼を出したことを返し、URL はフロントのものだけを書く。相手へは何も送らない", async () => {
    const w = setup();
    const result = await (await w.session()).callTool({ name: "connectors_call", arguments: { connector: "notion", tool: "notion-search", arguments: {} } });
    expect(result.isError).toBe(true);
    expect(textsOf(result)).toMatch(/authentication request was made.*car_/);
    const urls = textsOf(result).match(/https?:\/\/\S+/g)!;
    expect(urls.map((url) => new URL(url).origin)).toEqual(["https://app.example.com"]);
    expect(w.upstream.requests).toEqual([]);
  });

  it("切れていた接続と、呼び出しの途中で相手が断った接続は、つなぎ直す接続を指す依頼になる", async () => {
    for (const isKnown of [true, false]) {
      const w = setup();
      const connection = await w.connected();
      if (isKnown) w.expire();
      else {
        w.upstream.granted.clear();
        w.upstream.onToken = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      await w.ask(await w.session());
      expect(await w.requests()).toMatchObject([{ connection_id: connection, waiting: [{ session_id: SES }] }]);
    }
  });

  it("自分で足したコネクタの依頼は、つなぐ先のホストを持ち、接続を消すと出なくなる", async () => {
    const w = customWorld();
    const connection = await w.add({ project_ids: [PRJ] });
    w.accept(connection);
    w.table.seed("connectors", { ...w.rows("CONNECTION#")[0]!, state: "reauth_required" } as never);
    expect(await w.search(connection)).toMatch(REQUEST_ID);
    const items = async () => (await w.read(ME, "connector_auth_requests.list", {})).items;
    expect(await items()).toMatchObject([{ connection_id: connection, host: "mcp.example.com" }]);
    await w.remove(connection);
    expect(await items()).toEqual([]);
  });

  it("使えるものを調べるだけでは、依頼を作らない", async () => {
    const w = setup();
    expect(textsOf(await (await w.session()).callTool({ name: "connectors_list" }))).toContain("is not connected");
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
  });

  it("別のチームのセッションは、別の依頼になる", async () => {
    const w = setup();
    w.joinTeamB();
    await w.ask(await w.session());
    await w.ask(await w.session({ session_id: SES_B, project_id: TEAM_B_PRJ, team_id: TEAM_B }));
    expect((await w.waiting()).sort()).toEqual([[SES], [SES_B]].sort());
  });
});

describe("依頼を作らずに理由を返す", () => {
  const callFigma = async (client: Client) => textsOf(await client.callTool({ name: "connectors_call", arguments: { connector: "figma", tool: "figma-get-file", arguments: { file_key: "AbC123" } } }));
  type World = ReturnType<typeof setup>;
  it.each<[string, string, (w: World) => Promise<string>]>([
    ["チームが止めた種類", "stopped by the team", async (w) => (w.table.seed("connectors", STOPPED), w.use(await w.session()))],
    ["使わせないプロジェクト", "turned off by the user", async (w) => (await w.update(await w.connected(), { remove_project_ids: [PRJ] }), w.use(await w.session()))],
    ["つないでも使えない、公開のリポジトリを含むプロジェクト", "public repository", async (w) => w.use(await w.session({ project_id: OPEN_PRJ }))],
    ["チームがアプリを登録していない種類", "has not registered an app", async (w) => callFigma(await w.session())],
  ])("%s", async (_name, reason, call) => {
    const w = setup();
    const text = await call(w);
    expect(text).toContain(reason);
    expect(text).not.toMatch(REQUEST_ID);
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
  });

  it.each([["空なら作らない", undefined, 0], ["あれば作る", ["example.com"], 1]] as const)("会社を見分ける種類は、チームの会社のドメインが%s", async (_name, domains, count) => {
    const w = await seedOldGoogle({ state: "reauth_required", company_domain: "example.com" }, domains);
    const text = textsOf(await (await w.session()).callTool({ name: "connectors_call", arguments: { connector: "google_workspace", tool: "search_files", arguments: {} } }));
    expect(text.includes("domain_missing")).toBe(count === 0);
    expect(w.rows("AUTH_REQUEST#")).toHaveLength(count);
    expect(w.google.reached).toEqual([]);
  });
});

describe("依頼が終わる", () => {
  it("本人が認証すると依頼が消え、同じ呼び出しが通る", async () => {
    const w = setup();
    const client = await w.session();
    await w.ask(client);
    await w.connected();
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
    expect(await w.use(client)).toContain("page body");
  });

  it("認証を書く直前に待つセッションが増えても、依頼は残らない", async () => {
    const w = setup();
    await w.ask(await w.session());
    const other = await w.session({ session_id: SES_B });
    w.beforeWriting("connectors", "AUTH_REQUEST#", () => w.ask(other));
    await w.connected();
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
  });

  it("つないである接続をそのチームへ移すと、依頼が消える", async () => {
    const w = setup();
    w.joinTeamB();
    const connection = await w.connected({ team_id: TEAM_B });
    await w.ask(await w.session());
    expect(await w.update(connection, { team_id: TEAM })).toEqual(CONNECTED);
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
  });

  it("待つセッションがすべて終わると依頼が消え、次の呼び出しは新しい並びになる", async () => {
    const w = setup();
    const id = await w.ask(await w.session());
    await w.ask(await w.session({ session_id: SES_B }));
    w.end(SES);
    expect(await w.waiting()).toEqual([[SES_B]]);
    w.end(SES_B);
    expect(await w.requests()).toEqual([]);
    expect(await w.get(id)).toEqual(NOT_FOUND);
  });

  it("依頼の後にチームがその種類を止めると、出さない", async () => {
    const w = setup();
    await w.ask(await w.session());
    w.table.seed("connectors", STOPPED);
    expect(await w.requests()).toEqual([]);
  });
});

describe("今回は認証しない", () => {
  it("答えた後は、待っていたセッションから依頼が増えず、認証しないと答えたことが AI に返る", async () => {
    const w = setup();
    const client = await w.session();
    const id = await w.ask(client);
    expect(await w.decline(id)).toEqual({ ok: true, item: { request_id: id } });
    expect(await w.requests()).toEqual([]);
    const text = await w.use(client);
    expect(text).toContain("answered not to authenticate");
    expect(text).not.toMatch(REQUEST_ID);
    expect(await w.requests()).toEqual([]);
    // 送り直しても変わらない
    expect(await w.decline(id)).toMatchObject({ ok: true });
  });

  it("待っていなかったセッションからは新しい依頼になり、前の依頼への答えの送り直しでは消えない", async () => {
    const w = setup();
    const id = await w.ask(await w.session());
    await w.decline(id);
    const next = await w.ask(await w.session({ session_id: SES_B }));
    expect(next).not.toBe(id);
    expect(await w.decline(id)).toEqual(NOT_FOUND);
    expect(await w.waiting()).toEqual([[SES_B]]);
  });

  it("答えを書く直前に加わったセッションも、答えの中に入る", async () => {
    const w = setup();
    const id = await w.ask(await w.session());
    const other = await w.session({ session_id: SES_B });
    w.beforeWriting("connectors", "AUTH_REQUEST#", () => w.ask(other));
    expect(await w.decline(id)).toMatchObject({ ok: true });
    expect(await w.use(other)).toContain("answered not to authenticate");
  });

  it("本人が自分で認証すると解け、次に切れたときは、同じセッションから依頼が出る", async () => {
    const w = setup();
    const client = await w.session();
    await w.decline(await w.ask(client));
    await w.connected();
    expect(await w.use(client)).toContain("page body");
    w.expire();
    await w.ask(client);
    expect(await w.waiting()).toEqual([[SES]]);
  });
});

describe("本人へ通知する", () => {
  const NOTICE = { user_id: OWNER, kind: "connector_auth", connector: "notion" };

  it("依頼を新しく作ったときだけ 1 回通知し、今ある依頼に加わったときと、同じセッションが呼び直したときは通知しない", async () => {
    const w = setup();
    const a = await w.session();
    const id = await w.ask(a);
    await w.ask(await w.session({ session_id: SES_B }));
    await w.ask(a);
    expect(w.notices()).toEqual([{ ...NOTICE, target_id: id }]);
  });

  it("2 つのセッションが同時に呼んでも、通知は 1 回である", async () => {
    const w = setup();
    const clients = [await w.session(), await w.session({ session_id: SES_B })];
    await Promise.all(clients.map((client) => w.ask(client)));
    expect(w.notices()).toHaveLength(1);
  });

  it("「今回は認証しない」の後に、別のセッションから作り直した依頼は、もう一度通知する", async () => {
    const w = setup();
    const first = await w.ask(await w.session());
    await w.decline(first);
    const next = await w.ask(await w.session({ session_id: SES_B }));
    expect(w.notices().map(({ target_id }) => target_id).sort()).toEqual([first, next].sort());
  });

  it("依頼を作らない相手では、通知もしない", async () => {
    const w = setup();
    w.table.seed("connectors", STOPPED);
    await w.use(await w.session());
    expect(w.notices()).toEqual([]);
  });
});

describe("待っていたセッションの会話へ伝える", () => {
  const AUTHENTICATED = { text: "Notion の認証が済みました。続きを進めてください。", origin: "connector_auth" };
  async function twoWaiting(w: ReturnType<typeof setup>) {
    for (const session_id of [SES, SES_B]) w.talk(session_id);
    const id = await w.ask(await w.session());
    await w.ask(await w.session({ session_id: SES_B }));
    return id;
  }

  it("2 つのセッションの依頼は 1 件で、本人が認証すると両方の会話に 1 つずつ届き、依頼が消え、PC を起こす", async () => {
    const connections = fakeConnections();
    const w = setup({ on: ON, connections });
    w.table.seed("local", writeRow(connectionCodec, { ...base, user_id: OWNER, machine_id: MCH, connection_id: "ws-1", connected_at: AT, expire_at: Math.floor(w.now.ms / 1000) + 7200 } as never));
    await twoWaiting(w);
    expect(await w.waiting()).toEqual([[SES, SES_B]]);
    await w.connected();
    expect(w.told()).toEqual([SES, SES_B].sort().map((session) => ({ session, ...AUTHENTICATED })));
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
    expect(connections.posted).toEqual([{ connectionId: "ws-1", data: JSON.stringify({ type: "input" }) }]);
  });

  it("つないである接続をそのチームへ移したときも届く", async () => {
    const w = setup();
    w.joinTeamB();
    const connection = await w.connected({ team_id: TEAM_B });
    await twoWaiting(w);
    expect(await w.update(connection, { team_id: TEAM })).toEqual(CONNECTED);
    expect(w.told()).toHaveLength(2);
  });

  it("認証を書く直前に待ち始めたセッションにも届き、先に待っていたセッションへ二重には届かない", async () => {
    const w = setup();
    for (const session_id of [SES, SES_B]) w.talk(session_id);
    await w.ask(await w.session());
    const other = await w.session({ session_id: SES_B });
    w.beforeWriting("connectors", "AUTH_REQUEST#", () => w.ask(other));
    await w.connected();
    expect(w.told().map(({ session }) => session)).toEqual([SES, SES_B].sort());
  });

  it("「今回は認証しない」と答えると、両方の会話にその答えが届く。答えの送り直しと、後の認証では、もう届かない", async () => {
    const w = setup();
    const id = await twoWaiting(w);
    await w.decline(id);
    const text = "Notion の認証の依頼について: 利用者が、今回は認証しないと答えました。この種類を使わずに進めるか、できないことを伝えてください";
    const answers = [SES, SES_B].sort().map((session) => ({ session, text, origin: "connector_auth" }));
    expect(w.told()).toEqual(answers);
    await w.decline(id);
    await w.connected();
    expect(w.told()).toEqual(answers);
  });

  it("待っていないセッションと、終わったセッションには届かず、一時停止のセッションには届く", async () => {
    const w = setup();
    const SES_C = `ses_${uuid(0x53)}` as const;
    await twoWaiting(w);
    w.session({ session_id: SES_C });
    w.talk(SES_C);
    w.end(SES);
    w.change("local", `CONTAINER#${SES_B}`, { state: "paused" });
    await w.connected();
    expect(w.told().map(({ session }) => session)).toEqual([SES_B]);
  });

  it("自分で足したコネクタは、つなぐ先のホストの名前で届く", async () => {
    const w = customWorld();
    const connection = await w.add({ project_ids: [PRJ] });
    w.accept(connection);
    w.table.seed("connectors", { ...w.rows("CONNECTION#")[0]!, state: "reauth_required" } as never);
    const id = REQUEST_ID.exec(await w.search(connection))![0];
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 30 * 86_400 } as never));
    await w.read(ME, "connector_auth_requests.decline", { request_id: id });
    const sent = w.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));
    expect(sent.map(({ answers }) => (answers as string[])[0])).toEqual([expect.stringMatching(/^mcp\.example\.com の認証の依頼について/)]);
  });
});

describe("待つセッションがすべて終わった依頼を片付ける", () => {
  it("1 つでも残る間は消さず、すべて終わると、定期の処理が依頼の行を消す", async () => {
    const w = setup();
    await w.ask(await w.session());
    await w.ask(await w.session({ session_id: SES_B }));
    w.end(SES);
    await w.purge();
    expect(w.rows("AUTH_REQUEST#")).toHaveLength(1);
    w.end(SES_B);
    await w.purge();
    expect(w.rows("AUTH_REQUEST#")).toEqual([]);
  });

  it.each(["paused", "stopping", "resuming"])("待つセッションが、続きへ戻る途中（%s）なら消さない", async (state) => {
    const w = setup();
    await w.ask(await w.session());
    w.change("local", `CONTAINER#${SES}`, { state });
    await w.purge();
    expect(w.rows("AUTH_REQUEST#")).toHaveLength(1);
  });

  it("「今回は認証しない」の答えは、待つセッションがすべて終わっても残す", async () => {
    const w = setup();
    const client = await w.session();
    await w.decline(await w.ask(client));
    await w.ask(await w.session({ session_id: SES_B }));
    w.end(SES_B);
    await w.purge();
    expect(w.rows("AUTH_REQUEST#")).toMatchObject([{ waiting: [], declined_session_ids: [SES] }]);
    expect(await w.use(client)).toContain("answered not to authenticate");
  });
});

describe("ワーカーが依頼の状態を聞く", () => {
  /** セッションの Claude Code と、そのセッションの証明で状態を聞く口（nd-connect --wait が呼ぶもの） */
  async function waiter(w: ReturnType<typeof setup>, over: Parameters<typeof w.session>[0] = {}) {
    const client = await w.session(over);
    const { proof, invoke } = w.relayFor(over);
    const status = async (id: string, connector?: string, init: RequestInit = { headers: { authorization: `Bearer ${proof}` } }) => {
      const response = await invoke(`https://relay.example.com${AUTH_WAIT_PATH}${id}${connector === undefined ? "" : `?connector=${connector}`}`, init);
      const text = await response.text();
      return { status: response.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
    };
    return { client, status };
  }
  const given = (state: string) => ({ status: 200, body: { state, connector: "notion", url: "https://app.example.com/me?item=plugins" } });
  const NONE = { status: 404, body: null };

  it("ツールの結果の文が、依頼の ID と待つコマンドを伝える", async () => {
    const w = setup();
    const text = await w.use(await w.session());
    expect(text).toContain(`nd-connect --wait ${w.rows("AUTH_REQUEST#")[0]!["request_id"] as string}`);
  });

  it("待つ間は waiting、本人が認証すると done になる。答えに、フロントの URL のほかは載せない", async () => {
    const w = setup();
    const { client, status } = await waiter(w);
    const id = await w.ask(client);
    expect(await status(id)).toEqual(given("waiting"));
    expect(await status(id, "notion")).toEqual(given("waiting"));
    await w.connected();
    expect(await status(id, "notion")).toEqual(given("done"));
  });

  it("「今回は認証しない」は、ほかのセッションが新しい依頼を作った後も declined と答える", async () => {
    const w = setup();
    const { client, status } = await waiter(w);
    const id = await w.ask(client);
    await w.decline(id);
    expect(await status(id, "notion")).toEqual(given("declined"));
    expect(await w.ask(await w.session({ session_id: SES_B }))).not.toBe(id);
    expect(await status(id, "notion")).toEqual(given("declined"));
  });

  it("待っていないセッションには、在る依頼も無い依頼も同じに答える", async () => {
    const w = setup();
    const id = await w.ask(await w.session());
    const { status } = await waiter(w, { session_id: SES_B });
    for (const asked of [id, `car_${uuid(9)}`]) {
      expect(await status(asked)).toEqual(NONE);
      expect(await status(asked, "notion")).toEqual(NONE);
    }
  });

  it("別のチームのセッションの依頼は、無いものとする", async () => {
    const w = setup();
    w.joinTeamB();
    const id = await w.ask(await w.session());
    expect(await (await waiter(w, { session_id: SES_B, project_id: TEAM_B_PRJ, team_id: TEAM_B })).status(id, "notion")).toEqual(NONE);
  });

  it("待つ間にチームがその種類を止めると、待たせずに、無いものとする", async () => {
    const w = setup();
    const { client, status } = await waiter(w);
    const id = await w.ask(client);
    w.table.seed("connectors", STOPPED);
    expect(await status(id, "notion")).toEqual(NONE);
  });

  it("証明が無いか、セッションが終わっていれば 401 で断る", async () => {
    const w = setup();
    const { client, status } = await waiter(w);
    const id = await w.ask(client);
    expect((await status(id, undefined, {})).status).toBe(401);
    w.end(SES);
    expect((await status(id)).status).toBe(401);
  });
});

describe("だれに見せるか", () => {
  it.each([["ほかの人", HIM], ["ミッションのセッションの AI", AI], ["委任した AI", AGENT]] as const)("%sには、依頼が在ることを見せず、答えさせない", async (_name, by) => {
    const w = setup();
    const id = await w.ask(await w.session());
    expect(await w.get(id, by)).toEqual(NOT_FOUND);
    expect(JSON.stringify(await w.read(by, "connector_auth_requests.list", {}))).not.toContain(id);
    expect(await w.decline(id, by)).not.toMatchObject({ ok: true });
    expect(await w.waiting()).toEqual([[SES]]);
  });

  it("トグル connectors が Off の人には、どの操作も使えないと答える", async () => {
    const w = setup({ on: ["connectors.notion"] });
    const id = `car_${uuid(1)}`;
    for (const result of [await w.read(ME, "connector_auth_requests.list", {}), await w.get(id), await w.decline(id)]) expect(result).toEqual(OFF);
  });

  it("依頼の後にトグル connectors が Off になった人には、通知も会話への知らせも増えない", async () => {
    const w = setup({ on: ["connectors.notion"] });
    w.table.seed("connectors", (await rowOf()) as never);
    w.talk(SES);
    await expect(w.session()).rejects.toThrow();
    const request = w.rows("AUTH_REQUEST#")[0]!;
    await w.decline(request["request_id"] as string);
    expect(await w.connect()).toEqual(OFF);
    expect([w.notices(), w.told()]).toEqual([[], []]);
  });

  it("種類のトグルが Off の依頼は、無いものとする", async () => {
    const w = setup({ on: ["connectors", "connectors.figma"] });
    w.table.seed("connectors", (await rowOf()) as never);
    expect(await w.requests()).toEqual([]);
  });
});

/** Notion の依頼の行 1 つ */
async function rowOf() {
  const w = setup();
  await w.ask(await w.session());
  return w.rows("AUTH_REQUEST#")[0]!;
}
