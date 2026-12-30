import { describe, expect, it } from "vitest";
import { againAskFixText, askFixText, autoAskFixText, failureStage, handOverText, isAskAbout, isAskFixFor, PLAN_PICKUP_MS, queueFailures, raiseAskFixText, stopHolder } from "../src/queue-failures.ts";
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

  it("計画が待たせていないほかの理由の止まりは、今までどおり頼む（#1864）", () => {
    const runs = [run(3, { reason: "検査が落ちた" }), run(4, { result: "lost", reason: "着手の条件が揃うのを待つ" }), run(5, { reason: null })];
    expect(queueFailures(queue([], runs), NOW + PLAN_PICKUP_MS).map(({ name }) => name)).toEqual(["#3", "#4", "#5"]);
  });

  it("外した項目の数だけが届き、印（held）を送らない前の nd ランタイムの止まりは、今までどおり頼む（#3595）", () => {
    const sent: SessionQueue = { ...queue([item("#1", { result: "queued" })], [run(3)]), omitted: [{ repo: "web", result: "queued", count: 1 }] };
    expect(queueFailures(sent, NOW + PLAN_PICKUP_MS).map(({ name }) => name)).toEqual(["#3"]);
  });

  it("レフェリーが捌いている止まりも、期限を過ぎたら会話へ頼むので候補に入れる（#1656）", () => {
    expect(queueFailures(queue([item("#1")], [run(1)]), NOW).map(({ name, owner }) => [name, owner])).toEqual([["#1", "referee"]]);
  });

  it.each([
    ["認証切れ", queue([item("#1", { kind: "auth", name: "claude", result: "auth_stopped" })], [])],
    ["人が止めた実行", { ...queue([], [run(3, { result: "stopped_by_user" })]), state: null }],
    ["セッションの停止で止めた実行", { ...queue([], [run(3, { interrupted: true })]), state: null }],
    ["着手の条件が足されて条件待ちになった実行（#1864）", queue([], [run(3, { reason: "流している間に、本文の着手の条件へ満たされていない行が足された。揃うまで待つ: after: acme/web#1" })])],
    ["計画が待たせている Issue（条件待ち・ndf: watch）の止まった実行は、理由の文に依らず（#1864）", queue([], [run(3, { held: true, reason: "検査が落ちた" }), run(4, { result: "lost", held: true })])],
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
    const facts = { owner: "conversation" as const, triager: "butler" as const, asks: [{ at: AT, by: "butler" as const }], escalatedAt: null, disconnections: [] };
    const again = new Date(NOW + 60 * 60_000).toISOString();
    expect(stopHolder({ ...facts, since: AT }, NOW + 60 * 60_000)).toBeNull();
    expect(stopHolder({ ...facts, since: again }, NOW + 60 * 60_000)).toEqual({ by: "butler", until: new Date(NOW + 70 * 60_000).toISOString() });
  });

  it("頼み直しと上げる文も、同じ失敗への頼みと見分けられ、手を止める知らせは頼みに数えない（#1656）", () => {
    const fact = { repo: "web", github: "acme/web", name: "#7", title: "絞り込み", reason: "落ちた" };
    const again = againAskFixText(fact, "a".repeat(64), "butler", 10);
    const raised = raiseAskFixText(fact, "a".repeat(64), [{ at: AT, by: "butler" }]);
    expect(again.split("\n")[0]).toBe("10 分前に頼みましたが、まだ直っていません。");
    expect(raised.split("\n")[0]).toBe(`${AT} にバトラーへ頼みましたが、まだ直っていないので、オーガナイザーへ上げます。`);
    expect([isAskFixFor(again, fact), isAskFixFor(raised, fact), isAskFixFor(handOverText(fact), fact)]).toEqual([true, true, false]);
    expect([isAskAbout(again, fact), isAskAbout(raised, fact), isAskAbout(handOverText(fact), fact)]).toEqual([true, true, false]);
  });
});

describe("期限を過ぎた失敗の段（#1656）", () => {
  const MINUTE = 60_000;
  const at = (ms: number): string => new Date(NOW + ms).toISOString();
  const base = { owner: "conversation" as const, since: AT, triager: "butler" as const, asks: [], escalatedAt: null, disconnections: [] };

  it("PC の接続が切れている間は、どの受け持ちの期限も進めず、合計 1 時間に達したら人へ出す（#3606）", () => {
    const lost = [{ from: at(5 * MINUTE), to: at(24 * MINUTE) }];
    const asked = { ...base, asks: [{ at: AT, by: "butler" as const }] };
    for (const [facts, minutes] of [[asked, 29], [{ ...base, owner: "referee" as const }, 39]] as const) {
      expect(failureStage({ ...facts, disconnections: lost }, NOW + minutes * MINUTE - 1)).toMatchObject({ kind: "held", holder: { until: at(minutes * MINUTE) } });
      expect(failureStage({ ...facts, disconnections: lost }, NOW + minutes * MINUTE)).toMatchObject({ kind: "ask" });
      const ongoing = { ...facts, disconnections: [{ from: at(5 * MINUTE), to: null }] };
      expect(failureStage(ongoing, NOW + 65 * MINUTE - 1)).toMatchObject({ kind: "held" });
      expect(failureStage(ongoing, NOW + 65 * MINUTE)).toEqual({ kind: "disconnected" });
    }
  });

  it("会話が受け持つ失敗は、初めに頼み、期限を過ぎたら同じ会話へ頼み直し、バトラーなら次にオーガナイザーへ上げ、それも過ぎたら捌けなかったとする", () => {
    expect(failureStage(base, NOW)).toEqual({ kind: "ask", to: "first" });
    const one = { ...base, asks: [{ at: AT, by: "butler" as const }] };
    expect(failureStage(one, NOW + 10 * MINUTE - 1)).toEqual({ kind: "held", holder: { by: "butler", until: at(10 * MINUTE) } });
    expect(failureStage(one, NOW + 10 * MINUTE)).toEqual({ kind: "ask", to: "again" });
    const two = { ...one, asks: [...one.asks, { at: at(10 * MINUTE), by: "butler" as const }] };
    expect(failureStage(two, NOW + 20 * MINUTE - 1)).toMatchObject({ kind: "held" });
    expect(failureStage(two, NOW + 20 * MINUTE)).toEqual({ kind: "ask", to: "organizer" });
    const three = { ...two, asks: [...two.asks, { at: at(20 * MINUTE), by: "organizer" as const }] };
    expect(failureStage(three, NOW + 40 * MINUTE - 1)).toEqual({ kind: "held", holder: { by: "organizer", until: at(40 * MINUTE) } });
    expect(failureStage(three, NOW + 40 * MINUTE)).toEqual({ kind: "unhandled" });
  });

  it("オーガナイザーへ頼んだ失敗と、オーガナイザーの会話が無いセッションの失敗は、上げる段を飛ばす", () => {
    const organizer = { ...base, triager: "organizer" as const, asks: [{ at: AT, by: "organizer" as const }, { at: at(20 * MINUTE), by: "organizer" as const }] };
    expect(failureStage(organizer, NOW + 40 * MINUTE)).toEqual({ kind: "unhandled" });
    const butler = { ...base, organizer: false, asks: [{ at: AT, by: "butler" as const }, { at: at(10 * MINUTE), by: "butler" as const }] };
    expect(failureStage(butler, NOW + 20 * MINUTE)).toEqual({ kind: "unhandled" });
  });

  it("レフェリーと計画の受け持ちは、20 分を過ぎたら人に出さず会話へ頼む", () => {
    expect(failureStage({ ...base, owner: "referee" }, NOW + 20 * MINUTE - 1)).toEqual({ kind: "held", holder: { by: "referee", until: at(20 * MINUTE) } });
    expect(failureStage({ ...base, owner: "referee" }, NOW + 20 * MINUTE)).toEqual({ kind: "ask", to: "first" });
    expect(failureStage({ ...base, owner: "plan" }, NOW + 20 * MINUTE)).toEqual({ kind: "ask", to: "first" });
  });

  it("捌く会話が無ければ、頼む段は orphan にする。レフェリーの受け持ちの間はそのまま", () => {
    expect(failureStage({ ...base, triager: null }, NOW)).toEqual({ kind: "orphan" });
    expect(failureStage({ ...base, triager: null, asks: [{ at: AT, by: "butler" }] }, NOW)).toEqual({ kind: "orphan" });
    expect(failureStage({ ...base, owner: "referee", triager: null }, NOW)).toMatchObject({ kind: "held" });
  });

  it("人へ回した印があれば、段に依らず escalated。印の後にまた起きた失敗は捌き直す", () => {
    expect(failureStage({ ...base, triager: null, escalatedAt: at(MINUTE) }, NOW)).toEqual({ kind: "escalated" });
    expect(failureStage({ ...base, since: at(2 * MINUTE), escalatedAt: at(MINUTE) }, NOW + 2 * MINUTE)).toEqual({ kind: "ask", to: "first" });
  });
});
