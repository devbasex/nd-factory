// @vitest-environment jsdom
import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type AcceptanceList, acceptanceOf } from "../src/screens/local/acceptance-view.ts";
import { QueueBand } from "../src/screens/local/queue-band.tsx";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import type { QueueItem, SessionQueue } from "../src/screens/local/queue-view.ts";
import { SessionQueuePanel } from "../src/screens/local/session-queue-panel.tsx";
import { createI18n } from "../src/i18n/context.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 進捗のパネルの「受け入れテスト」のカード（#2522。docs/nd-factory/human-checks.md の「進捗のカード」）。値はどれも作り物

const NOW = Date.parse("2026-01-02T23:30:00.000Z");
const AT = "2026-01-02T23:00:00.000Z";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";

type Test = AcceptanceList["tests"][number];
const testOf = (issue: number, over: Partial<Test> = {}, place: Test["environment"]["place"] = "pc_browser"): Test => ({
  test_id: `t-${issue}`,
  issue,
  title: `題 ${issue}`,
  url: `https://github.com/acme/web/issues/${issue}`,
  check: `確認 ${issue}`,
  environment: { place, os: null, note: null },
  steps: null,
  document: null,
  waiting: null,
  truncated: [],
  started: null,
  delivery: null,
  approval_id: null,
  ...over,
});
const started = (over: Partial<NonNullable<Test["started"]>> = {}, state: NonNullable<Test["delivery"]>["state"] = "delivered"): Partial<Test> => ({
  started: { start_id: "01935b4e-7c2a-7d10-8f3e-000000002520", kind: "test", machine_id: MACHINE, session_id: SES, required: { place: "phone", os: null, note: null }, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, same_chrome: false, input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e501" as NonNullable<Test["started"]>["input_id"], requested_at: AT, ...over },
  delivery: { state, failure: null },
});
const listOf = (tests: readonly Test[], over: Partial<AcceptanceList> = {}): AcceptanceList => ({ machine_id: MACHINE, session_id: SES, github: "acme/web", read_at: AT, total: tests.length, url: "https://github.com/acme/web/issues", rest: 0, tests: [...tests], ...over });
const item = (issue: number, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "web", github: "acme/web", name: `#${issue}`, result, reason: null, title: `題 ${issue}`, position: null, waits: null, ...over });
const queueOf = (items: QueueItem[]): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items, runs: [] });

const panel = (lists: readonly AcceptanceList[], items: QueueItem[] = [item(1, "queued", { position: 1 })], locale: "ja" | "en" = "ja") =>
  render(<QueuePanelBody queue={queueOf(items)} receivedAt={null} halted={false} search="?panel=queue" now={NOW} acceptance={lists} />, createI18n(locale, "UTC", () => NOW)).host;
const card = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-card="acceptance"]');
const countOf = (host: HTMLElement) => card(host)?.querySelector('[data-part="card-name"] .nd-note')?.textContent;
const rowsOf = (host: HTMLElement) => [...(card(host)?.querySelectorAll("[data-test]") ?? [])];
const issuesOf = (host: HTMLElement) => rowsOf(host).map((row) => row.querySelector('[data-part="acceptance-issue"]')?.textContent);
const cardsOf = (host: HTMLElement) => [...host.querySelectorAll("section[data-card]")].map((one) => one.getAttribute("data-card"));
const entriesOf = (host: HTMLElement, name: string) => [...host.querySelectorAll(`section[data-card="${name}"] [data-entry]`)].map((one) => one.getAttribute("data-entry"));
const waitOf = (host: HTMLElement, issue: number) => host.querySelector(`[data-entry="web/#${issue}"] [data-part="acceptance-wait"]`)?.textContent ?? null;
const showAll = (host: HTMLElement) => click(card(host)!.querySelector('[data-control="acceptance-more"]')!);

afterEach(unmountAll);

describe("カードの並びと件数", () => {
  it("あなたの番・始めたもの・まだ始めていないものの順に、始めていないものは行える場所と Issue の番号の順に並べる", () => {
    const host = panel([
      listOf([
        testOf(9, {}, "occasion"),
        testOf(8),
        testOf(7),
        testOf(6, {}, "phone"),
        testOf(5, started({ session_id: OTHER })),
        testOf(4, started({}, "pending")),
        testOf(3, started()),
        testOf(2, started({}, "failed")),
        testOf(1, { ...started(), approval_id: APPROVAL }),
        testOf(10, started({ kind: "drop" })),
      ]),
    ]);
    showAll(host);
    expect(rowsOf(host).map((row) => [row.querySelector('[data-part="acceptance-issue"]')?.textContent, row.querySelector('[data-part="acceptance-label"]')?.textContent])).toEqual([
      ["#1", "あなたの番"],
      ["#2", "届きませんでした"],
      ["#3", "テスト中"],
      ["#4", "送っています"],
      ["#5", "別のセッションでテスト中"],
      ["#10", "不要にしています"],
      ["#6", "スマートフォン"],
      ["#7", "PC のブラウザー"],
      ["#8", "PC のブラウザー"],
      ["#9", "場面が来たとき"],
    ]);
  });

  it("60 件あっても初めは 5 件を出し、「ほかの n 件を表示」で全部を開き、行える場所で絞れる。500 文字を超える文も切らない", () => {
    const long = "長".repeat(600);
    const host = panel([listOf(Array.from({ length: 60 }, (_, i) => testOf(i + 1, i === 59 ? { check: long } : {}, i < 20 ? "phone" : "pc_browser")))]);
    expect([countOf(host), rowsOf(host).length, card(host)!.querySelector("select")]).toEqual(["60", 5, null]);
    expect(card(host)!.querySelector('[data-control="acceptance-more"]')?.textContent).toBe("ほかの 55 件を表示");
    showAll(host);
    expect(rowsOf(host)).toHaveLength(60);
    expect(rowsOf(host).at(-1)?.textContent).toContain(long);
    const select = card(host)!.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["すべて（60）", "スマートフォン（20）", "PC のブラウザー（40）"]);
    act(() => {
      select.value = "phone";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rowsOf(host)).toHaveLength(20);
  });

  it("200 件を超えると、件数に残りを含め、残りの数と全部を読む URL をリポジトリごとに出す", () => {
    const host = panel([listOf(Array.from({ length: 200 }, (_, i) => testOf(i + 1)), { total: 230, rest: 30 }), listOf([testOf(1)], { github: "acme/api" })]);
    expect(countOf(host)).toBe("231");
    showAll(host);
    const rests = [...card(host)!.querySelectorAll('[data-part="acceptance-rest"]')];
    expect(rests.map((one) => [one.textContent?.includes("acme/web"), one.textContent?.includes("30 件"), one.querySelector("a")?.getAttribute("href")])).toEqual([[true, true, "https://github.com/acme/web/issues"]]);
  });

  it("リポジトリが 2 つでも、同じ番号と同じ行の ID のテストを混ぜない", () => {
    const host = panel([listOf([testOf(1)]), listOf([testOf(1, { check: "API の確認", url: "https://github.com/acme/api/issues/1" })], { github: "acme/api" })], [item(1, "human_work"), item(1, "verifying", { repo: "api", github: "acme/api" })]);
    expect(issuesOf(host)).toEqual(["acme/api#1", "acme/web#1"]);
    expect(rowsOf(host).map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual(["https://github.com/acme/api/issues/1", "https://github.com/acme/web/issues/1"]);
    const one = panel([listOf([testOf(1)])], [item(1, "human_work"), item(1, "verifying", { repo: "api", github: "acme/api" })]);
    expect([issuesOf(one), entriesOf(one, "verify")]).toEqual([["#1"], ["api/#1"]]);
  });

  it("行はリポジトリと行の ID を持つ詳細の URL を、番号は Issue を開く。切った文には続きを読む所を添える", () => {
    const host = panel([listOf([testOf(1, { truncated: ["check"] })])]);
    expect([...rowsOf(host)[0]!.querySelectorAll("a, button")].map((one) => one.getAttribute("href"))).toEqual(["https://github.com/acme/web/issues/1", "/?panel=test&repo=acme%2Fweb&item=t-1"]);
    expect(rowsOf(host)[0]!.textContent).toContain("続きは Issue で読めます");
  });

  it("オーガナイザーが検証依頼で頼んだ、人の始めていないテストは出さない", () => {
    expect(issuesOf(panel([listOf([testOf(1, { approval_id: APPROVAL }), testOf(2)])]))).toEqual(["#2"]);
  });

  it("英語でも、見出し・場所・状態が訳した語で出る", () => {
    const host = panel([listOf([testOf(1, started()), testOf(2, {}, "phone")])], undefined, "en");
    expect(card(host)?.getAttribute("aria-label")).toBe("Acceptance tests");
    expect(rowsOf(host).map((row) => row.querySelector('[data-part="acceptance-label"]')?.textContent)).toEqual(["Testing", "Phone"]);
  });
});

describe("「マージ後の確認」との分け方", () => {
  const release: QueueItem = { kind: "release", repo: "web", name: "patch", result: "asking", reason: null, title: null, position: null, waits: null };

  it("リリース・受け入れテスト・マージ後の確認の順に、開いて始める。待っているものの無い Issue は受け入れテストだけに出す", () => {
    const host = panel([listOf([testOf(1), testOf(2, { waiting: { for: "release", note: null } })])], [release, item(1, "human_work"), item(2, "human_work"), item(3, "verifying")]);
    expect(cardsOf(host)).toEqual(["release", "acceptance", "verify", "develop", "before", "flow"]);
    expect(card(host)!.querySelector("details")!.open).toBe(true);
    expect([countOf(host), issuesOf(host), entriesOf(host, "verify")]).toEqual(["1", ["#1"], ["web/#2", "web/#3"]]);
  });

  it.each([
    ["release", "リリースを待っています"],
    ["delivery", "届くのを待っています"],
    ["ai_check", "AI が確認しています"],
  ] as const)("%s を待つテストはカードと件数に出さず、行に理由と「このあと受け入れテスト」を出す", (step, text) => {
    const host = panel([listOf([testOf(1, { waiting: { for: step, note: "v2.4.0 が出ています" } })], { total: 0 })], [item(1, "human_work")]);
    expect(card(host)).toBeNull();
    expect(waitOf(host, 1)).toBe(`${text} ・ v2.4.0 が出ています ・ このあと受け入れテスト`);
  });

  it("待つ理由は、最初に済んでいない 1 つだけを出す", () => {
    expect(waitOf(panel([listOf([testOf(1, { waiting: { for: "ai_check", note: null } }), testOf(1, { test_id: "b", waiting: { for: "delivery", note: null } })])], [item(1, "human_work")]), 1)).toBe("届くのを待っています ・ このあと受け入れテスト");
  });

  it("始めたテストに後から AI の確認が足されたら、カードに残し、行にも待つ理由を出す", () => {
    const host = panel([listOf([testOf(1, { ...started(), waiting: { for: "ai_check", note: null } })])], [item(1, "human_work")]);
    expect([issuesOf(host), waitOf(host, 1)]).toEqual([["#1"], "AI が確認しています"]);
  });

  it("確認の Issue の行は、テストの無い元の Issue に AI の確認が残る間は残す", () => {
    const lists = [listOf([testOf(1)])];
    const of = (group: "verifying" | "human_work", verifies: number[]) => acceptanceOf(lists, { issue: 50, verifies, group }, "acme/web")?.kind ?? null;
    expect([of("verifying", [1, 2]), of("verifying", [1]), of("human_work", [1, 2]), of("verifying", [2])]).toEqual([null, "listed", "listed", null]);
  });

  it("ほかのカードの Issue は、テストがあっても動かさない", () => {
    expect(entriesOf(panel([listOf([testOf(1)])], [item(1, "running")]), "develop")).toEqual(["web/#1"]);
  });

  it("キューの無いセッションでもカードを出す", () => {
    const { host } = render(<QueuePanelBody queue={null} receivedAt={null} halted={false} search="" now={NOW} acceptance={[listOf([testOf(1)])]} />);
    expect(issuesOf(host)).toEqual(["#1"]);
  });
});

describe("読み出し（フィーチャートグル acceptance_tests）", () => {
  const flush = () => act(async () => vi.advanceTimersByTimeAsync(0));
  const reply = (result: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [result] } }) as unknown as ApiReply;
  const page = (items: AcceptanceList[], next: string | null = null) => reply({ ok: true, items, next_cursor: next });
  const targets = { machineId: MACHINE, containerId: SES };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** 作り物の端末。targetId ごとに 1 つ置く */
  const deviceOf = (kept: Map<string, unknown>) =>
    ({
      readSnapshot: async (kind: string, target: string) => (kept.has(`${kind}:${target}`) ? { kind: "value", value: kept.get(`${kind}:${target}`), receivedAt: 0, generation: 0 } : { kind: "none" }),
      remember: async (kind: string, value: unknown, target: string) => void kept.set(`${kind}:${target}`, value),
    }) as unknown as ScreenDevice;

  async function open(on: boolean, answer: (item: Record<string, unknown>) => ApiReply, device = deviceOf(new Map())) {
    const calls: Record<string, unknown>[] = [];
    const client = {
      call: async (_name: string, items: readonly Record<string, unknown>[]) => {
        calls.push(items[0]!);
        return answer(items[0]!);
      },
    } as never;
    const { host } = render(
      <FeatureFlagsContext value={new Map([["acceptance_tests", on]])}>
        <SessionQueuePanel client={client} device={device} {...targets} queue={queueOf([item(1, "human_work"), item(2, "verifying")])} receivedAt={null} halted={false} search="" now={NOW} />
      </FeatureFlagsContext>,
    );
    await flush();
    return { host, calls };
  }

  it("On なら、次のページまで全部を読んで出す", async () => {
    const { host, calls } = await open(true, ({ cursor }) => (cursor === undefined ? page([listOf([testOf(1)])], "next") : page([listOf([testOf(5)], { github: "acme/api" })])));
    expect(calls.map(({ cursor }) => cursor)).toEqual([undefined, "next"]);
    expect(issuesOf(host)).toEqual(["acme/web#1", "acme/api#5"]);
  });

  it("SaaS オーナーが値を決めていない（定義の既定値のままの）とき、始められるテストが 1 件あればカードを出す", async () => {
    const { host } = await open(FEATURE_FLAGS.acceptance_tests.defaultValue, () => page([listOf([testOf(1)])]));
    expect(card(host)).not.toBeNull();
    expect(issuesOf(host)).toEqual(["#1"]);
  });

  it("Off の間は読まず、端末に残した一覧も出さず、進捗は今のままにする", async () => {
    const { host, calls } = await open(false, () => page([listOf([testOf(1)])]), deviceOf(new Map([[`acceptance-tests:${MACHINE}/${SES}`, { items: [listOf([testOf(1)])] }]])));
    const before = render(<QueuePanelBody queue={queueOf([item(1, "human_work"), item(2, "verifying")])} receivedAt={null} halted={false} search="" now={NOW} />).host;
    expect(calls).toEqual([]);
    expect(card(host)).toBeNull();
    // 開いたラベルを結ぶ ID だけは、描くたびに変わりうる
    expect(cardsOf(host)).toEqual(cardsOf(before));
    expect(host.textContent).toBe(before.textContent);
  });

  it("最後に受け取った一覧を端末に残し、読めないときはそれを出す。ほかのセッションの一覧は出さない", async () => {
    const kept = new Map<string, unknown>();
    await open(true, () => page([listOf([testOf(1)])]), deviceOf(kept));
    unmountAll();
    const offline = await open(true, () => ({ kind: "network" }) as ApiReply, deviceOf(kept));
    expect(issuesOf(offline.host)).toEqual(["#1"]);
    unmountAll();
    const other = new Map([[`acceptance-tests:${MACHINE}/${OTHER}`, kept.get(`acceptance-tests:${MACHINE}/${SES}`)]]);
    expect(card((await open(true, () => ({ kind: "network" }) as ApiReply, deviceOf(other))).host)).toBeNull();
  });
});

it("進捗の帯の件数には入れない", () => {
  const band = render(<QueueBand answers={null} halted={false} queue={queueOf([item(1, "human_work")])} search="" session={true} onOpen={() => {}} />).host;
  expect(band.querySelector('[data-group="answer"]')).toBeNull();
  expect(band.textContent).not.toContain("受け入れテスト");
});

describe("上限で切った一覧の、残りの数と全部を読む方法（#3687）", () => {
  const notesIn = (host: HTMLElement) => [...(card(host)?.querySelectorAll('[data-part="remaining"]') ?? [])];

  it("待っているテストの残りは Issue の一覧へのリンクを、読んでいないリポジトリの数は頼み方を添える", () => {
    const [waiting, repositories] = notesIn(panel([listOf([testOf(1)], { waiting_rest: 3 }), listOf([testOf(2)], { github: "acme/api", repositories_rest: 2 })]));
    expect(waiting?.textContent).toContain("ほかに 3 件");
    expect(waiting?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/web/issues");
    expect(repositories?.textContent).toMatch(/ほかに 2 件.*ndf supervisor --status/);
  });

  it("出すテストが 1 件も無くても、残りがあればカードを出す。残りの数を送らない前の版では、今までどおり出さない", () => {
    const waiting = testOf(1, { waiting: { for: "release", note: null } });
    expect(notesIn(panel([listOf([waiting], { total: 0, waiting_rest: 3 })]))).toHaveLength(1);
    expect(card(panel([listOf([waiting], { total: 0 })]))).toBeNull();
  });
});
