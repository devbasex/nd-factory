import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorCompanyKey } from "@nd-factory/contracts/rows/connectors";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { describe, expect, it } from "vitest";
import { AI, CONNECTED, FLOW_INVALID, ME, MISSION, NOT_FOUND, PRJ_B, SCOPE, SES_B, setup, TAKEN, TEAM_B, TEAM_B_PRJ } from "./connection-harness.ts";
import { seedOldGoogle } from "./google-harness.ts";
import { MCH, OTHER_TEAM, OWNER, PRJ, refusal, type Result, SES, TEAM, uuid } from "./world.ts";

// 接続とチームの組・時点 1 の照合・前からの接続の移し方（docs/nd-factory/connector-connections.md の「接続とチーム」、#4198）。振り分け・ハンドラー・中継の起点は本物で、
// 偽にするのは表の中身・KMS・相手・Lambda の呼び出しだけである。断ったことは、偽の相手に要求が届いていないことで見る

const IN_B = { project_id: TEAM_B_PRJ, team_id: TEAM_B } as const;
const REQUIRED = refusal(400, "connection_team_required");
const tokenOf = (n: number) => `Bearer issued-access-${n}`;

/** TEAM と TEAM_B に席を持つ人 */
const inTwoTeams = () => {
  const w = setup();
  w.joinTeamB();
  const sentBy = async (work: () => Promise<unknown>) => {
    w.upstream.requests.length = 0;
    await work();
    return [...new Set(w.upstream.requests.map(({ authorization }) => authorization))];
  };
  const moveProject = (current_team_id: typeof TEAM) => w.table.seed("projects", writeRow(projectCodec, { ...(w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }) as ProjectRow), current_team_id }));
  return { ...w, sentBy, moveProject };
};

describe("接続をチームと種類の組に 1 つにする", () => {
  it("同じチームに同じ種類の 2 つ目はつなげず、前の接続が変わらずに残る。別のチームには、別のアカウントでつなげる", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM });
    const before = w.held();
    expect(await w.connect({ team_id: TEAM })).toEqual(TAKEN);
    expect(w.held()).toEqual(before);
    await w.connected({ team_id: TEAM_B });
    expect(w.held()).toEqual(expect.arrayContaining(before));
    expect(new Set((await w.list()).map((one) => one["team_id"]))).toEqual(new Set([TEAM, TEAM_B]));
  });

  it("同じ接続を 2 つ並べて終えても、1 つだけが残る", async () => {
    const w = inTwoTeams();
    const [first, second] = [w.approve(await w.start({ team_id: TEAM_B })), w.approve(await w.start({ team_id: TEAM_B }))];
    let winner: Result | undefined;
    w.beforeWriting("connectors", "CONNECTION#", async () => (winner = await w.finish(first)));
    expect(await w.finish(second)).toEqual(TAKEN);
    expect(winner).toEqual(CONNECTED);
    expect(w.rows("CONNECTION#")).toHaveLength(1);
  });

  it("チームが 2 つの人は、チームを省けない。席の無いチームは、無いチームと同じ 404 になる", async () => {
    const w = inTwoTeams();
    expect(await w.start()).toEqual(REQUIRED);
    for (const team_id of [OTHER_TEAM, `team_${uuid(0x99)}`]) expect(await w.start({ team_id })).toEqual(NOT_FOUND);
    expect(w.rows("")).toEqual([]);
  });

  it("今のフロントが送るアカウントグループは受け取るが、入れ先に使わず、行にも残さない", async () => {
    const w = setup();
    const connection = await w.connected({ account_group: "any" });
    expect(w.row(connection)).toMatchObject({ team_id: TEAM });
    expect(w.row(connection)).not.toHaveProperty("account_group");
    expect(await w.start({ account_group: await w.addGroup("取引先 B") })).toEqual(TAKEN);
    expect(await w.update(connection, { account_group: "default" })).toEqual(CONNECTED);
  });

  it("始めた後に入れるチームの席を外れると、戻りを断り、接続を残さない", async () => {
    const w = inTwoTeams();
    const back = w.approve(await w.start({ team_id: TEAM_B }));
    w.unseat(TEAM_B, OWNER);
    expect(await w.finish(back)).toEqual(FLOW_INVALID);
    expect(w.held()).toEqual([]);
  });
});

describe("道筋 1: プロジェクトの取り違え", () => {
  it("両方のチームに接続のある人が A のセッションから呼ぶと、A の token だけが付く", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM });
    await w.connected({ team_id: TEAM_B });
    const [inA, inB] = [await w.session(), await w.session({ session_id: SES_B, ...IN_B })];
    expect(await w.sentBy(async () => expect(await w.use(inA)).toContain("page body"))).toEqual([tokenOf(1)]);
    expect(await w.sentBy(async () => expect(await w.use(inB)).toContain("page body"))).toEqual([tokenOf(2)]);
  });

  it("B にだけ接続のある人が A のセッションから呼ぶと、相手へ要求が届かず、つないでいないとだけ答える", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM_B });
    const client = await w.session();
    expect(await w.sentBy(async () => expect(await w.use(client)).toBe("Notion is not connected. Ask the user to connect it at https://app.example.com/me?item=plugins"))).toEqual([]);
  });
});

describe("道筋 2: ミッションからの開始", () => {
  it("B のチームを選んだミッションの AI が A のプロジェクトのセッションを始めると、A の接続だけが使われる", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM });
    await w.connected({ team_id: TEAM_B });
    w.machine(MCH, OWNER, { containers: "ready" });
    w.session({ ...MISSION, connector_team_id: TEAM_B });
    const made = await w.call(AI, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" });
    expect(made).toEqual(CONNECTED);
    const session_id = made.item["session_id"] as typeof SES;
    const row = w.table.rows("local").find((one) => one["sk"] === `CONTAINER#${session_id}`)!;
    expect(row).toMatchObject({ team_id: TEAM, mission_session_id: SES });
    // 行が持つチームの列のまま、動き出したセッションから呼ぶ
    const client = await w.session({ session_id, project_id: row["project_id"] as typeof PRJ, team_id: row["team_id"] as typeof TEAM, ...(row["connector_team_id"] === undefined ? {} : { connector_team_id: row["connector_team_id"] as typeof TEAM }) });
    expect(await w.sentBy(() => w.use(client))).toEqual([tokenOf(1)]);
  });

  it("チームが「なし」のミッションのセッションから呼ぶと、相手へ要求が 1 件も届かない", async () => {
    const w = setup();
    await w.connected();
    w.upstream.requests.length = 0;
    const client = await w.session(MISSION);
    expect(await w.use(client)).toContain("no_team");
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["connectors_list", "connectors_call"]);
    expect(w.upstream.requests).toEqual([]);
  });

  it("チームを選んで始めると、そのチームの接続だけが使われる", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM });
    const client = await w.session({ ...MISSION, connector_team_id: TEAM_B });
    expect(await w.sentBy(async () => expect(await w.use(client)).toContain("is not connected"))).toEqual([]);
    await w.connected({ team_id: TEAM_B });
    expect(await w.sentBy(() => w.use(client))).toEqual([tokenOf(2)]);
  });

  it("ミッションのセッションの AI には、そのセッションのチームの接続だけが見え、別のチームへはつなげず、移せない", async () => {
    const w = inTwoTeams();
    const [inA, inB] = [await w.connected({ team_id: TEAM }), await w.connected({ team_id: TEAM_B })];
    w.session({ ...MISSION, connector_team_id: TEAM });
    const before = w.held();
    expect((await w.list(AI)).map((one) => one["connection_id"])).toEqual([inA]);
    expect(await w.start({ team_id: TEAM_B }, AI)).toEqual(NOT_FOUND);
    expect(await w.update(inA, { team_id: TEAM_B }, AI)).toEqual(SCOPE);
    expect(await w.update(inB, { enabled: false }, AI)).toEqual(NOT_FOUND);
    expect(await w.remove(inB, AI)).toEqual(NOT_FOUND);
    w.session(MISSION);
    expect(await w.list(AI)).toEqual([]);
    expect(await w.start({}, AI)).toEqual(REQUIRED);
    expect(w.held()).toEqual(before);
  });
});

describe("道筋 6: プロジェクトのチームの変更", () => {
  it("動いている間にプロジェクトを B へ移すと、次の呼び出しから team_changed になり、A の token も B の token も渡らない", async () => {
    const w = inTwoTeams();
    await w.connected({ team_id: TEAM });
    await w.connected({ team_id: TEAM_B });
    const client = await w.session();
    expect(await w.use(client)).toContain("page body");
    w.moveProject(TEAM_B);
    expect(await w.sentBy(async () => expect(await w.use(client)).toContain("team_changed"))).toEqual([]);
  });
});

describe("道筋 7: 「どのグループでも使う」の接続", () => {
  it.each(["チームが 1 つの人", "チームが 2 つの人"])("%sの any の付いた接続の行は、どのセッションからも使えず、行も変わらない", async (who) => {
    const w = setup();
    const connection = await w.connected();
    w.makeOld(connection, { account_group: "any" });
    if (who === "チームが 2 つの人") w.joinTeamB();
    const before = w.held();
    w.upstream.requests.length = 0;
    const sessions = [{}, { project_id: PRJ_B }, { ...MISSION, connector_team_id: TEAM }, { account_group: "none" as const }, ...(who === "チームが 2 つの人" ? [IN_B] : [])];
    for (const over of sessions) expect(await w.use(await w.session(over))).toContain("is not connected");
    expect(w.upstream.requests).toEqual([]);
    expect(w.held()).toEqual(before);
  });
});

describe("前からの接続を移す", () => {
  it.each(["中継", "一覧"])("チームが 1 つの人の接続は、本人の操作なしで、%sが初めに読んだときにそのチームに入り、後で 2 つ目のチームに入っても使える", async (by) => {
    const w = setup();
    const connection = await w.connected();
    w.makeOld(connection, { account_group: await w.addGroup("取引先 B") });
    if (by === "一覧") expect(await w.list()).toMatchObject([{ team_id: TEAM, account_group: "default" }]);
    else expect(await w.use(await w.session())).toContain("page body");
    expect(w.row(connection)).toMatchObject({ team_id: TEAM });
    expect(w.row(connection)).not.toHaveProperty("account_group");
    w.joinTeamB();
    expect(await w.use(await w.session())).toContain("page body");
    expect(await w.use(await w.session({ session_id: SES_B, ...IN_B }))).toContain("is not connected");
  });

  it("並んだ 2 つの呼び出しが初めに読んでも、どちらからも使え、接続は 1 つのままである", async () => {
    const w = setup();
    const connection = await w.connected();
    w.makeOld(connection);
    const client = await w.session();
    w.makeOld(connection);
    for (const text of await Promise.all([w.use(client), w.use(client)])) expect(text).toContain("page body");
    expect(w.rows("CONNECTION#")).toMatchObject([{ connection_id: connection, team_id: TEAM }]);
  });

  it("同じ種類に 2 つ当たる人の接続は、どちらも入らず、本人が 1 つを選ぶまで使えない", async () => {
    const w = inTwoTeams();
    const [first, second] = [await w.connected({ team_id: TEAM }), await w.connected({ team_id: TEAM_B })];
    w.makeOld(first);
    w.makeOld(second, { account_group: await w.addGroup("取引先 B") });
    w.unseat(TEAM_B, OWNER);
    const client = await w.session();
    expect(await w.sentBy(async () => expect(await w.use(client)).toContain("is not connected"))).toEqual([]);
    expect((await w.list()).map((one) => one["team_id"])).toEqual([null, null]);

    expect(await w.update(second, { team_id: TEAM })).toMatchObject({ ok: true, item: { connection_id: second, team_id: TEAM } });
    expect(await w.sentBy(() => w.use(client))).toEqual([tokenOf(2)]);
    expect(await w.update(first, { team_id: TEAM })).toEqual(TAKEN);
  });

  it("チームが 2 つの人の接続は、本人がチームを 1 つ選ぶと、認証をやり直さずにそのチームのセッションだけで使える", async () => {
    const w = inTwoTeams();
    const connection = await w.connected({ team_id: TEAM });
    w.makeOld(connection, { account_group: "any" });
    const [inA, inB] = [await w.session(), await w.session({ session_id: SES_B, ...IN_B })];
    expect(await w.sentBy(async () => (await w.use(inA), await w.use(inB)))).toEqual([]);
    const exchanged = w.upstream.exchanged.length;
    expect(await w.update(connection, { team_id: TEAM_B })).toMatchObject({ ok: true, item: { team_id: TEAM_B } });
    expect(await w.sentBy(async () => expect(await w.use(inB)).toContain("page body"))).toEqual([tokenOf(1)]);
    expect(await w.sentBy(async () => expect(await w.use(inA)).toContain("is not connected"))).toEqual([]);
    expect(w.upstream.exchanged).toHaveLength(exchanged);
  });

  it("席の無いチームは選べず、接続は変わらない", async () => {
    const w = inTwoTeams();
    const connection = await w.connected({ team_id: TEAM });
    w.makeOld(connection);
    const before = w.held();
    expect(await w.update(connection, { team_id: OTHER_TEAM })).toEqual(NOT_FOUND);
    expect(w.held()).toEqual(before);
  });
});

describe("前からの Google の接続を移す", () => {
  const DOMAINS = ["example.com"];
  const mismatch = { ...refusal(409, "connection_company_mismatch"), account: null, company_domains: DOMAINS };

  it("チームのアプリでつないだものは、チームが 2 つの人でも、そのアプリのチームに入る。ほかのチームは選べない", async () => {
    const w = await seedOldGoogle({ company_domain: "example.com" }, DOMAINS);
    w.joinTeamB();
    expect(await w.canRead()).toBe(true);
    expect(w.row(w.connection)).toMatchObject({ team_id: TEAM });
    expect(await w.update(w.connection, { team_id: TEAM_B })).toEqual(refusal(409, "connection_team_fixed"));
    expect(w.row(w.connection)).toMatchObject({ team_id: TEAM });
  });

  it.each([["会社が合わない", { company_domain: "example.net" }], ["会社を確認できない", {}]])("会社のドメインが決まっているチームへは、%s接続を移さない。本人が選んでも断り、使えないまま残す", async (_name, over) => {
    const w = await seedOldGoogle(over, DOMAINS);
    const before = w.held();
    expect(await w.canRead()).toBe(false);
    expect(await w.update(w.connection, { team_id: TEAM })).toEqual(mismatch);
    expect(await w.canRead()).toBe(false);
    expect(w.google.reached).toEqual([]);
    expect(w.held()).toEqual(before);
  });

  it.each([
    ["会社が合う", { company_domain: "example.com" }, true],
    ["会社が合わない", { company_domain: "example.net" }, false],
    ["会社を確認できない", {}, false],
  ])("会社のドメインが空のチームへ移して読み取りに使える。オーナーがドメインを入れると、%s接続は使え続けるか（%o → %s）", async (_name, over, stays) => {
    const w = await seedOldGoogle(over, undefined);
    expect(await w.canRead()).toBe(true);
    expect(w.row(w.connection)).toMatchObject({ team_id: TEAM, access: "write" });
    // gwscli にも、読むだけの権限の token しか渡さない
    expect(await w.gwscliScopes()).not.toContain("https://www.googleapis.com/auth/drive.file");

    expect(await w.read(ME, "connector_companies.update", { team_id: TEAM, company_domains: DOMAINS, google_cloud_projects: [], aws_accounts: [], version: null })).toEqual(CONNECTED);
    w.google.reached.length = 0;
    expect(await w.canRead()).toBe(stays);
    expect(w.google.reached.length > 0).toBe(stays);
  });

  it("会社のドメインを読めないときは、合わないものとして扱い、相手へ送らない", async () => {
    const w = await seedOldGoogle({ company_domain: "example.com" }, DOMAINS);
    expect(await w.canRead()).toBe(true);
    w.table.seed("connectors", { ...w.table.row("connectors", connectorCompanyKey({ holder_id: TEAM }))!, company_domains: null });
    w.google.reached.length = 0;
    expect(await w.canRead()).toBe(false);
    expect(w.google.reached).toEqual([]);
  });
});
