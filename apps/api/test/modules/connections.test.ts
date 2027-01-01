import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConnectionWriterOf, connectorLimitCodec } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { createDisconnector } from "../../src/entries/connector-disconnect.ts";
import { AGENT, AI, AT, base, CONNECTED, FLOW_INVALID, HIM, ME, NOT_FOUND, OFF, OPEN_PRJ, PRJ_B, SCOPE, SES_B, setup, TAKEN } from "./connection-harness.ts";
import { MCP_URL } from "./connector-harness.ts";
import { id, INC, OTHER_TEAM, OWNER, PRJ, refusal, type Result, T0, TEAM, uuid } from "./world.ts";

// コネクタの接続の操作（docs/nd-factory/connector-connections.md の「接続の操作」、plugins.md の「委任の範囲」、work-teams.md の「取り違えない守り」）。
// 振り分け・ハンドラー・中継の起点は本物で、偽にするのは表の中身・KMS・相手（Notion）・Lambda の呼び出しだけである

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

// 現状固定: つなぎ始めの断り方の順と、つなぎ直しが引き継ぐもの
describe("つなぎ始めの確かめ", () => {
  it("委任はアカウントグループを指せない", async () => {
    const w = setup();
    expect(await w.start({ account_group: "default" }, AGENT)).toEqual(NOT_FOUND);
  });

  it("別の種類の接続を指すと 404 にする", async () => {
    const w = setup({ on: ["connectors", "connectors.notion", "connectors.figma", "account_groups"] });
    const connection = await w.connected();
    expect(await w.start({ connector: "figma", connection_id: connection })).toEqual(NOT_FOUND);
  });

  it("つなぎ直しても、使える範囲（書き込み）を変えない", async () => {
    const w = setup();
    const connection = await w.connected();
    const row = w.row(connection)!;
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(row), { ...row, access: "write" }));
    await w.start({ connection_id: connection });
    expect(w.rows("FLOW#")).toMatchObject([{ access: "write", reconnects: true, connection_id: connection }]);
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

  it.each([["委任", AGENT], ["ミッションの証明", AI]] as const)("%sがつなぐときに書く範囲を選ぶと断り、途中の行を残さない。選ばなければ「読むだけ」で始まる", async (_name, by) => {
    const w = setup();
    for (const access of ["write", "read"]) expect(await w.start({ access }, by)).toEqual(SCOPE);
    expect(w.rows("FLOW#")).toEqual([]);
    expect(await w.start({}, by)).toMatchObject({ ok: true });
    expect(w.rows("FLOW#")).toMatchObject([{ access: "read" }]);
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

describe("変える前の確かめ", () => {
  it("読んだ後に変わっていれば 409 で、行を変えない", async () => {
    const w = setup();
    const connection = await w.connected();
    const before = w.held();
    expect(await w.update(connection, { version: 9, enabled: false })).toEqual(refusal(409, "version_mismatch"));
    expect(w.held()).toEqual(before);
  });

  it("使えない種類の接続は 404 feature_disabled で、版の食い違いより先に断る", async () => {
    const w = setup();
    const connection_id = `cnn_${uuid(0x61)}` as const;
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({}), { ...base, connection_id, holder_id: OWNER, connector: "gone", app: { kind: "auto", client_id: "client-1" }, access: "read", state: "connected", connected_at: AT, updated_at: AT }));
    expect(await w.update(connection_id, { version: 9, enabled: false })).toEqual(OFF);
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
    w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "connectors.custom", on: false, updated_at: AT }));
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
