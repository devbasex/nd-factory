// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import approvalExamples from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { AcceptanceDetail } from "../src/screens/local/acceptance-detail.tsx";
import type { AcceptanceList } from "../src/screens/local/acceptance-view.ts";
import { isOpenAsk } from "../src/screens/local/queue-ask.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { createI18n } from "../src/i18n/context.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 受け入れテストの詳細の操作（#2746。docs/nd-factory/human-checks.md の「テスト開始」「人の番」「答えた後」）。値はどれも作り物

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d092";
const INPUT = "inp_01935b4e-7c2a-7d10-8f3e-00000000e501";
const START = "01935b4e-7c2a-7d10-8f3e-000000002520";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

type Test = AcceptanceList["tests"][number];
type Started = NonNullable<Test["started"]>;
let serial = 0;
/** 終わり方はページを開いている間だけ覚えるので、テストごとに別の行の ID を使う */
const testOf = (over: Partial<Test> = {}): Test => ({ test_id: `t-${serial}`, issue: 1, title: "通知から開く", url: "https://github.com/acme/web/issues/1", check: "通知を押すと開く", environment: { place: "pc_browser", os: null, note: null }, steps: null, document: null, waiting: null, truncated: [], started: null, delivery: null, approval_id: null, ...over });
const startedBy = (over: Partial<Started> = {}): Started => ({ start_id: START, kind: "test", machine_id: MACHINE as Started["machine_id"], session_id: SES as Started["session_id"], required: { place: "phone", os: null, note: null }, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: false, same_chrome: false, input_id: INPUT as Started["input_id"], requested_at: "2026-01-02T23:59:00.000Z", ...over });
const RUNNING = { delivery: { state: "delivered", failure: null } } as const;
const PENDING = { delivery: { state: "pending", failure: null } } as const;
const turn = (over: Partial<Started> = {}) => testOf({ started: startedBy(over), ...RUNNING, approval_id: APPROVAL as Test["approval_id"] });

const VERIFY = approvalExamples.normal.concat(approvalExamples.edge as never).map((one) => (one as unknown as { item: Approval }).item).find((one) => one?.gate === "verify")!;
const approvalOf = (condition: boolean | undefined, over: Partial<Approval> = {}): Approval => ({
  ...VERIFY,
  approval_id: APPROVAL as Approval["approval_id"],
  answerable: false,
  material: { ...VERIFY.material!, verify: { ...VERIFY.material!.verify!, acceptance_test_id: "t-1", ...(condition === undefined ? {} : { has_condition: condition }) } },
  ...over,
});

beforeEach(() => {
  window.sessionStorage.clear();
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
  serial += 1;
});

type World = { tests: Test[]; approval?: Approval; container?: string; machine?: object; userAgent?: string; replies?: Record<string, (item: Record<string, unknown>) => unknown> };
async function open(world: World) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(world.userAgent ?? MAC);
  const listed = () => ({ ok: true, items: [{ machine_id: MACHINE, session_id: SES, github: "acme/web", read_at: "2026-01-02T23:00:00.000Z", total: 1, url: "https://github.com/acme/web/issues", rest: 0, tests: world.tests }], next_cursor: null });
  const { client, calls } = clientOf({
    "acceptance_tests.list": listed,
    "acceptance_tests.start": () => ({ ok: true, item: { started: startedBy(), ...PENDING } }),
    "local_inputs.withdraw": () => ({ ok: true, item: { input_id: INPUT } }),
    "session_containers.resume": () => ({ ok: true, item: { session_id: SES } }),
    "session_secrets.list": () => ({ ok: true, items: [], next_cursor: null }),
    "session_clouds.list": () => ({ ok: true, items: [], next_cursor: null }),
    "approvals.get": () => ({ ok: true, item: world.approval }),
    "approvals.answer": () => ({ ok: true, item: { approval_id: APPROVAL } }),
    ...world.replies,
  });
  const container = (session_id: string, name: string, state: string) => ({ machine_id: MACHINE, session_id, name, repository: "acme/web", project_id: "prj_1", state, consultation: null, step: null });
  const feed = {
    ...NO_FEED,
    machines: [{ machine_id: MACHINE, state: "online", runtime_outdated: false, containers: "ready", paused: false, ...world.machine }],
    containers: [container(SES, "S1", world.container ?? "running"), container(OTHER, "S12", "running")],
  };
  const test = world.tests[0]!;
  const { host } = render(
    <FeatureFlagsContext value={new Map([["acceptance_tests", true]])}>
      <SessionFeedContext value={feed as never}>
        <AcceptanceDetail client={client as never} io={io} machineId={MACHINE} containerId={SES} search={`?panel=test&repo=acme%2Fweb&item=${test.test_id}`} back={false} />
      </SessionFeedContext>
    </FeatureFlagsContext>,
    createI18n("ja", "UTC", () => NOW),
  );
  await settle();
  const sent = (name: string) => calls.filter((call) => call.name === name).map(({ item }) => item);
  const press = async (name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };
  /** 一覧を差し替えて、見える状態へ戻ったときと同じ読み直しをさせる */
  const reread = async (tests: Test[]) => {
    world.tests = tests;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
  };
  return { host, sent, press, reread, names: () => [...host.querySelectorAll('[data-part="acceptance-actions"] .nd-answer-bar button')].map((one) => one.textContent) };
}

describe("テスト開始", () => {
  it("続けて 2 回押しても、送るのは 1 回だけ。届くまでは「送っています」と「取り下げる」を出す", async () => {
    const test = testOf();
    const world: World = { tests: [test] };
    // API は、始めた記録を一覧に載せる
    world.replies = { "acceptance_tests.start": () => ((world.tests = [{ ...test, started: startedBy(), ...PENDING }]), { ok: true, item: { started: startedBy(), ...PENDING } }) };
    const at = await open(world);
    expect(at.host.textContent).toContain("「S1」のオーガナイザーに送ります");
    click(buttonNamed(at.host, "テスト開始"));
    await at.press("テスト開始");
    expect(at.sent("acceptance_tests.start")).toEqual([{ machine_id: MACHINE, session_id: SES, github: "acme/web", test_id: test.test_id, kind: "test", substituted: false, actual: { device: "pc", os: "macos", browser: "Chrome" }, local_browser_id: null }]);
    expect(at.host.textContent).toContain("オーガナイザーに送っています");
    expect(at.names()).toEqual(["取り下げる"]);
    await at.press("取り下げる");
    expect(at.sent("local_inputs.withdraw")).toEqual([{ machine_id: MACHINE, input_id: INPUT }]);
  });

  it("停止中なら、再開を先に送り、受けられてから始める", async () => {
    const at = await open({ tests: [testOf()], container: "stopped" });
    expect(at.names()).toEqual(["セッションを再開して始める", "このテストは不要"]);
    await at.press("セッションを再開して始める");
    expect([at.sent("session_containers.resume").length, at.sent("acceptance_tests.start").length]).toEqual([1, 1]);
  });

  it("再開できなければ、理由を出し、始めない", async () => {
    const at = await open({ tests: [testOf()], container: "stopped", replies: { "session_containers.resume": () => ({ ok: false, status: 409, reason: "state_mismatch" }) } });
    await at.press("セッションを再開して始める");
    expect(at.host.querySelector('[role="alert"]')).not.toBeNull();
    expect(at.sent("acceptance_tests.start")).toEqual([]);
  });

  it.each([
    ["not_delivered", "オーガナイザーに届きませんでした"],
    ["unconfirmed", "会話に出ていないかを見てください"],
  ] as const)("届かなかったテスト（%s）には理由と「もう一度送る」を出し、見ていた記録を添えて送り直す", async (failure, text) => {
    const at = await open({ tests: [testOf({ started: startedBy(), delivery: { state: "failed", failure } })] });
    expect(at.host.querySelector('[role="alert"]')?.textContent).toContain(text);
    await at.press("もう一度送る");
    expect(at.sent("acceptance_tests.start")).toMatchObject([{ replace_start_id: START }]);
  });

  it("届かなかったテストに待つものができたら、送り直せない。届いたテストは送り直せる", async () => {
    const waiting = { for: "ai_check", note: null } as const;
    expect((await open({ tests: [testOf({ waiting, started: startedBy(), delivery: { state: "failed", failure: "not_delivered" } })] })).names()).toEqual([]);
    expect((await open({ tests: [testOf({ waiting, started: startedBy(), ...RUNNING })] })).names()).toEqual(["もう一度送る"]);
  });

  it("別のセッションで始めているテストには、その会話へのリンクだけを出す", async () => {
    const at = await open({ tests: [testOf({ started: startedBy({ session_id: OTHER as Started["session_id"] }), ...RUNNING })] });
    expect(at.host.textContent).toContain("「S12」でテスト中です");
    expect(at.names()).toEqual([]);
    expect([...at.host.querySelectorAll("a")].find((a) => a.textContent === "「S12」の会話を開く")?.getAttribute("href")).toContain(OTHER);
  });

  it("PC につながらない間と、nd ランタイムが古い間は、いつ届くかを添える", async () => {
    const tests = [testOf({ started: startedBy(), ...PENDING })];
    const next = (host: HTMLElement) => host.querySelector('[data-part="reason-next"]')?.getAttribute("data-next");
    const offline = (await open({ tests, machine: { state: "offline" } })).host;
    expect([offline.textContent, next(offline)]).toEqual([expect.stringContaining("PC がオンラインになると届きます"), "connect"]);
    const outdated = (await open({ tests, machine: { runtime_outdated: true } })).host;
    expect([outdated.textContent, next(outdated)]).toEqual([expect.stringContaining("nd ランタイムを更新すると届きます"), "update"]);
  });

  it("始めるのを断られたら、理由と次の一手を出し、代えると答えた内容のまま、もう一度押すまで送らない", async () => {
    const at = await open({ tests: [testOf({ environment: { place: "phone", os: null, note: null } })], replies: { "acceptance_tests.start": () => ({ ok: false, status: 409, reason: "session_not_running" }) } });
    await at.press("テスト開始");
    await at.press("この環境で代えて始める");
    expect(at.host.querySelector('[role="alert"]')?.textContent).toContain("セッションが動いていません");
    expect(at.host.querySelector('[data-part="refusal-next"]')?.getAttribute("data-next")).toBe("session");
    expect(at.sent("acceptance_tests.start")).toHaveLength(1);
    await at.press("同じ内容でもう一度");
    const [first, again] = at.sent("acceptance_tests.start");
    expect(again).toEqual(first);
    expect(again).toMatchObject({ substituted: true });
  });

  it("「このテストは不要」は環境を聞かずに送り、一覧から外れたら外したことを出す", async () => {
    const test = testOf({ environment: { place: "phone", os: null, note: null } });
    const at = await open({ tests: [test] });
    await at.press("このテストは不要");
    expect(at.sent("acceptance_tests.start")).toMatchObject([{ kind: "drop", substituted: false }]);
    await at.reread([{ ...test, started: startedBy({ kind: "drop" }), ...RUNNING }]);
    await at.reread([]);
    expect(at.host.textContent).toContain("オーガナイザーが #1 からこのテストを削除しました");
  });
});

describe("実機に合うかの問い", () => {
  const phone = () => testOf({ environment: { place: "phone", os: null, note: null } });

  it("合わなければ、送る前に聞き、代えたことを添えて始める", async () => {
    const at = await open({ tests: [phone()] });
    await at.press("テスト開始");
    expect(at.host.querySelector('[data-part="acceptance-environment-ask"]')?.textContent).toContain("このテストは「スマートフォン」で行う想定です。今の環境は macOS の Chrome です。");
    expect(at.sent("acceptance_tests.start")).toEqual([]);
    await at.press("この環境で代えて始める");
    expect(at.sent("acceptance_tests.start")).toMatchObject([{ substituted: true }]);
  });

  it("「実機で開く」は、詳細の URL をコピーし、始めない", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const test = phone();
    const at = await open({ tests: [test] });
    await at.press("テスト開始");
    await at.press("実機で開く（リンクをコピー）");
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^http.*\\?panel=test&repo=acme%2Fweb&item=${test.test_id}$`)));
    expect(at.sent("acceptance_tests.start")).toEqual([]);
  });

  it("合えば、聞かずに始める", async () => {
    const at = await open({ tests: [phone()], userAgent: IPHONE });
    await at.press("テスト開始");
    expect(at.sent("acceptance_tests.start")).toMatchObject([{ substituted: false, actual: { device: "phone", os: "ios", browser: "Safari" } }]);
  });

  it("行える場所の記載が無ければ、合わないと決めずに聞く", async () => {
    const at = await open({ tests: [testOf({ environment: { place: "unspecified", os: null, note: null } })] });
    await at.press("テスト開始");
    expect(at.host.textContent).toContain("行える場所の記載がありません");
  });
});

describe("人の番", () => {
  it.each([
    ["着手の条件がある依頼", true, ["OK", "だめ", "後で"]],
    ["有無が分からない依頼", undefined, ["OK", "だめ", "後で"]],
    ["着手の条件の無い依頼", false, ["済んだ", "期待と違う", "できない"]],
  ] as const)("%sの答え", async (_name, condition, names) => {
    expect((await open({ tests: [turn()], approval: approvalOf(condition) })).names()).toEqual(names);
  });

  it("上限で切った項目の名前を、手順と一緒に出す", async () => {
    const approval = approvalOf(true);
    approval.material!.truncated = ["steps"];
    const at = await open({ tests: [turn()], approval });
    expect(at.host.textContent).toContain("長いため途中で切った項目: 手順");
  });

  it("「だめ」は、見えたことを書くまで送れない。手順が 1 つなら、違った手順を選ばせない", async () => {
    const approval = approvalOf(true);
    approval.material!.verify!.steps = approval.material!.verify!.steps.slice(0, 1);
    const at = await open({ tests: [turn({ substituted: true })], approval });
    expect(at.host.textContent).toContain("「スマートフォン」の代わりに、macOS の Chrome で確認します");
    await at.press("だめ");
    expect(at.host.querySelector('input[type="radio"]')).toBeNull();
    expect(at.host.textContent).toContain("実機でやり直せます");
    await at.press("だめと回答する");
    expect(at.sent("approvals.answer")).toEqual([]);
    typeInto(at.host.querySelector("textarea"), "一覧が開いた");
    await at.press("だめと回答する");
    expect(at.sent("approvals.answer")).toMatchObject([{ answer: "different", step: 1, reason: "一覧が開いた" }]);
  });

  it("「後で」は理由を書かなくても送れ、まだ始めていない状態に戻る", async () => {
    const test = turn();
    const world: World = { tests: [test], approval: approvalOf(true) };
    const at = await open(world);
    await at.press("後で");
    await at.press("後でと回答する");
    expect(at.sent("approvals.answer")).toMatchObject([{ answer: "cannot", reason: "後で" }]);
    world.approval = answered("cannot", "2026-01-03T00:00:00.000Z");
    await at.reread([{ ...test, started: null, delivery: null, approval_id: null }]);
    expect(at.names()).toEqual(["テスト開始", "このテストは不要"]);
    expect(at.host.querySelector('[data-part="acceptance-state"]')?.textContent).toBe("まだ始めていません");
  });

  const answered = (word: "as_expected" | "different" | "cannot", answered_at: string, condition = true) =>
    approvalOf(condition, { state: "answered", can_answer: false, answer: { word, reason: null, step: null, option: null, answered_at, answered_by_name: "サンプル" } as never });

  it.each([
    ["2026-01-02T23:55:00.000Z", "回答を #1 に反映しています"],
    ["2026-01-02T23:40:00.000Z", "まだ反映できていません"],
  ])("答えた後は反映を待ち、10 分を過ぎたら Issue を見るよう出す（%s に答えた）", async (at, text) => {
    const { host } = await open({ tests: [turn()], approval: answered("as_expected", at) });
    expect(host.querySelector('[data-part="acceptance-reflecting"]')?.textContent).toContain(text);
  });

  it("セッションが停止中なら、再開すると反映すると出す", async () => {
    const { host } = await open({ tests: [turn()], approval: answered("as_expected", "2026-01-02T23:55:00.000Z"), container: "stopped" });
    expect(host.querySelector('[data-part="acceptance-reflecting"]')?.textContent).toContain("セッションを再開すると");
  });

  it("答えた印が一覧から消えても「テスト中」に戻さず、行が外れたら結果と残りの件数と「次のテストへ」を出す", async () => {
    const test = turn();
    const next = testOf({ test_id: "next" });
    const at = await open({ tests: [test, next], approval: answered("as_expected", "2026-01-02T23:59:00.000Z") });
    await at.reread([{ ...test, approval_id: null }, next]);
    expect(at.host.querySelector('[data-part="acceptance-reflecting"]')).not.toBeNull();
    await at.reread([next]);
    const result = at.host.querySelector('[data-part="acceptance-result"]');
    expect(result?.textContent).toContain("OK を #1 に反映しました。 #1 の残りは 1 件です。");
    expect([...result!.querySelectorAll("a")].find((a) => a.textContent === "次のテストへ")?.getAttribute("href")).toContain("item=next");
  });

  it("直ってもう一度出たテストは、前の答えを引き継がず、始められる", async () => {
    const test = turn();
    const at = await open({ tests: [test], approval: answered("different", "2026-01-02T23:59:00.000Z") });
    await at.reread([]);
    expect(at.host.textContent).toContain("不具合を起票し、#1 に関連付けました");
    await at.reread([{ ...test, started: null, delivery: null, approval_id: null }]);
    expect(at.names()).toEqual(["テスト開始", "このテストは不要"]);
  });

  it.each(["as_expected", "different"] as const)("着手の条件の無い依頼に答えた後（%s）は、終わりにせず、AI が続きを進めていると出す", async (word) => {
    const test = turn();
    const at = await open({ tests: [test], approval: answered(word, "2026-01-02T23:59:00.000Z", false) });
    await at.reread([{ ...test, approval_id: null }]);
    expect(at.host.textContent).toContain("AI が進めています");
  });

  it("始めたテストの依頼は、会話の回答待ちに数えない", () => {
    expect([isOpenAsk(approvalOf(true) as never), isOpenAsk({ ...approvalOf(true), answerable: true } as never)]).toEqual([false, true]);
  });
});
