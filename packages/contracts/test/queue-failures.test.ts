import { describe, expect, it } from "vitest";
import { askFixText, queueFailures } from "../src/queue-failures.ts";
import type { QueueItem, QueueRun, SessionQueue } from "../src/rows/local.ts";

// キューの失敗の見分け方と、会話へ送る対処の依頼の文（#1084）

const AT = "2026-01-02T12:00:00.000Z";
const item = (name: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "web", name, result: "stuck", reason: "検査が落ちた", title: null, position: null, waits: null, ...over });
// 止まった実行は、nd ランタイムが Issue と PR の状態を読めて、済んでいないと分かったもの（settled: false）を既定にする
const run = (issue: number, over: Partial<QueueRun> = {}): QueueRun => ({ repo: "web", issue, result: "stopped", step: "build", reason: "止まった", pr: null, usd: 0, started_at: null, updated_at: AT, steps: null, settled: false, ...over });
const queue = (items: QueueItem[], runs: QueueRun[]): SessionQueue => ({ status_version: "1", state: "running", concurrency: null, running: null, items, runs });

describe("キューの失敗", () => {
  it("失敗した項目と、キューに無い止まった実行を返す。項目の題が無ければ実行の題を使う", () => {
    const found = queueFailures(queue([item("#1", { result: "repeated" }), item("#2", { result: "auth_stopped", title: "題" })], [run(1, { title: "実行の題" }), run(3, { reason: "理由", continue_problem: "続きを始められない" })]));
    expect(found.map(({ name, title, reason }) => [name, title, reason])).toEqual([
      ["#1", "実行の題", "検査が落ちた"],
      ["#2", "題", "検査が落ちた"],
      ["#3", null, "続きを始められない"],
    ]);
  });

  it.each([
    ["失敗でない項目", queue([item("#1", { result: "running" })], [])],
    ["続きが流れ始めた項目", queue([item("#1")], [run(1, { result: "running" })])],
    ["先の Issue を待つだけの項目", queue([item("#1", { waits: [{ kind: "blocked_by", issues: [] }] })], [])],
    ["Issue が閉じた実行", queue([], [run(1, { settled: true })])],
    ["Issue と PR の状態をまだ読めていない実行（nd ランタイムの再起動の直後・状態を送らない前の nd ランタイム）", queue([], [run(1, { settled: undefined })])],
    ["状態をまだ読めていない実行を持つ失敗の項目", queue([item("#1")], [run(1, { settled: undefined })])],
    ["Issue が閉じた実行を持つ失敗の項目", queue([item("#1")], [run(1, { settled: true })])],
    ["他のマシンが受け持つ実行", queue([], [run(1, { step: "claim" })])],
    ["人が止めた実行", queue([], [run(1, { result: "stopped_by_user" })])],
  ])("%sは失敗にしない", (_name, value) => {
    expect(queueFailures(value)).toEqual([]);
  });

  it("状態を読む結果でない実行（終わった実行など）を持つ失敗の項目は、状態を待たずに失敗にする", () => {
    expect(queueFailures(queue([item("#1")], [run(1, { result: "done", settled: undefined })])).map(({ name }) => name)).toEqual(["#1"]);
  });

  it("失敗に、記録のあるリポジトリの GitHub の owner/name を添える。項目に無ければ実行から取る", () => {
    const found = queueFailures(queue([item("#1", { github: "acme/web" }), item("#2")], [run(2, { github: "acme/app" }), run(3, { repo: "-", github: "acme/main" })]));
    expect(found.map(({ name, github }) => [name, github])).toEqual([
      ["#1", "acme/web"],
      ["#2", "acme/app"],
      ["#3", "acme/main"],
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
});
