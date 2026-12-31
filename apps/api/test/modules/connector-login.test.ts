import type { Client } from "@modelcontextprotocol/client";
import type { ConnectorBrowserAnswer, ConnectorBrowserRequest, ServiceCookie } from "@nd-factory/contracts/connector-login";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConnectionWriterOf, connectorLoginCodec, connectorLoginKey, connectorTurnCodec } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it, vi } from "vitest";
import { createConnectorBrowser } from "../../src/entries/connector-browser.ts";
import { purgeConnectors } from "../../src/modules/connectors/purge.ts";
import { AGENT, AI, AT, base, HIM, ME, NOT_FOUND, OFF, setup as connections, TAKEN } from "./connection-harness.ts";
import { CNN, nextTurn, textsOf } from "./connector-harness.ts";
import { OWNER, refusal, type Result } from "./world.ts";

// ログインの型のコネクタ（docs/nd-factory/connectors.md の「ログインの型」）。証明・中継・確認・表・記録は本物の部品で、偽にするのは表の中身・KMS・
// ブラウザーの関数だけである。種類の宣言は、トグルの定義にある id を借りた、テストの中だけのもの

vi.mock("../../../../packages/contracts/data/connectors.json", () => ({
  default: [
    {
      id: "notion",
      name: { ja: "作り物の勤怠", en: "Fake HR" },
      use: { ja: "勤怠を見る", en: "See attendance" },
      type: "login",
      origin: "https://hr.example.com",
      tools: [
        { name: "list-records", access: "read", label: { ja: "見る", en: "List" }, description: "List my records", input_schema: { type: "object", properties: { month: { type: "string" } } } },
        { name: "submit", access: "write", label: { ja: "申請する", en: "Submit" }, description: "Submit a request", input_schema: { type: "object" } },
      ],
      flag: "connectors.notion",
    },
  ],
}));

const MINUTE = 60_000;
const cookie = (value: string, domain = "hr.example.com"): ServiceCookie => ({ name: "sid", value, domain, path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" });
const GOOGLE = cookie("google-secret-cookie", ".google.com");

/** 作り物のサービス。使うたびに Cookie を替え、今の Cookie でなければ認証のページへ移す */
function fakeService() {
  const service = {
    valid: "session-secret-0",
    calls: [] as ConnectorBrowserRequest[],
    running: 0,
    mostRunning: 0,
    // 手順の途中に割り込む。返した答えを、いつもの答えの代わりにする
    during: async (): Promise<ConnectorBrowserAnswer | undefined> => undefined,
  };
  const browser = async (request: ConnectorBrowserRequest): Promise<ConnectorBrowserAnswer> => {
    service.calls.push(request);
    service.running += 1;
    service.mostRunning = Math.max(service.mostRunning, service.running);
    try {
      for (let turn = 0; turn < 20; turn += 1) await nextTurn();
      if (request.cookies.every(({ value }) => value !== service.valid)) return { outcome: "signed_out" };
      service.valid = `session-secret-${service.calls.length}`;
      return (await service.during()) ?? { outcome: "done", result: { records: ["9:00"] }, cookies: [cookie(service.valid), GOOGLE] };
    } finally {
      service.running -= 1;
    }
  };
  return { service, browser };
}

async function setup({ access = "write", hasBrowser = true, on, wait }: { access?: "read" | "write"; hasBrowser?: boolean; on?: readonly string[]; wait?: (ms: number) => Promise<unknown> } = {}) {
  const { service, browser } = fakeService();
  const w = connections({ ...(hasBrowser ? { browser } : {}), ...(on === undefined ? {} : { on }), ...(wait === undefined ? {} : { wait }) });
  const connection = { ...base, connection_id: CNN, holder_id: OWNER, connector: "notion", app: { kind: "login" }, access, state: "connected", connected_at: AT, updated_at: AT } as const;
  const ref = { holder_id: OWNER, connector: "notion", target_id: CNN } as const;
  const logIn = async (value: string) => {
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({}), { ...connection, version: 1 + (w.row(CNN)?.version ?? 0) }));
    w.table.seed("connectors", writeRow(connectorLoginCodec, { ...base, connection_id: CNN, holder_id: OWNER, ciphertext: await w.cipher.sealCookies([cookie(value)], ref), updated_at: AT }));
  };
  await logIn(service.valid);
  const loginRow = () => w.table.row("connectors", connectorLoginKey({ holder_id: OWNER, connection_id: CNN }));
  const savedCookies = async () => (await w.cipher.openCookies(loginRow()!["ciphertext"] as Uint8Array, ref)).map(({ value }) => value);
  const client = await w.session();
  const seen: string[] = [];
  const call = async (args: Record<string, unknown>, by: Client = client) => {
    const result = await by.callTool({ name: "connectors_call", arguments: args });
    seen.push(JSON.stringify(result));
    return { isError: result.isError === true, text: textsOf(result) };
  };
  const list = () => call({ connector: "notion", tool: "list-records", arguments: { month: "2026-12" } });
  const submit = () => call({ connector: "notion", tool: "submit", arguments: { days: 1 } });
  /** 書く道具を呼び、本人が「行う」と答えた確認の ID を返す */
  const approved = async () => {
    const confirmation_id = /cnf_[0-9a-f-]+/.exec((await submit()).text)![0];
    expect(await w.read(ME, "connector_confirmations.answer", { confirmation_id, answer: "approve" })).toMatchObject({ ok: true });
    return confirmation_id;
  };
  const outcomes = () => w.table.rows("audit").filter((row) => row["operation"] === "connectors.call").map((row) => (row["connector"] as { outcome: string }).outcome);
  return { ...w, service, client, seen, call, list, submit, approved, logIn, loginRow, savedCookies, outcomes };
}

describe("読む道具", () => {
  it("宣言の説明と引数の形を一覧に出し、呼ぶと決めた項目だけが返る", async () => {
    const w = await setup();
    const { tools } = await w.client.listTools();
    expect(tools.find(({ name }) => name === "notion__list-records")).toMatchObject({ description: "List my records", inputSchema: { properties: { month: { type: "string" } } } });
    expect(await w.list()).toEqual({ isError: false, text: expect.stringContaining('{"records":["9:00"]}') });
    expect(w.service.calls).toMatchObject([{ connector: "notion", tool: "list-records", arguments: { month: "2026-12" } }]);
    // 相手の MCP サーバーへは何も送らない
    expect(w.upstream.requests).toEqual([]);
    expect(w.outcomes()).toEqual(["done"]);
  });

  it("使うたびに替わった Cookie を保存し直し、続けて使える。認証の側の Cookie は保存しない", async () => {
    const w = await setup();
    for (const n of [1, 2, 3]) {
      expect(await w.list()).toMatchObject({ isError: false });
      expect(await w.savedCookies()).toEqual([`session-secret-${n}`]);
    }
  });

  it("並べて呼んでも、1 回ずつ順に使う", async () => {
    const w = await setup();
    const results = await Promise.all([w.list(), w.list(), w.list()]);
    expect(results.map(({ isError }) => isError)).toEqual([false, false, false]);
    expect([w.service.calls.length, w.service.mostRunning]).toEqual([3, 1]);
    expect(w.rows("TURN#")).toEqual([]);
  });

  it("結果に Cookie が混ざっても、答え・ログ・操作の記録・表のどこにも出ない", async () => {
    const w = await setup();
    w.service.during = async () => ({ outcome: "done", result: { page: `old session-secret-0 new ${w.service.valid}` }, cookies: [cookie(w.service.valid), GOOGLE] });
    expect((await w.list()).text).toContain("old [redacted] new [redacted]");
    w.service.during = async () => ({ outcome: "unreadable", cookies: [cookie(w.service.valid)] });
    await w.list();
    w.service.during = async () => {
      throw new Error(`failed with ${w.service.valid}`);
    };
    await w.list();
    const everything = JSON.stringify([w.seen, w.lines, w.table.rows("audit"), w.table.rows("connectors")]);
    expect(everything).not.toMatch(/session-secret|google-secret/);
    expect(w.outcomes()).toEqual(["done", "failed", "failed"]);
  });
});

describe("読めないとき", () => {
  it("引数の形に合わない値は、ブラウザーを動かさずに断る", async () => {
    const w = await setup();
    expect(await w.call({ connector: "notion", tool: "list-records", arguments: { month: 12 } })).toEqual({ isError: true, text: expect.stringContaining("do not match the input_schema") });
    expect(w.service.calls).toEqual([]);
    expect(w.rows("TURN#")).toEqual([]);
  });

  it("ログインが切れたら「再ログイン」を返し、つなぎ直すまでブラウザーを動かさない", async () => {
    const w = await setup();
    w.service.valid = "session-secret-other";
    const expired = { isError: true, text: expect.stringMatching(/log in again at https:\/\/app\.example\.com\/me/) };
    expect(await w.list()).toEqual(expired);
    expect(w.row(CNN)).toMatchObject({ state: "reauth_required" });
    expect(await w.list()).toEqual(expired);
    expect(w.service.calls).toHaveLength(1);
    expect(w.outcomes()).toEqual(["reauth_required", "reauth_required"]);

    await w.logIn(w.service.valid);
    expect(await w.list()).toMatchObject({ isError: false });
  });

  it("順番を待つ間にログインが切れたら、待っていた呼び出しも切れた Cookie を使わない", async () => {
    const w = await setup();
    w.service.valid = "session-secret-other";
    const results = await Promise.all([w.list(), w.list()]);
    expect(results.map(({ text }) => text.includes("log in again"))).toEqual([true, true]);
    expect(w.service.calls).toHaveLength(1);
  });

  it("ページの形が変わったら、空の一覧でなく「読めません」と返し、替わった Cookie は保存する", async () => {
    const w = await setup();
    w.service.during = async () => ({ outcome: "unreadable", cookies: [cookie(w.service.valid)] });
    expect(await w.list()).toEqual({ isError: true, text: expect.stringContaining("cannot read the page") });
    expect(await w.savedCookies()).toEqual(["session-secret-1"]);
    expect(w.lines.join()).toContain("ページの形が変わり");
  });

  it("手順が答えずに終わったら、印が切れるまで待ってから次を動かす", async () => {
    const waited = { ms: 0 };
    const w = await setup({ wait: async (ms) => void ((waited.ms += ms), (w.now.ms += ms)) });
    w.service.during = async () => {
      throw new Error("timeout");
    };
    expect(await w.list()).toEqual({ isError: true, text: expect.stringContaining("could not be reached") });
    w.service.during = async () => undefined;
    await w.logIn(w.service.valid);
    expect(await w.list()).toMatchObject({ isError: false });
    // 手順を待つ期限（60 秒）より長く待つ
    expect(waited.ms).toBeGreaterThan(MINUTE);
  });

  it("待っても順番が来なければ、動かさずに、使用中だと返す", async () => {
    const w = await setup({ wait: async (ms) => void (w.now.ms += ms) });
    w.table.seed("connectors", writeRow(connectorTurnCodec, { ...base, holder_id: OWNER, connector: "notion", expires_at: new Date(w.now.ms + 10 * MINUTE).toISOString(), expire_at: 1_900_000_000 }));
    expect(await w.list()).toEqual({ isError: true, text: expect.stringContaining("busy") });
    expect(w.service.calls).toEqual([]);
  });

  it("ブラウザーの関数が無ければ使えないと答え、書く道具の確認も本人に求めない", async () => {
    const w = await setup({ hasBrowser: false });
    for (const call of [w.list, w.submit]) expect(await call()).toEqual({ isError: true, text: expect.stringContaining("cannot be used in this installation") });
    expect(w.rows("CONFIRMATION#")).toEqual([]);
  });
});

describe("書く道具", () => {
  it("本人が「行う」と答えるまで動かさず、答えた後に 1 回だけ、確認した値のまま動かす", async () => {
    const w = await setup();
    const waiting = await w.submit();
    expect(waiting.text).toContain("Nothing has been sent to Fake HR yet");
    await w.call({ confirmation_id: /cnf_[0-9a-f-]+/.exec(waiting.text)![0] });
    expect(w.service.calls).toEqual([]);

    const id = await w.approved();
    expect(w.service.calls).toEqual([]);
    expect(await w.call({ confirmation_id: id })).toMatchObject({ isError: false });
    expect(await w.call({ confirmation_id: id })).toMatchObject({ isError: true, text: expect.stringContaining("already used") });
    expect(w.service.calls).toMatchObject([{ tool: "submit", arguments: { days: 1 } }]);
  });

  it("読むだけの接続では、確認も作らずに断る", async () => {
    const w = await setup({ access: "read" });
    expect(await w.submit()).toMatchObject({ isError: true });
    expect([w.rows("CONFIRMATION#"), w.service.calls]).toEqual([[], []]);
  });

  it("書いた後のページを読めなければ、書けたかもしれないことも返す", async () => {
    const w = await setup();
    w.service.during = async () => ({ outcome: "unreadable", cookies: [cookie(w.service.valid)] });
    const { text } = await w.call({ confirmation_id: await w.approved() });
    expect(text).toMatch(/cannot read the page[^]*may have reached the service/);
  });
});

describe("止める・消す", () => {
  it("種類のトグルを Off にすると、次の呼び出しから、確認済みの書き込みも動かない", async () => {
    const w = await setup();
    const id = await w.approved();
    w.table.seed("saas", writeRow(globalFlagCodec, { ...base, version: 2, name: "connectors.notion", on: false, updated_at: AT }));
    for (const result of [await w.list(), await w.submit(), await w.call({ confirmation_id: id })]) expect(result.isError).toBe(true);
    expect(JSON.stringify(await w.client.listTools())).not.toContain("notion__");
    expect(w.service.calls).toEqual([]);
  });

  it("本人が切断すると、接続と一緒に Cookie の行も消える", async () => {
    const w = await setup();
    expect(await w.remove(CNN)).toMatchObject({ ok: true });
    expect([w.rows("CONNECTION#"), w.rows("LOGIN#"), w.upstream.requests]).toEqual([[], [], []]);
  });

  it("手順の途中で切断しても、終わった後に Cookie の行を作り直さない", async () => {
    const w = await setup();
    w.service.during = async () => void (await w.remove(CNN)) as undefined;
    await w.list();
    expect(w.loginRow()).toBeUndefined();
  });

  it("退会した人の Cookie の行を、定期の削除が消す。居る人のものは残す", async () => {
    const w = await setup();
    const purge = () => purgeConnectors({ db: w.db, cipher: w.cipher, clock: w.clock, log: w.log }, () => false);
    await purge();
    expect(w.loginRow()).toBeDefined();
    w.table.remove("users", { pk: `USER#${OWNER}`, sk: "USER" });
    await purge();
    expect([w.rows("CONNECTION#"), w.rows("LOGIN#")]).toEqual([[], []]);
  });
});

describe("ブラウザーの関数を呼ぶ口", () => {
  const request: ConnectorBrowserRequest = { connector: "notion", tool: "list-records", arguments: {}, cookies: [cookie("session-secret-0")] };
  const browserThat = (output: { FunctionError?: string; answer: unknown }) => {
    const sent: { FunctionName?: string; Payload?: Uint8Array }[] = [];
    const client = { send: async ({ input }: { input: (typeof sent)[number] }) => (sent.push(input), { FunctionError: output.FunctionError, Payload: new TextEncoder().encode(JSON.stringify(output.answer)) }) };
    return { sent, browser: createConnectorBrowser("acme-test-browser-fn", client as never)! };
  };

  it("名前の環境変数が無ければ、口を作らない", () => {
    for (const name of [undefined, ""]) expect(createConnectorBrowser(name, { send: async () => undefined } as never)).toBeUndefined();
  });

  it("要求をそのまま渡し、答えを返す", async () => {
    const { sent, browser } = browserThat({ answer: { outcome: "signed_out" } });
    expect(await browser(request)).toEqual({ outcome: "signed_out" });
    expect(sent.map(({ FunctionName, Payload }) => [FunctionName, JSON.parse(new TextDecoder().decode(Payload))])).toEqual([["acme-test-browser-fn", request]]);
  });

  it("関数が失敗するか、決めた形でない答えなら投げる。失敗の中身は写さない", async () => {
    await expect(browserThat({ FunctionError: "Unhandled", answer: { errorMessage: "session-secret-0" } }).browser(request)).rejects.toThrow(/^ブラウザーの関数が失敗した$/);
    await expect(browserThat({ answer: { outcome: "done", result: "page text" } }).browser(request)).rejects.toThrow();
  });
});

describe("つなぐ・再ログイン", () => {
  /** 本人の Chrome から Cookie を渡す前の世界。サービスの今の Cookie は service.valid */
  async function start({ on }: { on?: readonly string[] } = {}) {
    const { service, browser } = fakeService();
    const w = connections({ browser, ...(on === undefined ? {} : { on }) });
    const connect = (item: object = {}, by = ME) => w.call(by, "connections.login", { connector: "notion", cookies: [cookie(service.valid), GOOGLE], ...item });
    const connected = async () => {
      const result = await connect();
      expect(result).toMatchObject({ ok: true, item: { connector: "notion", state: "connected", version: 1 } });
      return result.item["connection_id"] as string;
    };
    const saved = async () => {
      const [row] = w.rows("LOGIN#");
      return w.cipher.openCookies(row!["ciphertext"] as Uint8Array, { holder_id: OWNER, connector: "notion", target_id: row!["connection_id"] as typeof CNN });
    };
    const client = await w.session();
    const list = async () => {
      const result = await client.callTool({ name: "connectors_call", arguments: { connector: "notion", tool: "list-records", arguments: {} } });
      return { isError: result.isError === true, text: textsOf(result) };
    };
    return { ...w, service, connections: w.list, connect, connected, saved, list };
  }

  it("サービスの Cookie でつなぐと使え、切れた後にもう一度渡すと、同じ接続のまま使える", async () => {
    const w = await start();
    const connection_id = await w.connected();
    expect(await w.connections()).toMatchObject([{ connection_id, access: "read", state: "connected" }]);
    expect(await w.list()).toMatchObject({ isError: false });

    w.service.valid = "session-secret-other";
    expect(await w.list()).toMatchObject({ isError: true, text: expect.stringContaining("log in again") });
    expect(await w.connections()).toMatchObject([{ connection_id, state: "reauth_required" }]);
    expect(await w.connect({ connection_id })).toMatchObject({ ok: true, item: { connection_id, state: "connected" } });
    expect(await w.list()).toMatchObject({ isError: false });
    expect(await w.connections()).toHaveLength(1);
  });

  it("宣言のオリジンの Cookie だけを、暗号文で保存する。値は応答・ログ・操作の記録・冪等の記録・表のどこにも出ない", async () => {
    const w = await start();
    const connection_id = await w.connected();
    expect(await w.saved()).toEqual([cookie("session-secret-0")]);
    const answers: Result[] = [await w.connect({ connection_id }), await w.connect()];
    const out = JSON.stringify([answers, await w.connections(), w.lines, ...["audit", "connectors", "idempotency"].map((table) => w.table.rows(table as "audit"))]);
    expect(out).not.toMatch(/session-secret|google-secret/);
    const plain = Buffer.from(w.rows("LOGIN#")[0]!["ciphertext"] as Uint8Array).toString("latin1");
    expect(plain).not.toMatch(/session-secret|google-secret/);
  });

  it("サービスの Cookie が 1 つも無ければ、何も作らずに断る", async () => {
    const w = await start();
    expect(await w.connect({ cookies: [GOOGLE] })).toEqual(refusal(400, "item_invalid"));
    expect([w.held(), w.rows("LOGIN#")]).toEqual([[], []]);
  });

  it("委任とミッションの証明からはつなげず、ほかの人の接続もつなぎ直せない", async () => {
    const w = await start();
    for (const by of [AGENT, AI]) expect(await w.connect({}, by)).toMatchObject({ status: 403 });
    expect([w.held(), w.rows("LOGIN#")]).toEqual([[], []]);
    const connection_id = await w.connected();
    expect(await w.connect({ connection_id }, HIM)).toEqual(NOT_FOUND);
  });

  it("種類のトグルが Off なら断る", async () => {
    const w = await start({ on: ["connectors", "connectors.figma"] });
    expect(await w.connect()).toEqual(OFF);
    expect([w.held(), w.rows("LOGIN#")]).toEqual([[], []]);
  });

  it("同じアカウントグループに 2 つ目は作らず、許可のページへ移る操作ではつなげない", async () => {
    const w = await start();
    await w.connected();
    expect(await w.connect()).toEqual(TAKEN);
    expect(await w.start()).toEqual(refusal(400, "item_invalid"));
    expect(w.rows("LOGIN#")).toHaveLength(1);
  });

  it("手順の間に再ログインすると、手順が替えた Cookie で上書きしない", async () => {
    const w = await start();
    const connection_id = await w.connected();
    w.service.during = async () => {
      expect(await w.connect({ connection_id, cookies: [cookie("session-secret-fresh")] })).toMatchObject({ ok: true });
      return undefined;
    };
    await w.list();
    expect(await w.saved()).toEqual([cookie("session-secret-fresh")]);
  });
});
