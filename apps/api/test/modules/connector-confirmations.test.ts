import type { Client } from "@modelcontextprotocol/client";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConfirmationKey, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorLimitCodec } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { FLAG_CACHE_MS } from "../../src/modules/saas/flags.ts";
import { AGENT, AI, AT, base, HIM, ME, MISSION, NOT_FOUND, OFF, OPEN_PRJ, PRJ_B, SCOPE, SES_B, setup as connections, TEAM_B } from "./connection-harness.ts";
import { STORED, textsOf } from "./connector-harness.ts";
import { delegation, OWNER, PRJ, refusal, SES, TEAM, uuid } from "./world.ts";

// 書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）。セッションの AI は中継を通して呼び、本人は操作で読んで答える。
// 偽にするのは表の中身・KMS・相手（Notion）・Lambda の呼び出しだけである

const MINUTE = 60_000;
const ARGS = { page_id: "page-1", new_str: "secret-body を書く" };
const MISMATCH = refusal(409, "state_mismatch");

async function setup({ access = "write" as "read" | "write", on }: { access?: "read" | "write"; on?: readonly string[] } = {}) {
  const w = connections(on === undefined ? {} : { on });
  const connection = await w.connected();
  /** 本人が書く範囲を選ぶ */
  const setAccess = async (value: "read" | "write") => expect(await w.update(connection, { access: value })).toMatchObject({ ok: true });
  if (access === "write") await setAccess(access);
  const client = await w.session();
  const call = async (args: object, by: Client = client) => {
    const result = await by.callTool({ name: "connectors_call", arguments: args as Record<string, unknown> });
    return { isError: result.isError === true, text: textsOf(result) };
  };
  const write = (args: Record<string, unknown> = ARGS) => call({ connector: "notion", tool: "notion-update-page", arguments: args });
  /** 書く道具を呼び、確認の ID を受け取る */
  const ask = async (args?: Record<string, unknown>) => /cnf_[0-9a-f-]+/.exec((await write(args)).text)![0];
  const send = (confirmation_id: string, by?: Client) => call({ confirmation_id }, by);
  const waiting = async (by: Principal = ME) => (await w.read(by, "connector_confirmations.list", {})).items;
  const get = (confirmation_id: string, by: Principal = ME) => w.read(by, "connector_confirmations.get", { confirmation_id });
  const answer = (confirmation_id: string, value: "approve" | "decline" = "approve", by: Principal = ME) => w.read(by, "connector_confirmations.answer", { confirmation_id, answer: value });
  const stateOf = (confirmation_id: string) => w.table.row("connectors", connectorConfirmationKey({ holder_id: OWNER, confirmation_id: confirmation_id as `cnf_${string}` }))?.["state"];
  const outcomes = () => w.table.rows("audit").filter((row) => row["operation"] === "connectors.call").map((row) => (row["connector"] as { outcome: string }).outcome);
  return { ...w, connection, client, setAccess, call, write, ask, send, waiting, get, answer, stateOf, outcomes };
}

describe("書く道具を呼ぶ", () => {
  it("本人が「行う」と答えるまで相手へ届かず、答えた後に AI が確認の ID を渡すと、保存した値のまま届く", async () => {
    const w = await setup();
    const id = await w.ask();
    expect(await w.send(id)).toMatchObject({ isError: false, text: expect.stringContaining("Still waiting") });
    expect(w.upstream.calls).toEqual([]);

    expect(await w.answer(id)).toMatchObject({ ok: true, item: { confirmation_id: id, state: "approved" } });
    // 答えただけでは送らない
    expect(w.upstream.calls).toEqual([]);
    expect(await w.send(id)).toMatchObject({ isError: false, text: expect.stringContaining("page body") });
    expect(w.upstream.calls).toEqual([{ name: "notion-update-page", args: ARGS }]);
    expect(w.outcomes()).toEqual(["waiting", "waiting", "done"]);
  });

  it("道具の名前で直に呼んでも、確認を待つ", async () => {
    const w = await setup();
    expect(textsOf(await w.client.callTool({ name: "notion__notion-update-page", arguments: ARGS }))).toContain("cnf_");
    expect(w.upstream.calls).toEqual([]);
    expect(await w.waiting()).toHaveLength(1);
  });

  it("同じ確認は 2 回使えない。並べて渡しても、相手へ届くのは 1 回だけ", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id);
    const results = await Promise.all([w.send(id), w.send(id), w.send(id)]);
    expect(results.filter(({ isError }) => !isError)).toHaveLength(1);
    expect(await w.send(id)).toMatchObject({ isError: true, text: expect.stringContaining("already used") });
    expect(w.upstream.calls).toHaveLength(1);
  });

  it("確認の ID に別の値や道具を添えると断り、確認した値と違う要求を送らない", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id);
    for (const extra of [{ arguments: { page_id: "page-2" } }, { connector: "notion", tool: "notion-update-page", arguments: { page_id: "page-2" } }]) {
      expect(await w.call({ confirmation_id: id, ...extra })).toMatchObject({ isError: true });
    }
    // 同じ道具を違う値で呼び直すと、新しい確認になる
    expect(await w.ask({ page_id: "page-2" })).not.toBe(id);
    expect(w.upstream.calls).toEqual([]);
    expect(w.stateOf(id)).toBe("approved");
  });

  it("別の確認の値を写した行は、復号できずに送らない", async () => {
    const w = await setup();
    const [id, other] = [await w.ask(), await w.ask({ page_id: "page-2" })];
    await w.answer(id);
    const rowOf = (one: string) => w.table.row("connectors", connectorConfirmationKey({ holder_id: OWNER, confirmation_id: one as `cnf_${string}` }))!;
    w.table.seed("connectors", { ...rowOf(id), arguments_ciphertext: rowOf(other)["arguments_ciphertext"] } as never);
    expect(await w.send(id)).toMatchObject({ isError: true });
    expect(w.upstream.calls).toEqual([]);
  });

  it("断ると、断ったことが AI に返り、相手へ届かない", async () => {
    const w = await setup();
    const id = await w.ask();
    expect(await w.answer(id, "decline")).toMatchObject({ ok: true, item: { state: "declined" } });
    expect(await w.send(id)).toMatchObject({ isError: true, text: expect.stringContaining("The user declined this write") });
    expect(w.upstream.calls).toEqual([]);
  });

  it.each(["approve", null] as const)("10 分を過ぎると（答え: %s）、期限が切れたことが AI に返り、相手へ届かない", async (value) => {
    const w = await setup();
    const id = await w.ask();
    if (value !== null) await w.answer(id, value);
    w.now.ms += 10 * MINUTE;
    expect(await w.send(id)).toMatchObject({ isError: true, text: expect.stringContaining("expired") });
    expect(w.upstream.calls).toEqual([]);
  });

  it("ほかのセッションからは、確認の ID を渡しても無いものと同じに断る", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id);
    const other = await w.session({ session_id: SES_B });
    expect(await w.send(id, other)).toEqual(await w.send(`cnf_${uuid(0xdead)}`, other));
    expect(w.upstream.calls).toEqual([]);
  });

  it("送った後に相手の結果が分からなくても、送り直さず、届いたかもしれないことを AI に返す", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id);
    w.upstream.answer = () => new Response("secret-detail", { status: 500 });
    const failed = await w.send(id);
    expect(failed).toMatchObject({ isError: true, text: expect.stringContaining("may have reached the service") });
    expect(failed.text).not.toContain("secret-detail");
    w.upstream.answer = () => null;
    expect(await w.send(id)).toMatchObject({ isError: true, text: expect.stringContaining("already used") });
    expect(w.upstream.calls).toEqual([]);
  });

  it("大きすぎる値は確認にせずに断り、上限までの値は確認にする", async () => {
    const w = await setup();
    const sized = (bytes: number) => ({ text: "a".repeat(bytes - JSON.stringify({ text: "" }).length) });
    expect(await w.write(sized(36_001))).toMatchObject({ isError: true, text: expect.stringContaining("too large") });
    expect(await w.waiting()).toEqual([]);
    await w.ask(sized(36_000));
    expect(await w.waiting()).toHaveLength(1);
  });

  it("渡した値は、行・操作の記録・ログの平文に出ない", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id);
    await w.send(id);
    const plain = (rows: readonly object[]) => JSON.stringify(rows, (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value));
    expect([plain(w.table.rows("connectors")), plain(w.table.rows("audit")), w.lines.join()].join()).not.toContain("secret-body");
  });
});

describe("接続の今の状態を見直す", () => {
  type World = Awaited<ReturnType<typeof setup>>;
  it.each<[string, (w: World) => unknown]>([
    [
      "接続を別のチームへ移した",
      async (w) => (w.joinTeamB(), w.update(w.connection, { team_id: TEAM_B })),
    ],
    [
      "移した後に、同じチームへ別の接続をつないだ",
      async (w) => {
        w.joinTeamB();
        await w.update(w.connection, { team_id: TEAM_B });
        const row = { ...w.row(await w.connected({ team_id: TEAM }))!, access: "write" as const };
        w.table.seed("connectors", writeRow(connectorConnectionWriterOf(row), row));
      },
    ],
    ["接続を無効にした", (w) => w.update(w.connection, { enabled: false })],
    ["接続を切断した", (w) => w.remove(w.connection)],
    ["接続を読むだけに戻した", (w) => w.setAccess("read")],
    ["チームが読むだけにした", (w) => w.table.seed("connectors", writeRow(connectorLimitCodec, { ...base, holder_id: TEAM, connector: "notion", limit: "read_only", updated_by: OWNER, updated_at: AT }))],
  ])("確認を待つ間に%sと、「行う」と答えても送らない", async (_name, change) => {
    const w = await setup();
    const id = await w.ask();
    await change(w);
    await w.answer(id);
    expect(w.stateOf(id)).toBe("approved");
    expect(await w.send(id)).toMatchObject({ isError: true });
    expect(w.upstream.calls).toEqual([]);
    // 送っていない確認を、使ったことにしない
    expect(w.stateOf(id)).toBe("approved");
  });

  it("送る直前に道具の一覧を読み直す間に接続を移しても、送らない", async () => {
    const w = await setup();
    w.joinTeamB();
    const id = await w.ask();
    await w.answer(id);
    const row = { ...w.row(w.connection)!, tools_read_at: "2026-01-01T00:00:00.000Z" };
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(row), row));
    w.upstream.answer = async () => {
      w.upstream.answer = () => null;
      await w.update(w.connection, { team_id: TEAM_B });
      return null;
    };
    expect(await w.send(id)).toMatchObject({ isError: true, text: expect.stringContaining("changed just before sending") });
    expect(w.row(w.connection)!.team_id).toBe(TEAM_B);
    expect(w.upstream.calls).toEqual([]);
    expect(w.stateOf(id)).toBe("approved");
  });

  it("本人が書く範囲を選ばない接続では、書く道具を断り、確認も作らず、一覧にも出さない", async () => {
    const w = await setup({ access: "read" });
    expect(await w.write()).toMatchObject({ isError: true, text: expect.stringContaining("allows this connection to read only") });
    expect(await w.waiting()).toEqual([]);
    // 道具の一覧を読ませる
    await w.use(w.client);
    expect((await w.client.listTools()).tools.map(({ name }) => name)).not.toContain("notion__notion-update-page");
  });

  it("書ける接続では、書く道具を読むだけの印を付けずに一覧へ出す", async () => {
    const w = await setup();
    await w.use(w.client);
    expect((await w.client.listTools()).tools.find(({ name }) => name === "notion__notion-update-page")).toMatchObject({ annotations: { readOnlyHint: false } });
    expect(textsOf(await w.client.callTool({ name: "connectors_list" }))).toContain('"tool":"notion-update-page"');
  });
});

describe("書く範囲を選ぶ", () => {
  it("初めは読むだけで、本人が選ぶと書く道具が確認を待ち、読むだけに戻すと、待っていた確認も一覧から外れて送れない", async () => {
    const w = await setup({ access: "read" });
    expect(await w.list()).toMatchObject([{ access: "read" }]);
    expect(await w.write()).toMatchObject({ isError: true });

    await w.setAccess("write");
    expect(await w.list()).toMatchObject([{ access: "write", enabled: true }]);
    const id = await w.ask();
    expect(await w.waiting()).toHaveLength(1);

    await w.setAccess("read");
    expect(await w.waiting()).toEqual([]);
    expect(await w.get(id)).toEqual(NOT_FOUND);
    await w.answer(id);
    expect(await w.send(id)).toMatchObject({ isError: true });
    expect(w.upstream.calls).toEqual([]);
  });

  it("選んだ範囲は、ほかの項目を変えても、つなぎ直しても残る", async () => {
    const w = await setup();
    await w.update(w.connection, { enabled: false });
    await w.connect({ connection_id: w.connection });
    expect(await w.list()).toMatchObject([{ access: "write", enabled: false }]);
  });

  it.each<[string, Principal]>([["委任", AGENT], ["使うプロジェクトのすべてを範囲に持つ委任", { ...delegation(OWNER), scope: { projectIds: [PRJ, PRJ_B, OPEN_PRJ], operations: "manage" } } as Principal], ["ミッションのセッションの AI", AI]])("%sからは、広げることも狭めることもできない", async (_name, by) => {
    for (const [now, wanted] of [["read", "write"], ["write", "read"]] as const) {
      const w = await setup({ access: now });
      w.relayFor({ ...MISSION, connector_team_id: TEAM });
      expect(await w.update(w.connection, { access: wanted }, by)).toEqual(SCOPE);
      expect(w.row(w.connection)!.access).toBe(now);
    }
  });
});

describe("自分で足したコネクタの確認", () => {
  const CUSTOM = "custom_a1";
  const CNN = `cnn_${uuid(0xc1)}` as const;
  const ALL = ["connectors", "connectors.notion", "connectors.custom"];

  /** つなぐ操作がまだ無いので、接続の行を直に置く。用意した種類と、自分で足したコネクタの確認を 1 つずつ待たせる */
  async function customSetup() {
    const w = await setup({ on: ALL });
    const row: ConnectorConnectionRow = { ...base, connection_id: CNN, holder_id: OWNER, connector: CUSTOM, app: { kind: "auto", client_id: "client-1" }, access: "write", state: "connected", connected_at: AT, updated_at: AT, custom: { url: "https://mcp.example.com/mcp", tools: STORED.map(({ name }) => ({ name, access: "write" as const })) }, tools: STORED, tools_read_at: new Date(w.now.ms).toISOString() };
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(row), row));
    const asked = await w.call({ connector: CUSTOM, tool: "notion-update-page", arguments: ARGS });
    const custom = /cnf_[0-9a-f-]+/.exec(asked.text)![0];
    const notion = await w.ask();
    /** トグルを替える。値の控えが切れるまで時計を進める */
    const turnOn = (...on: string[]) => {
      for (const name of ALL) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: on.includes(name), updated_at: AT }));
      w.now.ms += FLAG_CACHE_MS;
    };
    const waitingIds = async () => ((await w.waiting()) ?? []).map((one) => one["confirmation_id"]);
    return { ...w, custom, notion, turnOn, waitingIds };
  }

  it("用意した種類のトグルがすべて Off でも、送る先のホストと送る値を読めて、答えられる", async () => {
    for (const [value, state] of [["approve", "approved"], ["decline", "declined"]] as const) {
      const w = await customSetup();
      w.turnOn("connectors", "connectors.custom");
      const shown = { confirmation_id: w.custom, connector: CUSTOM, connection_id: CNN, tool: "notion-update-page", host: "mcp.example.com" };
      expect(await w.waiting()).toMatchObject([shown]);
      expect(await w.get(w.custom)).toMatchObject({ ok: true, item: { ...shown, state: "waiting", arguments_json: JSON.stringify(ARGS) } });
      expect(await w.answer(w.custom, value)).toMatchObject({ ok: true, item: { state } });
      expect(w.stateOf(w.custom)).toBe(state);
      expect(await w.waiting()).toEqual([]);
      // 種類のトグルが Off の確認は、無いものとする
      expect(await w.get(w.notion)).toEqual(NOT_FOUND);
      expect(w.upstream.calls).toEqual([]);
    }
  });

  it("connectors.custom が Off なら、一覧に出さず、読ませず、答えさせない。用意した種類の確認は変わらない", async () => {
    const w = await customSetup();
    expect((await w.waitingIds()).sort()).toEqual([w.custom, w.notion].sort());
    w.turnOn("connectors", "connectors.notion");
    expect(await w.waitingIds()).toEqual([w.notion]);
    expect([await w.get(w.custom), await w.answer(w.custom)]).toEqual([NOT_FOUND, NOT_FOUND]);
    expect(w.stateOf(w.custom)).toBe("waiting");
    expect(await w.get(w.notion)).toMatchObject({ ok: true, item: { host: null } });
    expect(await w.answer(w.notion)).toMatchObject({ ok: true });
  });

  it("connectors が Off なら、connectors.custom が On でも、どの操作も断る", async () => {
    const w = await customSetup();
    w.turnOn("connectors.custom", "connectors.notion");
    expect([await w.read(ME, "connector_confirmations.list", {}), await w.get(w.custom), await w.answer(w.custom)]).toEqual([OFF, OFF, OFF]);
    expect(w.stateOf(w.custom)).toBe("waiting");
  });
});

describe("本人が読んで答える", () => {
  it("待っている確認を一覧で、相手へ送る値を中身で読める", async () => {
    const w = await setup();
    const id = await w.ask();
    const row = { confirmation_id: id, connector: "notion", connection_id: w.connection, team_id: TEAM, account_group: "default", session_id: SES, tool: "notion-update-page", host: null };
    expect(await w.waiting()).toEqual([{ ...row, created_at: expect.any(String), expires_at: new Date(w.now.ms + 10 * MINUTE).toISOString() }]);
    expect(await w.get(id)).toMatchObject({ ok: true, item: { ...row, state: "waiting", arguments_json: JSON.stringify(ARGS) } });
  });

  it("チームが決まっていない接続と、本人が席を外れたチームの接続では、チームを null にする", async () => {
    const w = await setup();
    const id = await w.ask();
    const teams = async () => [(await w.waiting()).map((one) => one["team_id"]), (await w.get(id)).item["team_id"]];
    w.makeOld(w.connection);
    expect(await teams()).toEqual([[null], null]);
    // 席の無いチーム
    w.makeOld(w.connection, { team_id: TEAM_B });
    expect(await teams()).toEqual([[null], null]);
    w.joinTeamB();
    expect(await teams()).toEqual([[TEAM_B], TEAM_B]);
  });

  it("答えたもの・期限を過ぎたもの・接続を切断したものは、一覧に出さない", async () => {
    const w = await setup();
    await w.answer(await w.ask());
    await w.answer(await w.ask(), "decline");
    const id = await w.ask();
    expect((await w.waiting()).map((one) => one["confirmation_id"])).toEqual([id]);
    w.now.ms += 10 * MINUTE;
    expect(await w.waiting()).toEqual([]);
    expect(await w.get(id)).toEqual(NOT_FOUND);
    expect(await w.answer(id)).toEqual(MISMATCH);

    const later = await setup();
    const cut = await later.ask();
    await later.remove(later.connection);
    expect(await later.waiting()).toEqual([]);
    expect(await later.get(cut)).toEqual(NOT_FOUND);
  });

  it("同じ答えの送り直しは通り、違う答えには変えられない", async () => {
    const w = await setup();
    const id = await w.ask();
    await w.answer(id, "decline");
    expect(await w.answer(id, "decline")).toMatchObject({ ok: true, item: { state: "declined" } });
    expect(await w.answer(id)).toEqual(MISMATCH);
    expect(w.stateOf(id)).toBe("declined");

    const sent = await w.ask();
    await w.answer(sent);
    await w.send(sent);
    expect(await w.answer(sent)).toMatchObject({ ok: true, item: { state: "sent" } });
    expect(await w.answer(sent, "decline")).toEqual(MISMATCH);
  });

  it.each<[string, Principal]>([["ほかの人", HIM], ["委任", AGENT], ["ミッションのセッションの AI", AI]])("%sは、読めず、答えられない", async (_name, by) => {
    const w = await setup();
    const id = await w.ask();
    expect((await w.waiting(by)) ?? []).toEqual([]);
    expect(await w.get(id, by)).toEqual(NOT_FOUND);
    expect(await w.answer(id, "approve", by)).not.toMatchObject({ ok: true });
    expect(w.stateOf(id)).toBe("waiting");
  });

  it("トグルが Off なら、どの操作も 404 feature_disabled で断る", async () => {
    const w = connections({ on: ["connectors"] });
    w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "connectors.custom", on: false, updated_at: AT }));
    const target = { confirmation_id: `cnf_${uuid(1)}` };
    expect([await w.read(ME, "connector_confirmations.list", {}), await w.read(ME, "connector_confirmations.get", target), await w.read(ME, "connector_confirmations.answer", { ...target, answer: "approve" })]).toEqual([OFF, OFF, OFF]);
  });
});
