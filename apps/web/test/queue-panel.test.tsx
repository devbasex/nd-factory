// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { QueueBand } from "../src/screens/local/queue-band.tsx";
import { KnownReposContext, QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import { failuresOf, freedSlot, GROUPS, isInterrupted, isQueueActive, queueCounts, queueView, type QueueItem, slotGroup, type QueueRun, type SessionQueue } from "../src/screens/local/queue-view.ts";
import { activityOf, type ActivitySource } from "../src/screens/local/session-activity.ts";
import { createI18n } from "../src/i18n/context.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 進捗の帯・パネル・実行の詳細（#625・#761）。値はどれも作り物

afterEach(unmountAll);

const NOW = Date.parse("2026-01-02T23:30:00.000Z");
const item = (name: string, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "acme-app", name, result, reason: null, title: null, position: null, waits: null, ...over });
const run = (issue: number, result: string, over: Partial<QueueRun> = {}): QueueRun => ({
  repo: "acme-app",
  issue,
  result,
  step: "build",
  reason: null,
  pr: null,
  usd: 0.5,
  started_at: "2026-01-02T22:00:00.000Z",
  updated_at: "2026-01-02T23:00:00.000Z",
  steps: null,
  ...over,
});
// レフェリーが同じ止まりを 2 回捌いても直らずに上げた項目の理由（devbasex/ai-plugins#6488 の `ndf supervisor --status` の形）
const GAVE_UP = "止まりが直らない（build: 検査が 3 回落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
const queueOf = (over: Partial<SessionQueue> = {}): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items: [], runs: [], ...over });

const groupOf = (host: HTMLElement, key: string): string | null => host.querySelector(`[data-entry="${key}"]`)?.getAttribute("data-group") ?? null;
const textOf = (host: HTMLElement, key: string): string => host.querySelector(`[data-entry="${key}"]`)?.textContent ?? "";
/** 行に出す今の状態 */
const stateOf = (host: HTMLElement, key: string): string | undefined => host.querySelector(`[data-entry="${key}"] [data-line="state"]`)?.textContent?.trim();
/** 行のラベルの欄のツールチップ（元の状況の文）。人が次にすること（対処する）がある行では、状況の文はここで読む（#1674） */
const fullOf = (host: HTMLElement, key: string): string | null | undefined => host.querySelector(`[data-entry="${key}"] [data-line="state"]`)?.closest("[title]")?.getAttribute("title");
/** Issue の行を持つカード。いつも最後に出る「開発の流れ」（#1834）は、行を持たないので数えない */
const ROW_CARD = 'section[data-card]:not([data-card="flow"])';
/** カードの選び方。later は状態のカードのすべて */
const cardsOf = (card: string): string => (card === "later" ? "section[data-later]" : `section[data-card="${card}"]`);
/** カードの行の鍵を、並んだ順に */
const keysIn = (host: HTMLElement, card: string): (string | null)[] => [...host.querySelectorAll(`${cardsOf(card)} [data-entry]`)].map((e) => e.getAttribute("data-entry"));
/** 状態のカードの見出し（名前と件数）を、並んだ順に「・」でつなぐ */
const kindsOf = (host: HTMLElement): string => [...host.querySelectorAll(`${ROW_CARD}[data-later] [data-part="card-name"]`)].map((e) => e.textContent).join(" ・ ");
/** 着手前のカードの、1 行にたたんだ条件を待つ行の鍵 */
const heldIn = (host: HTMLElement): (string | null)[] => [...host.querySelectorAll('section[data-card="before"] [data-part="before-held"] [data-entry]')].map((e) => e.getAttribute("data-entry"));
/** カードの名前と見出しを、並んだ順に */
const cardNames = (host: HTMLElement): (string | null)[][] => [...host.querySelectorAll(ROW_CARD)].map((s) => [s.getAttribute("data-card"), s.getAttribute("aria-label")]);
/** カードごとの開閉 */
const folds = (host: HTMLElement): [string | null, boolean][] => [...host.querySelectorAll(`${ROW_CARD} > details`)].map((d) => [d.closest("section")!.getAttribute("data-card"), (d as HTMLDetailsElement).open]);

describe("担当者のために計画から外れた Issue（#2235）", () => {
  const noteOf = (queue: SessionQueue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />).host.querySelector('[data-part="queue-outside-assignee"]')?.textContent;

  it("NDF が知らせたときだけ、担当者のいないものとほかの人の担当の数を出す。計画に入る Issue が無くても出す", () => {
    expect(noteOf(queueOf({ outside_assignee: { none: 3, others: 12 } }))).toMatch(/担当者なし 3 件.*ほかの人の担当 12 件/);
    expect(noteOf(queueOf())).toBeUndefined();
  });
});

describe("「開発の流れ」のカード（#1834）", () => {
  const cardsIn = (queue: SessionQueue | null) => [...render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host.querySelectorAll("section[data-card]")];

  it("いちばん下に閉じて置く。キューを 1 度も受けていない間は出さない", () => {
    const last = cardsIn(queueOf({ items: [item("#1", "done")] })).at(-1);
    expect([last?.getAttribute("data-card"), last?.querySelector("details")?.open]).toEqual(["flow", false]);
    expect(cardsIn(null)).toEqual([]);
  });
});

describe("状態の種類ごとの表示", () => {
  const queue = queueOf({
    items: [
      item("#1", "running", { title: "ログインを直す" }),
      item("#2", "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] }),
      item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }] }] }),
      item("#4", "locked", { reason: "他のマシン abc が流している" }),
      item("#5", "escalated", { reason: GAVE_UP }),
      item("#6", "asking", { reason: "本番へのマージの承認を待っている" }),
      item("#7", "verifying", { reason: "実機での確かめが残る" }),
      { kind: "release", repo: "acme-app", name: "minor", result: "asking", reason: "minor で出すか", title: null, position: null, waits: null },
      item("#8", "queued", { position: 1, waits: [{ kind: "brand_new_wait", issues: [] }] }),
      item("#9", "brand_new_state", { reason: "NDF の新しい状態の文" }),
    ],
  });

  it("組と状態の文言が、NDF の語ごとに変わる", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect(["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#9"].map((n) => groupOf(host, `acme-app/${n}`))).toEqual(["running", "waiting", "blocked", "elsewhere", "failed", "asking", "verifying", "other"]);
    expect(groupOf(host, "acme-app/minor")).toBe("asking");
    expect(textOf(host, "acme-app/#1")).toContain("ログインを直す");
    expect(textOf(host, "acme-app/#2")).toContain("2 番目");
    expect(textOf(host, "acme-app/#3")).toContain("acme/app#2 の完了を待っています");
    // 組の見出しと同じ状態は行に繰り返さず、違う状態だけを出す
    for (const n of ["#1", "#2", "#3", "#5", "#6"]) expect(host.querySelector(`[data-entry="acme-app/${n}"] .nd-badge`)).toBeNull();
    expect(textOf(host, "acme-app/#4")).toContain("ほかの PC が実行中");
    expect(textOf(host, "acme-app/#7")).toContain("確認待ち");
    expect(stateOf(host, "acme-app/minor")).toBe("続き待ち");
    expect(stateOf(host, "acme-app/#6")).toBe("続き待ち");
  });

  it("スロットの空きを待つ Issue と前工程を待つ Issue は、カード・行の状態・帯の件数が別の語になる（#853）", () => {
    const [waiting, blocked, slot, by] = ["順番待ち", "前工程待ち", "1 番目", "acme/app#2 の完了を待っています"] as const;
    const two = queueOf({ items: [item("#2", "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }), item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }] }] })] });
    const i18n = createI18n("ja", "UTC", () => NOW);
    const { host } = render(<QueuePanelBody queue={two} receivedAt={null} halted={false} search="" now={NOW} />, i18n);
    expect([keysIn(host, "develop"), keysIn(host, "before"), heldIn(host), keysIn(host, "later")]).toEqual([[], ["acme-app/#3", "acme-app/#2"], ["acme-app/#3"], []]);
    expect([stateOf(host, "acme-app/#2"), stateOf(host, "acme-app/#3")]).toEqual([slot, by]);
    const band = render(<QueueBand answers={null} halted={false} queue={two} search="" session={true} onOpen={() => {}} />, i18n).host;
    expect(["waiting", "blocked"].map((group) => band.querySelector(`[data-group="${group}"]`)?.textContent)).toEqual([`${waiting} 1`, `${blocked} 1`]);
  });

  it("着手の条件を待つ Issue は着手前の条件を待つ行に、訳した語で出す（#912・#2035）", () => {
    const conditions = "着手の条件待ち";
    const two = queueOf({ items: [item("#2", "waiting_on", { reason: "acme/app#3 が閉じる" })] });
    const { host } = render(<QueuePanelBody queue={two} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(heldIn(host)).toEqual(["acme-app/#2"]);
    expect(textOf(host, "acme-app/#2")).toContain(conditions);
  });

  it("止まった後に Issue が閉じた実行（closed_after_stop）は、済みの組に訳した語で出す（#1415）", () => {
    const closed = "止まった後に閉じた";
    const one = queueOf({ runs: [run(4, "closed_after_stop", { reason: "止まった後に Issue が閉じた" })] });
    const { host } = render(<QueuePanelBody queue={one} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect(groupOf(host, "acme-app/#4")).toBe("done");
    expect(textOf(host, "acme-app/#4")).toContain(closed);
    expect(textOf(host, "acme-app/#4")).not.toContain("closed_after_stop");
  });

  it("知らない種類は NDF の語をそのまま出し、文は実行の詳細に出す", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect(textOf(host, "acme-app/#9")).toContain("brand_new_state");
    const detail = (name: string) => render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name={name} search="" />).host.textContent;
    expect(detail("#9")).toContain("NDF の新しい状態の文");
    expect(detail("#8")).toContain("brand_new_wait");
  });

  it("カードをリリースに近い工程から順に並べ、その下に状態のカードを置く。承認待ち・問い合わせの枠は出さない（#1103・#1432・#1658・#2035）", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    // CI・マージは行が無いので出さない
    expect(cardNames(host)).toEqual([
      ["release", "リリース"],
      ["verify", "マージ後の確認"],
      ["develop", "開発"],
      ["before", "着手前"],
      ["failed", "失敗"],
      ["elsewhere", "ほかの PC が実行中"],
      ["other", "そのほかの状態"],
    ]);
    expect(host.textContent).not.toContain("承認待ち・問い合わせ");
    expect(["release", "verify", "develop", "failed", "elsewhere", "other"].map((card) => keysIn(host, card))).toEqual([["acme-app/minor"], ["acme-app/#7"], ["acme-app/#1"], ["acme-app/#5"], ["acme-app/#4"], ["acme-app/#9"]]);
    // 着手前は、条件と前工程を待つものが上、順番を待つものが並び順に下
    expect(keysIn(host, "before")).toEqual(["acme-app/#6", "acme-app/#3", "acme-app/#8", "acme-app/#2"]);
    expect(heldIn(host)).toEqual(["acme-app/#6", "acme-app/#3"]);
    expect(host.querySelectorAll('[data-part="answer"]')).toHaveLength(0);
    expect(folds(host)).toEqual([["release", true], ["verify", false], ["develop", true], ["before", true], ["failed", false], ["elsewhere", false], ["other", false]]);
    expect(kindsOf(host)).toBe("失敗 1 ・ ほかの PC が実行中 1 ・ そのほかの状態 1");
  });

  it("帯は回答待ち・失敗・実行中・前工程待ち・順番待ちの件数を出す。回答待ちは答える所へ、ほかの所は進捗のパネルへ進む", () => {
    const { host } = render(<QueueBand halted={false} queue={queue} search="?x=1" session={true} onOpen={() => {}} answers={{ count: 2, path: "/approvals?item=a" }} />);
    const band = host.querySelector('[data-part="queue-band"]');
    for (const part of ["回答待ち 2", "失敗 1", "実行中 1", "順番待ち 2", "前工程待ち 1"]) expect(band?.textContent).toContain(part);
    expect(band?.textContent).not.toContain("承認待ち");
    expect([...band!.querySelectorAll("a")].map((a) => [a.getAttribute("aria-label") ?? a.textContent, a.getAttribute("href")])).toEqual([
      ["進捗を開く", "/?x=1&panel=queue"],
      ["回答待ち 2", "/approvals?item=a"],
    ]);
  });

  it("実行を読めない会話では、回答待ちがあるときに、回答待ちだけを帯に出す（#951）", () => {
    const { host } = render(<QueueBand halted={false} queue={null} search="" session={false} onOpen={() => {}} answers={{ count: 1, path: "/approvals?item=a" }} />);
    expect(host.textContent).toBe("回答待ち 1");
    expect(host.querySelectorAll("a")).toHaveLength(1);
  });

  const AT = "2026-01-02T23:00:00.000Z";
  const unreadable = queueOf({ status_version: '"99"', state: null, concurrency: null });
  // 現状固定: 帯が何も持たないと言うか（data-empty）と、帯に並ぶものの順
  it.each<[string, Partial<Parameters<typeof QueueBand>[0]>, [string, string[]]]>([
    ["実行も回答待ちも無いセッション", {}, ["true", ["none"]]],
    ["回答待ちだけがあるセッション", { answers: { count: 1, path: "/approvals?item=a" } }, ["false", ["none", "answer"]]],
    ["待機モードのセッション", { standbyAt: AT }, ["false", ["standby", "none"]]],
    ["一時停止中のセッション", { frozenAt: AT }, ["true", ["frozen", "none"]]],
    ["計画の形の版を読めないセッション", { queue: unreadable }, ["false", ["approvals-unreadable"]]],
    ["計画の形の版を読めず、回答待ちがあるセッション", { queue: unreadable, answers: { count: 1, path: "/approvals?item=a" } }, ["false", ["approvals-unreadable", "answer"]]],
    ["実行のあるセッション", { queue }, ["false", ["running", "failed", "blocked", "waiting"]]],
    ["実行を読めない会話", { session: false, queue: unreadable, answers: { count: 1, path: "/approvals?item=a" }, standbyAt: AT, frozenAt: AT }, ["false", ["answer"]]],
  ])("%s の帯に並ぶもの", (_label, over, expected) => {
    const band = render(<QueueBand halted={false} queue={null} search="" session={true} onOpen={() => {}} answers={null} {...over} />).host.querySelector('[data-part="queue-band"]')!;
    expect([band.getAttribute("data-empty"), [...band.querySelectorAll("[data-group]")].map((part) => part.getAttribute("data-group"))]).toEqual(expected);
  });

  it("帯のどこを押しても、進捗を開いたと知らせる（現状固定）", () => {
    let opened = 0;
    const { host } = render(<QueueBand halted={false} queue={queue} search="" session={true} onOpen={() => (opened += 1)} answers={null} />);
    click(host.querySelector("a.nd-queue-open")!);
    expect(opened).toBe(1);
  });

  it("Issue の行を押すと、実行の詳細を開く", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect(host.querySelector('[data-entry="acme-app/#5"] a')?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&issue=5");
    // Issue でない行も、名前で開く
    expect(host.querySelector('[data-entry="acme-app/minor"] a')?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&name=minor");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="minor" search="" />).host.textContent).toContain("リリース（minor）");
  });

  it("隣のタブで実行の詳細を開いている行に印を付け、ほかの行と、タブや根拠だけが違う別の中身には付けない（#1250）", () => {
    const marked = (opened: string) => {
      const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" opened={opened} now={NOW} />);
      return [...host.querySelectorAll('[data-current="true"]')].map((row) => [row.getAttribute("data-entry"), row.querySelector("a[aria-current]")?.getAttribute("aria-current")]);
    };
    expect(marked("?panel=run&repo=acme-app&issue=5&tab=diff")).toEqual([["acme-app/#5", "true"]]);
    expect(marked("?panel=run&repo=acme-app&name=minor")).toEqual([["acme-app/minor", "true"]]);
    expect(marked("?panel=run&repo=acme-app&issue=999")).toEqual([]);
    expect(marked("")).toEqual([]);
  });
});

describe("同時実行の数と上限", () => {
  it("同時実行に数えるのは実行中だけで、上限の中なら理由を出さない", () => {
    const queue = queueOf({ items: [item("#1", "running"), item("#2", "asking"), item("#3", "stuck"), item("#4", "queued")] });
    expect(queueView(queue).slots).toEqual({ running: 1, limit: 2, over: false });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 1 / 上限 2");
    expect(host.querySelector('[data-part="queue-over"]')).toBeNull();
  });

  it("再開で上限を超えたときは、超えた数と理由を出す", () => {
    const queue = queueOf({ items: [item("#1", "running"), item("#2", "running"), item("#3", "running")] });
    expect(queueView(queue).slots).toEqual({ running: 3, limit: 2, over: true });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 3 / 上限 2");
    expect(host.querySelector('[data-part="queue-over"]')?.textContent).toContain("再開した Issue があるため");
  });

  it.each<[string, Partial<SessionQueue>, number]>([
    ["計画が 0 件で、ndf run が 1 件", { state: null, running: 0, runs: [run(9, "running")] }, 1],
    ["計画にある実行と、計画の外の実行", { running: 1, items: [item("#1", "running"), item("#2", "queued")], runs: [run(1, "running"), run(9, "running")] }, 2],
    ["中断した計画と、計画の外の実行", { state: "paused", running: 1, items: [item("#1", "running")], runs: [run(1, "running"), run(9, "running")] }, 1],
  ])("%sでは、NDF の数でなく実行中の行を、二重に数えず漏れなく数える（#912）", (_name, over, running) => {
    const queue = queueOf(over);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-count"]')?.textContent).toBe(`実行中 ${running} / 上限 2`);
    expect(host.querySelectorAll('section[data-card="develop"] [data-entry][data-group="running"]')).toHaveLength(running);
    expect(queueCounts(queue)?.running).toBe(running);
  });

  it("中断したキューの実行中は中断に置き、同時実行に数えず、セッションの再開で続くと案内する", () => {
    const queue = queueOf({ state: "paused", items: [item("#1", "running"), item("#2", "queued")] });
    const view = queueView(queue);
    expect(view.slots.running).toBe(0);
    expect(view.groups.paused.map((e) => e.name)).toEqual(["#1"]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={true} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-paused"]')?.textContent).toContain("セッションを再開すると");
    expect(queueCounts(queue)).toEqual({ failed: 0, running: 0, limit: 2, ciMerge: 0, resuming: 0, paused: 1, blocked: 0, waiting: 1 });
  });
});

describe("スロットを使う実行と、CI とマージを待つ実行（#1674）", () => {
  // NDF の工程の並び。merge に入るとスロットを返し、その後の工程（close）でも取り直さない
  const ids = ["build", "check", "approve_merge", "merge", "close"];
  const labels = ["コードを書く", "検査する", "本番へのマージの承認を待つ", "CI を待ってマージする", "Issue を閉じて片付ける"];
  const stepsAt = (at: string) => ids.map((id, i) => ({ id, label: labels[i]!, state: i < ids.indexOf(at) ? "done" : id === at ? "running" : "pending", seconds: null, retries: 0, output: null }));
  const runAt = (issue: number, at: string) => run(issue, "running", { step: at, steps: stepsAt(at), title: `題 ${issue}` });
  const release: QueueItem = { kind: "release", repo: "acme-app", name: "patch", result: "running", reason: "0.4.1 の版上げの PR を流している", title: null, position: null, waits: null };
  const discover: QueueItem = { kind: "discover", repo: "acme-app", name: "discover", result: "running", reason: "課題発見を流している", title: null, position: null, waits: null };
  // NDF の metrics.running（スロットを使っている ndf run）は 2。#1 と課題発見。#2・#3 はスロットを返して CI とマージを待ち、版上げはスロットを使わない
  const queue = queueOf({
    concurrency: 2,
    running: 2,
    items: [item("#1", "running"), item("#2", "running", { reason: "CI を待っている" }), item("#3", "running"), release, discover, item("#4", "queued", { position: 1 })],
    runs: [runAt(1, "build"), runAt(2, "merge"), runAt(3, "close")],
  });

  it("「実行中 n / 上限」の n と、開発のカードの行の数と、帯の実行中の数が、NDF のスロットを使っている ndf run の数と一致する", () => {
    const view = queueView(queue);
    expect(view.slots).toEqual({ running: queue.running, limit: 2, over: false });
    expect(view.groups.running.map((entry) => entry.name)).toEqual(["#1", "discover"]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-count"]')?.textContent).toBe("実行中 2 / 上限 2");
    expect(keysIn(host, "develop")).toHaveLength(queue.running!);
    expect(queueCounts(queue)).toMatchObject({ running: queue.running, ciMerge: 3 });
    const band = render(<QueueBand answers={null} halted={false} queue={queue} search="" session={true} onOpen={() => {}} />).host;
    expect(band.querySelector('[data-group="running"]')?.textContent).toBe(`実行中 ${queue.running} / 上限 2`);
  });

  it("CI とマージを待つ実行は「CI・マージ」に、版上げは「リリース」に分かれ、上限に数えないことを「CI・マージ」の説明に書く。上限の中なら「一時的に上限を超えています」を出さない", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(cardNames(host)).toEqual([["release", "リリース"], ["ci_merge", "CI・マージ"], ["develop", "開発"], ["before", "着手前"]]);
    expect(keysIn(host, "release")).toEqual(["acme-app/patch"]);
    // 工程が先に進んだもの（close）が上
    expect(keysIn(host, "ci_merge")).toEqual(["acme-app/#3", "acme-app/#2"]);
    expect(host.querySelector('section[data-card="ci_merge"] [data-part="group-note"]')?.textContent).toContain("同時実行の上限に数えません");
    expect(host.querySelector('section[data-card="ci_merge"] > details')?.hasAttribute("open")).toBe(true);
    expect(host.querySelector('[data-part="queue-over"]')).toBeNull();
    // スロットを使っている行が本当に上限を超えたときだけ出す
    const over = render(<QueuePanelBody queue={{ ...queue, concurrency: 1 }} receivedAt={null} halted={false} search="" now={NOW} />).host;
    expect(over.querySelector('[data-part="queue-over"]')?.textContent).toContain("一時的に上限を超えています");
  });

  it("ラベルは工程の ID と進みの短い語で、CI を待つ工程は「CI 待ち」にする。押すと元の状況の文が開き、ツールチップでも読める", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(["#1", "#2", "#3"].map((n) => stateOf(host, `acme-app/${n}`))).toEqual(["build 1/5", "CI 待ち 4/5", "close 5/5"]);
    const label = host.querySelector<HTMLButtonElement>('[data-entry="acme-app/#2"] .nd-run-label')!;
    expect(label.getAttribute("title")).toBe("CI を待ってマージする ・ 4 / 5 ・ CI を待っている");
    expect(label.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-entry="acme-app/#2"] [data-part="row-label-text"]')).toBeNull();
    click(label);
    expect(label.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-entry="acme-app/#2"] [data-part="row-label-text"]')?.textContent).toBe("CI を待ってマージする ・ 4 / 5 ・ CI を待っている");
    click(label);
    expect(host.querySelector('[data-entry="acme-app/#2"] [data-part="row-label-text"]')).toBeNull();
  });

  it("工程を読めない実行は、スロットを使うものとして数える。工程の並びが無くても、merge の工程はスロットを返したものとする", () => {
    expect([null, "build", "merge"].map((step) => freedSlot({ step, steps: null }))).toEqual([false, false, true]);
    expect([freedSlot({ step: "close", steps: null }), freedSlot({ step: "close", steps: stepsAt("close") }), freedSlot({ step: "check", steps: stepsAt("check") })]).toEqual([false, true, false]);
  });

  it("計画が中断していれば、CI とマージを待つ実行も中断に置く。コンテナが止まれば中断にする", () => {
    expect(queueView({ ...queue, state: "paused" }).groups.ci_merge).toEqual([]);
    expect(queueView(queue, true).groups.ci_merge).toEqual([]);
    expect(isQueueActive(queueOf({ runs: [runAt(2, "merge")] }))).toBe(true);
  });
});

describe("スロットの状態で、開発と CI・マージを分ける（#1734）", () => {
  const ids = ["build", "check", "approve_merge", "merge", "close"];
  const stepsAt = (at: string) => ids.map((id, i) => ({ id, label: id, state: i < ids.indexOf(at) ? "done" : id === at ? "running" : "pending", seconds: null, retries: 0, output: null }));
  const runAt = (issue: number, at: string, over: Partial<QueueRun> = {}) => run(issue, "running", { step: at, steps: stepsAt(at), ...over });
  // 2026-12-21 のオーナーの指摘と同じ形: NDF はスロットを使っている実行を 3 件（running_by.run）と数えるが、どれも工程 merge にいて、衝突を AI が解いているものを含む
  const queue = queueOf({
    concurrency: 3,
    running: 3,
    items: [
      item("#1", "running", { slot: "held", merge_phase: "resolving_conflict" }),
      item("#2", "running", { slot: "held", merge_phase: "fixing" }),
      item("#3", "running", { slot: "held" }),
      item("#4", "running", { slot: "freed", merge_phase: "waiting_ci" }),
      item("#5", "running", { slot: "freed", merge_phase: "waiting_others" }),
      item("#6", "running", { slot: "wanted", merge_phase: "waiting_slot" }),
    ],
    runs: [runAt(1, "merge"), runAt(2, "merge"), runAt(3, "build"), runAt(4, "merge"), runAt(5, "merge"), runAt(6, "merge")],
  });

  it("工程の名前でなく NDF のスロットの状態で分け、実行中の数が NDF のスロットを使っている数と一致する", () => {
    const view = queueView(queue);
    expect(view.groups.running.map((e) => e.name)).toEqual(["#1", "#2", "#3"]);
    expect(view.groups.ci_merge.map((e) => e.name)).toEqual(["#4", "#5", "#6"]);
    expect(view.slots.running).toBe(queue.running);
    expect(queueCounts(queue)).toMatchObject({ running: 3, ciMerge: 3 });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-count"]')?.textContent).toBe("実行中 3 / 上限 3");
  });

  it("スロットの状態が実行の方にだけあれば、実行の方で分ける", () => {
    const fromRuns = queueOf({ items: [item("#1", "running"), item("#4", "running")], runs: [runAt(1, "merge", { slot: "held" }), runAt(4, "merge", { slot: "freed" })] });
    expect(queueView(fromRuns).groups.running.map((e) => e.name)).toEqual(["#1"]);
    expect(queueView(fromRuns).groups.ci_merge.map((e) => e.name)).toEqual(["#4"]);
  });

  it("スロットの状態を出さない前の NDF の行は、今までどおり工程で分ける", () => {
    const old = queueOf({ items: [item("#1", "running"), item("#4", "running")], runs: [runAt(1, "build"), runAt(4, "merge")] });
    expect(queueView(old).groups.running.map((e) => e.name)).toEqual(["#1"]);
    expect(queueView(old).groups.ci_merge.map((e) => e.name)).toEqual(["#4"]);
    expect(slotGroup({ slot: "unknown_word" }, { step: "merge", steps: null })).toBe("ci_merge");
  });

  it("計画の外で流した実行（スロットを持たない）は、作業しているなら実行中に、待っているなら CI とマージを待つものに入る", () => {
    const stray = queueOf({
      runs: [
        runAt(11, "merge", { slot: "no_slot", merge_phase: "resolving_conflict" }),
        runAt(12, "merge", { slot: "no_slot", merge_phase: "waiting_ci" }),
        runAt(13, "build", { slot: "no_slot" }),
        runAt(14, "close", { slot: "no_slot" }),
      ],
    });
    const view = queueView(stray);
    expect(view.groups.running.map((e) => e.name)).toEqual(["#11", "#13"]);
    expect(view.groups.ci_merge.map((e) => e.name)).toEqual(["#12", "#14"]);
  });

  it("CI・マージの行は、CI を待つのか、先にマージする Issue を待つのかを語で分けて出す", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(["#1", "#2", "#3", "#4", "#5", "#6"].map((n) => stateOf(host, `acme-app/${n}`))).toEqual([
      "衝突の解消 4/5",
      "CI の失敗の直し 4/5",
      "build 1/5",
      "CI 待ち 4/5",
      "先のマージ待ち 4/5",
      "スロットの取り直し待ち 4/5",
    ]);
  });
});

describe("運用の Issue（#2513）", () => {
  const AI = { step: { number: 1, who: "ai", text: "掲載の文の下書きを作る", why: null }, together: [1] };
  const HUMAN = { step: { number: 2, who: "human", text: "ストアで送信する", why: "本人の認証が必要" }, together: [2, 3] };
  const queue = queueOf({
    items: [
      item("#101", "handed", { title: "ストアへ登録する", operation: AI }),
      item("#102", "handed", { operation: HUMAN }),
      item("#103", "operation_answered", { operation: HUMAN }),
      item("#104", "handed", { operation: { step: null, together: [] } }),
      item("#105", "handed"),
    ],
  });
  const list = () => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host;
  const detail = (of: SessionQueue, name: string) => render(<RunDetailBody queue={of} halted={false} repo="acme-app" name={name} search="" />).host;
  const nextOf = (host: HTMLElement, key: string) => host.querySelector(`[data-entry="acme-app/${key}"] [data-part="row-operation"]`)?.textContent;

  it("「そのほかの状態」でなく運用の作業のカードに、状態・次の手順・行う人を出す", () => {
    const [card, handed, answered, ai, human] = ["運用の作業", "運用の作業中", "回答が届いた", "次の手順 1（AI）: ", "次の手順 2（人）: "] as const;
    const host = list();
    expect(cardNames(host).map(([key]) => key)).toEqual(["develop", "operation", "before"]);
    expect(host.querySelector('section[data-card="operation"]')?.getAttribute("aria-label")).toBe(card);
    expect(["#101", "#103"].map((n) => stateOf(host, `acme-app/${n}`))).toEqual([handed, answered]);
    expect(nextOf(host, "#101")).toBe(`${ai}掲載の文の下書きを作る`);
    expect(nextOf(host, "#102")).toBe(`${human}ストアで送信する`);
  });

  it("残る手順が無いときと、手順を返さない前の NDF のときは、状態だけの行にする", () => {
    const host = list();
    for (const name of ["#104", "#105"]) {
      expect(stateOf(host, `acme-app/${name}`)).toBe("運用の作業中");
      expect(nextOf(host, name)).toBeUndefined();
      expect(detail(queue, name).querySelector('[data-part="run-operation"]')).toBeNull();
    }
  });

  it("実行の詳細で、人の手順なら AI が代われない理由と、続けて行う手順を読める", () => {
    const facts = (name: string) => [...detail(queue, name).querySelectorAll('[data-part="run-operation"] dl > div')].map((row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent]);
    expect(facts("#102")).toEqual([["次の手順 2", "ストアで送信する"], ["行う人", "人"], ["AI が代われない理由", "本人の認証が必要"], ["続けて行う手順", "2・3"]]);
    expect(facts("#101")).toEqual([["次の手順 1", "掲載の文の下書きを作る"], ["行う人", "AI"]]);
  });

  it("実行中にも失敗にも数えない", () => {
    expect(queueCounts(queue)).toMatchObject({ running: 0, ciMerge: 0, failed: 0, blocked: 0 });
  });

  it.each([
    ["operations_full", "先に渡した運用の作業が終われば開始"],
    ["postponed", "時間をおいて開始"],
  ])("順番を待つ理由 %s を言い換えて出す", (kind, text) => {
    const waiting = queueOf({ items: [item("#106", "queued", { waits: [{ kind, issues: [] }] })] });
    const { host } = render(<QueuePanelBody queue={waiting} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(stateOf(host, "acme-app/#106")).toBe(text);
    expect(detail(waiting, "#106").querySelector("[data-wait]")?.textContent).toBe(text);
  });
});

describe("ほかの PC が流している Issue（#1658）", () => {
  // `ndf supervisor --status` は、ほかのマシンが流している Issue を、待つ理由が other_machine の queued と、holder を持つ locked の 2 つの項目で返す
  const elsewhere = (name: string, step: string | null): QueueItem[] => [
    item(name, "queued", { position: 1, waits: [{ kind: "other_machine", issues: [] }] }),
    item(name, "locked", { reason: `他のマシン pc-2 が流している（工程: ${step ?? "不明"}・最後に進んだ時刻: 不明）`, holder: { step } }),
  ];
  const queue = queueOf({ items: [item("#1", "running"), ...elsewhere("#6674", "merge"), ...elsewhere("#6675", null), item("#7", "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] })] });

  it("queued と locked が同じ Issue を指すとき、行を 1 つにする", () => {
    const view = queueView(queue);
    const names = GROUPS.flatMap((group) => view.groups[group]).map((entry) => entry.name);
    expect(names.filter((name) => name === "#6674")).toHaveLength(1);
    expect(names.filter((name) => name === "#6675")).toHaveLength(1);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelectorAll('[data-entry="acme-app/#6674"]')).toHaveLength(1);
  });

  it("「ほかの PC が実行中」の組に工程を添えて出し、開発と着手前には出さず、並び替えの持ち手を出さない（#1674）", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(keysIn(host, "develop")).toEqual(["acme-app/#1"]);
    expect(keysIn(host, "elsewhere")).toEqual(["acme-app/#6674", "acme-app/#6675"]);
    expect(keysIn(host, "before")).toEqual(["acme-app/#7"]);
    expect(stateOf(host, "acme-app/#6674")).toBe("ほかの PC が実行中 ・ merge");
    // 工程が分からない（前の NDF が掛けたロック）ときは、状態の語だけ
    expect(stateOf(host, "acme-app/#6675")).toBe("ほかの PC が実行中");
    expect(queueView(queue).groups.elsewhere.map((entry) => entry.orderable)).toEqual([false, false]);
  });

  it("実行中の数と上限は、このセッションの実行だけを数える", () => {
    expect(queueView(queue).slots).toEqual({ running: 1, limit: 2, over: false });
    expect(queueCounts(queue)).toMatchObject({ running: 1, waiting: 1 });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 1 / 上限 2");
  });

  it("Issue でない項目のロック待ち（版上げ・棚卸し）は、順番待ちに置く", () => {
    const release = { kind: "release", repo: "acme-app", name: "patch", result: "locked", reason: null, title: null, position: null, waits: null };
    expect(queueView(queueOf({ items: [release] })).groups.waiting.map((entry) => entry.name)).toEqual(["patch"]);
  });
});

describe("新しい項目の無い古い NDF", () => {
  // 題・並び順・待つ理由・上限・実行中の数・工程ごとの経過が無い
  const old = queueOf({
    concurrency: null,
    items: [item("#1", "running"), item("#2", "queued")],
    runs: [run(1, "running"), run(9, "stopped", { step: "check", reason: "検査が落ちた", usd: 1.25 }), run(5, "done", { step: "close", pr: 20 })],
  });

  it("今の ndf run --status の範囲（状態・工程）で出す", () => {
    const { host } = render(<QueuePanelBody queue={old} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 1");
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).not.toContain("/");
    expect(groupOf(host, "acme-app/#2")).toBe("waiting");
    // キューに無い実行も、実行の状態で組に入る
    expect(groupOf(host, "acme-app/#9")).toBe("failed");
    expect(groupOf(host, "acme-app/#5")).toBe("done");
  });

  it("実行の詳細は、工程ごとの経過の代わりに今の工程を出す。トークン量が無ければ欄ごと出さず、API 換算のドルも出さない（#884）", () => {
    const { host } = render(<RunDetailBody halted={false} queue={old} repo="acme-app" name="#9" search="?panel=run&repo=acme-app&issue=9" />);
    const text = host.textContent ?? "";
    expect(text).toContain("今の工程: check");
    expect(text).not.toMatch(/\$|トークン|費用/);
    expect(text).toContain("検査が落ちた");
  });

  // 読まなかったのか、NDF が返さなかったのかを分ける（#1371）
  it.each<[string, Partial<QueueRun>, string, string]>([
    ["NDF が工程ごとの経過を返さなかったときだけ、版のせいにする文を出す", { steps_missing: "unsupported" }, "run-no-steps", "run-steps-loading"],
    ["nd ランタイムが読まなかったときは、読み込んでいると出す", { steps_missing: "not_read" }, "run-steps-loading", "run-no-steps"],
    ["理由を送らない前の nd ランタイムでは、読まなかったものとみなす", {}, "run-steps-loading", "run-no-steps"],
  ])("実行の詳細の工程ごとの経過が無いとき: %s", (_name, over, shown, hidden) => {
    const queue = { ...old, runs: old.runs.map((r) => (r.issue === 9 ? { ...r, ...over } : r)) };
    const { host } = render(<RunDetailBody halted={false} queue={queue} repo="acme-app" name="#9" search="?panel=run&repo=acme-app&issue=9" />);
    expect(host.querySelector(`[data-part="${shown}"]`)).not.toBeNull();
    expect(host.querySelector(`[data-part="${hidden}"]`)).toBeNull();
    expect(host.textContent).toContain("今の工程: check");
  });

  it("案内するコマンドは、そのコンテナの NDF が受ける名前にする（#854）", () => {
    const guides = (over: Partial<SessionQueue>) =>
      [queueOf({ ...over, state: "paused", items: [item("#1", "queued")] }), queueOf({ ...over, state: null })].map((queue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host.textContent);
    for (const [over, name] of [[{}, "supervisor"], [{ command: "supervisor" }, "supervisor"], [{ command: "queue" }, "queue"]] as const) {
      expect(guides(over)).toEqual([expect.stringContaining(`ndf ${name} --resume`), expect.stringContaining(`ndf ${name} --detach`)]);
    }
  });

  it("ndf supervisor を持たない版でも、実行だけで出す。何も無ければ、始め方を案内する", () => {
    const runsOnly = queueOf({ status_version: "none", state: null, concurrency: null, runs: [run(9, "stopped")] });
    expect(queueCounts(runsOnly)).toEqual({ failed: 1, running: 0, limit: null, ciMerge: 0, resuming: 0, paused: 0, blocked: 0, waiting: null });
    const empty = queueOf({ status_version: "none", state: null });
    expect(queueCounts(empty)).toBeNull();
    const { host } = render(<QueuePanelBody queue={empty} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-empty"]')?.textContent).toContain("ndf supervisor --detach");
    expect(render(<QueueBand answers={null} halted={false} queue={empty} search="" session={true} onOpen={() => {}} />).host.textContent).toContain("実行はありません");
    // フロントから始めたセッションのコンテナでなければ、帯を出さない
    expect(render(<QueueBand answers={null} halted={false} queue={null} search="" session={false} onOpen={() => {}} />).host.textContent).toBe("");
  });
});

describe("計画の形の版を読めないとき（#1608）", () => {
  it("帯とパネルに、承認を読めないことと更新が要ることを出す。読める版 1・2 と、計画の無いときは出さない", () => {
    const shown = (status_version: string, items: QueueItem[] = [item("#7", "asking")]) => {
      const queue = queueOf({ status_version, items });
      const panel = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host;
      const band = render(<QueueBand answers={null} halted={false} queue={queue} search="" session={true} onOpen={() => {}} />).host;
      return [panel.querySelector('[data-part="approvals-unreadable"]')?.textContent ?? null, band.querySelector('[data-group="approvals-unreadable"]')?.textContent ?? null];
    };
    expect(shown("3")).toEqual([expect.stringContaining("NDF か nd ランタイムを更新してください"), "承認を読めません（更新が必要）"]);
    // 項目が無くても、承認を待つものが無いとは言わない
    expect(shown("3", [])[0]).toContain("承認を待っているものがあるかもしれません");
    for (const version of ["1", "2", "none"]) expect(shown(version)).toEqual([null, null]);
  });

  it("計画が無くても版を読めなければ、始め方の案内でなく、更新が要ることを出す", () => {
    const partsOf = (status_version: string) => {
      const { host } = render(<QueuePanelBody queue={queueOf({ status_version, state: null, items: [] })} receivedAt={null} halted={false} search="" now={NOW} />);
      return ["approvals-unreadable", "queue-empty"].map((part) => host.querySelector(`[data-part="${part}"]`) !== null);
    };
    expect([partsOf("3"), partsOf("1")]).toEqual([[true, false], [false, true]]);
  });
});

describe("実行の詳細", () => {
  it("工程の並び・状態・かかった時間・失敗した工程の出力の末尾・トークン量を出し、API 換算のドルを出さない", () => {
    const queue = queueOf({
      items: [item("#5", "stuck", { title: "一覧を直す" })],
      runs: [
        run(5, "stopped", {
          usd: 2,
          tokens: { used: 1_800_000, cache_read: 42_000_000 },
          steps: [
            { id: "build", label: "コードを書く", state: "done", seconds: 600, retries: 0, output: null },
            { id: "check", label: "検査する", state: "failed", seconds: 412, retries: 3, output: { text: "1 failed, 210 passed", truncated: true } },
            { id: "pr", label: "PR を作る", state: "pending", seconds: null, retries: 0, output: null },
            { id: "next", label: "新しい工程", state: "brand_new", seconds: null, retries: 0, output: null },
          ],
        }),
      ],
    });
    const { host } = render(<RunDetailBody halted={false} queue={queue} repo="acme-app" name="#5" search="?panel=run" />);
    const steps = [...host.querySelectorAll("[data-step]")].map((s) => [s.getAttribute("data-step"), s.getAttribute("data-step-state")]);
    expect(steps).toEqual([
      ["build", "done"],
      ["check", "failed"],
      ["pr", "pending"],
      ["next", "brand_new"],
    ]);
    const check = host.querySelector('[data-step="check"]')?.textContent ?? "";
    expect(check).toContain("6 分 52 秒");
    expect(check).toContain("やり直し 3 回");
    expect(check).toContain("1 failed, 210 passed");
    expect(check).toContain("先頭部分は省略しています");
    expect(host.querySelector('[data-step="next"]')?.textContent).toContain("brand_new");
    expect(host.textContent).toContain("一覧を直す");
    expect(host.querySelector('[data-part="run-tokens"]')?.textContent).toBe("1.8M トークン（ほかにキャッシュの読み取り 42M）");
    expect(host.textContent).not.toContain("$");
  });

  it("従量で払った実行では、トークン量に加えて、払った額だけを費用に出す（#884）", () => {
    const queue = queueOf({ runs: [run(5, "done", { usd: 2, usd_metered: 0.12, tokens: { used: 950_000, cache_read: 0 } })] });
    const text = render(<RunDetailBody halted={false} queue={queue} repo="acme-app" name="#5" search="?panel=run" />).host.textContent;
    expect(text).toContain("950k トークン（ほかにキャッシュの読み取り 0）");
    expect(text).toContain("費用 $0.12");
    expect(text).not.toContain("$2.00");
  });

  it("キューに無い実行を指したら、無いと出す", () => {
    const { host } = render(<RunDetailBody halted={false} queue={queueOf()} repo="acme-app" name="#404" search="" />);
    expect(host.textContent).toContain("このセッションにありません");
  });
});

describe("行と帯の進み（#761）", () => {
  const steps = ["build", "check", "pr"].map((id, i) => ({ id, label: ["コードを書く", "検査する", "PR を作る"][i]!, state: ["done", "running", "pending"][i]!, seconds: null, retries: 0, output: null }));
  // キューを使わず ndf run だけを流したセッション。リポジトリの名前は分からない
  const runOnly = (...runs: QueueRun[]): SessionQueue => queueOf({ status_version: "none", state: null, concurrency: null, runs: runs.map((r) => ({ ...r, repo: "-" })) });
  const panel = (queue: SessionQueue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host;

  it("キューに無い実行の行に、題・今の工程・工程の進み・経過時間を出す", () => {
    const text = textOf(panel(runOnly(run(9, "running", { title: "一覧を直す", step: "check", steps }))), "-/#9");
    for (const part of ["#9", "一覧を直す", "検査する", "check 2/3", "1 時間"]) expect(text).toContain(part);
    expect(text).not.toContain("-");
  });

  it("工程ごとの経過を返さない版でも、今の工程と経過時間を出す", () => {
    const host = panel(runOnly(run(9, "running", { started_at: "2026-01-02T23:18:00.000Z" })));
    expect(stateOf(host, "-/#9")).toBe("build");
    expect(host.querySelector('[data-entry="-/#9"] [data-part="row-elapsed"]')?.textContent).toBe("12 分");
  });

  it("行は番号・題・今の状態の 1 行で、経過時間は実行中の行を開いたときだけに出し、失敗と中断には停止した工程を出す", () => {
    const at = { started_at: "2026-01-02T22:50:00.000Z", step: "check", steps };
    // 答えられる承認の行が無いので、人が答えるものがあるとは出さない（#2095）
    const queue = runOnly(run(1, "running", at), run(2, "waiting", at), run(3, "stopped", at), run(4, "done", at), run(5, "lost", at));
    const host = panel(queue);
    expect([1, 2, 3, 4, 5].map((n) => stateOf(host, `-/#${n}`))).toEqual(["check 2/3", "続き待ち", "検査する で停止 ・ 2 / 3", "完了", "検査する で停止"]);
    // 人へ回した失敗と中断（#1656）は、ラベルの欄が「対処する」になり、停止した工程はそのツールチップで読む（#1674）
    const escalated = [3, 5].map((issue) => ({ repo: "-", name: `#${issue}`, reason: null, why: "権限が無い", todo: "権限を付ける", at: new Date(NOW).toISOString() }));
    const handed = render(<QueuePanelBody queue={queue} triage={{ escalated }} receivedAt={null} halted={false} search="" now={NOW} />).host;
    expect([3, 5].map((n) => stateOf(handed, `-/#${n}`))).toEqual(["対処する", "対処する"]);
    expect([3, 5].map((n) => fullOf(handed, `-/#${n}`))).toEqual(["検査する で停止 ・ 2 / 3", "検査する で停止"]);
    expect([...host.querySelectorAll('[data-part="row-elapsed"]')].map((e) => [e.closest("[data-entry]")?.getAttribute("data-entry"), e.textContent])).toEqual([["-/#1", "40 分"]]);
  });

  it("実行中の行を押すと工程の一覧が開閉し、開いた中から実行の詳細を開ける（#1103）", () => {
    const host = panel(runOnly(run(1, "running", { step: "check", steps })));
    const fold = host.querySelector<HTMLDetailsElement>('[data-entry="-/#1"] details')!;
    expect(fold.open).toBe(false);
    click(fold.querySelector("summary"));
    expect(fold.open).toBe(true);
    expect([...fold.querySelectorAll("[data-step]")].map((s) => [s.getAttribute("data-step"), s.textContent])).toEqual([
      ["build", "コードを書く 完了"],
      ["check", "検査する 実行中"],
      ["pr", "PR を作る 未着手"],
    ]);
    expect(fold.querySelector('[data-part="row-detail"]')?.getAttribute("href")).toBe("/?panel=run&repo=-&issue=1");
    click(fold.querySelector("summary"));
    expect(fold.open).toBe(false);
  });

  it("同じセッションで流すサブリポジトリの実行中・順番待ちの実行も、開発と着手前のリポジトリの枝の下に出し、同じ番号の主リポジトリの実行と分ける（#1147・#1674）", () => {
    const queue = queueOf({
      items: [item("#11", "running", { title: "ログインを直す" })],
      runs: [run(11, "running"), run(11, "running", { repo: "acme-tools", title: "ツールを足す" }), run(12, "queued", { repo: "acme-tools", title: "検査を足す", step: null, started_at: null, position: 1 })],
    });
    const host = panel(queue);
    expect([keysIn(host, "develop"), keysIn(host, "before")]).toEqual([["acme-app/#11", "acme-tools/#11"], ["acme-tools/#12"]]);
    const repoOf = (key: string): string | undefined => host.querySelector(`[data-entry="${key}"]`)?.closest('[data-part="repo-branch"]')?.querySelector('[data-part="repo-name"]')?.textContent ?? undefined;
    expect(["acme-app/#11", "acme-tools/#11", "acme-tools/#12"].map(repoOf)).toEqual(["acme-app", "acme-tools", "acme-tools"]);
    expect([textOf(host, "acme-app/#11"), textOf(host, "acme-tools/#11")]).toEqual([expect.stringContaining("ログインを直す"), expect.stringContaining("ツールを足す")]);
  });

  it("同時実行の空きを待つ実行は、順番待ちに置き、理由を実行の詳細に出す（#854）", () => {
    const queue = runOnly(run(9, "queued", { step: null, started_at: null, reason: "同時に流す数のスロットが空くのを待っている（1 番目）" }));
    expect(groupOf(panel(queue), "-/#9")).toBe("waiting");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="-" name="#9" search="" />).host.textContent).toContain("1 番目");
  });

  it("ndf run に上限より多く渡した Issue は、順番待ちに番号・題・並び順付きで出て、帯の件数も同じになる（#869）", () => {
    const waiting = (issue: number, position: number) => run(issue, "queued", { title: `題 ${issue}`, step: null, started_at: null, position });
    const queue = { ...runOnly(run(1005, "running"), run(401, "running"), run(388, "running"), waiting(86, 3), waiting(529, 2), waiting(539, 1), run(567, "done")), command: "supervisor" as const };
    const host = panel(queue);
    expect([...host.querySelectorAll('section[data-card="before"] [data-entry][data-group="waiting"]')].map((e) => e.getAttribute("data-entry"))).toEqual(["-/#539", "-/#529", "-/#86"]);
    for (const part of ["#529", "題 529", "2 番目"]) expect(textOf(host, "-/#529")).toContain(part);
    expect(host.querySelector('[data-part="queue-no-waiting"]')).toBeNull();
    expect(queueCounts(queue)).toEqual({ failed: 0, running: 3, limit: null, ciMerge: 0, resuming: 0, paused: 0, blocked: 0, waiting: 3 });
  });

  it.each([["queue"], [undefined]] as const)("順番待ちを返さない版（ndf の名前が %s）では、順番待ちを 0 と言い切らず、読めないことと更新を案内する（#869）", (command) => {
    const queue: SessionQueue = { ...runOnly(run(9, "running")), ...(command === undefined ? {} : { command }) };
    const band = (q: SessionQueue) => render(<QueueBand answers={null} halted={false} queue={q} search="" session={true} onOpen={() => {}} />).host.querySelector('[data-group="waiting"]')?.textContent;
    expect(band(queue)).toBe("順番待ち 不明");
    expect(panel(queue).querySelector('[data-part="queue-no-waiting"]')?.textContent).toContain("12.4.0");
    // 順番待ちを返す版では、0 は本当に無いこと
    expect(band({ ...queue, command: "supervisor" })).toBe("順番待ち 0");
  });

  it.each([
    ["キュー", runOnly(run(9, "running"))],
    ["実行", queueOf({ command: "supervisor" })],
    ["キュー（動いている実行も無い）", runOnly()],
  ])("%sの読み取りに失敗したら、更新も始め方も案内せず、順番待ち 0 と言い切らない（#905）", (_name, read) => {
    const queue: SessionQueue = { ...read, unread: true };
    const host = panel(queue);
    expect(host.querySelector('[data-part="queue-unread"]')).not.toBeNull();
    expect(host.querySelector('[data-part="queue-no-waiting"], [data-part="queue-empty"]')).toBeNull();
    expect(host.textContent).not.toContain("12.4.0");
    expect(render(<QueueBand answers={null} queue={queue} halted={false} search="" session={true} onOpen={() => {}} />).host.querySelector('[data-group="waiting"]')?.textContent).toBe("順番待ち 不明");
  });

  it("止まった Issue を流し直してスロットの空きを待つ間は、順番待ちに置き、前の失敗の理由を出さない（#869）", () => {
    const queue = queueOf({ command: "supervisor", items: [item("#1", "stuck", { reason: "検査が落ちた" })], runs: [run(1, "queued", { position: 2, reason: "スロットの空きを待っています" })] });
    expect(queueView(queue).groups.waiting).toMatchObject([{ name: "#1", position: 2, reason: "スロットの空きを待っています" }]);
    expect(queueCounts(queue)).toMatchObject({ failed: 0, waiting: 1 });
  });

  it("帯に、実行中の件数と今の工程を出す", () => {
    const { host } = render(<QueueBand answers={null} halted={false} queue={runOnly(run(9, "running", { step: "check", steps }))} search="" session={true} onOpen={() => {}} />);
    expect(host.textContent).toContain("実行中 1");
    expect(host.querySelector('[data-part="band-step"]')?.textContent).toBe("#9 検査する 2 / 3");
  });

  it("初めから開くのは、動いている・人を待つ実行か、動いているキューの待ちがあるとき", () => {
    expect([run(1, "running"), run(1, "waiting"), run(1, "stopped"), run(1, "done")].map((r) => isQueueActive(runOnly(r)))).toEqual([true, true, false, false]);
    const waiting = [item("#1", "queued")];
    expect(isQueueActive(queueOf({ items: [item("#1", "blocked")] }))).toBe(true);
    expect([queueOf({ items: waiting }), queueOf({ items: waiting, state: "paused" }), null].map((queue) => isQueueActive(queue))).toEqual([true, false, false]);
  });

  it("承認待ちの組が無くても、計画の asking・リリースの asking・実行の waiting では今と同じく初めから開き、承認の前の行では開かない（#1432）", () => {
    const release: QueueItem = { kind: "release", repo: "acme-app", name: "patch", result: "asking", reason: null, title: null, position: null, waits: null };
    const asking = [queueOf({ state: null, items: [item("#1", "asking")] }), queueOf({ state: null, items: [release] }), queueOf({ state: null, runs: [run(1, "waiting")] })];
    expect(asking.map((queue) => isQueueActive(queue))).toEqual([true, true, true]);
    // 止まったセッションでも、問うている行は残るので、前と同じく開く
    expect(asking.map((queue) => isQueueActive(queue, true))).toEqual([true, true, true]);
    expect(isQueueActive(queueOf({ state: null, items: [item("#1", "approval_held")] }))).toBe(false);
    // キューの行があれば、実行の語でなくキューの行の語で決める
    expect(isQueueActive(queueOf({ state: null, items: [item("#1", "approval_held")], runs: [run(1, "waiting")] }))).toBe(false);
  });
});

describe("失敗と中断（#865）", () => {
  const rowOf = (queue: SessionQueue) => ({ machine_id: "mch_1", session_id: "ses_1", queue, received_at: "2026-01-02T23:00:00.000Z" }) as unknown as Parameters<typeof failuresOf>[0];
  const found = (queue: SessionQueue, stopped = false) => failuresOf(rowOf(queue), stopped, NOW).map((f) => [f.name, f.interrupted]);

  it("途中で消えた実行とセッションの停止で止めた実行を中断、工程で止まった実行を失敗とし、人が止めた実行は対処を待つものに数えない", () => {
    const queue = queueOf({ runs: [run(1, "lost"), run(2, "stopped_by_user", { interrupted: true }), run(3, "stopped"), run(4, "stopped_by_user"), run(6, "running")] });
    expect(found(queue)).toEqual([["#3", null], ["#1", "lost"], ["#2", "stop"]]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(groupOf(host, "acme-app/#1")).toBe("paused");
  });

  it("セッションのコンテナが止まっていれば、最後に実行中と届いた実行も中断とする。キューの分は再開で続くので除く", () => {
    expect(found(queueOf({ items: [item("#1", "running")], runs: [run(1, "running"), run(2, "running")] }), true)).toEqual([["#2", "stop"]]);
  });

  it("停止の印が付いた実行は、停止中も一覧に並べ、止まった工程を名前で出す。名前を読めなければ NDF の値のまま出す（#886）", () => {
    const steps = [{ id: "build", label: "AI がコードを書く", state: "failed", seconds: null, retries: 0, output: null }];
    const queue = queueOf({ runs: [run(1, "stopped_by_user", { interrupted: true, steps }), run(2, "stopped_by_user", { interrupted: true }), run(3, "stopped_by_user", { steps })] });
    expect(failuresOf(rowOf(queue), true, NOW).map((f) => [f.name, f.interrupted, f.step])).toEqual([["#1", "stop", "AI がコードを書く"], ["#2", "stop", "build"]]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={true} search="" now={NOW} />);
    // 人が手を打てる中断の行は、ラベルの欄が「対処する」で、止まった工程はそのツールチップで読む（#1674）
    expect([stateOf(host, "acme-app/#1"), fullOf(host, "acme-app/#1")]).toEqual(["対処する", "AI がコードを書く で停止"]);
    expect([stateOf(host, "acme-app/#2"), fullOf(host, "acme-app/#2")]).toEqual(["対処する", "build で停止"]);
  });

  // 帯・パネル・一覧が、同じ値から出すもの
  const places = (queue: SessionQueue, halted: boolean) => {
    const band = render(<QueueBand answers={null} queue={queue} halted={halted} search="" session={true} onOpen={() => {}} />).host;
    const panel = render(<QueuePanelBody queue={queue} receivedAt={null} halted={halted} search="" now={NOW} />).host;
    const list = failuresOf(rowOf(queue), halted, NOW).map((f) => [f.name, f.interrupted]);
    return { band, panel, list };
  };
  const steps = [{ id: "build", label: "AI がコードを書く", state: "running", seconds: null, retries: 0, output: null }];

  it.each([
    ["停止の前（running のまま）", run(1, "running", { steps })],
    ["止めた直後（stopped_by_user と停止の印）", run(1, "stopped_by_user", { steps, interrupted: true })],
    ["プロセスが消えた後（lost）", run(1, "lost", { steps })],
  ])("停止中は、最後の読み取りが%sでも、帯・パネル・一覧がそろって中断と出し、経過時間を出さない（#900）", (_name, last) => {
    const { band, panel, list } = places(queueOf({ command: "supervisor", state: null, concurrency: null, runs: [last] }), true);
    expect(band.textContent).toContain("中断 1");
    expect(band.textContent).not.toContain("実行中");
    expect(band.querySelector('[data-part="band-step"]')).toBeNull();
    expect(groupOf(panel, "acme-app/#1")).toBe("paused");
    expect(panel.querySelector('section[data-group="running"]')).toBeNull();
    expect(panel.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 0");
    expect(textOf(panel, "acme-app/#1")).not.toContain("時間");
    expect(list).toEqual([["#1", last.result === "lost" ? "lost" : "stop"]]);
    const detail = render(<RunDetailBody queue={queueOf({ runs: [last] })} halted={true} repo="acme-app" name="#1" search="" />).host;
    expect(detail.textContent).toContain("中断");
    expect(detail.textContent).not.toContain("実行中");
  });

  it("停止中は、順番を待っていた Issue も中断とし、待つ理由と並び順を出さない。キューの分は再開で続くので一覧に並べない（#900）", () => {
    const wait = { position: 2, reason: "スロットの空きを待っています" };
    const queue = queueOf({
      command: "supervisor",
      items: [item("#1", "queued", { ...wait, waits: [{ kind: "slot", issues: [] }] }), item("#2", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 1 }] }] }), item("#3", "locked"), item("#4", "running")],
      runs: [run(5, "queued", { ...wait, step: null, started_at: null }), run(6, "waiting"), run(7, "done")],
    });
    const { band, panel, list } = places(queue, true);
    // #6 は判断待ちのまま残す（#1182）
    expect(["#1", "#2", "#3", "#4", "#5", "#6", "#7"].map((n) => groupOf(panel, `acme-app/${n}`))).toEqual(["paused", "paused", "paused", "paused", "paused", "asking", "done"]);
    // 順番待ちのカードは空で、行にも待つ理由と並び順を出さない
    expect(keysIn(panel, "before")).toEqual([]);
    const rows = [...panel.querySelectorAll("[data-entry]")].map((e) => e.textContent).join("");
    for (const part of ["順番待ち", "前工程", "番目", "スロット"]) expect(rows).not.toContain(part);
    expect(band.textContent).toContain("中断 5");
    // 待つ Issue を返さない版でも、止まっていれば待つものは無い
    expect(queueCounts({ ...queue, command: "queue" }, true)).toMatchObject({ paused: 5, waiting: 0 });
    expect(queueCounts({ ...queue, unread: true }, true)).toMatchObject({ paused: 5, waiting: 0 });
    expect(list).toEqual([["#5", "stop"]]);
  });

  it("再開して続きの実行が届くと、3 か所とも実行中の表示に戻る（#900）", () => {
    const queue = queueOf({ state: null, runs: [run(1, "running", { steps })] });
    expect(places(queue, true).list).toEqual([["#1", "stop"]]);
    const { band, panel, list } = places(queue, false);
    expect(band.textContent).toContain("実行中 1");
    expect(band.querySelector('[data-part="band-step"]')?.textContent).toContain("AI がコードを書く");
    expect(groupOf(panel, "acme-app/#1")).toBe("running");
    expect(list).toEqual([]);
  });

  it("再開した後の値が届くまでは、中断のまま出し、停止していると言わず次の読み取りを待つと案内する（#932）", () => {
    const queue = queueOf({ runs: [run(1, "running", { steps })] });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} beforeResume search="" now={NOW} />);
    expect(groupOf(host, "acme-app/#1")).toBe("paused");
    expect(host.querySelector('[data-part="queue-paused"]')?.textContent).toContain("次の読み取りまで");
    expect(host.textContent).not.toContain("セッションが停止している");
    expect([isQueueActive(queue), isQueueActive(queue, true)]).toEqual([true, false]);
  });

  it("再開で続きを始められなかった実行は中断のまま、その理由を出す（#932）", () => {
    const queue = queueOf({ runs: [run(1, "stopped_by_user", { interrupted: true, reason: "止めた", continue_problem: "tmux がない" })] });
    const { panel } = places(queue, false);
    expect(groupOf(panel, "acme-app/#1")).toBe("paused");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#1" search="" />).host.textContent).toContain("tmux がない");
    expect(failuresOf(rowOf(queue), false, NOW)).toMatchObject([{ name: "#1", interrupted: "stop", continueProblem: "tmux がない" }]);
  });

  it.each<[string, Partial<SessionQueue>]>([
    ["実行中の Issue", { items: [item("#1", "running")] }],
    ["順番待ちの Issue", { items: [item("#1", "done"), item("#2", "queued")] }],
    ["前工程待ちの Issue", { items: [item("#1", "blocked")] }],
    ["中断したキューの実行中の Issue", { state: "paused", items: [item("#1", "running")] }],
    ["キューに無い実行中の実行", { state: null, runs: [run(1, "running")] }],
    ["セッションの停止で止めた実行", { state: null, runs: [run(1, "stopped_by_user", { interrupted: true })] }],
    ["途中で消えた実行", { state: null, runs: [run(1, "lost")] }],
  ])("止まったセッションに%sが残っていれば、中断したキューがあるとする（#897）", (_name, over) => {
    expect(isInterrupted(queueOf(over))).toBe(true);
  });

  it.each<[string, Partial<SessionQueue>]>([
    ["空のキュー", { state: null }],
    ["終わった Issue と実行", { items: [item("#1", "done"), item("#2", "verifying")], runs: [run(3, "done")] }],
    ["失敗と、計画が問うている行", { items: [item("#1", "stuck"), item("#2", "asking")] }],
    ["人が止めた実行", { state: null, runs: [run(1, "stopped_by_user")] }],
    ["Issue が閉じた実行", { state: null, runs: [run(1, "lost", { settled: true })] }],
  ])("%sだけなら、中断したキューがあるとしない（#897）", (_name, over) => {
    expect(isInterrupted(queueOf(over))).toBe(false);
  });

  it("Issue が閉じたか PR がマージされた中断（消えた実行・停止で止めた実行・人が止めた実行）は、中断に残さず完了に出す（#2277）", () => {
    const queue = queueOf({ runs: [run(1, "lost", { settled: true }), run(2, "stopped_by_user", { settled: true }), run(4, "stopped_by_user", { settled: true, interrupted: true }), run(3, "lost", { settled: false }), run(5, "stopped_by_user")] });
    const { groups } = queueView(queue);
    expect(groups.paused.map((e) => e.name)).toEqual(["#3", "#5"]);
    expect(groups.done.map((e) => [e.name, e.state])).toEqual(["#1", "#2", "#4"].map((name) => [name, { key: "local.queue.result.closed" }]));
    expect(failuresOf(rowOf(queue), false, NOW).map((f) => f.name)).toEqual(["#3"]);
  });

  it("キューの失敗した Issue も、続きの実行が始まれば実行中にする", () => {
    const queue = queueOf({ items: [item("#1", "stuck")], runs: [run(1, "running")] });
    expect(found(queue)).toEqual([]);
    expect(queueCounts(queue)).toMatchObject({ failed: 0, running: 1 });
  });
});

describe("手を打てない止まりを、失敗の組に出さず、「対処する」を添えない（#1103）", () => {
  const rowOf = (queue: SessionQueue) => ({ machine_id: "mch_1", session_id: "ses_1", queue, received_at: "2026-01-02T23:00:00.000Z" }) as unknown as Parameters<typeof failuresOf>[0];
  const panel = (queue: SessionQueue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} place={{ machine_id: "mch_1", session_id: "ses_1" }} />).host;
  /** 「対処する」を添えた行の鍵 */
  const handled = (host: HTMLElement): (string | null)[] => [...host.querySelectorAll('[data-part="handle"]')].map((a) => a.closest("[data-entry]")!.getAttribute("data-entry"));

  it("Issue が閉じた stopped の実行は、失敗の組に出さず、完了として出す", () => {
    const queue = queueOf({ runs: [run(983, "stopped", { step: "pr", settled: true })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(queueView(queue).groups.done.map((e) => e.name)).toEqual(["#983"]);
    const host = panel(queue);
    expect(handled(host)).toEqual([]);
    expect(keysIn(host, "later")).toEqual(["acme-app/#983"]);
    expect(stateOf(host, "acme-app/#983")).toBe("Issue はクローズ済み");
    expect(queueCounts(queue)?.failed).toBe(0);
  });

  it("claim の工程で他のマシンを理由に止まった実行は、失敗の組に出さず、着手前の条件を待つ行に出す", () => {
    const queue = queueOf({ runs: [run(1019, "stopped", { step: "claim", reason: "他のマシン 別のマシン が流している" })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(failuresOf(rowOf(queue), false, NOW)).toEqual([]);
    const host = panel(queue);
    expect([handled(host), keysIn(host, "later"), heldIn(host)]).toEqual([[], [], ["acme-app/#1019"]]);
  });

  // 捌いている失敗（#1330・#1507）。since は失敗が初めて届いた時刻で、NOW の 5 分前
  const RECENT = new Date(NOW - 5 * 60_000).toISOString();
  it("レフェリーが捌いている止まりは、失敗の組に残し、「対処する」を添えず、受け持つ者と理由を読める。期限の 20 分を過ぎても人に出さない（#1330・#1507・#1656）", () => {
    const queueAt = (since: string) => queueOf({ items: [item("#8", "stuck", { reason: "検査が 3 回落ちた", since })], runs: [run(8, "stopped", { reason: "検査が 3 回落ちた", settled: false })] });
    const queue = queueAt(RECENT);
    expect(failuresOf(rowOf(queue), false, NOW).map((f) => [f.name, f.held])).toEqual([["#8", true]]);
    const host = panel(queue);
    expect([handled(host), keysIn(host, "later")]).toEqual([[], ["acme-app/#8"]]);
    expect(textOf(host, "acme-app/#8")).toContain("レフェリーが対応中");
    const detail = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#8" search="" now={NOW} />).host;
    expect(detail.textContent).toContain("検査が 3 回落ちた");
    expect(detail.querySelector('[data-part="run-holder"]')?.textContent).toContain("受け持ち: レフェリー");
    const late = queueAt(new Date(NOW - 20 * 60_000).toISOString());
    expect([handled(panel(late)), failuresOf(rowOf(late), false, NOW).map((f) => f.held)]).toEqual([[], [true]]);
  });

  it("レフェリーが直せずに上げた止まりは、失敗の組に「レフェリーが直せず停止」と出す。決められなかった decide: の行は NDF の語のまま出す（#1330）", () => {
    const queue = queueOf({ items: [item("#8", "escalated", { reason: GAVE_UP }), item("#9", "escalated", { reason: "レフェリーが決められなかった: 設計の承認" })] });
    expect(queueView(queue).groups.failed.map((e) => [e.name, e.actionable])).toEqual([["#8", true]]);
    const host = panel(queue);
    // 会話へ頼む間は「対処する」を添えない（#1656）
    expect([handled(host), keysIn(host, "later")]).toEqual([[], ["acme-app/#8", "acme-app/#9"]]);
    // 状況の文はラベルのツールチップで読む（#1674）
    expect(fullOf(host, "acme-app/#8")).toContain("レフェリーが直せず停止");
    expect(fullOf(render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />, createI18n("en", "UTC", () => NOW)).host, "acme-app/#8")).toContain("Stopped after the referee could not fix it");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#8" search="" />).host.textContent).toContain(GAVE_UP);
    expect(stateOf(host, "acme-app/#9")).toBe("escalated");
  });

  it("先の Issue を待つだけの止まりは、失敗の組に出さない", () => {
    const queue = queueOf({ items: [item("#1007", "stuck", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/plugins", number: 6389 }] }] })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(heldIn(panel(queue))).toEqual(["acme-app/#1007"]);
    expect(stateOf(panel(queue), "acme-app/#1007")).toBe("acme/plugins#6389 の完了を待っています");
  });

  it("人へ回した失敗と中断は状態のカードに並べ、行に「承認待ち・問い合わせ」の同じ行を開く「対処する」を添える（#1432・#1656）", () => {
    const queue = queueOf({ runs: [run(5, "stopped", { step: "check" }), run(6, "lost")] });
    const marks = [5, 6].map((issue) => ({ repo: "acme-app", name: `#${issue}`, reason: null, why: "権限が無い", todo: "権限を付ける", at: new Date(NOW).toISOString() }));
    const host = render(<QueuePanelBody queue={queue} triage={{ escalated: marks }} receivedAt={null} halted={false} search="" now={NOW} place={{ machine_id: "mch_1", session_id: "ses_1" }} />).host;
    expect(keysIn(host, "later")).toEqual(["acme-app/#5", "acme-app/#6"]);
    expect(handled(host)).toEqual(["acme-app/#5", "acme-app/#6"]);
    const handle = (key: string) => host.querySelector(`[data-entry="${key}"] [data-part="handle"]`);
    expect(handle("acme-app/#5")?.textContent).toBe("対処する");
    expect(handle("acme-app/#5")?.getAttribute("href")).toBe(`/approvals?item=${encodeURIComponent("failure:mch_1/ses_1/acme-app#5")}`);
    expect(handle("acme-app/#6")).not.toBeNull();
    // 会話のコンテナが分からなければ、一覧を開く
    const bare = render(<QueuePanelBody queue={queue} triage={{ escalated: marks }} receivedAt={null} halted={false} search="" now={NOW} />).host;
    expect(bare.querySelector('[data-entry="acme-app/#5"] [data-part="handle"]')?.getAttribute("href")).toBe("/approvals");
  });

  it("開発・着手前に行が無ければ、無いことを出す", () => {
    const host = panel(queueOf({ items: [item("#1", "done")] }));
    expect([...host.querySelectorAll('[data-part="card-empty"]')].map((p) => [p.closest("section")?.getAttribute("data-card"), p.textContent])).toEqual([
      ["develop", "開発している実行はありません"],
      ["before", "順番を待つ Issue はありません"],
    ]);
  });

  it("会話へ頼んだ失敗は、頼んだ会話の期限（バトラー 10 分・オーガナイザー 20 分）まで受け持つ者を出し、期限を過ぎても、コンテナが止まっていても、捌く会話が無くても「対処する」を添えない。人へ回した印があれば添える（#1165・#1507・#1656）", () => {
    const reason = "検査が落ちた";
    const queue = queueOf({ runs: [5, 6, 7].map((issue) => run(issue, "stopped", { step: "check", reason, since: new Date(NOW - 60 * 60_000).toISOString() })) });
    const at = new Date(NOW - 15 * 60_000).toISOString();
    const triage = { triager: "butler" as const, asked: [{ repo: "acme-app", name: "#5", reason, asks: [{ at, by: "organizer" as const }] }, { repo: "acme-app", name: "#6", reason, asks: [{ at, by: "butler" as const }] }] };
    const view = (halted: boolean, over: object = {}) => render(<QueuePanelBody queue={queue} triage={{ ...triage, ...over }} receivedAt={null} halted={halted} search="" now={NOW} place={{ machine_id: "mch_1", session_id: "ses_1" }} />).host;
    expect(handled(view(false))).toEqual([]);
    expect(textOf(view(false), "acme-app/#5")).toContain("オーガナイザーが対応中");
    expect(textOf(view(false), "acme-app/#6")).not.toContain("バトラーが対応中");
    for (const host of [view(true), view(false, { triager: null })]) expect(handled(host)).toEqual([]);
    const escalated = [{ repo: "acme-app", name: "#7", reason, why: "権限が無い", todo: "権限を付ける", at: new Date(NOW).toISOString() }];
    expect(handled(view(false, { escalated }))).toEqual(["acme-app/#7"]);
  });
});

describe("段を尽くして捌けなかった失敗（#1656）", () => {
  it("実行の詳細に、捌けなかったことと経過（いつ、だれへ頼んだか）を、人がすることと理由より先に出す", () => {
    const queue = queueOf({ runs: [run(5, "stopped", { step: "check", reason: "検査が落ちた" })] });
    const asks = [
      { at: "2026-01-02T23:00:00.000Z", by: "butler" as const },
      { at: "2026-01-02T23:10:00.000Z", by: "butler" as const },
      { at: "2026-01-02T23:20:00.000Z", by: "organizer" as const },
    ];
    const escalated = [{ repo: "acme-app", name: "#5", reason: "検査が落ちた", why: "検査が落ちた", todo: "続きから実行する", at: new Date(NOW).toISOString(), kind: "unhandled" as const, asks }];
    const host = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#5" search="" now={NOW} triage={{ escalated }} />).host;
    const names = [...host.querySelectorAll(".nd-detail dt")].map((dt) => dt.textContent);
    expect(names.slice(0, 4)).toEqual(["捌けなかった", "経過", "あなたがすること", "人に回した理由"]);
    expect(host.querySelector('[data-part="escalated-unhandled"]')?.textContent).toBe("バトラーとオーガナイザーへ頼みましたが、捌かれませんでした");
    expect([...host.querySelectorAll('[data-part="escalated-history"] li')].map((li) => li.textContent?.replace(/^.*? (?=\S+へ頼んだ$)/, ""))).toEqual(["バトラーへ頼んだ", "バトラーへ頼んだ", "オーガナイザーへ頼んだ"]);
  });
});

describe("1 件 1 行の一覧と、詳細の理由（#950・#1103）", () => {
  const GUIDE = "済んだら、その行の先頭を `- [x]` にするか、本文の `## 進行` に結果を書く";
  const body = (queue: SessionQueue, waiting?: Parameters<typeof QueuePanelBody>[0]["waiting"]) => <QueuePanelBody queue={queue} waiting={waiting ?? []} receivedAt={null} halted={false} search="" now={NOW} />;
  const detail = (queue: SessionQueue, name: string) => render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name={name} search="" />).host;
  const conditions = (host: HTMLElement) => [...host.querySelectorAll('[data-part="run-conditions"] li')].map((li) => li.textContent);
  const approval = (over: object) =>
    ({ approval_id: "apr_1", gate: "merge", project_id: "prj_1", organizer_id: null, organizer_title: null, issues: ["acme/acme-app#6"], title: "本番へのマージ", state: "waiting", waiting_since: null, version: 1, place: { machine_id: "mch_1", container_id: "ses_1", repository: "acme/acme-app" }, ...over }) as NonNullable<Parameters<typeof QueuePanelBody>[0]["waiting"]>[number];

  it("どの行も番号・題・今の状態の 1 行で、理由の全文を出さない", () => {
    const results = ["running", "queued", "blocked", "locked", "stuck", "asking", "verifying", "waiting_on", "repeated", "brand_new_state"];
    const queue = queueOf({ items: results.map((result, i) => item(`#${i + 1}`, result, { title: `題 ${i + 1}`, reason: `human: 長い理由 ${i + 1} / human: 続き。${GUIDE}` })) });
    const { host } = render(body(queue));
    const rows = [...host.querySelectorAll("[data-entry]")];
    expect(rows).toHaveLength(results.length);
    // 番号・題・今の状態を 1 行に収める（#1103）
    for (const row of rows) expect(row.querySelectorAll(".nd-run-line")).toHaveLength(1);
    expect(host.textContent).not.toContain("長い理由");
  });

  it("リリースの行は何の行か分かる名前で出す（#992）", () => {
    const release = "リリース（patch）";
    const queue = queueOf({ items: [{ ...item("patch", "asking"), kind: "release" }] });
    const i18n = createI18n("ja", "UTC", () => NOW);
    const { host } = render(body(queue), i18n);
    expect(host.querySelector('[data-entry="acme-app/patch"] [data-line="title"]')?.textContent?.trim()).toBe(release);
    const opened = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="patch" search="" />, i18n).host;
    expect(opened.querySelector("h3")?.textContent?.trim()).toBe(release);
  });

  it.each([
    ["条件が複数", "human_work", `human: 360 px / 1280 px で見る / human: {{null}} / human: 実機で押す（理由: {{null}}）。${GUIDE}`, ["360 px / 1280 px で見る", "実機で押す（理由: ）"]],
    ["印の無い条件", "human_work", `実機で見る / 写しを貼る。${GUIDE}`, ["実機で見る", "写しを貼る"]],
    ["箇条書き", "verifying", "満たせなかった条件:\n- [ ] human: 実機で見る\n- human: 写しを貼る", ["実機で見る", "写しを貼る"]],
  ])("実行の詳細は、条件を 1 件ずつの箇条書きにし、NDF のための語と中身の無い値を出さない（%s）", (_name, result, reason, expected) => {
    const host = detail(queueOf({ items: [item("#1", result, { reason })] }), "#1");
    expect(conditions(host)).toEqual(expected);
    for (const noise of ["human:", "{{", "行の先頭を"]) expect(host.textContent).not.toContain(noise);
  });

  it("条件でない理由は、全文をそのまま出す", () => {
    const reason = "検査が 3 回落ちた。\n  expected 1 / received 2";
    const host = detail(queueOf({ items: [item("#1", "stuck", { reason })] }), "#1");
    expect(host.querySelector(".nd-run-reason")?.textContent).toBe(`理由: ${reason}`);
    expect(conditions(host)).toEqual([]);
  });

  it("どのカードも見出しを押して開閉でき、値の更新で開閉が変わらない。状態のカードは閉じて始まる（#1103・#1433）", () => {
    const items = ["running", "queued", "blocked", "done", "escalated"].map((result, i) => item(`#${i + 1}`, result, result === "escalated" ? { reason: GAVE_UP } : {}));
    const runs = [run(9, "lost")];
    const { host, rerender } = render(body(queueOf({ items, runs })));
    expect(folds(host)).toEqual([["develop", true], ["before", true], ["failed", false], ["paused", false], ["done", false]]);
    expect(kindsOf(host)).toBe("失敗 1 ・ 中断 1 ・ 完了 1");
    for (const card of ["develop", "done"]) click(host.querySelector(`section[data-card="${card}"] summary`));
    rerender(body(queueOf({ items: [...items, item("#7", "done")], runs })));
    expect(folds(host)).toEqual([["develop", false], ["before", true], ["failed", false], ["paused", false], ["done", true]]);
    expect(kindsOf(host)).toBe("失敗 1 ・ 中断 1 ・ 完了 2");
  });

  it("リポジトリの名前は行に出さず、1 つだけならパネルの頭に 1 回だけ、2 つ以上なら組ごとのリポジトリの枝の見出しに出す（#1674）", () => {
    const one = [item("#1", "running"), item("#2", "stuck")];
    const single = render(body(queueOf({ items: one }))).host;
    expect(single.querySelector('[data-part="queue-repo"]')?.textContent).toBe("acme-app");
    expect(single.querySelectorAll('[data-part="repo-branch"]')).toHaveLength(0);
    for (const key of ["acme-app/#1", "acme-app/#2"]) expect(textOf(single, key)).not.toContain("acme-app");
    const mixed = render(body(queueOf({ items: [...one, item("#3", "running", { repo: "acme-api" })] }))).host;
    expect(mixed.querySelector('[data-part="queue-repo"]')).toBeNull();
    // 枝はリポジトリの名前の順で、組ごとに分ける
    const branches = (card: string) => [...mixed.querySelectorAll(`section[data-card="${card}"] [data-part="repo-branch"]`)].map((b) => [b.querySelector('[data-part="repo-name"]')?.textContent, [...b.querySelectorAll("[data-entry]")].map((e) => e.getAttribute("data-entry"))]);
    expect(branches("develop")).toEqual([["acme-api", ["acme-api/#3"]], ["acme-app", ["acme-app/#1"]]]);
    expect(branches("failed")).toEqual([["acme-app", ["acme-app/#2"]]]);
    for (const key of ["acme-api/#3", "acme-app/#1", "acme-app/#2"]) expect(textOf(mixed, key)).not.toMatch(/acme-ap[ip]/);
  });

  it("どの組の行も id・名前・ラベルの 3 つだけを持つ（#1674）", () => {
    const results = ["running", "queued", "blocked", "locked", "stuck", "asking", "verifying", "human_work", "waiting_on", "brand_new_state"];
    const items = results.map((result, i) => item(`#${i + 1}`, result, { title: `題 ${i + 1}`, ...(result === "queued" ? { position: 1 } : {}), ...(result === "human_work" ? { verifies: [1] } : {}), ...(i % 2 === 0 ? { repo: "acme-api" } : {}) }));
    const { host } = render(body(queueOf({ items: [...items, { ...item("minor", "asking"), kind: "release" }] })));
    const rows = [...host.querySelectorAll("[data-entry]")];
    expect(rows).toHaveLength(results.length + 1);
    for (const row of rows) {
      const fields = [...row.querySelectorAll("[data-line]")].map((e) => e.getAttribute("data-line"));
      // Issue でない行（リリース）は id を持たない
      expect(fields).toEqual(row.getAttribute("data-entry")!.endsWith("/minor") ? ["title", "state"] : ["id", "title", "state"]);
      expect(row.textContent).not.toMatch(/acme-ap[ip]/);
    }
  });

  it("同じリポジトリの前工程は番号だけで出す", () => {
    const { host } = render(body(queueOf({ items: [item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/acme-app", number: 87 }] }] })] })));
    expect(stateOf(host, "acme-app/#3")).toBe("#87 の完了を待っています");
  });

  it("この会話で待っている承認の依頼は、進捗のパネルに行として重ねず、Issue とリリースの行の「回答する」だけにする（#1432・#2095）", () => {
    const queue = queueOf({ items: [item("#6", "asking", { title: "請求を直す" }), { ...item("minor", "asking"), kind: "release" }] });
    const waiting = [approval({}), approval({ approval_id: "apr_2", gate: "release", issues: [], title: "0.0.2 のリリース" }), approval({ approval_id: "apr_3", gate: "ask", issues: [], title: "環境を足すか" })];
    const { host } = render(body(queue, waiting));
    expect(host.querySelector('section[data-card="yours"]')).toBeNull();
    expect([keysIn(host, "release"), heldIn(host)]).toEqual([["acme-app/minor"], ["acme-app/#6"]]);
    for (const title of ["本番へのマージ", "0.0.2 のリリース", "環境を足すか"]) expect(host.textContent).not.toContain(title);
    // キューの無いセッションでも、依頼の行は出さず、始め方だけを案内する
    const empty = render(body(queueOf({ state: null }), waiting)).host;
    expect([empty.querySelectorAll("[data-entry]").length, empty.querySelector('[data-part="queue-empty"]') !== null]).toEqual([0, true]);
  });
});

describe("確認の Issue と、人の確認だけが残る元の Issue（#1659）", () => {
  const GUIDE = "済んだら、その行の先頭を `- [x]` にするか、本文の `## 進行` に結果を書く";
  // #20 は人の確認を待つ版の確認の Issue、#21 は版上げのマージを待つ版の確認の Issue、#14 はスロットの空きを待つ確かめの Issue、#8・#9 は元の Issue
  const release = item("#20", "human_work", { title: "v1.4.0 の確認", verifies: [8, 9], reason: `human: 実機で押す / human: 360 px で見る。${GUIDE}`, github: "acme/acme-app" });
  const queue = queueOf({
    command: "supervisor",
    items: [
      release,
      item("#21", "waiting_on", { title: "v1.5.0 の確認", verifies: [9] }),
      item("#9", "human_work", { title: "画面を直す", reason: "human: 実機で押す" }),
      item("#8", "human_work", { title: "一覧を直す", reason: "human: 360 px で見る" }),
      item("#14", "queued", { title: "マージ後の確かめ", verifies: [9], position: 2, waits: [{ kind: "slot", issues: [] }] }),
      item("#11", "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }),
    ],
  });
  const panel = (over: Partial<Parameters<typeof QueuePanelBody>[0]> = {}) =>
    render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} {...over} />).host;
  const detail = (name: string) => render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name={name} search="" />).host;
  const verify = (issue: number) => ({ approval_id: "apr_v", gate: "verify", issues: [`acme/acme-app#${issue}`], title: "実機で押せること", state: "waiting", waiting_since: null, place: null }) as never;

  it("確認の Issue と、人の確認だけが残る元の Issue は、待つものによらず「マージ後の確認」に並び、閉じて始まる。順番を待つ Issue だけが着手前に残る（#2035）", () => {
    const host = panel();
    expect(keysIn(host, "verify")).toEqual(["acme-app/#14", "acme-app/#21", "acme-app/#20", "acme-app/#9", "acme-app/#8"]);
    expect(folds(host)).toContainEqual(["verify", false]);
    expect(keysIn(host, "before")).toEqual(["acme-app/#11"]);
    expect(keysIn(host, "later")).toEqual([]);
  });

  it("行に、確認の語と残る元の Issue の件数を添える", () => {
    const [two, one] = ["確認 · 2 件", "確認 · 1 件"] as const;
    const host = panel();
    expect(["#20", "#21", "#14"].map((name) => stateOf(host, `acme-app/${name}`))).toEqual([two, one, one]);
  });

  it("行の名前の題の前に確かめる元の Issue の番号を出し、実行の詳細から GitHub へのリンクでたどれる", () => {
    const links = (host: Element | null) => [...(host?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));
    const expected = ["https://github.com/acme/acme-app/issues/8", "https://github.com/acme/acme-app/issues/9"];
    const tag = panel().querySelector('[data-entry="acme-app/#20"] [data-line="title"] [data-part="row-tag"]');
    expect(tag?.textContent).toBe("#8・#9 の確認");
    // 名前の欄は実行の詳細を開くリンクなので、その中にリンクを置かない
    expect(links(tag)).toEqual([]);
    expect(links(detail("#20").querySelector('[data-part="run-verifies"]'))).toEqual(expected);
  });

  it("実行の詳細に、確認することを 1 件ずつと、済みにする方法を出し、状態を急ぎでない待ちの調子にする。人の確認を待たない行には方法を出さない", () => {
    const host = detail("#20");
    expect([...host.querySelectorAll('[data-part="run-conditions"] li')].map((li) => li.textContent)).toEqual(["実機で押す", "360 px で見る"]);
    expect(host.querySelector('[data-part="run-conditions-done"]')?.textContent).toBe("確認したら、Issue の本文でその条件の行を「- [x]」にするか、本文の「進行」に結果を書くと、済みになります");
    expect(host.querySelector(".nd-badge")?.getAttribute("data-tone")).toBe("pending");
    expect(detail("#14").querySelector('[data-part="run-conditions-done"]')).toBeNull();
  });

  it("帯の順番待ちには、スロットの空きを待つ行だけを数える。人の確認だけが残るキューは、動いているとも中断したとも見なさない", () => {
    expect(queueCounts(queue)).toEqual({ failed: 0, running: 0, limit: 2, ciMerge: 0, resuming: 0, paused: 0, blocked: 0, waiting: 2 });
    const only = queueOf({ command: "supervisor", items: [release, item("#9", "human_work")] });
    expect(queueCounts(only)).toEqual({ failed: 0, running: 0, limit: 2, ciMerge: 0, resuming: 0, paused: 0, blocked: 0, waiting: 0 });
    expect([isQueueActive(only), isInterrupted(only)]).toEqual([false, false]);
    // コンテナが止まっても、人の確認は中断にならない
    expect(queueCounts(only, true)).toMatchObject({ paused: 0, waiting: 0 });
  });

  it("先の Issue を待つ確認の Issue もマージ後の確認に並べ、件数は前工程待ちに数える", () => {
    const blocked = queueOf({ command: "supervisor", items: [item("#14", "blocked", { verifies: [9] })] });
    expect(keysIn(panel({ queue: blocked }), "verify")).toEqual(["acme-app/#14"]);
    expect(queueCounts(blocked)).toMatchObject({ blocked: 1, waiting: 0 });
    expect(isQueueActive(blocked)).toBe(true);
  });

  it.each([
    ["running", "running"],
    ["locked", "elsewhere"],
    ["stuck", "failed"],
    ["done", "done"],
  ])("動いているもの・止まったもの・済んだもの（%s）は、ほかの Issue と同じ組（%s）に置く", (result, group) => {
    expect(groupOf(panel({ queue: queueOf({ items: [item("#14", result, { verifies: [9] })] }) }), "acme-app/#14")).toBe(group);
  });

  it("元の Issue が行に無ければ、その検証依頼は、それを確かめる確認の Issue の行から開ける。依頼の行は進捗に重ねない（#1007・#1432）", () => {
    const host = panel({ queue: queueOf({ items: [release] }), waiting: [verify(8)] });
    expect(host.querySelector('[data-entry="acme-app/#20"] [data-part="answer"]')?.getAttribute("href")).toBe("/approvals?item=approval%3Aapr_v");
    expect(host.querySelectorAll('[data-part="answer"]')).toHaveLength(1);
    expect(host.querySelector('[data-entry="apr_v"]')).toBeNull();
  });

  it("元の Issue が行に出ていれば、検証依頼はその行だけから開く", () => {
    const host = panel({ queue: queueOf({ items: [item("#8", "verifying", { github: "acme/acme-app" }), item("#14", "queued", { verifies: [8] })] }), waiting: [verify(8)] });
    expect([...host.querySelectorAll('[data-part="answer"]')].map((a) => a.closest("[data-entry]")?.getAttribute("data-entry"))).toEqual(["acme-app/#8"]);
  });

  it("人の確認を待つ Issue は、作りの実行の記録か、それを確かめる確認の Issue があれば「マージ後の確認」、どちらも無ければ着手前の条件を待つ行に置く（#2035）", () => {
    const two = queueOf({ items: [item("#30", "human_work"), item("#31", "human_work"), item("#32", "human_work"), item("#33", "waiting_on", { verifies: [32] })], runs: [run(30, "partial")] });
    const host = panel({ queue: two });
    expect(keysIn(host, "verify")).toEqual(["acme-app/#33", "acme-app/#30", "acme-app/#32"]);
    expect(heldIn(host)).toEqual(["acme-app/#31"]);
  });
});

describe("計画が問うている行と承認を待つ実行を、人への承認待ちとして出さない（#1182・#1432）", () => {
  const body = (queue: SessionQueue, waiting: Parameters<typeof QueuePanelBody>[0]["waiting"] = []) =>
    render(<QueuePanelBody queue={queue} waiting={waiting} receivedAt={null} halted={false} search="" now={NOW} />).host;

  it("計画の行が approval_held の Issue は、実行が waiting でも「承認の前」の文言で CI・マージに出る", () => {
    const label = "承認の前（衝突などが直るのを待つ）";
    const host = body(queueOf({ items: [item("#6", "approval_held", { reason: "承認はまだ問わない（PR がマージ先と衝突している）。揃えば問う" })], runs: [run(6, "waiting", { step: "approve_merge" })] }));
    expect(keysIn(host, "ci_merge")).toEqual(["acme-app/#6"]);
    expect(stateOf(host, "acme-app/#6")).toBe(label);
  });

  it("計画の行の asking と実行の waiting は、どちらも判断待ちの組に置く", () => {
    const view = queueView(queueOf({ items: [item("#6", "asking")], runs: [run(6, "waiting"), run(7, "waiting")] }));
    expect(view.groups.asking.map((e) => e.key)).toEqual(["acme-app/#6", "acme-app/#7"]);
    expect(Object.keys(view.groups)).not.toContain("approval");
  });
});

describe("判断待ちを、承認の行と照らして分ける（#2095）", () => {
  type Ask = NonNullable<Parameters<typeof QueuePanelBody>[0]["waiting"]>[number];
  const REASON = "本番へのマージの承認を待っている";
  const ask = (over: Partial<Ask> = {}): Ask => ({
    approval_id: "apr_1", gate: "merge", project_id: "prj_1", organizer_id: null, organizer_title: null, issues: ["acme/acme-app#6"], title: "依頼の題", estimate: null, state: "waiting", waiting_since: null, version: 1,
    place: { machine_id: "mch_1", container_id: "ses_1", repository: "acme/acme-app" }, answerable: true, triaged_by: null, ...over,
  });
  const HELD = ask({ answerable: false, triaged_by: "organizer" });
  const github = "acme/acme-app";
  // キューに無い実行・計画の行のどちらも、承認の工程で待っている
  const waitingRun = run(6, "waiting", { github, step: "approve_merge", reason: REASON, steps: [{ id: "approve_merge", label: "マージの承認", state: "waiting", seconds: null, retries: 0, output: null }] });
  const byRun = queueOf({ runs: [waitingRun] });
  const byItem = (result: string, reason: string | null) => queueOf({ items: [item("#6", result, { github, reason })], runs: [waitingRun] });
  const QUESTION = "本番へのマージを承認するか（何を承認するかと材料は approval）";
  const shown = (queue: SessionQueue, waiting: readonly Ask[], locale: "ja" | "en" = "ja", name = "#6") => {
    const i18n = createI18n(locale, "UTC", () => NOW);
    const list = render(<QueuePanelBody queue={queue} waiting={waiting} receivedAt={null} halted={false} search="" now={NOW} />, i18n).host;
    const detail = render(<RunDetailBody queue={queue} waiting={waiting} halted={false} repo="acme-app" name={name} search="" now={NOW} />, i18n).host;
    const key = `acme-app/${name}`;
    return {
      row: stateOf(list, key),
      full: fullOf(list, key),
      answer: list.querySelector(`[data-entry="${key}"] [data-part="answer"]`)?.getAttribute("href") ?? null,
      detail: detail.textContent ?? "",
      line: detail.querySelector('[data-part="run-ask"]')?.textContent?.trim() ?? null,
      link: detail.querySelector('[data-part="run-ask"] a')?.getAttribute("href") ?? null,
    };
  };
  const HREF = "/approvals?item=approval%3Aapr_1";

  it.each([
    ["merge", "承認を待っています 承認待ちの詳細を開く"],
    ["design", "承認を待っています 承認待ちの詳細を開く"],
    ["ask", "質問への回答を待っています 質問を開く"],
    ["verify", "検証依頼への回答を待っています 検証依頼を開く"],
  ] as const)("答えられる %s の行があれば、進捗の行に「回答する」を、実行の詳細にその行を開くリンクを出す", (gate, line) => {
    for (const queue of [byRun, byItem("asking", QUESTION)]) {
      const got = shown(queue, [ask({ gate })]);
      expect([got.row, got.answer, got.line, got.link]).toEqual(["回答する", HREF, line, HREF]);
      expect(got.detail).not.toContain(REASON);
    }
  });

  it.each([
    ["ja", "設計承認待ち", "回答する", "設計の承認"],
    ["en", "Awaiting design approval", "Answer", "design"],
  ] as const)("設計の承認を待つ実行は「CI・マージ」に「設計承認待ち」と出し、実行中の数に入れず、カードの説明にも書く（%s。#3097）", (locale, tag, answer, note) => {
    const designRun = { ...waitingRun, step: "approve_design", steps: null };
    for (const items of [[], [item("#6", "asking", { github, reason: QUESTION })]]) {
      const queue = queueOf({ items, runs: [designRun, run(7, "running")] });
      const tagsWith = (waiting: readonly Ask[]) => {
        const { host } = render(<QueuePanelBody queue={queue} waiting={waiting} receivedAt={null} halted={false} search="" now={NOW} />, createI18n(locale, "UTC", () => NOW));
        return { host, tags: [...host.querySelectorAll('section[data-card="ci_merge"] [data-entry="acme-app/#6"] [data-part="row-tag"]')].map((e) => e.textContent) };
      };
      const { host, tags } = tagsWith([ask({ gate: "design" })]);
      expect([tags, stateOf(host, "acme-app/#6")]).toEqual([[tag], answer]);
      expect(host.querySelector('section[data-card="ci_merge"] [data-part="group-note"]')?.textContent).toContain(note);
      expect(queueView(queue).slots).toEqual({ running: 1, limit: 2, over: false });
      expect(host.querySelector('[data-part="queue-count"]')?.textContent).toMatch(/1 \/ (上限|limit) 2$/);
      // 答えた後など、今答えられる設計の承認が無ければ出さない。ほかの承認にも出さない
      expect(tagsWith([]).tags).toEqual([]);
      expect(tagsWith([ask()]).tags).toEqual([]);
    }
  });

  it.each(["release", "release_pull"] as const)("リリースの行（%s）は、同じリポジトリの承認だけを開く", (gate) => {
    const queue = queueOf({ items: [{ ...item("minor", "asking", { github, reason: "minor で出すか" }), kind: "release" }] });
    const got = shown(queue, [ask({ gate, issues: [] })], "ja", "minor");
    expect([got.row, got.answer, got.link]).toEqual(["回答する", HREF, HREF]);
    const other = shown(queue, [ask({ gate, issues: [], place: { machine_id: "mch_1", container_id: "ses_1", repository: "acme/other" } })], "ja", "minor");
    expect([other.row, other.answer, other.link]).toEqual(["続き待ち", null, null]);
  });

  it("承認の行が無ければ、実行の記録が前のままでも、承認を待っているとは出さず、リンクも出さない", () => {
    const [row, line, asking] = ["続き待ち", "実行の続きが始まるのを待っています", /承認を待っている|承認待ち|判断待ち|承認するか/] as const;
    // CI が通っていないなど、わけの分からない答えられない行だけがあるときも同じ
    for (const queue of [byRun, byItem("asking", QUESTION)]) {
      for (const waiting of [[], [ask({ answerable: false })]]) {
        const got = shown(queue, waiting);
        expect([got.row, got.answer, got.line, got.link]).toEqual([row, null, line, null]);
        expect(got.full).not.toMatch(asking);
        expect(got.detail.replace("マージの承認", "")).not.toMatch(asking);
      }
    }
  });

  it("計画が回答を受けた後は、続きを待っていると出す。却下の理由は残す", () => {
    const got = shown(byItem("answered", "却下した: 文言を直す"), []);
    expect([got.row, got.answer, got.line, got.link]).toEqual(["回答の送信待ち", null, "回答を受けました。続きを始めるのを待っています", null]);
    expect(got.detail).toContain("却下した: 文言を直す");
    expect(got.detail).not.toMatch(/承認を待っている|承認待ち|判断待ち/);
  });

  it.each([
    ["ja", "organizer", "オーガナイザーが対応中", "オーガナイザーが確認しています"],
    ["ja", "butler", "バトラーが対応中", "バトラーが確認しています"],
    ["en", "organizer", "The organizer is handling it", "Being checked by the organizer"],
  ] as const)("人へ出る前に先に捌いている間は、捌く者が確かめていると出し、人へ問う文を出さない（%s・%s）", (locale, by, row, line) => {
    for (const queue of [byRun, byItem("asking", QUESTION)]) {
      const got = shown(queue, [{ ...HELD, triaged_by: by }], locale);
      expect([got.row, got.answer, got.line, got.link]).toEqual([row, null, line, null]);
      expect(`${got.full}${got.detail}`).not.toMatch(/承認を待っている|承認するか|判断待ち|承認待ち|Awaiting/);
    }
  });

  it("GitHub の上で人が承認かマージをするのを待つ理由は、承認の行に出ないので残す", () => {
    const how = "GitHub で人が https://github.com/acme/acme-app/pull/9 をマージするのを待っている（NDF はマージしない）";
    for (const queue of [byItem("asking", how), queueOf({ runs: [{ ...waitingRun, reason: how }] })]) expect(shown(queue, []).detail).toContain("をマージするのを待っている");
  });

  it("別のリポジトリの同じ番号の Issue の承認へ結ばない。リポジトリが分からない実行も結ばない", () => {
    for (const issues of [["acme/other#6"], ["other/acme-app#6"], ["acme/acme-app#16"]]) {
      const got = shown(byRun, [ask({ issues })]);
      expect([got.row, got.answer, got.link]).toEqual(["続き待ち", null, null]);
    }
    const unknown = queueOf({ runs: [run(6, "waiting", { repo: "-" })] });
    const panel = (session: string | null) =>
      render(<KnownReposContext value={{ session, repositories: [] }}><QueuePanelBody queue={unknown} waiting={[ask()]} receivedAt={null} halted={false} search="" now={NOW} /></KnownReposContext>).host.querySelectorAll('[data-part="answer"]').length;
    expect([panel(null), panel("acme/other"), panel("acme/acme-app")]).toEqual([0, 0, 1]);
    // 同じ名前で持ち主の違うリポジトリが 2 つあれば、どちらの承認か決まらない
    const short = queueOf({ items: [item("#6", "asking")] });
    const named = (repositories: string[]) =>
      render(<KnownReposContext value={{ session: null, repositories }}><QueuePanelBody queue={short} waiting={[ask()]} receivedAt={null} halted={false} search="" now={NOW} /></KnownReposContext>).host.querySelectorAll('[data-part="answer"]').length;
    expect([named(["acme/acme-app"]), named(["acme/acme-app", "other/acme-app"])]).toEqual([1, 0]);
  });

  it.each([
    ["失敗", queueOf({ items: [item("#6", "stuck", { github, reason: "検査が落ちた" })] }), "検査が落ちた"],
    ["中断", queueOf({ runs: [run(6, "lost", { github, reason: "プロセスが消えた" })] }), "プロセスが消えた"],
    ["着手の条件待ち", queueOf({ items: [item("#6", "waiting_on", { github, reason: "acme/app#3 が閉じる" })] }), "acme/app#3 が閉じる"],
  ])("%sの行と詳細は、先に捌いている承認の行があっても無くても、前と同じ状態の語と理由を出し、待ちの文を足さない", (_name, queue, reason) => {
    const got = shown(queue, [HELD]);
    expect(got).toEqual(shown(queue, []));
    expect(got.line).toBeNull();
    expect(got.detail).toContain(`理由: ${reason}`);
  });
});

describe("再開の順番待ち（#3842）", () => {
  const again = (n: number): QueueItem => item(`#${n}`, "running", { slot: "no_slot" });
  const stopped = (n: number): QueueRun => run(n, "stopped", { step: "claim" });
  // 2026-12-31 と同じ形: 計画の項目はどれも running で、動いているのは 7 件、残りの 12 件は流し直す順番を待つ（ndf run --status は stopped）
  const moving = Array.from({ length: 7 }, (_, i) => i + 1);
  const resting = Array.from({ length: 12 }, (_, i) => i + 101);
  const queue = queueOf({
    concurrency: 7,
    running: 7,
    items: [...moving.map((n) => item(`#${n}`, "running", { slot: "held" })), ...resting.map(again)],
    runs: [...moving.map((n) => run(n, "running", { slot: "held" })), ...resting.map(stopped)],
  });
  const panel = (value: SessionQueue) => render(<QueuePanelBody queue={value} receivedAt={null} halted={false} search="" now={NOW} />).host;
  const band = (value: SessionQueue) => render(<QueueBand answers={null} halted={false} queue={value} search="" session={true} onOpen={() => {}} />).host;
  const inBand = (host: HTMLElement, group: string) => host.querySelector(`[data-group="${group}"]`)?.textContent;

  it("流し直しを待つ Issue は、実行中と開発に数えず、「再開の順番待ち」に分けて数える", () => {
    const host = panel(queue);
    expect(keysIn(host, "develop")).toHaveLength(7);
    expect(keysIn(host, "resuming")).toHaveLength(12);
    expect(cardNames(host)).toContainEqual(["resuming", "再開の順番待ち"]);
    expect(stateOf(host, "acme-app/#101")).toBe("再開の順番待ち");
    expect(inBand(band(queue), "resuming")).toBe("再開の順番待ち 12");
  });

  it("帯とパネルの実行中と上限が同じ文で、会話の下の「裏で N 件」も同じ数になる", () => {
    expect(inBand(band(queue), "running")).toBe("実行中 7 / 上限 7");
    expect(panel(queue).querySelector('[data-part="queue-count"]')?.textContent).toBe("実行中 7 / 上限 7");
    const session = { last_chunk_at: null, state: { kind: "waiting", at: new Date(NOW).toISOString() } } as ActivitySource["session"];
    const machine = { state: "online", paused: false, last_heartbeat_at: new Date(NOW).toISOString() } as ActivitySource["machine"];
    const activity = (value: SessionQueue) => activityOf({ online: true, machine, session, stopped: false, queue: value, approvalsWaiting: false, units: [] }, NOW);
    expect(activity(queue)).toMatchObject({ kind: "background", count: 7 });
    // CI とマージを待つ実行があれば、帯の「実行中」と「ほかに」を足した数になる
    const merging = { ...queue, items: [...queue.items, item("#50", "running", { slot: "freed" })] };
    expect(queueCounts(merging)).toMatchObject({ running: 7, ciMerge: 1, resuming: 12 });
    expect(activity(merging)).toMatchObject({ kind: "background", count: 8 });
  });

  it("実行の行が届かなくても、計画の項目だけで待ちと分かる", () => {
    expect(queueCounts(queueOf({ items: [again(1)] }))).toMatchObject({ running: 0, resuming: 1 });
  });

  it("計画の外で起動して動いている実行は、同じ no_slot でも実行中に数える", () => {
    const outside = run(20, "running", { slot: "no_slot" });
    expect(queueCounts(queueOf({ runs: [outside] }))).toMatchObject({ running: 1, resuming: 0 });
    // 流し直しを待つ間に、人が手で起動した
    expect(queueCounts(queueOf({ items: [again(20)], runs: [outside] }))).toMatchObject({ running: 1, resuming: 0 });
  });

  it("スロットの状態を返さない前の NDF では、今までどおり実行中に数える", () => {
    expect(queueCounts(queueOf({ items: [item("#1", "running")], runs: [stopped(1)] }))).toMatchObject({ running: 1, resuming: 0 });
  });

  it("上限を返さない前の NDF では、帯に実行中の数だけを出す", () => {
    expect(inBand(band({ ...queue, concurrency: null }), "running")).toBe("実行中 7");
  });

  it("計画が中断しているか、コンテナが止まっていれば、中断に置く", () => {
    expect(queueCounts({ ...queue, state: "paused" })).toMatchObject({ resuming: 0, paused: 19 });
    expect(queueCounts(queue, true)).toMatchObject({ resuming: 0, paused: 19 });
  });

  it("待っている Issue だけでも、進捗を開いておき、止まれば中断が残っているとみなす", () => {
    const waiting = queueOf({ items: [again(1)] });
    expect([isQueueActive(waiting), isInterrupted(waiting)]).toEqual([true, true]);
  });

  it("英語の文言がある", () => {
    const { t } = createI18n("en", "UTC", () => NOW);
    expect([t("local.queue.band.resuming", { count: 2 }), t("local.queue.card.resuming"), t("local.queue.slots", { running: 7, limit: 7 })]).toEqual(["Waiting to resume 2", "Waiting to resume", "Running 7 / limit 7"]);
  });
});

describe("工程のカード（#2035）", () => {
  const panel = (queue: SessionQueue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host;
  const release = (result: string): QueueItem => ({ ...item("patch", result), kind: "release" });
  const at = (step: string | null, result = "waiting") => [run(1, result, { step })];
  // どのカードにも行がある形
  const full = queueOf({
    items: [release("running"), item("#2", "running", { verifies: [9] }), item("#3", "running", { slot: "freed" }), item("#4", "running", { slot: "held" }), item("#5", "waiting_on"), item("#6", "queued"), item("#7", "stuck"), item("#8", "locked"), item("#10", "brand_new_state"), item("#11", "done")],
    runs: [run(12, "stopped_by_user")],
  });

  it("見出しは決めた順の工程の言葉で、工程のカードに状態の言葉が無い", () => {
    const [names, states] = [["リリース", "マージ後の確認", "CI・マージ", "開発", "着手前", "失敗", "ほかの PC が実行中", "中断", "そのほかの状態", "完了"], /進行中|作業中|実行中|待ち|待つ/] as const;
    const shown = cardNames(panel(full)).map(([, name]) => name);
    expect(shown).toEqual(names);
    for (const name of shown.slice(0, 5)) expect(name).not.toMatch(states);
  });

  it("行の無いリリース・マージ後の確認・CI・マージは出さず、開発と着手前は出す", () => {
    expect(cardNames(panel(queueOf())).map(([card]) => card)).toEqual(["develop", "before"]);
  });

  it.each<[string, Partial<SessionQueue>, string]>([
    ["着手の条件待ち", { items: [item("#1", "waiting_on")] }, "before"],
    ["前工程待ち", { items: [item("#1", "blocked")] }, "before"],
    ["作りの記録のある、マージ後の確認待ち", { items: [item("#1", "human_work")], runs: at("close", "partial") }, "verify"],
    ["作りの記録の無い、マージ後の確認待ち", { items: [item("#1", "human_work")] }, "before"],
    ["確認待ち（計画の項目）", { items: [item("#1", "verifying")] }, "verify"],
    ["確認待ち（実行）", { runs: at("close", "partial") }, "verify"],
    ["承認の前", { items: [item("#1", "approval_held")] }, "ci_merge"],
    ["マージの承認の判断待ち", { items: [item("#1", "asking")], runs: at("approve_merge") }, "ci_merge"],
    ["設計の承認の判断待ち", { items: [item("#1", "asking")], runs: at("approve_design") }, "ci_merge"],
    ["キューに無い実行の、設計の承認の判断待ち", { runs: at("approve_design") }, "ci_merge"],
    ["作りの途中の判断待ち", { items: [item("#1", "asking")], runs: at("build") }, "develop"],
    ["まだ始めていないものの判断待ち", { items: [item("#1", "asking")] }, "before"],
    ["キューに無い実行の、作りの途中の判断待ち", { runs: at("review") }, "develop"],
    ["マージの承認への回答の送信待ち", { items: [item("#1", "answered")], runs: at("approve_merge") }, "ci_merge"],
    ["リリースの判断待ち", { items: [release("asking")] }, "release"],
    ["リリースの承認の前", { items: [release("approval_held")] }, "release"],
    ["ほかが進める版上げのロック待ち", { items: [release("locked")] }, "release"],
    ["リリースの失敗", { items: [release("stuck")] }, "failed"],
    ["確認の Issue の失敗", { items: [item("#1", "stuck", { verifies: [9] })] }, "failed"],
    ["NDF の知らない語", { items: [item("#1", "brand_new_state")] }, "other"],
  ])("%sを、決めたカードに置く", (_name, over, card) => {
    const shown = [...panel(queueOf(over)).querySelectorAll("[data-entry]")].map((e) => e.closest("section")?.getAttribute("data-card"));
    expect(shown).toEqual([card]);
  });

  it("「CI・マージ」と「開発」の行は、工程が先に進んだものから並び、同じ工程なら先に始めたものが上。工程の数の違う型と、経過の届かない実行が混ざっても同じ", () => {
    const steps = (...ids: string[]) => ids.map((id) => ({ id, label: id, state: "pending", seconds: null, retries: 0, output: null }));
    const started = (hour: number) => ({ started_at: `2026-01-02T0${hour}:00:00.000Z` });
    const queue = queueOf({
      runs: [
        run(1, "running", { step: "build", ...started(1) }),
        run(2, "running", { step: "review", ...started(5), steps: steps("build", "check", "review", "pr", "merge", "close") }),
        run(3, "running", { step: "review", ...started(2), steps: steps("split", "prepare", "write_tests", "build", "check", "review", "switch_deploy", "pr", "merge", "close") }),
        run(4, "running", { step: null, started_at: null }),
        // プロジェクトが足した工程は、手前の知っている工程（check）の後
        run(5, "running", { step: "acme-scan", ...started(3), steps: steps("build", "check", "acme-scan", "review") }),
        run(6, "waiting", { step: "check", ...started(4) }),
        run(7, "waiting", { step: "approve_merge", ...started(1) }),
        run(8, "running", { step: "merge", ...started(3) }),
        run(9, "running", { step: "merge", ...started(2) }),
        run(10, "running", { step: "close", ...started(4), steps: steps("merge", "close") }),
      ],
    });
    const host = panel(queue);
    expect(keysIn(host, "ci_merge")).toEqual([10, 9, 8, 7].map((n) => `acme-app/#${n}`));
    expect(keysIn(host, "develop")).toEqual([3, 2, 5, 6, 1, 4].map((n) => `acme-app/#${n}`));
  });

  it("「実行中 n / 上限」の n は、スロットを使っている行の数。動いている確認の Issue は「マージ後の確認」に並び、数に入る", () => {
    const host = panel(full);
    expect(keysIn(host, "verify")).toEqual(["acme-app/#2"]);
    const using = host.querySelectorAll('[data-entry][data-group="running"]');
    expect([...using].map((e) => e.getAttribute("data-entry"))).toEqual(["acme-app/#2", "acme-app/#4"]);
    expect(host.querySelector('[data-part="queue-count"]')?.textContent).toBe(`実行中 ${using.length} / 上限 2`);
  });

  it("着手前の条件を待つものは、件数つきの 1 行にたたんで順番を待つものの上に置き、押すと開く。順番を待つものが無くても出す", () => {
    const host = panel(full);
    const held = host.querySelector<HTMLDetailsElement>('section[data-card="before"] [data-part="before-held"]')!;
    expect([held.open, held.querySelector("summary")?.textContent]).toEqual([false, "条件を待つ Issue 1"]);
    expect(host.querySelector('section[data-card="before"] [data-part="card-name"]')?.textContent).toBe("着手前 2");
    expect(keysIn(host, "before")).toEqual(["acme-app/#5", "acme-app/#6"]);
    click(held.querySelector("summary"));
    expect(held.open).toBe(true);
    const only = panel(queueOf({ items: [item("#5", "waiting_on")] }));
    expect([heldIn(only), only.querySelector('section[data-card="before"] [data-part="card-empty"]')?.textContent]).toEqual([["acme-app/#5"], "順番を待つ Issue はありません"]);
  });

  it("並べ替えの持ち手は順番を待つものだけに出し、動かすと、マージ後の確認に出ている順番待ちの確認の Issue も今の場所に残して渡す", () => {
    const moves: [string, readonly string[]][] = [];
    const ordering = { orders: new Map(), problem: null, held: null, move: (repo: string, names: readonly string[]) => moves.push([repo, names]), action: { asked: null } as never };
    const queue = queueOf({ order: true, items: [item("#5", "waiting_on"), item("#1", "queued", { position: 1 }), item("#14", "queued", { position: 2, verifies: [9] }), item("#2", "queued", { position: 3 })] });
    const { host } = render(<QueuePanelBody queue={queue} ordering={ordering} receivedAt={null} halted={false} search="" now={NOW} />);
    expect([...host.querySelectorAll('[data-part="order-handle"]')].map((e) => e.closest("[data-entry]")?.getAttribute("data-entry"))).toEqual(["acme-app/#1", "acme-app/#2"]);
    click(host.querySelector('[data-entry="acme-app/#2"] .nd-menu-button'));
    click(host.querySelector('[data-entry="acme-app/#2"] [data-control="order-top"]'));
    expect(moves).toEqual([["acme-app", ["#2", "#14", "#1"]]]);
  });

  it("並び順を動かせるときだけ、順番待ちのリポジトリが 2 つ以上なら、並び順がリポジトリごとであることを出す", () => {
    const ordering = { orders: new Map(), problem: null, held: null, move: () => {}, action: { asked: null } as never };
    const scope = (repos: readonly string[], order: typeof ordering | null = ordering) => {
      const queue = queueOf({ order: true, items: repos.map((repo, i) => item(`#${i + 1}`, "queued", { repo, position: i + 1 })) });
      return render(<QueuePanelBody queue={queue} ordering={order} receivedAt={null} halted={false} search="" now={NOW} />).host.querySelector('[data-part="order-scope"]') !== null;
    };
    expect([scope(["acme-app", "acme-api"]), scope(["acme-app", "acme-app"]), scope(["acme-app", "acme-api"], null)]).toEqual([true, false, false]);
  });

  it.each(["ja", "en"] as const)("帯の件数の言葉は、パネルの行の状態か「実行中 n / 上限」と同じ語で、前の見出しの言葉を残さない（%s）", (locale) => {
    const i18n = createI18n(locale, "UTC", () => NOW);
    const band = render(<QueueBand answers={null} halted={false} queue={{ ...full, items: [...full.items, item("#13", "blocked")] }} search="" session={true} onOpen={() => {}} />, i18n).host;
    const words = ["running", "failed", "paused", "blocked", "waiting"].map((group) => band.querySelector(`[data-group="${group}"]`)?.textContent);
    const { t } = i18n;
    expect(words).toEqual([t("local.queue.slots", { running: 2, limit: 2 }), `${t("local.queue.card.failed")} 1`, `${t("local.queue.card.paused")} 1`, `${t("local.queue.result.blocked")} 1`, `${t("local.queue.result.queued")} 1`]);
    // 順番待ちを読めない版への案内は、今の見出しで場所を指す
    expect(t("local.queue.noWaiting")).toContain(t("local.queue.card.before"));
  });
});

describe("着手前の、始まる見込みの順と絞った件数（#2625）", () => {
  const slot = { waits: [{ kind: "slot", issues: [] }] };
  const queued = (repo: string, name: string, position: number, start?: number, over: Partial<QueueItem> = {}): QueueItem => item(name, "queued", { repo, position, ...slot, ...(start === undefined ? {} : { start_position: start }), ...over });
  const panel = (queue: SessionQueue, ordering: Parameters<typeof QueuePanelBody>[0]["ordering"] = null) => <QueuePanelBody queue={queue} ordering={ordering} receivedAt={null} halted={false} search="" now={NOW} />;
  const before = 'section[data-card="before"]';
  const branches = (host: HTMLElement) => [...host.querySelectorAll(`${before} [data-part="repo-branch"]`)].map((e) => e.getAttribute("data-repo"));
  const labels = (host: HTMLElement) => keysIn(host, "before").map((key) => [key, stateOf(host, key!)]);
  const more = (host: HTMLElement) => [...host.querySelectorAll('[data-part="queue-more"]')].map((e) => [e.closest("[data-repo]")?.getAttribute("data-repo") ?? null, e.closest('[data-part="before-held"]') !== null, e.textContent]);

  it("NDF が見込みの順を返せば、枝・枝の中・番号をその順にする。片方が PR の上限で待てば、もう片方が先に出る。始まらないものは番号を出さず後ろに理由を出す", () => {
    const queue = queueOf({
      items: [
        queued("acme-app", "#1", 1, 4, { waits: [{ kind: "open_pulls", issues: [] }] }),
        queued("acme-app", "#2", 2, 3, { waits: [{ kind: "open_pulls", issues: [] }] }),
        queued("acme-tools", "#7", 1, undefined, { waits: [{ kind: "outside_scope", issues: [] }] }),
        queued("acme-tools", "#8", 2, 1),
        queued("acme-tools", "#9", 3, 2),
      ],
    });
    const { host } = render(panel(queue));
    expect(branches(host)).toEqual(["acme-tools", "acme-app"]);
    expect(labels(host)).toEqual([
      ["acme-tools/#8", "1 番目"],
      ["acme-tools/#9", "2 番目"],
      ["acme-tools/#7", "実行してよい範囲の外"],
      ["acme-app/#2", "3 番目"],
      ["acme-app/#1", "4 番目"],
    ]);
  });

  it("見込みの順を返さない版（前の nd ランタイムも同じ）では、両方の枝を position の順に出し、番号を出さない。実行の詳細にも出さない", () => {
    const queue = queueOf({ items: [queued("acme-tools", "#8", 2), queued("acme-tools", "#7", 1), queued("acme-app", "#1", 1)] });
    const { host } = render(panel(queue));
    expect(branches(host)).toEqual(["acme-app", "acme-tools"]);
    expect(keysIn(host, "before")).toEqual(["acme-app/#1", "acme-tools/#7", "acme-tools/#8"]);
    expect(host.querySelector(before)?.textContent).not.toContain("番目");
    expect(more(host)).toEqual([]);
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-tools" name="#7" search="" />).host.textContent).not.toContain("番目");
  });

  it("1 件が始まった後と並べ替えた後の値で、番号を付け直す。並べ替えの結果が届く前も、見せている順に付け直す", () => {
    const first = [queued("acme-app", "#1", 1, 1), queued("acme-tools", "#7", 1, 2), queued("acme-app", "#2", 2, 3), queued("acme-app", "#3", 3, undefined, { waits: [{ kind: "outside_scope", issues: [] }] })];
    const { host, rerender } = render(panel(queueOf({ items: first })));
    expect(labels(host).map(([, label]) => label)).toEqual(["1 番目", "3 番目", "実行してよい範囲の外", "2 番目"]);
    rerender(panel(queueOf({ items: [item("#1", "running"), queued("acme-tools", "#7", 1, 1), queued("acme-app", "#2", 1, 2)] })));
    expect(labels(host)).toEqual([["acme-tools/#7", "1 番目"], ["acme-app/#2", "2 番目"]]);
    const ordering = { orders: new Map([["acme-app", ["#3", "#2", "#1"]]]), problem: null, held: null, move: () => {}, action: { asked: null } as never };
    rerender(panel(queueOf({ order: true, items: first }), ordering));
    expect(labels(host)).toEqual([["acme-app/#3", "実行してよい範囲の外"], ["acme-app/#2", "1 番目"], ["acme-app/#1", "3 番目"], ["acme-tools/#7", "2 番目"]]);
  });

  it("絞った件数を、順番を待つものと条件を待つものに分けて枝ごとに出す。行の届かない枝も出し、ほかのカードの分は混ぜない", () => {
    const omitted = [{ repo: "acme-app", result: "queued", count: 31 }, { repo: "acme-app", result: "waiting_on", count: 60 }, { repo: "acme-app", result: "blocked", count: 10 }, { repo: "acme-tools", result: "waiting_on", count: 5 }, { repo: "acme-app", result: "queued", verifies: true as const, count: 2 }];
    const { host } = render(panel(queueOf({ items: [queued("acme-app", "#1", 1), queued("acme-tools", "#7", 1)], omitted })));
    expect(more(host)).toEqual([["acme-app", false, "計画に入っている Issue がほか 2 件"], ["acme-app", true, "計画に入っている Issue がほか 70 件"], ["acme-tools", true, "計画に入っている Issue がほか 5 件"], ["acme-app", false, "計画に入っている Issue がほか 31 件"]]);
    expect(host.querySelector('section[data-card="verify"] [data-part="queue-more"]')?.textContent).toBe("計画に入っている Issue がほか 2 件");
  });

  it("範囲の外の Issue と知らせの数は、計画に入っている Issue の数と混ぜず、別のカードに別の文で出す（#3881）", () => {
    const omitted = [{ repo: "acme-app", result: "queued", count: 53 }, { repo: "acme-app", result: "out_of_scope", count: 80 }, { repo: "acme-app", result: "half_done", count: 24 }, { repo: "acme-app", result: "done", count: 1 }];
    const { host } = render(panel(queueOf({ items: [queued("acme-app", "#1", 1)], omitted })));
    const moreIn = (card: string) => [...host.querySelectorAll(`section[data-card="${card}"] [data-part="queue-more"]`)].map((e) => e.textContent);
    expect(moreIn("before")).toEqual(["計画に入っている Issue がほか 53 件"]);
    expect(moreIn("other")).toEqual(["計画に入っていないものも含めて、ほか 104 件"]);
    expect(moreIn("done")).toEqual(["計画に入っていないものも含めて、ほか 1 件"]);
  });

  it("リポジトリが 1 つだけなら、枝を出さず、見込みの順を返さない版でも今のとおり番号を出す", () => {
    const { host } = render(panel(queueOf({ items: [queued("acme-app", "#2", 2), queued("acme-app", "#1", 1)] })));
    expect(branches(host)).toEqual([]);
    expect(labels(host)).toEqual([["acme-app/#1", "1 番目"], ["acme-app/#2", "2 番目"]]);
    expect(more(host)).toEqual([]);
  });
});

describe("題を読めない行（#2277・#2440）", () => {
  const show = (queue: SessionQueue, name: string) => {
    const i18n = createI18n("ja", "UTC", () => NOW);
    return {
      t: i18n.t,
      panel: render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />, i18n).host,
      detail: render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name={name} search="" />, i18n).host,
    };
  };

  it("番号だけの行にせず、読めなかったことを行と実行の詳細に出す", () => {
    const unread = "タイトルを読めませんでした";
    const { panel, detail } = show(queueOf({ runs: [run(1, "stopped_by_user", { settled: false })] }), "#1");
    expect(panel.querySelector('[data-entry="acme-app/#1"] [data-line="title"]')?.textContent?.trim()).toBe(unread);
    expect(detail.querySelector("h3")?.textContent).toContain(unread);
    expect(detail.querySelector('[data-part="title-missing"]')).toBeNull();
  });

  const REASONS = ["no_cli", "auth", "forbidden", "connect", "not_found", "other"] as const;
  it.each(REASONS)("Redmine から読めなかった理由（%s）を、ラベルを開いた補足と実行の詳細に出す", (reason) => {
    const redmine = { title_missing: reason, tracker: { kind: "redmine" as const, url: "https://redmine.example.com" } };
    const { t, panel, detail } = show(queueOf({ runs: [run(1, "done", redmine)] }), "#1");
    const text = t(`local.queue.titleMissing.${reason}`);
    click(panel.querySelector('[data-entry="acme-app/#1"] .nd-run-label'));
    expect(panel.querySelector('[data-part="row-label-text"]')?.textContent).toContain(text);
    expect(detail.querySelector('[data-part="title-missing"]')?.textContent).toBe(text);
  });
});

describe("始めたリリースと、動いていない理由（#1968）", () => {
  const PROGRESS = { step: "wait_ci", version: "0.4.1", pr: 31, started_at: "2026-01-02T23:18:00.000Z" };
  const release = (result: string, over: Partial<NonNullable<QueueItem["release_progress"]>> = {}): QueueItem => ({ ...item("patch", result, { github: "acme/acme-app" }), kind: "release", release_progress: { ...PROGRESS, ...over } });
  const panel = (over: Partial<SessionQueue>, halted = false) => render(<QueuePanelBody queue={queueOf({ command: "supervisor", ...over })} receivedAt={null} halted={halted} search="" now={NOW} />).host;
  const band = (over: Partial<SessionQueue>) => render(<QueueBand answers={null} halted={false} queue={queueOf(over)} search="" session={true} onOpen={() => {}} />).host;
  const part = (host: HTMLElement, name: string): string | undefined => host.querySelector(`[data-part="${name}"]`)?.textContent?.trim();

  it("リリースの行に、リポジトリの名前・PR へのリンク・今のステップ・始めてからの時間を出す", () => {
    const host = panel({ items: [release("running")] });
    const row = host.querySelector('section[data-card="release"] [data-entry="acme-app/patch"]')!;
    expect(row.querySelector('[data-line="title"]')?.textContent?.trim()).toBe("acme-app のリリース（0.4.1）");
    expect([part(host, "release-step"), part(host, "release-elapsed")]).toEqual(["CI 待ち", "開始から 12 分"]);
    const link = row.querySelector('[data-part="release-progress"] a');
    expect([link?.textContent, link?.getAttribute("href")]).toEqual(["PR #31", "https://github.com/acme/acme-app/issues/31"]);
  });

  it.each([
    ["open_pr", "running", "PR の作成"],
    ["wait_ci", "running", "CI 待ち"],
    ["wait_approval", "asking", "承認待ち"],
    ["merge", "running", "マージ"],
    ["publish", "running", "公開"],
    ["brand_new_step", "running", "brand_new_step"],
  ])("ステップ %s（%s）を「%s」と出す", (step, result, text) => {
    expect(part(panel({ items: [release(result, { step })] }), "release-step")).toBe(text);
  });

  it("失敗したリリースは、止まったステップを出し、動いているように見える経過時間を出さない", () => {
    const host = panel({ items: [release("stuck")] });
    expect([part(host, "release-step"), part(host, "release-elapsed")]).toEqual(["CI 待ち で停止", undefined]);
  });

  it("計画の無いセッションで手で始めたリリース（リポジトリの名前が `-`）も、セッションのリポジトリの名前で 1 行出し、ステップが進めば表示を変える（#3446）", () => {
    const unplanned = (items: QueueItem[]): Partial<SessionQueue> => ({ command: "supervisor", state: null, concurrency: null, running: null, items });
    const show = (result: string, step: string) => {
      const queue = queueOf(unplanned([{ ...release(result, { step }), repo: "-" }]));
      return render(<KnownReposContext value={{ session: "acme/acme-app", repositories: [] }}><QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} /></KnownReposContext>).host;
    };
    const host = show("running", "open_pr");
    const rows = host.querySelectorAll('section[data-card="release"] [data-entry]');
    expect([...rows].map((row) => row.querySelector('[data-line="title"]')?.textContent?.trim())).toEqual(["acme-app のリリース（0.4.1）"]);
    expect(rows[0]?.querySelector('[data-part="release-progress"] a')?.getAttribute("href")).toBe("https://github.com/acme/acme-app/issues/31");
    expect([part(host, "release-step"), part(host, "release-elapsed")]).toEqual(["PR の作成", "開始から 12 分"]);
    // 項目が無ければ帯に「実行はありません」が出る。リリースがあれば出ない
    const isNone = (items: QueueItem[]): boolean => band(unplanned(items)).querySelector('[data-group="none"]') !== null;
    expect([isNone([]), isNone([{ ...release("running"), repo: "-" }])]).toEqual([true, false]);
    expect(part(show("running", "wait_ci"), "release-step")).toBe("CI 待ち");
    const stopped = show("stuck", "wait_ci");
    expect([part(stopped, "release-step"), part(stopped, "release-elapsed")]).toEqual(["CI 待ち で停止", undefined]);
  });

  it("実行の詳細にも、PR と今のステップを出す", () => {
    const { host } = render(<RunDetailBody queue={queueOf({ items: [release("running")] })} halted={false} repo="acme-app" name="patch" search="" now={NOW} />);
    expect(part(host, "release-progress")).toBe("CI 待ち ・ PR #31 ・ 開始から 12 分");
  });

  it("リリースだけが動いていれば、動いていないと出さず、上限に数えない数として実行中と別に添える。帯も同じ", () => {
    const over = { items: [release("running")] };
    const host = panel(over);
    expect([part(host, "queue-idle"), part(host, "queue-count")]).toEqual([undefined, "実行中 0 / 上限 2"]);
    expect(part(host, "queue-others")).toContain("ほかに 1 件");
    expect(["running", "others"].map((group) => band(over).querySelector(`[data-group="${group}"]`)?.textContent)).toEqual(["実行中 0 / 上限 2", "ほかに 1 件"]);
  });

  it("実行中とリリースとマージ待ちがあれば、実行中はスロットを使う数だけにする。上限の外が無ければ添えない", () => {
    const own = item("#1", "running", { slot: "held" });
    const host = panel({ items: [own, item("#2", "running", { slot: "freed" }), release("running")] });
    expect(part(host, "queue-count")).toBe("実行中 1 / 上限 2");
    expect(part(host, "queue-others")).toContain("ほかに 2 件");
    expect(part(panel({ items: [own] }), "queue-others")).toBeUndefined();
    expect(band({ items: [own] }).querySelector('[data-group="others"]')).toBeNull();
  });

  it("計画が中断していても、動いているリリースは動いているものに出す", () => {
    expect(groupOf(panel({ state: "paused", items: [release("running")] }), "acme-app/patch")).toBe("ci_merge");
  });

  it.each<[string, Partial<SessionQueue>, string]>([
    ["着手の条件待ちと失敗", { items: [item("#1", "waiting_on"), item("#2", "waiting_on"), item("#3", "stuck")] }, "失敗・着手の条件待ち"],
    ["順番待ちが待つ理由", { items: [item("#1", "queued", { waits: [{ kind: "outside_scope", issues: [] }] })] }, "実行してよい範囲の外"],
    ["承認を待つリリース", { items: [release("asking", { step: "wait_approval" })] }, "続き待ち"],
    ["範囲の外の Issue だけがある", { outside: 4 }, "実行してよい範囲の外"],
    ["計画に何も無い", { runs: [run(1, "done")] }, "計画に入っている Issue はありません"],
  ])("何も動いていなければ、理由を 1 行で出す: %s", (_name, over, reasons) => {
    const text = part(panel(over), "queue-idle");
    expect(text).toContain("動いている実行はありません");
    expect(text).toContain(reasons);
  });

  it("動いていないと言い切れないとき（読めなかった・開始前の Issue を返さない前の NDF）と、中断と停止の知らせがあるときは、理由の行を出さない", () => {
    const items = [item("#1", "waiting_on")];
    const hosts = [panel({ items, unread: true }), panel({ command: "queue" }), panel({ items, state: "paused" }), panel({ items }, true)];
    expect(hosts.map((host) => part(host, "queue-idle"))).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("リリースの進みを返さない前の NDF の行は、今までの名前で出し、進みの行を出さない", () => {
    const { release_progress: _progress, ...before } = release("running");
    const host = panel({ items: [before] });
    expect(host.querySelector('[data-entry="acme-app/patch"] [data-line="title"]')?.textContent?.trim()).toBe("リリース（patch）");
    expect(part(host, "release-progress")).toBeUndefined();
  });
});

describe("上限で切った一覧の、残りの数と全部を見る方法（#3687）", () => {
  const panel = (queue: SessionQueue) => <QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />;
  const notesIn = (host: HTMLElement) => [...host.querySelectorAll('[data-part="remaining"]')].map((note) => note.textContent);

  it("項目・実行・リポジトリ・巡回の時期の残りを出す。項目は、内訳に入らない分も足す", () => {
    const queue = queueOf({ items: [item("#1", "running")], omitted: [{ repo: "acme-app", result: "queued", count: 31 }], rest: { items: 2, runs: 5, repositories: 3, sub_patrols: 4 } });
    const { host } = render(panel(queue));
    expect(notesIn(host)).toEqual([
      expect.stringMatching(/ほかに 33 件.*計画の項目.*ndf supervisor --status/),
      expect.stringMatching(/ほかに 5 件.*実行の残り.*ndf run --status/),
      expect.stringMatching(/ほかに 3 件.*リポジトリ.*ndf run --status/),
      expect.stringMatching(/ほかに 4 件.*巡回の時期.*ndf supervisor --status/),
    ]);
  });

  it("残りの数を送らない前の版の nd ランタイムのキューは、今までどおりに出す", () => {
    const { host } = render(panel(queueOf({ items: [item("#1", "running")], runs: [run(1, "running")] })));
    expect(groupOf(host, "acme-app/#1")).toBe("running");
    expect(notesIn(host)).toEqual([]);
  });

  it("実行の詳細に、待つ理由・待つ相手・確かめる元・続けて行う手順・工程の残りを出す", () => {
    const step = { id: "build", label: "作る", state: "done", seconds: null, retries: 0, output: null };
    const cut = item("#1", "running", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }], issues_rest: 6 }], rest: { verifies: 7, waits: 8, together: 9 } });
    const queue = queueOf({ items: [cut], runs: [run(1, "running", { steps: [step], steps_rest: 10 })] });
    const { host } = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#1" search="" now={NOW} triage={{}} />);
    expect(notesIn(host)).toEqual([7, 8, 6, 9, 10].map((count) => expect.stringContaining(`ほかに ${count} 件`)));
    expect(notesIn(host).every((note) => note?.includes("全部は、"))).toBe(true);
  });
});
