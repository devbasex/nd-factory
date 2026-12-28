// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import type { QueueItem, QueueRun, SessionQueue } from "../src/screens/local/queue-view.ts";
import { render, unmountAll } from "./support/render.tsx";

// 現状固定（#3300）。進捗の行の状況の文と実行の詳細を、関数に分ける前の出力で固定する。値はどれも作り物

afterEach(unmountAll);

const NOW = Date.parse("2026-01-02T23:30:00.000Z");
const [STARTED, UPDATED] = ["2026-01-02T22:00:00.000Z", "2026-01-02T23:00:00.000Z"];
// どの場合も、Issue #1 の計画の行と実行の 1 組だけを使う
const plan = (result: string, over: Partial<QueueItem> = {}): QueueItem => ({ waits: null, position: null, title: null, reason: null, result, name: "#1", repo: "acme-app", kind: "issue", ...over });
const ran = (result: string, over: Partial<QueueRun> = {}): QueueRun => ({ steps: null, updated_at: UPDATED, started_at: STARTED, usd: 0.5, pr: null, reason: null, step: "build", result, issue: 1, repo: "acme-app", ...over });
const queueOf = (over: Partial<SessionQueue>): SessionQueue => ({ runs: [], items: [], running: null, concurrency: 2, state: "running", status_version: "1", ...over });
const row = (host: HTMLElement) => host.querySelector('[data-entry="acme-app/#1"]');
/** 行のラベルの欄のツールチップ（元の状況の文） */
const line = (host: HTMLElement) => row(host)?.querySelector('[data-line="state"]')?.closest("[title]")?.getAttribute("title");

describe("行の状況の文と、実行の詳細の並び（#3300）", () => {
  const steps = [
    { id: "build", label: "コードを書く", state: "done", seconds: 600, retries: 0, output: null },
    { id: "check", label: "検査する", state: "running", seconds: null, retries: 1, output: null },
  ];
  const slot = [{ kind: "slot", issues: [] }];
  const blockedBy = [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 2 }] }];
  const cases: [string, string, Partial<SessionQueue>, string][] = [
    ["工程の並びのある失敗", "failed", { items: [plan("stuck")], runs: [ran("stopped", { step: "check", steps })] }, "検査する で停止 ・ 2 / 2"],
    ["工程の名前だけの失敗", "failed", { items: [plan("stuck")], runs: [ran("stopped", { step: "check" })] }, "check で停止"],
    ["レフェリーが受け持つ失敗", "failed", { items: [plan("stuck", { since: "2026-01-02T23:25:00.000Z" })], runs: [ran("stopped", { step: "check", steps, settled: false })] }, "レフェリーが対応中 ・ 検査する で停止 ・ 2 / 2"],
    ["実行の無い失敗", "failed", { items: [plan("stuck")] }, "失敗"],
    ["中断", "paused", { state: "paused", items: [plan("running")], runs: [ran("running", { step: "check", steps })] }, "検査する で停止"],
    ["実行の無い中断", "paused", { state: "paused", items: [plan("running")] }, "中断"],
    ["実行中", "running", { items: [plan("running")], runs: [ran("running", { step: "check", steps })] }, "検査する ・ 2 / 2"],
    ["実行の届いていない実行中", "running", { items: [plan("running")] }, "実行中"],
    ["始まる順番の付いた順番待ち", "waiting", { items: [plan("queued", { position: 1, waits: slot })] }, "1 番目"],
    ["順番の無い順番待ち", "waiting", { items: [plan("queued", { waits: slot })] }, "スロットが空けば開始"],
    ["知らない理由の順番待ち", "waiting", { items: [plan("queued", { waits: [{ kind: "brand_new_wait", issues: [] }] })] }, "brand_new_wait"],
    ["理由の無い順番待ち", "waiting", { items: [plan("queued")] }, "順番待ち"],
    ["先の Issue を待つ", "blocked", { items: [plan("blocked", { waits: [...slot, ...blockedBy] })] }, "acme/app#2 の完了を待っています"],
    ["着手の条件待ち", "waiting_on", { items: [plan("waiting_on", { reason: "acme/app#3 が閉じる" })] }, "着手の条件待ち ・ acme/app#3 が閉じる"],
    ["運用の作業中", "handed", { items: [plan("handed")] }, "運用の作業中"],
    ["確認待ち", "verifying", { items: [plan("verifying")] }, "確認待ち"],
    ["知らない状態", "other", { items: [plan("brand_new_state")] }, "brand_new_state"],
    ["済み", "done", { runs: [ran("done")] }, "完了"],
  ];
  it.each(cases)("%sの行の状況の文", (_name, group, over, text) => {
    const { host } = render(<QueuePanelBody queue={queueOf(over)} receivedAt={null} halted={false} search="" now={NOW} />);
    expect([row(host)?.getAttribute("data-group"), line(host)]).toEqual([group, text]);
  });

  it("実行の詳細は、状態・PR・トークン量・費用・始めた時刻・更新の時刻を 1 行に並べ、その下に理由と工程を出す", () => {
    const queue = queueOf({
      items: [plan("stuck", { title: "一覧を直す", reason: "検査が落ちた" })],
      runs: [ran("stopped", { step: "check", steps, pr: 12, reason: "検査が落ちた", usd_metered: 0.12, tokens: { used: 950_000, cache_read: 0 } })],
    });
    const { host } = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#1" search="" now={NOW} />, createI18n("ja", "UTC", () => NOW));
    const detail = host.querySelector('[data-part="run-detail"]')!;
    expect([...detail.children].map((e) => [e.tagName, e.className, e.getAttribute("data-part")])).toEqual([
      ["DIV", "nd-back-head", null],
      ["P", "nd-local-meta", null],
      ["P", "nd-run-reason", null],
      ["SECTION", "", null],
    ]);
    expect([...detail.querySelector(".nd-local-meta")!.children].map((e) => [e.className, e.getAttribute("data-part"), e.textContent])).toEqual([
      ["nd-note", null, "acme-app"],
      ["nd-badge", null, "✕失敗"],
      ["", "run-pr", "PR #12"],
      ["", "run-tokens", "950k トークン（ほかにキャッシュの読み取り 0）"],
      ["", null, "費用 $0.12"],
      ["nd-note", null, "開始日時 1 時間前"],
      ["nd-note", null, "最終更新 30 分前"],
    ]);
    expect([...detail.querySelectorAll("[data-step]")].map((e) => [...e.querySelectorAll(".nd-local-meta > *")].map((c) => c.textContent))).toEqual([
      ["build", "コードを書く", "完了", "10 分 0 秒"],
      ["check", "検査する", "実行中", "やり直し 1 回"],
    ]);
  });
});
