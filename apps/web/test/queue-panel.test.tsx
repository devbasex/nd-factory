// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { QueueBand, QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import { queueCounts, queueView, type QueueItem, type QueueRun, type SessionQueue } from "../src/screens/local/queue-view.ts";
import { render, unmountAll } from "./support/render.tsx";

// セッションのキューの帯・パネル・実行の詳細（#625）。値はどれも作り物

afterEach(unmountAll);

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
const queueOf = (over: Partial<SessionQueue> = {}): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items: [], runs: [], ...over });

const groupOf = (host: HTMLElement, key: string): string | null => host.querySelector(`[data-entry="${key}"]`)?.getAttribute("data-group") ?? null;
const textOf = (host: HTMLElement, key: string): string => host.querySelector(`[data-entry="${key}"]`)?.textContent ?? "";

describe("状態の種類ごとの表示", () => {
  const queue = queueOf({
    items: [
      item("#1", "running", { title: "ログインを直す" }),
      item("#2", "queued", { position: 2, waits: [{ kind: "slot", issues: [] }] }),
      item("#3", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }] }] }),
      item("#4", "locked", { reason: "他のマシン abc が流している" }),
      item("#5", "stuck", { reason: "検査が 3 回落ちた" }),
      item("#6", "asking", { reason: "本番へのマージの承認を待っている" }),
      item("#7", "verifying", { reason: "実機での確かめが残る" }),
      { kind: "release", repo: "acme-app", name: "minor", result: "asking", reason: "minor で出すか", title: null, position: null, waits: null },
      item("#8", "queued", { position: 1, waits: [{ kind: "brand_new_wait", issues: [] }] }),
      item("#9", "brand_new_state", { reason: "NDF の新しい状態の文" }),
    ],
  });

  it("組と状態の文言が、NDF の語ごとに変わる", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="?panel=queue" />);
    expect(["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#9"].map((n) => groupOf(host, `acme-app/${n}`))).toEqual(["running", "waiting", "waiting", "waiting", "failed", "approval", "done", "other"]);
    expect(groupOf(host, "acme-app/minor")).toBe("approval");
    expect(textOf(host, "acme-app/#1")).toContain("実行中");
    expect(textOf(host, "acme-app/#1")).toContain("ログインを直す");
    expect(textOf(host, "acme-app/#2")).toContain("実行枠の空き待ち");
    expect(textOf(host, "acme-app/#2")).toContain("2 番目");
    expect(textOf(host, "acme-app/#3")).toContain("acme/app#2 の完了待ち");
    expect(textOf(host, "acme-app/#4")).toContain("ほかの PC が実行中");
    expect(textOf(host, "acme-app/#5")).toContain("検査が 3 回落ちた");
    expect(textOf(host, "acme-app/#6")).toContain("承認待ち");
    expect(textOf(host, "acme-app/#7")).toContain("確認待ち");
    expect(textOf(host, "acme-app/minor")).toContain("リリースの判断待ち");
  });

  it("知らない種類は NDF の文をそのまま出す", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="?panel=queue" />);
    expect(textOf(host, "acme-app/#9")).toContain("brand_new_state");
    expect(textOf(host, "acme-app/#9")).toContain("NDF の新しい状態の文");
    expect(textOf(host, "acme-app/#8")).toContain("brand_new_wait");
  });

  it("待機中は並び順に並べ、組の順は承認待ち・失敗・実行中・待機中の順", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="?panel=queue" />);
    const waiting = [...host.querySelectorAll('section[data-group="waiting"] [data-entry]')].map((e) => e.getAttribute("data-entry"));
    expect(waiting.slice(0, 2)).toEqual(["acme-app/#8", "acme-app/#2"]);
    const order = [...host.querySelectorAll("section[data-group]")].map((s) => s.getAttribute("data-group"));
    expect(order).toEqual(["approval", "failed", "running", "waiting", "other", "done"]);
  });

  it("帯は承認待ち・失敗・実行中・待機中の件数を出し、押すとキューのパネルを開く", () => {
    const { host } = render(<QueueBand queue={queue} search="?x=1" session={true} />);
    const band = host.querySelector('[data-part="queue-band"]');
    expect(band?.textContent).toContain("承認待ち 2");
    expect(band?.textContent).toContain("失敗 1");
    expect(band?.textContent).toContain("実行中 1");
    expect(band?.textContent).toContain("待機中 4");
    expect(band?.getAttribute("href")).toBe("/?x=1&panel=queue");
  });

  it("Issue の行を押すと、実行の詳細を開く", () => {
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="?panel=queue" />);
    expect(host.querySelector('[data-entry="acme-app/#5"] a')?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&issue=5");
    // Issue でない行は開かない
    expect(host.querySelector('[data-entry="acme-app/minor"] a')).toBeNull();
  });
});

describe("同時実行の数と上限", () => {
  it("同時実行に数えるのは実行中だけで、上限の中なら理由を出さない", () => {
    const queue = queueOf({ items: [item("#1", "running"), item("#2", "asking"), item("#3", "stuck"), item("#4", "queued")] });
    expect(queueView(queue).slots).toEqual({ running: 1, limit: 2, over: false });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="" />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("同時実行 1 / 2");
    expect(host.querySelector('[data-part="queue-over"]')).toBeNull();
  });

  it("再開で上限を超えたときは、超えた数と理由を出す", () => {
    const queue = queueOf({ items: [item("#1", "running"), item("#2", "running"), item("#3", "running")] });
    expect(queueView(queue).slots).toEqual({ running: 3, limit: 2, over: true });
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={false} search="" />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("同時実行 3 / 2");
    expect(host.querySelector('[data-part="queue-over"]')?.textContent).toContain("再開した Issue があるため");
  });

  it("NDF が実行中の数を出す版では、その数を使う", () => {
    expect(queueView(queueOf({ running: 4, items: [item("#1", "running")] })).slots).toEqual({ running: 4, limit: 2, over: true });
  });

  it("中断したキューの実行中は中断に置き、同時実行に数えず、セッションの再開で続くと案内する", () => {
    const queue = queueOf({ state: "paused", items: [item("#1", "running"), item("#2", "queued")] });
    const view = queueView(queue);
    expect(view.slots.running).toBe(0);
    expect(view.groups.paused.map((e) => e.name)).toEqual(["#1"]);
    const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} stopped={true} search="" />);
    expect(host.querySelector('[data-part="queue-paused"]')?.textContent).toContain("セッションを再開すると");
    expect(queueCounts(queue)).toEqual({ approval: 0, failed: 0, running: 0, waiting: 1 });
  });
});

describe("新しい項目の無い古い NDF", () => {
  // 題・並び順・待つ理由・上限・実行中の数・工程ごとの経過が無い
  const old = queueOf({
    concurrency: null,
    items: [item("#1", "running"), item("#2", "queued")],
    runs: [run(1, "running"), run(9, "stopped", { step: "check", reason: "検査が落ちた", usd: 1.25 }), run(5, "done", { step: "close", pr: 20 })],
  });

  it("今の ndf run --status の範囲（状態・工程・費用）で出す", () => {
    const { host } = render(<QueuePanelBody queue={old} receivedAt={null} stopped={false} search="" />);
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).toContain("同時実行 1");
    expect(host.querySelector('[data-part="queue-slots"]')?.textContent).not.toContain("/");
    expect(groupOf(host, "acme-app/#2")).toBe("waiting");
    // キューに無い実行も、実行の状態で組に入る
    expect(groupOf(host, "acme-app/#9")).toBe("failed");
    expect(groupOf(host, "acme-app/#5")).toBe("done");
  });

  it("実行の詳細は、工程ごとの経過の代わりに今の工程と費用を出す", () => {
    const { host } = render(<RunDetailBody queue={old} repo="acme-app" issue={9} search="?panel=run&repo=acme-app&issue=9" />);
    const text = host.textContent ?? "";
    expect(text).toContain("今の工程: check");
    expect(text).toContain("$1.25");
    expect(text).toContain("検査が落ちた");
    expect(host.querySelector('[data-part="run-no-steps"]')).not.toBeNull();
  });

  it("ndf queue を持たない版でも、実行だけで出す。何も無ければ、始め方を案内する", () => {
    const runsOnly = queueOf({ status_version: "none", state: null, concurrency: null, runs: [run(9, "stopped")] });
    expect(queueCounts(runsOnly)).toEqual({ approval: 0, failed: 1, running: 0, waiting: 0 });
    const empty = queueOf({ status_version: "none", state: null });
    expect(queueCounts(empty)).toBeNull();
    const { host } = render(<QueuePanelBody queue={empty} receivedAt={null} stopped={false} search="" />);
    expect(host.querySelector('[data-part="queue-empty"]')?.textContent).toContain("ndf queue --detach");
    expect(render(<QueueBand queue={empty} search="" session={true} />).host.textContent).toContain("キューはありません");
    // 画面から始めたセッションのコンテナでなければ、帯を出さない
    expect(render(<QueueBand queue={null} search="" session={false} />).host.textContent).toBe("");
  });
});

describe("実行の詳細", () => {
  it("工程の並び・状態・かかった時間・失敗した工程の出力の末尾・費用を出す", () => {
    const queue = queueOf({
      items: [item("#5", "stuck", { title: "一覧を直す" })],
      runs: [
        run(5, "stopped", {
          usd: 2,
          steps: [
            { id: "build", label: "コードを書く", state: "done", seconds: 600, retries: 0, output: null },
            { id: "check", label: "検査する", state: "failed", seconds: 412, retries: 3, output: { text: "1 failed, 210 passed", truncated: true } },
            { id: "pr", label: "PR を作る", state: "pending", seconds: null, retries: 0, output: null },
            { id: "next", label: "新しい工程", state: "brand_new", seconds: null, retries: 0, output: null },
          ],
        }),
      ],
    });
    const { host } = render(<RunDetailBody queue={queue} repo="acme-app" issue={5} search="?panel=run" />);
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
    expect(host.textContent).toContain("$2.00");
  });

  it("キューに無い実行を指したら、無いと出す", () => {
    const { host } = render(<RunDetailBody queue={queueOf()} repo="acme-app" issue={404} search="" />);
    expect(host.textContent).toContain("セッションのキューにありません");
  });
});
