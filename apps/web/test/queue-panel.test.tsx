// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { QueueBand, QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import { askingOf, failuresOf, isInterrupted, isQueueActive, queueCounts, queueView, type QueueItem, type QueueRun, type SessionQueue } from "../src/screens/local/queue-view.ts";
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
/** カードの行の鍵を、並んだ順に */
const keysIn = (host: HTMLElement, card: string): (string | null)[] => [...host.querySelectorAll(`section[data-card="${card}"] [data-entry]`)].map((e) => e.getAttribute("data-entry"));
/** 「待ち・済み」の見出しの、種類ごとの件数 */
const kindsOf = (host: HTMLElement): string | undefined => host.querySelector('section[data-card="later"] [data-part="card-kinds"]')?.textContent;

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
    expect(["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#9"].map((n) => groupOf(host, `acme-app/${n}`))).toEqual(["running", "waiting", "blocked", "waiting", "failed", "approval", "done", "other"]);
    expect(groupOf(host, "acme-app/minor")).toBe("approval");
    expect(textOf(host, "acme-app/#1")).toContain("ログインを直す");
    expect(textOf(host, "acme-app/#2")).toContain("2 番目");
    expect(textOf(host, "acme-app/#3")).toContain("acme/app#2 の完了を待っています");
    // 組の見出しと同じ状態は行に繰り返さず、違う状態だけを出す
    for (const n of ["#1", "#2", "#3", "#5", "#6"]) expect(host.querySelector(`[data-entry="acme-app/${n}"] .nd-badge`)).toBeNull();
    expect(textOf(host, "acme-app/#4")).toContain("ほかの PC が実行中");
    expect(textOf(host, "acme-app/#7")).toContain("確認待ち");
    expect(textOf(host, "acme-app/minor")).toContain("リリースの判断待ち");
  });

  it.each([
    ["ja", "待機中", "前工程待ち", "1 番目", "acme/app#2 の完了を待っています"],
    ["en", "Waiting", "Blocked", "No. 1", "Waiting for acme/app#2 to finish"],
  ] as const)("スロットの空きを待つ Issue と前工程を待つ Issue は、カード・行の状態・帯の件数が別の語になる（%s。#853）", (locale, waiting, blocked, slot, by) => {
    const two = queueOf({ items: [item("#2", "queued", { position: 1, waits: [{ kind: "slot", issues: [] }] }), item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }] }] })] });
    const i18n = createI18n(locale, "UTC", () => NOW);
    const { host } = render(<QueuePanelBody queue={two} receivedAt={null} halted={false} search="" now={NOW} />, i18n);
    expect([keysIn(host, "moving"), keysIn(host, "waiting"), keysIn(host, "later")]).toEqual([[], ["acme-app/#2"], ["acme-app/#3"]]);
    expect([stateOf(host, "acme-app/#2"), stateOf(host, "acme-app/#3")]).toEqual([slot, by]);
    expect(kindsOf(host)).toBe(`${blocked} 1`);
    const band = render(<QueueBand answers={null} halted={false} queue={two} search="" session={true} onOpen={() => {}} />, i18n).host;
    expect(["waiting", "blocked"].map((group) => band.querySelector(`[data-group="${group}"]`)?.textContent)).toEqual([`${waiting} 1`, `${blocked} 1`]);
  });

  it.each([
    ["ja", "マージ後の確認待ち", "着手の条件待ち"],
    ["en", "Awaiting post-merge checks", "Waiting for start conditions"],
  ] as const)("確認を待つ Issue は専用の組に、着手の条件を待つ Issue はそのほかの状態に、訳した語で出す（%s。#912）", (locale, human, conditions) => {
    const two = queueOf({ items: [item("#1", "human_work", { reason: "実機で確かめる" }), item("#2", "waiting_on", { reason: "acme/app#3 が閉じる" })] });
    const { host } = render(<QueuePanelBody queue={two} receivedAt={null} halted={false} search="" now={NOW} />, createI18n(locale, "UTC", () => NOW));
    expect(kindsOf(host)).toContain(`${human} 1`);
    expect([groupOf(host, "acme-app/#1"), groupOf(host, "acme-app/#2")]).toEqual(["human_work", "other"]);
    expect(textOf(host, "acme-app/#2")).toContain(conditions);
  });

  it.each([
    ["ja", "止まった後に閉じた"],
    ["en", "Closed after it stopped"],
  ] as const)("止まった後に Issue が閉じた実行（closed_after_stop）は、済みの組に訳した語で出す（%s。#1415）", (locale, closed) => {
    const one = queueOf({ runs: [run(4, "closed_after_stop", { reason: "止まった後に Issue が閉じた" })] });
    const { host } = render(<QueuePanelBody queue={one} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />, createI18n(locale, "UTC", () => NOW));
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

  it("承認待ち・問い合わせ・進行中・待機中・待ち・済みの 4 枚のカードに分け、進行中は実行中だけ、待機中は並び順に並べる（#1103・#1165）", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect([...host.querySelectorAll("section[data-card]")].map((s) => [s.getAttribute("data-card"), s.getAttribute("aria-label")])).toEqual([
      ["yours", "承認待ち・問い合わせ"],
      ["moving", "進行中"],
      ["waiting", "待機中"],
      ["later", "待ち・済み"],
    ]);
    // 承認待ちと、人が手を打てる失敗
    expect(keysIn(host, "yours")).toEqual(["acme-app/#6", "acme-app/minor", "acme-app/#5"]);
    // 進行中は実行中だけ。待機中は並び順に
    expect(keysIn(host, "moving")).toEqual(["acme-app/#1"]);
    expect([...host.querySelectorAll('section[data-card="moving"] [data-entry]')].map((e) => e.getAttribute("data-group"))).toEqual(["running"]);
    expect(keysIn(host, "waiting")).toEqual(["acme-app/#8", "acme-app/#2", "acme-app/#4"]);
    expect(keysIn(host, "later")).toEqual(["acme-app/#3", "acme-app/#9", "acme-app/#7"]);
    // 待ち・済みだけが閉じて始まり、見出しに種類ごとの件数を出す
    expect([...host.querySelectorAll("section[data-card] > details")].map((d) => [d.closest("section")?.getAttribute("data-card"), (d as HTMLDetailsElement).open])).toEqual([["later", false]]);
    expect(kindsOf(host)).toBe("前工程待ち 1 ・ そのほかの状態 1 ・ 完了 1");
  });

  it("帯は回答待ち・失敗・実行中・前工程待ち・待機中の件数を出す。回答待ちは答える所へ、ほかの所は進捗のパネルへ進む", () => {
    const { host } = render(<QueueBand halted={false} queue={queue} search="?x=1" session={true} onOpen={() => {}} answers={{ count: 2, path: "/approvals?item=a" }} />);
    const band = host.querySelector('[data-part="queue-band"]');
    for (const part of ["回答待ち 2", "失敗 1", "実行中 1", "待機中 3", "前工程待ち 1"]) expect(band?.textContent).toContain(part);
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

  it("Issue の行を押すと、実行の詳細を開く", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />);
    expect(host.querySelector('[data-entry="acme-app/#5"] a')?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&issue=5");
    // Issue でない行も、理由を読めるよう名前で開く
    expect(host.querySelector('[data-entry="acme-app/minor"] a')?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&name=minor");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="minor" search="" />).host.textContent).toContain("minor で出すか");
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
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 1 / 2");
    expect(host.querySelector('[data-part="queue-over"]')).toBeNull();
  });

  it("再開で上限を超えたときは、超えた数と理由を出す", () => {
    const queue = queueOf({ items: [item("#1", "running"), item("#2", "running"), item("#3", "running")] });
    expect(queueView(queue).slots).toEqual({ running: 3, limit: 2, over: true });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("実行中 3 / 2");
    expect(host.querySelector('[data-part="queue-over"]')?.textContent).toContain("再開した Issue があるため");
  });

  it.each<[string, Partial<SessionQueue>, number]>([
    ["計画が 0 件で、ndf run が 1 件", { state: null, running: 0, runs: [run(9, "running")] }, 1],
    ["計画にある実行と、計画の外の実行", { running: 1, items: [item("#1", "running"), item("#2", "queued")], runs: [run(1, "running"), run(9, "running")] }, 2],
    ["中断した計画と、計画の外の実行", { state: "paused", running: 1, items: [item("#1", "running")], runs: [run(1, "running"), run(9, "running")] }, 1],
  ])("%sでは、NDF の数でなく実行中の行を、二重に数えず漏れなく数える（#912）", (_name, over, running) => {
    const queue = queueOf(over);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toBe(`実行中 ${running} / 2`);
    expect(host.querySelectorAll('section[data-card="moving"] [data-entry][data-group="running"]')).toHaveLength(running);
    expect(queueCounts(queue)?.running).toBe(running);
  });

  it("中断したキューの実行中は中断に置き、同時実行に数えず、セッションの再開で続くと案内する", () => {
    const queue = queueOf({ state: "paused", items: [item("#1", "running"), item("#2", "queued")] });
    const view = queueView(queue);
    expect(view.slots.running).toBe(0);
    expect(view.groups.paused.map((e) => e.name)).toEqual(["#1"]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={true} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-paused"]')?.textContent).toContain("セッションを再開すると");
    expect(queueCounts(queue)).toEqual({ failed: 0, running: 0, paused: 1, blocked: 0, waiting: 1 });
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
    expect(queueCounts(runsOnly)).toEqual({ failed: 1, running: 0, paused: 0, blocked: 0, waiting: null });
    const empty = queueOf({ status_version: "none", state: null });
    expect(queueCounts(empty)).toBeNull();
    const { host } = render(<QueuePanelBody queue={empty} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-part="queue-empty"]')?.textContent).toContain("ndf supervisor --detach");
    expect(render(<QueueBand answers={null} halted={false} queue={empty} search="" session={true} onOpen={() => {}} />).host.textContent).toContain("実行はありません");
    // 画面から始めたセッションのコンテナでなければ、帯を出さない
    expect(render(<QueueBand answers={null} halted={false} queue={null} search="" session={false} onOpen={() => {}} />).host.textContent).toBe("");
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
    for (const part of ["#9", "一覧を直す", "検査する", "2 / 3", "1 時間"]) expect(text).toContain(part);
    expect(text).not.toContain("-");
  });

  it("工程ごとの経過を返さない版でも、今の工程と経過時間を出す", () => {
    const host = panel(runOnly(run(9, "running", { started_at: "2026-01-02T23:18:00.000Z" })));
    expect(stateOf(host, "-/#9")).toBe("build");
    expect(host.querySelector('[data-entry="-/#9"] [data-part="row-elapsed"]')?.textContent).toBe("12 分");
  });

  it("行は番号・題・今の状態の 1 行で、経過時間は実行中の行を開いたときだけに出し、失敗と中断には停止した工程を出す", () => {
    const at = { started_at: "2026-01-02T22:50:00.000Z", step: "check", steps };
    // 承認の依頼の無い waiting は、承認待ちでなく「承認の前」に出す（#1182）
    const host = panel(runOnly(run(1, "running", at), run(2, "waiting", at), run(3, "stopped", at), run(4, "done", at), run(5, "lost", at)));
    expect([1, 2, 3, 4, 5].map((n) => stateOf(host, `-/#${n}`))).toEqual(["検査する ・ 2 / 3", "承認の前（衝突などが直るのを待つ）", "検査する で停止 ・ 2 / 3", "完了", "検査する で停止"]);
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

  it("同じセッションで流すサブリポジトリの実行中・待機中の実行も、進行中と待機中にリポジトリの名前つきで出し、同じ番号の主リポジトリの実行と分ける（#1147）", () => {
    const queue = queueOf({
      items: [item("#11", "running", { title: "ログインを直す" })],
      runs: [run(11, "running"), run(11, "running", { repo: "acme-tools", title: "ツールを足す" }), run(12, "queued", { repo: "acme-tools", title: "検査を足す", step: null, started_at: null, position: 1 })],
    });
    const host = panel(queue);
    expect([keysIn(host, "moving"), keysIn(host, "waiting")]).toEqual([["acme-app/#11", "acme-tools/#11"], ["acme-tools/#12"]]);
    const repoOf = (key: string): string | undefined => host.querySelector(`[data-entry="${key}"] [data-line="repo"]`)?.textContent ?? undefined;
    expect(["acme-app/#11", "acme-tools/#11", "acme-tools/#12"].map(repoOf)).toEqual(["acme-app", "acme-tools", "acme-tools"]);
    expect([textOf(host, "acme-app/#11"), textOf(host, "acme-tools/#11")]).toEqual([expect.stringContaining("ログインを直す"), expect.stringContaining("ツールを足す")]);
  });

  it("同時実行の空きを待つ実行は、待機中に置き、理由を実行の詳細に出す（#854）", () => {
    const queue = runOnly(run(9, "queued", { step: null, started_at: null, reason: "同時に流す数のスロットが空くのを待っている（1 番目）" }));
    expect(groupOf(panel(queue), "-/#9")).toBe("waiting");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="-" name="#9" search="" />).host.textContent).toContain("1 番目");
  });

  it("ndf run に上限より多く渡した Issue は、待機中に番号・題・並び順付きで出て、帯の件数も同じになる（#869）", () => {
    const waiting = (issue: number, position: number) => run(issue, "queued", { title: `題 ${issue}`, step: null, started_at: null, position });
    const queue = { ...runOnly(run(1005, "running"), run(401, "running"), run(388, "running"), waiting(86, 3), waiting(529, 2), waiting(539, 1), run(567, "done")), command: "supervisor" as const };
    const host = panel(queue);
    expect([...host.querySelectorAll('section[data-card="waiting"] [data-entry][data-group="waiting"]')].map((e) => e.getAttribute("data-entry"))).toEqual(["-/#539", "-/#529", "-/#86"]);
    for (const part of ["#529", "題 529", "2 番目"]) expect(textOf(host, "-/#529")).toContain(part);
    expect(host.querySelector('[data-part="queue-no-waiting"]')).toBeNull();
    expect(queueCounts(queue)).toEqual({ failed: 0, running: 3, paused: 0, blocked: 0, waiting: 3 });
  });

  it.each([["queue"], [undefined]] as const)("待機を返さない版（ndf の名前が %s）では、待機中を 0 と言い切らず、読めないことと更新を案内する（#869）", (command) => {
    const queue: SessionQueue = { ...runOnly(run(9, "running")), ...(command === undefined ? {} : { command }) };
    const band = (q: SessionQueue) => render(<QueueBand answers={null} halted={false} queue={q} search="" session={true} onOpen={() => {}} />).host.querySelector('[data-group="waiting"]')?.textContent;
    expect(band(queue)).toBe("待機中 不明");
    expect(panel(queue).querySelector('[data-part="queue-no-waiting"]')?.textContent).toContain("12.4.0");
    // 待機を返す版では、0 は本当に無いこと
    expect(band({ ...queue, command: "supervisor" })).toBe("待機中 0");
  });

  it.each([
    ["キュー", runOnly(run(9, "running"))],
    ["実行", queueOf({ command: "supervisor" })],
    ["キュー（動いている実行も無い）", runOnly()],
  ])("%sの読み取りに失敗したら、更新も始め方も案内せず、待機中 0 と言い切らない（#905）", (_name, read) => {
    const queue: SessionQueue = { ...read, unread: true };
    const host = panel(queue);
    expect(host.querySelector('[data-part="queue-unread"]')).not.toBeNull();
    expect(host.querySelector('[data-part="queue-no-waiting"], [data-part="queue-empty"]')).toBeNull();
    expect(host.textContent).not.toContain("12.4.0");
    expect(render(<QueueBand answers={null} queue={queue} halted={false} search="" session={true} onOpen={() => {}} />).host.querySelector('[data-group="waiting"]')?.textContent).toBe("待機中 不明");
  });

  it("止まった Issue を流し直してスロットの空きを待つ間は、待機中に置き、前の失敗の理由を出さない（#869）", () => {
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
});

describe("失敗と中断（#865）", () => {
  const rowOf = (queue: SessionQueue) => ({ machine_id: "mch_1", session_id: "ses_1", queue, received_at: "2026-01-02T23:00:00.000Z" }) as unknown as Parameters<typeof failuresOf>[0];
  const found = (queue: SessionQueue, stopped?: boolean) => failuresOf(rowOf(queue), stopped).map((f) => [f.name, f.interrupted]);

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
    expect(failuresOf(rowOf(queue), true).map((f) => [f.name, f.interrupted, f.step])).toEqual([["#1", "stop", "AI がコードを書く"], ["#2", "stop", "build"]]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={true} search="" now={NOW} />);
    expect(textOf(host, "acme-app/#1")).toContain("AI がコードを書く で停止");
    expect(textOf(host, "acme-app/#2")).toContain("build で停止");
  });

  // 帯・パネル・一覧が、同じ値から出すもの
  const places = (queue: SessionQueue, halted: boolean) => {
    const band = render(<QueueBand answers={null} queue={queue} halted={halted} search="" session={true} onOpen={() => {}} />).host;
    const panel = render(<QueuePanelBody queue={queue} receivedAt={null} halted={halted} search="" now={NOW} />).host;
    const list = failuresOf(rowOf(queue), halted).map((f) => [f.name, f.interrupted]);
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
    // #6 は承認の依頼が無いので、承認待ちでなくそのほかの状態に置く（#1182）
    expect(["#1", "#2", "#3", "#4", "#5", "#6", "#7"].map((n) => groupOf(panel, `acme-app/${n}`))).toEqual(["paused", "paused", "paused", "paused", "paused", "other", "done"]);
    // 待機中のカードは空で、行にも待つ理由と並び順を出さない
    expect(keysIn(panel, "waiting")).toEqual([]);
    const rows = [...panel.querySelectorAll("[data-entry]")].map((e) => e.textContent).join("");
    for (const part of ["待機中", "前工程", "番目", "スロット"]) expect(rows).not.toContain(part);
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
    expect(failuresOf(rowOf(queue))).toMatchObject([{ name: "#1", interrupted: "stop", continueProblem: "tmux がない" }]);
  });

  it.each<[string, Partial<SessionQueue>]>([
    ["実行中の Issue", { items: [item("#1", "running")] }],
    ["待機中の Issue", { items: [item("#1", "done"), item("#2", "queued")] }],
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
    ["失敗と承認待ち", { items: [item("#1", "stuck"), item("#2", "asking")] }],
    ["人が止めた実行", { state: null, runs: [run(1, "stopped_by_user")] }],
    ["Issue が閉じた実行", { state: null, runs: [run(1, "lost", { settled: true })] }],
  ])("%sだけなら、中断したキューがあるとしない（#897）", (_name, over) => {
    expect(isInterrupted(queueOf(over))).toBe(false);
  });

  it("Issue が閉じたか PR がマージされた中断に、済んだ印を付ける（「承認待ち・問い合わせ」は出さない。bell.test.tsx の #1107）", () => {
    const list = failuresOf(rowOf(queueOf({ runs: [run(1, "lost", { settled: true }), run(3, "lost")] })));
    expect(Object.fromEntries(list.map((f) => [f.name, f.settled]))).toEqual({ "#1": true, "#3": false });
  });

  it("キューの失敗した Issue も、続きの実行が始まれば実行中にする", () => {
    const queue = queueOf({ items: [item("#1", "stuck")], runs: [run(1, "running")] });
    expect(found(queue)).toEqual([]);
    expect(queueCounts(queue)).toMatchObject({ failed: 0, running: 1 });
  });
});

describe("手を打てない止まりを、失敗の組と承認待ち・問い合わせのカードに出さない（#1103）", () => {
  const rowOf = (queue: SessionQueue) => ({ machine_id: "mch_1", session_id: "ses_1", queue, received_at: "2026-01-02T23:00:00.000Z" }) as unknown as Parameters<typeof failuresOf>[0];
  const panel = (queue: SessionQueue) => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} place={{ machine_id: "mch_1", session_id: "ses_1" }} />).host;

  it("Issue が閉じた stopped の実行は、失敗の組に出さず、待ち・済みに完了として出す", () => {
    const queue = queueOf({ runs: [run(983, "stopped", { step: "pr", settled: true })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(queueView(queue).groups.done.map((e) => e.name)).toEqual(["#983"]);
    const host = panel(queue);
    expect(keysIn(host, "yours")).toEqual([]);
    expect(keysIn(host, "later")).toEqual(["acme-app/#983"]);
    expect(stateOf(host, "acme-app/#983")).toBe("Issue はクローズ済み");
    expect(queueCounts(queue)?.failed).toBe(0);
  });

  it("claim の工程で他のマシンを理由に止まった実行は、失敗の組に出さず、待ち・済みのそのほかの状態に出す", () => {
    const queue = queueOf({ runs: [run(1019, "stopped", { step: "claim", reason: "他のマシン 別のマシン が流している" })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(failuresOf(rowOf(queue))).toEqual([]);
    const host = panel(queue);
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([[], ["acme-app/#1019"]]);
    expect(kindsOf(host)).toBe("そのほかの状態 1");
  });

  it("レフェリーが捌いている止まりは、失敗の組に残し、承認待ち・問い合わせのカードと「承認待ち・問い合わせ」の一覧に出さない。理由は実行の詳細で読める（#1330）", () => {
    const queue = queueOf({ items: [item("#8", "stuck", { reason: "検査が 3 回落ちた" })], runs: [run(8, "stopped", { reason: "検査が 3 回落ちた", settled: false })] });
    expect(queueView(queue).groups.failed.map((e) => [e.name, e.actionable])).toEqual([["#8", false]]);
    expect(failuresOf(rowOf(queue)).map((f) => [f.name, f.refereeHeld])).toEqual([["#8", true]]);
    const host = panel(queue);
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([[], ["acme-app/#8"]]);
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#8" search="" />).host.textContent).toContain("検査が 3 回落ちた");
  });

  it("レフェリーが直せずに上げた止まりは、失敗の組の手を打てる行に「レフェリーが直せず停止」と出す。決められなかった decide: の行は NDF の語のまま出す（#1330）", () => {
    const queue = queueOf({ items: [item("#8", "escalated", { reason: GAVE_UP }), item("#9", "escalated", { reason: "レフェリーが決められなかった: 設計の承認" })] });
    expect(queueView(queue).groups.failed.map((e) => [e.name, e.actionable])).toEqual([["#8", true]]);
    const host = panel(queue);
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([["acme-app/#8"], ["acme-app/#9"]]);
    expect(textOf(host, "acme-app/#8")).toContain("レフェリーが直せず停止");
    expect(textOf(render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />, createI18n("en", "UTC", () => NOW)).host, "acme-app/#8")).toContain("Stopped after the referee could not fix it");
    expect(render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#8" search="" />).host.textContent).toContain(GAVE_UP);
    expect(stateOf(host, "acme-app/#9")).toBe("escalated");
  });

  it("先の Issue を待つだけの止まりは、失敗の組に出さない", () => {
    const queue = queueOf({ items: [item("#1007", "stuck", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/plugins", number: 6389 }] }] })] });
    expect(queueView(queue).groups.failed).toEqual([]);
    expect(keysIn(panel(queue), "later")).toEqual(["acme-app/#1007"]);
  });

  it("手を打てる失敗と中断は承認待ち・問い合わせのカードに出し、行に「承認待ち・問い合わせ」の同じ行を開く「対処する」を添える", () => {
    const queue = queueOf({ runs: [run(5, "stopped", { step: "check" }), run(6, "lost")] });
    const host = panel(queue);
    expect(keysIn(host, "yours")).toEqual(["acme-app/#5", "acme-app/#6"]);
    const handle = (key: string) => host.querySelector(`[data-entry="${key}"] [data-part="handle"]`);
    expect(handle("acme-app/#5")?.textContent).toBe("対処する");
    expect(handle("acme-app/#5")?.getAttribute("href")).toBe(`/approvals?item=${encodeURIComponent("failure:mch_1/ses_1/acme-app#5")}`);
    expect(handle("acme-app/#6")).not.toBeNull();
    // 会話のコンテナが分からなければ、一覧を開く
    const bare = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />).host;
    expect(bare.querySelector('[data-entry="acme-app/#5"] [data-part="handle"]')?.getAttribute("href")).toBe("/approvals");
  });

  it("承認待ち・問い合わせ・進行中・待機中に行が無ければ、無いことを出す", () => {
    const host = panel(queueOf({ items: [item("#1", "done")] }));
    expect([...host.querySelectorAll('[data-part="card-empty"]')].map((p) => [p.closest("section")?.getAttribute("data-card"), p.textContent])).toEqual([
      ["yours", "回答を待つものはありません"],
      ["moving", "動いている実行はありません"],
      ["waiting", "順番を待つ Issue はありません"],
    ]);
  });

  it("会話が受け持つ失敗（API が会話へ頼み、その後に止まっていない）は承認待ち・問い合わせに出さず、頼んだ後にまた止まった失敗と頼んでいない失敗は出す（#1165）", () => {
    const queue = queueOf({ runs: [run(5, "stopped", { step: "check", reason: "検査が落ちた" }), run(6, "stopped", { step: "check", reason: "検査が落ちた" }), run(7, "stopped", { step: "check", reason: "検査が落ちた" })] });
    const updated = queue.runs[0]!.updated_at;
    const later = new Date(Date.parse(updated) + 60_000).toISOString();
    const earlier = new Date(Date.parse(updated) - 60_000).toISOString();
    const asked = [
      { repo: "acme-app", name: "#5", reason: "検査が落ちた", at: later },
      { repo: "acme-app", name: "#6", reason: "検査が落ちた", at: earlier },
    ];
    const view = (halted: boolean) => render(<QueuePanelBody queue={queue} asked={asked} receivedAt={null} halted={halted} search="" now={NOW} place={{ machine_id: "mch_1", session_id: "ses_1" }} />).host;
    const host = view(false);
    expect(keysIn(host, "yours")).toEqual(["acme-app/#6", "acme-app/#7"]);
    expect(keysIn(host, "later")).toEqual(["acme-app/#5"]);
    expect(host.querySelector('[data-entry="acme-app/#5"] [data-part="handle"]')).toBeNull();
    // コンテナが止まっていれば、会話は受け持てないので人に出す
    expect(keysIn(view(true), "yours")).toEqual(["acme-app/#5", "acme-app/#6", "acme-app/#7"]);
    // 「承認待ち・問い合わせ」の一覧に渡す失敗は変えない（ベルが同じ判定で外す）
    expect(failuresOf({ ...rowOf(queue), asked }).map((f) => [f.name, f.askedAt])).toEqual([["#5", later], ["#6", earlier], ["#7", null]]);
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
    const results = ["running", "queued", "blocked", "locked", "stuck", "asking", "verifying", "human_work", "waiting_on", "repeated", "brand_new_state"];
    const queue = queueOf({ items: results.map((result, i) => item(`#${i + 1}`, result, { title: `題 ${i + 1}`, reason: `human: 長い理由 ${i + 1} / human: 続き。${GUIDE}` })) });
    const { host } = render(body(queue));
    const rows = [...host.querySelectorAll("[data-entry]")];
    expect(rows).toHaveLength(results.length);
    // 番号・題・今の状態を 1 行に収める（#1103）
    for (const row of rows) expect(row.querySelectorAll(".nd-run-line")).toHaveLength(1);
    expect(host.textContent).not.toContain("長い理由");
    expect(textOf(host, "acme-app/#8")).toContain("確認すること 2 件");
  });

  it.each([
    ["ja", "確認すること 1 件", "リリース（patch）"],
    ["en", "1 thing to check", "Release (patch)"],
  ] as const)("確認の文は 1 件でも一覧に出さず実行の詳細で読め、リリースの行は何の行か分かる名前で出す（%s。#992）", (locale, count, release) => {
    const queue = queueOf({ items: [item("#2", "human_work", { title: "画面を直す", reason: "human: 実機で押す" }), { ...item("patch", "asking"), kind: "release" }] });
    const i18n = createI18n(locale, "UTC", () => NOW);
    const { host } = render(body(queue), i18n);
    expect(stateOf(host, "acme-app/#2")).toBe(count);
    expect(host.innerHTML).not.toContain("実機で押す");
    expect(conditions(detail(queue, "#2"))).toEqual(["実機で押す"]);
    expect(host.querySelector('[data-entry="acme-app/patch"] [data-line="title"]')?.textContent?.trim()).toBe(release);
    const opened = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="patch" search="" />, i18n).host;
    expect(opened.querySelector("h3")?.textContent?.trim()).toBe(release);
  });

  it("マージ後の確認待ちの行に、その Issue の検証依頼があれば、行から「承認待ち・問い合わせ」の検証依頼を開ける。承認待ちの行には重ねない（#1007）", () => {
    const queue = queueOf({ items: [item("#2", "human_work", { reason: "human: 実機で押す" }), item("#3", "human_work", { reason: "human: 実機で見る" })] });
    const verify = { approval_id: "apr_v", gate: "verify", issues: ["acme/acme-app#2"], title: "実機で押せること", state: "waiting", waiting_since: null, place: null } as never;
    const { host } = render(<QueuePanelBody queue={queue} waiting={[verify]} receivedAt={null} halted={false} search="" now={NOW} />);
    expect(host.querySelector('[data-entry="acme-app/#2"] [data-part="answer"]')?.getAttribute("href")).toBe("/approvals?item=approval%3Aapr_v");
    expect(host.querySelector('[data-entry="acme-app/#3"] [data-part="answer"]')).toBeNull();
    expect(host.querySelector('[data-entry="apr_v"]')).toBeNull();
    // 検証依頼を待つ行は「あなたの番」、待たない行は「待ち・済み」に置く
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([["acme-app/#2"], ["acme-app/#3"]]);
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

  it("待ち・済みのカードだけを見出しと件数で閉じて始め、値の更新で開閉が変わらない（#1103）", () => {
    const items = ["running", "queued", "blocked", "done", "escalated", "human_work"].map((result, i) => item(`#${i + 1}`, result, result === "escalated" ? { reason: GAVE_UP } : {}));
    const runs = [run(9, "lost")];
    const { host, rerender } = render(body(queueOf({ items, runs })));
    const folds = () => [...host.querySelectorAll("section[data-card] > details")].map((d) => [d.closest("section")?.getAttribute("data-card"), (d as HTMLDetailsElement).open]);
    const name = () => host.querySelector('section[data-card="later"] [data-part="card-name"]')?.textContent;
    expect(folds()).toEqual([["later", false]]);
    expect([name(), kindsOf(host)]).toEqual(["待ち・済み 3", "マージ後の確認待ち 1 ・ 前工程待ち 1 ・ 完了 1"]);
    click(host.querySelector('section[data-card="later"] summary'));
    rerender(body(queueOf({ items: [...items, item("#7", "done")], runs })));
    expect(folds()).toEqual([["later", true]]);
    expect([name(), kindsOf(host)]).toEqual(["待ち・済み 4", "マージ後の確認待ち 1 ・ 前工程待ち 1 ・ 完了 2"]);
  });

  it("リポジトリの名前は、2 つ以上が混ざるときだけ出す", () => {
    const one = [item("#1", "running"), item("#2", "stuck")];
    expect(render(body(queueOf({ items: one }))).host.textContent).not.toContain("acme-app");
    expect(textOf(render(body(queueOf({ items: [...one, item("#3", "running", { repo: "acme-api" })] }))).host, "acme-api/#3")).toContain("acme-api");
  });

  it("同じリポジトリの前工程は番号だけで出す", () => {
    const { host } = render(body(queueOf({ items: [item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/acme-app", number: 87 }] }] })] })));
    expect(stateOf(host, "acme-app/#3")).toBe("#87 の完了を待っています");
  });

  it("同じ承認の依頼は 1 行にまとめ、何の承認かと、承認待ちの画面への「回答する」を出す", () => {
    const queue = queueOf({ items: [item("#6", "asking", { title: "請求を直す" }), { ...item("minor", "asking"), kind: "release" }] });
    const waiting = [approval({}), approval({ approval_id: "apr_2", gate: "release", issues: [], title: "0.0.2 のリリース" }), approval({ approval_id: "apr_3", gate: "ask", issues: [], title: "環境を足すか" })];
    const { host } = render(body(queue, waiting));
    const section = host.querySelector('section[data-card="yours"]')!;
    expect(section.querySelector("h3")?.textContent).toBe("承認待ち・問い合わせ 3");
    expect([...section.querySelectorAll("[data-entry]")].map((row) => [...row.querySelectorAll("a")].map((a) => a.getAttribute("href")))).toEqual([
      ["/?panel=question&id=apr_3", "/approvals?item=approval%3Aapr_3"],
      ["/?panel=run&repo=acme-app&issue=6", "/approvals?item=approval%3Aapr_1"],
      ["/?panel=approval&id=apr_2", "/approvals?item=approval%3Aapr_2"],
    ]);
    expect(textOf(host, "acme-app/minor")).toContain("0.0.2 のリリース");
    expect(host.textContent?.split("0.0.2 のリリース")).toHaveLength(2);
    // キューの無いセッションでも、承認待ちは出す
    expect(render(body(queueOf({ state: null }), waiting)).host.querySelectorAll("[data-entry]")).toHaveLength(3);
  });
});

describe("キューが承認を待つもの（#983）", () => {
  const rowOf = (queue: SessionQueue) => ({ machine_id: "mch_1", session_id: "ses_1", queue, received_at: "2026-01-02T23:00:00.000Z" }) as unknown as Parameters<typeof askingOf>[0];

  it("Issue とリリースの承認待ちを、対処済みにするときに指すキューの項目と返し、ほかの組は返さない", () => {
    const queue = queueOf({
      items: [
        item("#1", "running"),
        item("#6", "asking", { reason: "本番へのマージを承認するか", title: "絞り込み" }),
        { kind: "release", repo: "acme-app", name: "minor", result: "asking", reason: "minor で出すか", title: null, position: null, waits: null },
      ],
      runs: [run(6, "waiting")],
    });
    expect(askingOf(rowOf(queue))).toEqual([
      { machine_id: "mch_1", session_id: "ses_1", repo: "acme-app", name: "#6", title: "絞り込み", issue: 6, reason: "本番へのマージを承認するか", since: "2026-01-02T23:00:00.000Z", item: { repo: "acme-app", name: "#6", reason: "本番へのマージを承認するか" } },
      { machine_id: "mch_1", session_id: "ses_1", repo: "acme-app", name: "minor", title: null, issue: null, reason: "minor で出すか", since: null, item: { repo: "acme-app", name: "minor", reason: "minor で出すか" } },
    ]);
  });

  it("答えを受けて実行が動き出したものは、キューの行が asking のままでも返さない", () => {
    const queue = queueOf({ items: [item("#6", "asking"), item("#7", "asking")], runs: [run(6, "running"), run(7, "queued")] });
    expect(askingOf(rowOf(queue))).toEqual([]);
  });

  it("理由が `ndf ask` の質問を指す行は、質問の行に任せて返さない（#1309）", () => {
    const id = "c6c498f20123456789abcdef01234567";
    const reason = `決めることを待つ: decide: どちらで作るか（\`ndf ask show ${id}\` で根拠を読み、\`ndf ask answer ${id} --option 承認\` で回答する）`;
    const queue = queueOf({ items: [item("#6", "asking", { reason }), item("#7", "asking", { reason: "本番へのマージを承認するか" })] });
    expect(askingOf(rowOf(queue)).map(({ name }) => name)).toEqual(["#7"]);
  });
});

describe("マージ後の確認待ち（#984）", () => {
  const GUIDE = "済んだら、その行の先頭を `- [x]` にするか、本文の `## 進行` に結果を書く";
  const queue = queueOf({ items: [item("#1", "asking", { title: "本番へのマージ" }), item("#2", "human_work", { title: "画面を直す", reason: `human: 実機で押す / human: 360 px で見る。${GUIDE}` })] });
  const panel = (locale: "ja" | "en" = "ja") => render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />, createI18n(locale, "UTC", () => NOW)).host;

  it.each([
    ["ja", "マージ後の確認待ち 1", "開発は済んでいます。実機などでの確認が残っています。急ぎの対応は必要ありません"],
    ["en", "Awaiting post-merge checks 1", "Development is done. Checks such as on a real device remain. No urgent action is needed"],
  ] as const)("見出しは確認だけが残ると分かる名前で、開くと急ぎでないと 1 行添える（%s）", (locale, heading, note) => {
    const host = panel(locale);
    expect(kindsOf(host)).toBe(heading);
    expect(host.querySelector('section[data-card="later"] [data-part="group-note"]')?.textContent).toBe(note);
  });

  it("承認待ち・問い合わせのカードには説明の 1 行を出さない", () => {
    expect(panel().querySelector('section[data-card="yours"] [data-part="group-note"]')).toBeNull();
  });

  it("承認待ちとは、カードと色の調子で見分けられる", () => {
    const host = panel();
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([["acme-app/#1"], ["acme-app/#2"]]);
    const detail = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#2" search="" />).host;
    expect(detail.querySelector(".nd-badge")?.getAttribute("data-tone")).toBe("pending");
  });

  it("要対応の件数（帯の件数と、回答を待つもの）に入らない", () => {
    const only = queueOf({ command: "supervisor", items: [item("#2", "human_work", { reason: "human: 実機で押す" })] });
    expect(queueCounts(only)).toEqual({ failed: 0, running: 0, paused: 0, blocked: 0, waiting: 0 });
    expect(askingOf({ machine_id: "mch_1", session_id: "ses_1", queue: only, received_at: "2026-01-02T23:00:00.000Z" } as unknown as Parameters<typeof askingOf>[0])).toEqual([]);
    const band = render(<QueueBand answers={null} halted={false} queue={only} search="" session={true} onOpen={() => {}} />).host;
    expect(band.querySelector('[data-group="human_work"]')).toBeNull();
    expect(band.textContent).not.toContain("確認");
  });

  it("1 件ごとに、何を確認するかと、確認した後に済みにする方法を出す", () => {
    const detail = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#2" search="" />).host;
    expect([...detail.querySelectorAll('[data-part="run-conditions"] li')].map((li) => li.textContent)).toEqual(["実機で押す", "360 px で見る"]);
    expect(detail.querySelector('[data-part="run-conditions-done"]')?.textContent).toBe("確認したら、Issue の本文でその条件の行を「- [x]」にするか、本文の「進行」に結果を書くと、済みになります");
    // 承認待ちの詳細には出さない
    const asking = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#1" search="" />).host;
    expect(asking.querySelector('[data-part="run-conditions-done"]')).toBeNull();
  });
});

describe("承認を問えない Issue を承認待ちに出さない（#1182）", () => {
  const approval = (over: object) =>
    ({ approval_id: "apr_1", gate: "merge", project_id: "prj_1", organizer_id: null, organizer_title: null, issues: ["acme/acme-app#6"], title: "本番へのマージ", state: "waiting", waiting_since: null, version: 1, place: { machine_id: "mch_1", container_id: "ses_1", repository: "acme/acme-app" }, answerable: true, ...over }) as NonNullable<Parameters<typeof QueuePanelBody>[0]["waiting"]>[number];
  const body = (queue: SessionQueue, waiting: Parameters<typeof QueuePanelBody>[0]["waiting"] = [], locale: "ja" | "en" = "ja") =>
    render(<QueuePanelBody queue={queue} waiting={waiting} receivedAt={null} halted={false} search="" now={NOW} />, createI18n(locale, "UTC", () => NOW)).host;

  it.each([
    ["ja", "承認の前（衝突などが直るのを待つ）"],
    ["en", "Before approval (waiting for conflicts or other problems to be fixed)"],
  ] as const)("計画の行が approval_held の Issue は、実行が waiting でも承認待ちに出ず、「承認の前」の文言で待ち・済みに出る（%s）", (locale, label) => {
    const host = body(queueOf({ items: [item("#6", "approval_held", { reason: "承認はまだ問わない（PR がマージ先と衝突している）。揃えば問う" })], runs: [run(6, "waiting", { step: "approve_merge" })] }), [], locale);
    expect(groupOf(host, "acme-app/#6")).toBe("other");
    expect([keysIn(host, "yours"), keysIn(host, "later")]).toEqual([[], ["acme-app/#6"]]);
    expect(stateOf(host, "acme-app/#6")).toBe(label);
  });

  it("キューに無い実行の waiting は、同じ Issue の答えられる承認の依頼があるときだけ承認待ちに出す", () => {
    const queue = queueOf({ runs: [run(6, "waiting", { repo: "-", step: "approve_merge" })] });
    const none = body(queue);
    expect([keysIn(none, "yours"), keysIn(none, "later")]).toEqual([[], ["-/#6"]]);
    expect(stateOf(none, "-/#6")).toBe("承認の前（衝突などが直るのを待つ）");
    // PR が衝突していて今は答えられない依頼（API の answerable が偽）は、依頼の行も実行の行も「承認待ち・問い合わせ」に出さない
    const held = body(queue, [approval({ answerable: false })]);
    expect(held.querySelectorAll('section[data-card="yours"] [data-entry]')).toHaveLength(0);
    expect(keysIn(held, "later")).toEqual(["-/#6"]);
    // 答えられる依頼があれば、1 行にまとめて承認待ちに出す
    const asked = body(queue, [approval({})]);
    expect(keysIn(asked, "yours")).toEqual(["-/#6"]);
    expect(keysIn(asked, "later")).toEqual([]);
  });

  it("計画の行が asking なら、依頼がまだ届いていなくても承認待ちに出す", () => {
    const host = body(queueOf({ items: [item("#6", "asking")], runs: [run(6, "waiting")] }));
    expect(keysIn(host, "yours")).toEqual(["acme-app/#6"]);
  });

  it("承認の依頼を照らさない読み方（ベルの askingOf など）は、今までどおり実行の waiting を承認待ちにする", () => {
    expect(queueView(queueOf({ runs: [run(6, "waiting")] })).groups.approval.map((e) => e.key)).toEqual(["acme-app/#6"]);
    expect(queueView(queueOf({ runs: [run(6, "waiting")] }), false, [], []).groups.other.map((e) => e.key)).toEqual(["acme-app/#6"]);
  });
});
