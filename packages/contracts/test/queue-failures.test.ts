import { describe, expect, it } from "vitest";
import { askFixText, autoAskFixText, isAskAbout, isAskFixFor, PLAN_PICKUP_MS, queueFailures, stopHolder } from "../src/queue-failures.ts";
import type { QueueItem, QueueRun, SessionQueue } from "../src/rows/local.ts";

// 会話へ対処を頼む止まりの見分け方と、会話へ送る対処の依頼の文（#1084・#1330）

const AT = "2026-01-02T12:00:00.000Z";
const NOW = Date.parse(AT);
const item = (name: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "web", name, result: "stuck", reason: "検査が落ちた", title: null, position: null, waits: null, ...over });
// 止まった実行は、nd ランタイムが Issue と PR の状態を読めて、済んでいないと分かったもの（settled: false）を既定にする
const run = (issue: number, over: Partial<QueueRun> = {}): QueueRun => ({ repo: "web", issue, result: "stopped", step: "build", reason: "止まった", pr: null, usd: 0, started_at: null, updated_at: AT, steps: null, settled: false, ...over });
const queue = (items: QueueItem[], runs: QueueRun[]): SessionQueue => ({ status_version: "1", state: "running", concurrency: null, running: null, items, runs });

// レフェリーが同じ止まりを 2 回捌いても直らずに上げた項目（devbasex/ai-plugins#6488 の `ndf supervisor --status` の形）
const GAVE_UP = "止まりが直らない（build: 検査が落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
const gaveUp = (name: string, over: Partial<QueueItem> = {}): QueueItem => item(name, { result: "escalated", reason: GAVE_UP, ...over });

describe("会話へ対処を頼む止まり（#1330）", () => {
  it("レフェリーが直せずに上げた止まりだけを返す。項目の題が無ければ実行の題を使う", () => {
    const found = queueFailures(queue([gaveUp("#1"), gaveUp("#2", { title: "題" })], [run(1, { title: "実行の題" }), run(2)]), NOW);
    expect(found.map(({ name, title, reason }) => [name, title, reason])).toEqual([
      ["#1", "実行の題", GAVE_UP],
      ["#2", "題", GAVE_UP],
    ]);
  });

  it("同じ失敗の繰り返し・リリースの失敗・計画に載らないままの止まった実行を頼む（#1507）", () => {
    const items = [item("#1", { result: "repeated" }), item("patch", { kind: "release" })];
    expect(queueFailures(queue(items, [run(1), run(3), run(4, { result: "lost" })]), NOW + PLAN_PICKUP_MS).map(({ name }) => name)).toEqual(["#1", "patch", "#3", "#4"]);
    // 計画の無いセッションでは、載るのを待たない
    expect(queueFailures({ ...queue([], [run(3)]), state: null }, NOW).map(({ name }) => name)).toEqual(["#3"]);
  });

  it.each([
    ["レフェリーが捌いている止まり", queue([item("#1")], [run(1)])],
    ["認証切れ", queue([item("#1", { kind: "auth", name: "claude", result: "auth_stopped" })], [])],
    ["止まった直後の、計画に載っていない実行", queue([], [run(3, { reason: "理由" })])],
    ["計画を読めなかった間の実行", { ...queue([], [run(3)]), state: null, unread: true as const }],
    ["人が止めた実行", { ...queue([], [run(3, { result: "stopped_by_user" })]), state: null }],
    ["セッションの停止で止めた実行", { ...queue([], [run(3, { interrupted: true })]), state: null }],
    ["レフェリーが決められなかった decide: の行", queue([item("#1", { result: "escalated", reason: "レフェリーが決められなかった: 設計の承認" })], [run(1)])],
  ])("%sは頼まない", (_name, value) => {
    expect(queueFailures(value, NOW)).toEqual([]);
  });

  it.each([
    ["Issue が閉じたか PR がマージされた", queue([gaveUp("#1")], [run(1, { settled: true })])],
    ["Issue と PR の状態をまだ読めていない（nd ランタイムの再起動の直後・状態を送らない前の nd ランタイム）", queue([gaveUp("#1")], [run(1, { settled: undefined })])],
    ["実行が届いていない", queue([gaveUp("#1")], [])],
    ["実行が終わった", queue([gaveUp("#1")], [run(1, { result: "done", settled: undefined })])],
    ["続きが流れ始めた", queue([gaveUp("#1")], [run(1, { result: "running", settled: undefined })])],
  ])("上げた止まりでも、%sものは頼まない（#1307）", (_name, value) => {
    expect(queueFailures(value, NOW)).toEqual([]);
  });

  it.each([
    ["先の Issue を待つだけの項目", queue([gaveUp("#1", { waits: [{ kind: "blocked_by", issues: [] }] })], [run(1)])],
    ["他のマシンが受け持つ実行", queue([gaveUp("#1")], [run(1, { step: "claim" })])],
  ])("上げた止まりでも、%sは頼まない", (_name, value) => {
    expect(queueFailures(value, NOW)).toEqual([]);
  });

  it("止まりに、記録のあるリポジトリの GitHub の owner/name を添える。項目に無ければ実行から取る", () => {
    const found = queueFailures(queue([gaveUp("#1", { github: "acme/web" }), gaveUp("#2")], [run(1), run(2, { github: "acme/app" })]), NOW);
    expect(found.map(({ name, github }) => [name, github])).toEqual([
      ["#1", "acme/web"],
      ["#2", "acme/app"],
    ]);
  });

  it("対処の依頼の文は、何が止まったかと理由と、記録のあるリポジトリを書く。リポジトリの分からない実行は名前から、理由が無ければその旨を書く", () => {
    expect(askFixText({ repo: "web", github: "acme/web", name: "#7", title: "絞り込み", reason: "検査が落ちた" })).toBe(
      "「web#7 絞り込み」が止まっています。\n理由: 検査が落ちた\n記録: acme/web の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。",
    );
    expect(askFixText({ repo: "tools", github: null, name: "#7", title: null, reason: "落ちた" })).toContain("\n記録: tools の ndf run --status\n");
    expect(askFixText({ repo: "-", github: null, name: "#7", title: null, reason: null })).toBe(
      "「#7」が止まっています。\n理由: 失敗の理由は届いていません。実行の詳細を確認してください\n記録: このセッションのリポジトリ の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。",
    );
  });

  it("自動の頼みの文は、対処の依頼の文に、人へ回すコマンドと頼む先の期限を添え、同じ失敗への頼みと見分けられる（#1507）", () => {
    const fact = { repo: "web", github: "acme/web", name: "#7", title: "絞り込み", reason: "落ちた" };
    const text = autoAskFixText(fact, "a".repeat(64), "butler");
    expect(text).toContain(`nd-approvals escalate-failure ${"a".repeat(64)} --reason`);
    expect(text).toContain("10 分");
    expect([isAskFixFor(text, fact), isAskFixFor(askFixText(fact), fact), isAskFixFor(text, { ...fact, reason: "落ち" })]).toEqual([true, true, false]);
    expect([isAskAbout(text, fact), isAskAbout(text, { repo: "web", name: "#71" })]).toEqual([true, false]);
  });

  it("同じ理由で後からまた起きた失敗は、起きた時刻から期限を数え直す（#1507）", () => {
    const facts = { owner: "conversation" as const, triager: "butler" as const, asked: { at: AT, by: "butler" as const }, escalatedAt: null };
    const again = new Date(NOW + 60 * 60_000).toISOString();
    expect(stopHolder({ ...facts, since: AT }, NOW + 60 * 60_000)).toBeNull();
    expect(stopHolder({ ...facts, since: again }, NOW + 60 * 60_000)).toEqual({ by: "butler", until: new Date(NOW + 70 * 60_000).toISOString() });
  });
});
