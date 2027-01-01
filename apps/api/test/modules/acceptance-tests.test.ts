import { type AcceptanceTestsCreateRequest, acceptanceTestsCreateRequest, heartbeatRequest, heartbeatResponse, inputsRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localInputCodec, type LocalInputRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { type AcceptanceTest, acceptanceStartCodec, type AcceptanceStartRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { Principal } from "@nd-factory/core/auth";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { acceptanceTestsCreate, acceptanceTestsWanted } from "../../src/modules/local/acceptance-tests.ts";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { bodyOf, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, OWNER as ENDPOINT_OWNER, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 受け入れテストの一覧（#2520。docs/nd-factory/detail/acceptance-tests.md）

const AT = "2026-12-01T00:00:00.000Z";
const SESSION = SES as Id<"ses">;
const DAY = 86_400_000;
const digestOf = (char: string): string => char.repeat(64);
const flagRow = (on: boolean) => writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "acceptance_tests", on, updated_at: AT });

const testOf = (n: number, over: Partial<AcceptanceTest> = {}): AcceptanceTest => ({
  test_id: `t-${n}`,
  issue: n,
  title: `作業 ${n}`,
  url: `https://github.com/acme/web/issues/${n}`,
  check: `確認すること ${n}`,
  environment: { place: "phone", os: null, note: null },
  steps: null,
  document: null,
  waiting: null,
  truncated: [],
  ...over,
});
const testsOf = (count: number, over: Partial<AcceptanceTest> = {}) => Array.from({ length: count }, (_, i) => testOf(i + 1, over));

type Listed = { github: string; total: number; rest: number; url: string; read_at: string; tests: (AcceptanceTest & { started: object | null; delivery: object | null; approval_id: string | null })[] };
type SendOptions = { readonly github?: string; readonly digest?: string; readonly total?: number };

const setup = ({ isOn = true as boolean | null } = {}) => {
  const w = world();
  if (isOn !== null) w.table.seed("saas", flagRow(isOn));
  w.session();
  const machineDb = grantedDb(w.db);
  const deps = { flags: { isOn: async () => isOn !== false } };
  const machine = { machine_id: MCH, user_id: OWNER };
  const post = async (request: Omit<AcceptanceTestsCreateRequest, "session_id">) => {
    const received = await acceptanceTestsCreate(deps, machineDb, machine, acceptanceTestsCreateRequest.parse({ session_id: SES, ...request }), w.now.ms);
    if (!received.ok) return received.reason;
    if (received.writes.length > 0) expect(await writeAtomically(machineDb, received.writes)).toEqual({ ok: true });
    await received.afterCommit();
    return received.result;
  };
  const headingOf = (tests: readonly AcceptanceTest[], { github = "acme/web", digest = digestOf("a"), total }: SendOptions = {}) => ({ digest, read_at: AT, total: total ?? tests.filter((t) => t.waiting === null).length, url: `https://github.com/${github}/issues`, test_ids: tests.map((t) => t.test_id) });
  // nd ランタイムと同じく、50 件ずつ送り、最後の要求に見出しを添える
  const sendList = async (tests: readonly AcceptanceTest[], options: SendOptions = {}) => {
    const { github = "acme/web" } = options;
    const last = Math.max(0, Math.ceil(tests.length / 50) - 1);
    let result = "";
    for (let part = 0; part <= last; part += 1) result = await post({ github, tests: tests.slice(part * 50, (part + 1) * 50), ...(part === last ? { heading: headingOf(tests, options) } : {}) });
    return result;
  };
  const wanted = (lists: { github: string; digest: string; total: number }[], session_id: Id<"ses"> = SESSION) => acceptanceTestsWanted(deps, machineDb, machine, [{ session_id, lists }], w.now.ms);
  const list = (who: Principal = human(OWNER), item: object = {}) => w.read(who, "acceptance_tests.list", { machine_id: MCH, session_id: SES, ...item });
  const lists = async () => (await list()).items as unknown as Listed[];
  const stored = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("ACCEPTANCE"));
  return { ...w, machineDb, post, headingOf, sendList, wanted, list, lists, stored };
};

describe("受け入れテストの一覧", () => {
  it("待っている行とリポジトリの残りの数を持ち主にだけ返し、付けない前の版の見出しも受ける（#3687）", async () => {
    const at = setup();
    const tests = testsOf(1);
    expect(await at.post({ github: "acme/web", tests, heading: { ...at.headingOf(tests), waiting_rest: 3, repositories_rest: 2 } })).toBe("recorded");
    expect(await at.sendList(testsOf(1), { github: "acme/api" })).toBe("recorded");
    const [api, web] = await at.lists();
    expect(web).toMatchObject({ github: "acme/web", waiting_rest: 3, repositories_rest: 2 });
    expect(Object.keys(api!).filter((key) => key.endsWith("_rest"))).toEqual([]);
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect((await at.list(who)).items).toEqual([]);
  });

  it("60 件・500 文字を超える行を、切らずに送った順で返す", async () => {
    const at = setup();
    const long = "あ".repeat(1_500);
    const tests = testsOf(60, { check: long, steps: { open: "https://staging.example.com", do: long, expect: long } });
    expect(await at.sendList(tests)).toBe("recorded");
    const [listed] = await at.lists();
    expect(listed).toMatchObject({ github: "acme/web", read_at: AT, total: 60, rest: 0 });
    expect(listed?.tests).toEqual(tests.map((test) => ({ ...test, started: null, delivery: null, approval_id: null })));
  });

  it("200 件を超えると、先頭の 200 件と、残りの数と、全部を読む先の URL を返す。待っているものがある行は残りに数えない", async () => {
    const at = setup();
    await at.sendList([...testsOf(199), testOf(200, { waiting: { for: "ai_check", note: null } })], { total: 230 });
    const [listed] = await at.lists();
    expect(listed).toMatchObject({ total: 230, rest: 31, url: "https://github.com/acme/web/issues" });
    expect(listed?.tests).toHaveLength(200);
    expect(listed?.tests.at(-1)?.waiting).toEqual({ for: "ai_check", note: null });
    expect(acceptanceTestsCreateRequest.safeParse({ session_id: SES, github: "acme/web", tests: [], heading: { ...at.headingOf(testsOf(201)) } }).success).toBe(false);
  });

  it("1 つの欄は 2,000 文字まで受け、切った印と Issue の URL を返す。超える欄は受けない", async () => {
    const at = setup();
    await at.sendList([testOf(1, { check: "あ".repeat(2_000), truncated: ["check"] })]);
    expect((await at.lists())[0]?.tests[0]).toMatchObject({ truncated: ["check"], url: "https://github.com/acme/web/issues/1" });
    expect(acceptanceTestsCreateRequest.safeParse({ session_id: SES, github: "acme/web", tests: [testOf(1, { check: "あ".repeat(2_001) })] }).success).toBe(false);
  });

  it("リポジトリが 2 つでも、行・残りの数・URL を混ぜない。片方を送り直しても、もう片方は変わらない", async () => {
    const at = setup();
    await at.sendList(testsOf(3), { total: 10 });
    await at.sendList(testsOf(2), { github: "acme/web2", total: 7 });
    await at.sendList([testOf(1)], { digest: digestOf("b") });
    expect((await at.lists()).map(({ github, rest, url, tests }) => [github, rest, url, tests.map((t) => t.test_id)])).toEqual([
      ["acme/web", 0, "https://github.com/acme/web/issues", ["t-1"]],
      ["acme/web2", 5, "https://github.com/acme/web2/issues", ["t-1", "t-2"]],
    ]);
  });

  it("応答の上限に収まらないリポジトリは、次のページに回す", async () => {
    const at = setup();
    const long = "あ".repeat(2_000);
    const big = testsOf(200, { check: long, steps: { open: long, do: long, expect: long } });
    await at.sendList(big);
    await at.sendList(big, { github: "acme/api" });
    const first = await at.list();
    expect(first).toMatchObject({ next_cursor: "acme/web", items: [{ github: "acme/api" }] });
    expect(await at.list(human(OWNER), { cursor: first.next_cursor })).toMatchObject({ next_cursor: null, items: [{ github: "acme/web" }] });
  });

  it("見出しを受けるまで前の一覧を返し、受けたら新しい一覧に無い行を消す", async () => {
    const at = setup();
    await at.sendList([testOf(1), testOf(10)]);
    const ids = async () => (await at.lists())[0]?.tests.map((t) => t.test_id);
    await at.post({ github: "acme/web", tests: [testOf(2)] });
    expect(await ids()).toEqual(["t-1", "t-10"]);
    await at.post({ github: "Acme/Web", tests: [], heading: at.headingOf([testOf(2), testOf(10)]) });
    expect(await ids()).toEqual(["t-2", "t-10"]);
    expect(at.stored()).toHaveLength(3);
  });

  it("受けていない行のある見出しは incomplete で返し、前の一覧を保つ", async () => {
    const at = setup();
    await at.sendList([testOf(1)]);
    expect(await at.post({ github: "acme/web", tests: [], heading: at.headingOf([testOf(1), testOf(2)]) })).toBe("incomplete");
    expect((await at.lists())[0]?.tests.map((t) => t.test_id)).toEqual(["t-1"]);
  });

  it("30 日で出なくなり、セッションを削除すると一緒に消える", async () => {
    const at = setup();
    await at.sendList(testsOf(60));
    at.now.ms += 30 * DAY;
    expect(await at.lists()).toEqual([]);
    const container = at.table.rows("local").find((row) => row["sk"] === `CONTAINER#${SES}`);
    at.table.seed("local", { ...container, state: "deleting", instruction: "delete" } as never);
    expect(await sessionReportsCreate(at.machineDb, MCH, [{ session_id: SESSION, generation: Number(container?.["generation"]), kind: "deleted" }], at.now.ms)).toEqual(["recorded"]);
    expect(at.stored()).toEqual([]);
  });
});

describe("受け入れテストの一覧を読める人", () => {
  it("持ち主・ミッションの証明・手元のマシンを選んだ委任に返し、ほかの利用者とふつうの委任には、無いセッションと同じ空の一覧を返す", async () => {
    const at = setup();
    await at.sendList([testOf(1)]);
    const own = delegation(OWNER) as Extract<Principal, { kind: "delegation" }>;
    for (const who of [human(OWNER), mission(OWNER), { ...own, scope: { ...own.scope, localMachines: true } } as Principal]) expect((await at.list(who)).items).toHaveLength(1);
    const absent = await at.list(human(OWNER), { session_id: `ses_${uuid(0x99)}` });
    expect(absent).toMatchObject({ ok: true, items: [] });
    for (const who of [human(MEMBER), human(OUTSIDER), own]) expect(await at.list(who)).toEqual(absent);
  });

  it("トグルが Off の間は、読むことも受けることも 404 feature_disabled で断る", async () => {
    const at = setup({ isOn: false });
    expect(await at.list()).toEqual(refusal(404, "feature_disabled"));
    expect(await at.sendList([testOf(1)])).toBe("feature_disabled");
    expect(await at.wanted([{ github: "acme/web", digest: digestOf("a"), total: 1 }])).toEqual([]);
    expect(at.stored()).toEqual([]);
  });

  it("SaaS オーナーがトグルの値を決めていなければ、既定値の On で一覧を返す（#2669）", async () => {
    const at = setup({ isOn: null });
    await at.sendList([testOf(1)]);
    expect((await at.lists()).map(({ tests }) => tests.length)).toEqual([1]);
  });
});

describe("一覧を送ってもらう", () => {
  const same = { github: "acme/web", digest: digestOf("a"), total: 1 };

  it("要約値か数が違うか、残す期限が近い一覧だけを頼む", async () => {
    const at = setup();
    expect(await at.wanted([same])).toEqual([{ session_id: SES, github: "acme/web" }]);
    await at.sendList([testOf(1)]);
    expect(await at.wanted([same])).toEqual([]);
    expect(await at.wanted([{ ...same, digest: digestOf("b") }])).toHaveLength(1);
    expect(await at.wanted([{ ...same, total: 2 }])).toHaveLength(1);
    at.now.ms += 16 * DAY;
    expect(await at.wanted([same])).toHaveLength(1);
  });

  it("知らせに無くなったリポジトリの一覧を消す。名前の頭が同じリポジトリは残す", async () => {
    const at = setup();
    await at.sendList([testOf(1)]);
    await at.sendList([testOf(1)], { github: "acme/web2" });
    await at.wanted([{ ...same, github: "acme/web2" }]);
    expect((await at.lists()).map(({ github }) => github)).toEqual(["acme/web2"]);
    expect(at.stored()).toHaveLength(2);
  });

  it("動いていないセッションの一覧は、頼まず、受けない", async () => {
    const at = setup();
    at.session({ state: "stopped" });
    expect(await at.wanted([same])).toEqual([]);
    expect(await at.sendList([testOf(1)])).toBe("not_found");
    expect(at.stored()).toEqual([]);
  });
});

describe("始めた記録の読み取り", () => {
  const INPUT = `inp_${uuid(0x71)}` as const;
  const input = (over: Partial<LocalInputRow> = {}) => writeRow(localInputCodec, { schema_version: 2, version: 1, incarnation: INC, machine_id: MCH, input_id: INPUT, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["始めてください"], owner_name: "acme-dev", state: "pending", created_at: AT, expire_at: 1_900_000_000, ...over } as never);
  const started = (over: Partial<AcceptanceStartRow> = {}) =>
    writeRow(acceptanceStartCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, github: "Acme/Web", test_id: "t-1", start_id: uuid(0x72), kind: "test", machine_id: MCH, session_id: SES, input_id: INPUT, required: { place: "phone", os: null, note: null }, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, same_chrome: false, requested_at: AT, delivered_at: null, expire_at: 1_900_000_000, ...over });
  const shown = async (...rows: ReturnType<typeof writeRow>[]) => {
    const at = setup();
    await at.sendList([testOf(1), testOf(2)]);
    for (const row of rows) at.table.seed("local", row);
    return (await at.lists())[0]?.tests ?? [];
  };

  it("始めた行にだけ、記録と、文が届いたかを添える", async () => {
    const [first, second] = await shown(started(), input({ state: "failed", failure: "unconfirmed" }));
    expect(first).toMatchObject({ started: { start_id: uuid(0x72), session_id: SES, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, same_chrome: false }, delivery: { state: "failed", failure: "unconfirmed" }, approval_id: null });
    expect(second).toMatchObject({ started: null, delivery: null, approval_id: null });
  });

  it("届いた記録は、文の行が期限で消えた後も届いたと返す", async () => {
    expect((await shown(started({ delivered_at: AT })))[0]?.delivery).toEqual({ state: "delivered", failure: null });
  });

  it.each([
    ["文が届かないまま期限が切れた", [started()]],
    ["始めたセッションが削除された", [started({ session_id: `ses_${uuid(0x98)}`, delivered_at: AT })]],
    ["記録の期限が切れた", [started({ delivered_at: AT, expire_at: 1_000_000_000 })]],
    ["ほかの利用者が始めた", [started({ user_id: MEMBER, delivered_at: AT })]],
  ])("%s記録は、始めていないものとして返す", async (_name, rows) => {
    expect((await shown(...rows))[0]).toMatchObject({ started: null, delivery: null });
  });
});

describe("エンドポイント machine での受け渡し", () => {
  const start = async () => {
    const e = await newEnv({ local: { flags: { isOn: async () => true } } });
    e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: ENDPOINT_OWNER, role: "owner", added_at: AT }));
    let { token, nonce } = await register(e);
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: SESSION, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT } as never));
    const post = async (path: string, body: unknown) => {
      const response = await send(e, { path, body, token, nonce, version: "2026.1226.1200" });
      token = String(bodyOf(response)["token"] ?? token);
      nonce = response.headers["DPoP-Nonce"] ?? nonce;
      return { status: response.statusCode, body: bodyOf(response) };
    };
    return { e, post };
  };
  const summary = { session_id: SES, lists: [{ github: "acme/web", digest: digestOf("a"), total: 1 }] };

  it("ハートビートの要約値を見て一覧を頼み、受けたら頼まない。項目を送らない前の版には何も載せない", async () => {
    const { e, post } = await start();
    const beat = async (over: object = {}) => post("/v1/machine/heartbeats/create", heartbeatBody({ ...over }));
    const first = await beat({ acceptance_tests: [summary] });
    expect(heartbeatResponse.parse(first.body).acceptance_tests_wanted).toEqual([{ session_id: SES, github: "acme/web" }]);
    const list = { session_id: SES, github: "acme/web", tests: [testOf(1)], heading: { digest: digestOf("a"), read_at: AT, total: 1, url: "https://github.com/acme/web/issues", test_ids: ["t-1"] } };
    expect(await post("/v1/machine/acceptance_tests/create", list)).toMatchObject({ status: 200, body: { result: "recorded" } });
    expect((await beat({ acceptance_tests: [summary] })).body).not.toHaveProperty("acceptance_tests_wanted");
    const old = await beat();
    expect(old.status).toBe(200);
    expect(old.body).not.toHaveProperty("acceptance_tests_wanted");
    expect(e.table.rows("local").filter((row) => String(row["sk"]).startsWith("ACCEPTANCE"))).toHaveLength(2);
  });

  it("「テスト開始」の文を渡した結果を受けると、始めた記録に届いた時刻を残す", async () => {
    const { e, post } = await start();
    const input_id = `inp_${uuid(0x71)}`;
    const common = { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: SES, expire_at: 1_900_000_000 };
    e.table.seed("local", writeRow(localInputCodec, { ...common, schema_version: 2, input_id, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["始めてください"], origin: "acceptance_start", state: "claimed", created_at: AT } as never));
    e.table.seed("local", writeRow(acceptanceStartCodec, { ...common, user_id: ENDPOINT_OWNER, github: "acme/web", test_id: "t-1", start_id: uuid(0x72), kind: "test", input_id, required: { place: "phone", os: null, note: null }, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, same_chrome: false, requested_at: AT, delivered_at: null } as never));
    expect(await post("/v1/machine/local_input_results/create", { results: [{ input_id, state: "delivered" }] })).toMatchObject({ status: 200, body: { results: ["recorded"] } });
    expect(e.table.rows("local").find((row) => String(row["sk"]).startsWith("ACCEPTANCE_START#"))?.["delivered_at"]).toEqual(expect.any(String));
  });

  it("形の違う一覧は 400、動いていないセッションの一覧は 404 で断る", async () => {
    const { post } = await start();
    const twice = { session_id: SES, github: "acme/web", tests: [testOf(1), testOf(1)] };
    expect((await post("/v1/machine/acceptance_tests/create", twice)).status).toBe(400);
    expect(await post("/v1/machine/acceptance_tests/create", { ...twice, session_id: `ses_${uuid(0x99)}`, tests: [] })).toMatchObject({ status: 404, body: { reason: "not_found" } });
  });

  it("一時停止の間は要約値を受けない。受け入れテストの文を読めると名乗る入力の受け取りの要求を受ける", () => {
    expect(heartbeatRequest.safeParse(heartbeatBody({ paused: true })).success).toBe(true);
    expect(heartbeatRequest.safeParse(heartbeatBody({ paused: true, acceptance_tests: [] })).success).toBe(false);
    expect([{}, { acceptance_tests: true }].map((body) => inputsRequest.safeParse(body).success)).toEqual([true, true]);
  });
});
