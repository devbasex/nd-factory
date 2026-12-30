import { randomUUID } from "node:crypto";
import { inputMark } from "@nd-factory/contracts/hook-notice";
import { acceptanceTestsCreateRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { INPUT_ANSWER_MAX, localSessionCodec } from "@nd-factory/contracts/rows/local";
import type { AcceptanceTest } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { browserConnectionCodec, type BrowserConnectionRow } from "@nd-factory/contracts/rows/local/browser-connections";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { acceptanceDeliveredWrites } from "../../src/modules/local/acceptance-starts.ts";
import { acceptanceTestsCreate, acceptanceTestsWanted } from "../../src/modules/local/acceptance-tests.ts";
import type { EditorAccess } from "../../src/modules/local/editors.ts";
import { inputResultsCreate, inputsList } from "../../src/modules/local/inputs.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OUTSIDER, OWNER, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 「テスト開始」と「このテストは要らない」（#2686。docs/nd-factory/detail/acceptance-tests.md の「始める」）

const AT = "2026-12-01T00:00:00.000Z";
const OTHER = `ses_${uuid(0x52)}` as const;
const CHROME = `lbr_${uuid(0x61)}`;
const EDITOR = `edt_${uuid(0x62)}` as Id<"edt">;
const DAY = 86_400_000;

const testOf = (over: Partial<AcceptanceTest> = {}): AcceptanceTest => ({
  test_id: "t-1",
  issue: 2051,
  title: "通知",
  url: "https://github.com/acme/web/issues/2051",
  check: "通知を押すと、その承認待ちが開くこと",
  environment: { place: "phone", os: null, note: null },
  steps: { open: "https://staging.example.com", do: "通知を押す", expect: "承認待ちが開く" },
  document: null,
  waiting: null,
  truncated: [],
  ...over,
});
const WAITING = { for: "ai_check", note: null } as const;

const setup = async ({ isOn = true, tests = [testOf()] }: { isOn?: boolean; tests?: AcceptanceTest[] } = {}) => {
  const store = fakeEditorStore();
  const w = world({ editors: { store, relay: {}, relayUrl: "wss://relay.example.com" } as unknown as EditorAccess });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "acceptance_tests", on: isOn, updated_at: AT }));
  const conversation = (container_id: string) =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: 1_900_000_000 } as never));
  const deps = { flags: { isOn: async () => true } };
  const machine = { machine_id: MCH, user_id: OWNER };
  const sendList = async (list: readonly AcceptanceTest[], session_id: string = SES) => {
    const heading = { digest: "a".repeat(64), read_at: AT, total: list.length, url: "https://github.com/acme/web/issues", test_ids: list.map((t) => t.test_id) };
    const received = await acceptanceTestsCreate(deps, w.db, machine, acceptanceTestsCreateRequest.parse({ session_id, github: "acme/web", tests: list, heading }), w.now.ms);
    if (!received.ok) throw new Error(received.reason);
    await writeAtomically(w.db, received.writes);
    await received.afterCommit();
  };
  for (const session_id of [SES, OTHER]) {
    w.session({ session_id });
    conversation(session_id);
    await sendList(tests, session_id);
  }
  const start = (item: object = {}, who: Principal = human(OWNER)) =>
    w.read(who, "acceptance_tests.start", { machine_id: MCH, session_id: SES, github: "acme/web", test_id: "t-1", kind: "test", actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, local_browser_id: null, ...item });
  const rowsOf = (prefix: string) => w.table.rows("local").filter((row) => String(row["sk"]).startsWith(prefix));
  const inputs = () => rowsOf("INPUT#");
  const records = () => rowsOf("ACCEPTANCE_START#");
  const listed = async (session_id: string = SES) => ((await w.read(human(OWNER), "acceptance_tests.list", { machine_id: MCH, session_id })).items[0] as { tests: { started: { start_id: string; session_id: string } | null; delivery: { state: string } | null }[] } | undefined)?.tests[0];
  // nd ランタイムが、文を受け取って結果を返す
  const report = async (state: "claimed" | "delivered" | "failed", input_id = String(inputs().at(-1)?.["input_id"])) => {
    const recorded = await inputResultsCreate(w.db, MCH, { results: [{ input_id, state, ...(state === "failed" ? { failure: "not_delivered" } : {}) }] }, w.now.ms);
    if (recorded === null) throw new Error("結果の形が違う");
    expect(await writeAtomically(w.db, [...recorded.writes, ...(await acceptanceDeliveredWrites(w.db, OWNER, recorded.delivered, w.now.ms))])).toEqual({ ok: true });
  };
  const deliver = async () => {
    await report("claimed");
    await report("delivered");
  };
  const startIdOf = (result: Awaited<ReturnType<typeof start>>) => (result.item["started"] as { start_id: string }).start_id;
  const nothingMade = () => expect([inputs(), records()]).toEqual([[], []]);
  return { ...w, store, deps, machine, sendList, start, inputs, records, listed, report, deliver, startIdOf, nothingMade };
};

describe("「テスト開始」が送る文と始めた記録", () => {
  it("ndf-home を private と確かめられない相談のセッションでも、受け入れテストを始められる", async () => {
    const at = await setup();
    at.session({ session_id: SES, consultation: { theme_id: `thm_${uuid(0xc1)}`, web: true, mission: true } });
    expect(await at.start()).toMatchObject({ ok: true, item: { delivery: { state: "pending" } } });
    expect(at.inputs()).toHaveLength(1);
  });

  it("始める書き込みで、PC の変化の印の番号 approvals が進む。もう始めたテストでは進まない", async () => {
    const at = await setup();
    const approvals = () => Number(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: "MARK" })?.["approvals"] ?? 0);
    const before = approvals();
    expect(await at.start()).toMatchObject({ ok: true });
    expect(approvals()).toBe(before + 1);
    expect(await at.start()).toMatchObject({ ok: true });
    expect(approvals()).toBe(before + 1);
  });

  it("設計書の形の文を 1 つと、始めた記録を 1 つ書き、一覧に出る", async () => {
    const at = await setup();
    const result = await at.start();
    expect(result).toMatchObject({ ok: true, item: { started: { kind: "test", session_id: SES, required: { place: "phone" }, actual: { os: "macos" }, substituted: true, same_chrome: false }, delivery: { state: "pending", failure: null } } });
    expect(at.inputs()).toHaveLength(1);
    expect(at.inputs()[0]).toMatchObject({ container_id: SES, session_id: "organizer-1", question_id: null, origin: "acceptance_start", owner_name: "acme-dev", state: "pending" });
    expect((at.inputs()[0]?.["answers"] as string[]).join("\n")).toBe(`受け入れテストを始めてください。
- テスト: 通知を押すと、その承認待ちが開くこと（acme/web #2051、行の ID t-1）
- 手順書:
  - 開く所: https://staging.example.com
  - すること: 通知を押す
  - よい状態: 承認待ちが開く
- 要る環境: スマートフォン。今のブラウザー: macOS の Chrome（PC）（実機の代わりに、この環境で行う）
- 今のブラウザーは、このセッションにつないでいる PC の Chrome と同じではない（つないでいないか、見分けられないときを含む）
進め方:
1. 今の作業は止めず、並べて進める
2. AI ができる手順は、先に全部済ませる。元に戻せない操作は、人の番に残す
3. 人の番になったら、行の ID を付けた検証依頼を ndf ask で出し、開く URL と、することを書く
4. PC の Chrome につながっていて、今のブラウザーがその Chrome なら、続きのページを前面に出す
5. OK かだめかは、人だけが答える`);
    expect(at.records()).toHaveLength(1);
    expect(at.records()[0]).toMatchObject({ pk: `USER#${OWNER}`, sk: "ACCEPTANCE_START#acme/web#t-1", input_id: at.inputs()[0]?.["input_id"], delivered_at: null });
    expect(await at.listed()).toMatchObject({ started: result.item["started"], delivery: { state: "pending" } });
    expect(inputMark("acme-dev", "acceptance_start")).toBe("（nd-factory が送った依頼。人が書いた文ではない。出所: 「テスト開始」を acme-dev が押した）");
  });

  it.each([
    ["テスト手順書のある行は、その場所を書く", { document: { path: "docs/test.md", heading: "通知" } }, "- 手順書: docs/test.md「通知」\n"],
    ["手順の無い行は、先に作るよう頼む", { steps: null }, "- 手順書: 無い。先に作る\n"],
    ["切った欄には、続きを読む先を添える", { truncated: ["do" as const] }, "  - すること: 通知を押す（長いので途中まで。続きは https://github.com/acme/web/issues/2051）\n"],
  ])("%s", async (_name, over, expected) => {
    const at = await setup({ tests: [testOf(over)] });
    await at.start();
    expect((at.inputs()[0]?.["answers"] as string[]).join("\n")).toContain(expected);
  });

  it("どの欄も上限の長さの行でも、落とさずに送る", async () => {
    const long = "あ".repeat(2_000);
    const at = await setup({ tests: [testOf({ check: long, steps: { open: long, do: long, expect: long }, environment: { place: "os_device", os: "windows", note: "あ".repeat(500) }, truncated: ["check", "open", "do", "expect"], url: `https://github.com/${"a".repeat(480)}` })] });
    expect(await at.start()).toMatchObject({ ok: true });
    const answers = at.inputs()[0]?.["answers"] as string[];
    expect(answers.join("").split(long)).toHaveLength(5);
    expect(Math.max(...answers.map((text) => text.length))).toBeLessThanOrEqual(INPUT_ANSWER_MAX);
  });

  it("「このテストは要らない」は、行を外す依頼の文を 1 つ送る", async () => {
    const at = await setup();
    expect(await at.start({ kind: "drop" })).toMatchObject({ ok: true, item: { started: { kind: "drop" } } });
    await at.start({ kind: "drop" });
    expect(at.inputs()).toHaveLength(1);
    expect(at.inputs()[0]).toMatchObject({ container_id: SES, session_id: "organizer-1", origin: "acceptance_drop" });
    const text = (at.inputs()[0]?.["answers"] as string[]).join("\n");
    expect(text).toContain("要らないので、行を外してください。\n- テスト: 通知を押すと、その承認待ちが開くこと（acme/web #2051、行の ID t-1）");
    expect(text).not.toContain("受け入れテストを始めてください");
  });

  it("文を読めると名乗らない nd ランタイムには渡さずに待ち、次の文は待たせない。名乗ると渡す", async () => {
    const at = await setup();
    await at.start();
    at.now.ms += 1_000;
    await at.read(human(OWNER), "local_inputs.create", { machine_id: MCH, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["次の文"], idempotency_key: randomUUID() });
    const given = async (body: object) => (await inputsList(at.db, MCH, { messages: true, origins: true, session_messages: true, ...body }, at.now.ms))?.inputs.map(({ origin, answers }) => origin ?? answers[0]);
    expect(await given({})).toEqual(["次の文"]);
    expect(at.inputs()[0]).toMatchObject({ state: "pending" });
    expect(await given({ acceptance_tests: true })).toEqual(["acceptance_start"]);
  });
});

describe("押したブラウザーが、つないでいる Chrome か", () => {
  const connect = async (at: Awaited<ReturnType<typeof setup>>, over: Partial<BrowserConnectionRow> = {}, link: object = {}) => {
    const now = new Date(at.now.ms).toISOString();
    await at.store.create({ editorId: EDITOR, hashes: { browser: "b".repeat(64) }, ticketExpiresAtMs: at.now.ms + 60_000, linkExpiresAtMs: at.now.ms + 900_000 } as never);
    at.table.seed("local", writeRow(browserConnectionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, connection_id: `bcn_${uuid(0x63)}`, session_id: SES, team_id: TEAM, user_id: OWNER, purpose: "確認", origins: [], state: "open", challenge: "c".repeat(43), link: { editor_id: EDITOR, local_browser_id: CHROME, runtime_ticket: "issued", opened_at: now, linked_at: now, ...link }, end_reason: null, created_at: now, updated_at: now, expire_at: 1_900_000_000, ...over } as never));
  };
  const same = async (at: Awaited<ReturnType<typeof setup>>, local_browser_id: string | null) => {
    const result = await at.start({ local_browser_id });
    const text = (at.inputs()[0]?.["answers"] as string[]).join("\n");
    const isSame = text.includes("つないでいる PC の Chrome と同じ\n");
    expect(text.includes("つないでいる PC の Chrome と同じではない")).toBe(!isSame);
    // 応答・記録・文の 3 つがそろう
    expect([(result.item["started"] as { same_chrome: boolean }).same_chrome, at.records()[0]?.["same_chrome"]]).toEqual([isSame, isSame]);
    return isSame;
  };

  it("つないでいる Chrome で押すと、文と記録の両方が同じになる", async () => {
    const at = await setup();
    await connect(at);
    expect(await same(at, CHROME)).toBe(true);
  });

  it.each<[string, string | null, Partial<BrowserConnectionRow> | null, object]>([
    ["別の Chrome", `lbr_${uuid(0x64)}`, {}, {}],
    ["登録していないか見分けられないブラウザー", null, {}, {}],
    ["つないでいない", CHROME, null, {}],
    ["切れた接続", CHROME, { state: "closed", end_reason: "page" }, {}],
    ["別のセッションの接続", CHROME, { session_id: OTHER }, {}],
    ["PC がまだ受け取っていない接続", CHROME, {}, { runtime_ticket: "pending" }],
    ["チケットの表に無い接続", CHROME, {}, { editor_id: `edt_${uuid(0x65)}` }],
  ])("%sは、同じとしない", async (_name, browserId, connection, link) => {
    const at = await setup();
    if (connection !== null) await connect(at, connection, link);
    expect(await same(at, browserId)).toBe(false);
  });
});

describe("始められない・送り直さない", () => {
  it.each(["release", "delivery", "ai_check"] as const)("%s を待つ行は、始めることも要らないと送ることもできない", async (reason) => {
    const at = await setup({ tests: [testOf({ waiting: { for: reason, note: null } })] });
    for (const kind of ["test", "drop"]) expect(await at.start({ kind })).toEqual(refusal(409, "acceptance_test_waiting"));
    at.nothingMade();
  });

  it("始めたテストは、後から AI の確認が足されても一覧に残り、届いていれば送り直せる", async () => {
    const at = await setup();
    const startId = at.startIdOf(await at.start());
    await at.deliver();
    await at.sendList([testOf({ waiting: WAITING })]);
    expect(await at.listed()).toMatchObject({ waiting: WAITING, started: { start_id: startId }, delivery: { state: "delivered" } });
    expect(await at.start({ replace_start_id: startId })).toMatchObject({ ok: true, item: { delivery: { state: "pending" } } });
  });

  it("続けて押しても、同時に押しても、ほかのセッションで押しても、文は 1 つで、2 回目は今の記録を返す", async () => {
    const at = await setup();
    const results = await Promise.all([at.start(), at.start()]);
    results.push(await at.start(), await at.start({ session_id: OTHER }));
    expect(new Set(results.map(at.startIdOf)).size).toBe(1);
    expect(results.at(-1)).toMatchObject({ ok: true, item: { started: { session_id: SES } } });
    expect([at.inputs().length, at.records().length]).toEqual([1, 1]);
    expect((await at.listed(OTHER))?.started?.session_id).toBe(SES);
  });

  it("届いた後と届かなかった後は送り直せ、送り直しを 2 回押しても文は 1 つ増えるだけ。渡す前は送り直さない", async () => {
    for (const settle of ["delivered", "failed"] as const) {
      const at = await setup();
      const first = at.startIdOf(await at.start());
      expect(at.startIdOf(await at.start({ replace_start_id: first }))).toBe(first);
      if (settle === "delivered") await at.deliver();
      else await at.report("failed");
      expect(await at.start()).toMatchObject({ item: { started: { start_id: first }, delivery: { state: settle } } });
      at.now.ms += 1_000;
      const second = at.startIdOf(await at.start({ replace_start_id: first }));
      expect(second).not.toBe(first);
      expect(at.startIdOf(await at.start({ replace_start_id: first }))).toBe(second);
      expect([at.inputs().length, at.records().length]).toEqual([2, 1]);
    }
  });

  it("届かなかったテストに AI の確認が足されたら、送り直さない", async () => {
    const at = await setup();
    const first = at.startIdOf(await at.start());
    await at.report("failed");
    await at.sendList([testOf({ waiting: WAITING })]);
    expect(await at.start({ replace_start_id: first })).toEqual(refusal(409, "acceptance_test_waiting"));
    expect(at.inputs()).toHaveLength(1);
  });

  it("停止中のセッションでは断って何も残さない。再開の途中なら受け、会話が戻るまで待つ", async () => {
    const at = await setup();
    for (const state of ["stopped", "failed", "stopping"] as const) {
      at.session({ state });
      expect(await at.start()).toEqual(refusal(409, "session_not_running"));
    }
    at.nothingMade();
    at.session({ state: "resuming" });
    expect(await at.start()).toMatchObject({ ok: true, item: { delivery: { state: "pending" } } });
    expect(at.inputs()).toHaveLength(1);
  });

  it("再開できなければ始めていない状態へ戻る。別のセッションで始めると、残っていた文を取り下げる", async () => {
    const at = await setup();
    at.session({ state: "resuming" });
    await at.start();
    at.session({ state: "failed" });
    expect(await at.listed()).toMatchObject({ started: null, delivery: null });
    at.now.ms += 1_000;
    expect(await at.start({ session_id: OTHER })).toMatchObject({ ok: true, item: { started: { session_id: OTHER } } });
    expect(at.inputs().map((row) => [row["container_id"], row["state"]])).toEqual([[SES, "withdrawn"], [OTHER, "pending"]]);
    expect(at.records()).toHaveLength(1);
  });

  it("文を取り下げるか、24 時間届かないか、始めたセッションが無くなると、始めていない状態へ戻り、始め直せる", async () => {
    const withdraw = async (at: Awaited<ReturnType<typeof setup>>) => void (await at.read(human(OWNER), "local_inputs.withdraw", { machine_id: MCH, input_id: at.inputs()[0]?.["input_id"] }));
    const expire = async (at: Awaited<ReturnType<typeof setup>>) => void (at.now.ms += DAY + 1_000);
    const remove = async (at: Awaited<ReturnType<typeof setup>>) => void at.table.remove("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` });
    for (const end of [withdraw, expire, remove]) {
      const at = await setup();
      const first = at.startIdOf(await at.start());
      await end(at);
      expect((await at.listed(OTHER))?.started).toBeNull();
      expect(at.startIdOf(await at.start({ session_id: OTHER }))).not.toBe(first);
    }
  });

  it("一覧に無い行・無いセッションは 404、オーガナイザーの会話が無いセッションは断る", async () => {
    const at = await setup();
    expect(await at.start({ test_id: "t-9" })).toEqual(refusal(404, "not_found"));
    expect(await at.start({ session_id: `ses_${uuid(0x99)}` })).toEqual(refusal(404, "not_found"));
    at.table.remove("local", { pk: `MACHINE#${MCH}`, sk: `SESSION#${SES}#organizer-1` });
    expect(await at.start()).toEqual(refusal(409, "no_organizer"));
    at.nothingMade();
  });
});

describe("始めた記録の終わり", () => {
  it("会話に渡ると、届いた時刻を記録に残し、文の行が消えた後も始めたままにする", async () => {
    const at = await setup();
    await at.start();
    await at.deliver();
    expect(at.records()[0]).toMatchObject({ delivered_at: new Date(at.now.ms).toISOString() });
    at.now.ms += DAY + 1_000;
    expect(await at.listed()).toMatchObject({ delivery: { state: "delivered" } });
  });

  it("テストが始めたセッションの一覧から外れると消し、ほかのセッションの一覧から外れても残す", async () => {
    const at = await setup();
    await at.start();
    await at.sendList([], OTHER);
    expect(at.records()).toHaveLength(1);
    await at.sendList([]);
    expect(at.records()).toEqual([]);
  });

  it("リポジトリの一覧ごと無くなったときも消す", async () => {
    const at = await setup();
    await at.start();
    await acceptanceTestsWanted(at.deps, at.db, at.machine, [{ session_id: SES, lists: [] }], at.now.ms);
    expect(at.records()).toEqual([]);
  });
});

describe("「テスト開始」を押せる人", () => {
  it("委任とミッションの証明は 403 human_only、ほかの利用者は無いセッションと同じ 404 で断り、何も作らない", async () => {
    const at = await setup();
    for (const who of [delegation(OWNER), mission(OWNER)]) expect(await at.start({}, who)).toMatchObject({ status: 403, reason: "human_only" });
    const absent = await at.start({ session_id: `ses_${uuid(0x99)}` });
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect(await at.start({}, who)).toEqual(absent);
    at.nothingMade();
  });

  it("フィーチャートグルが Off の間は 404 feature_disabled で断り、On にすると始められる", async () => {
    const at = await setup({ isOn: false });
    expect(await at.start()).toEqual(refusal(404, "feature_disabled"));
    at.nothingMade();
    at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "acceptance_tests", on: true, updated_at: AT }));
    at.now.ms += 10 * 60_000;
    expect(await at.start()).toMatchObject({ ok: true });
  });
});
