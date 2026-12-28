import { describe, expect, it } from "vitest";
import {
  failuresOf,
  GROUPS,
  type QueueItem,
  type QueueRow,
  type QueueRun,
  type SessionQueue,
  queueView,
} from "../src/screens/local/queue-view.ts";

// 現状固定テスト（#1384 のリファクタリング）: 失敗・中断の行が、キューの項目から作る値と鍵の並びを固定する。
// 期待値は今の実装の出力。仕様のテストは queue-panel.test.tsx と bell.test.tsx にある。値はどれも作り物

const item = (
  name: string,
  result: string,
  over: Partial<QueueItem> = {},
): QueueItem => ({
  kind: "issue",
  repo: "acme-app",
  name,
  result,
  reason: null,
  title: null,
  position: null,
  waits: null,
  ...over,
});
const run = (
  issue: number,
  result: string,
  over: Partial<QueueRun> = {},
): QueueRun => ({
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
const queueOf = (over: Partial<SessionQueue> = {}): SessionQueue => ({
  status_version: "1",
  state: "running",
  concurrency: 2,
  running: null,
  items: [],
  runs: [],
  ...over,
});
const rowOf = (queue: SessionQueue) =>
  ({
    machine_id: "mch_1",
    session_id: "ses_1",
    queue,
    received_at: "2026-01-02T23:00:00.000Z",
  }) as unknown as QueueRow;

describe("キューの項目から作る行（現状固定）", () => {
  it("失敗と中断の行は、値と鍵の並びが変わらない", () => {
    const queue = queueOf({
      items: [
        item("#5", "escalated", {
          title: "ログインを直す",
          reason:
            "止まりが直らない（build: 検査が 3 回落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった",
        }),
      ],
      runs: [run(6, "lost", { reason: "消えた" })],
    });
    expect(JSON.stringify(failuresOf(rowOf(queue), false, Date.parse("2026-01-02T23:30:00.000Z")))).toBe(
      JSON.stringify([
        {
          machine_id: "mch_1",
          session_id: "ses_1",
          repo: "acme-app",
          name: "#5",
          title: "ログインを直す",
          issue: 5,
          reason:
            "止まりが直らない（build: 検査が 3 回落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった",
          interrupted: null,
          step: null,
          since: null,
          run: null,
          item: {
            repo: "acme-app",
            name: "#5",
            reason:
              "止まりが直らない（build: 検査が 3 回落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった",
          },
          continueProblem: null,
          waits: [],
          settled: false,
          github: null,
          held: true,
          escalated: null,
          orphan: false,
          login: false,
        },
        {
          machine_id: "mch_1",
          session_id: "ses_1",
          repo: "acme-app",
          name: "#6",
          title: null,
          issue: 6,
          reason: "消えた",
          interrupted: "lost",
          step: "build",
          since: "2026-01-02T23:00:00.000Z",
          run: {
            updatedAt: "2026-01-02T23:00:00.000Z",
            stepId: "build",
            reason: "消えた",
          },
          item: null,
          continueProblem: null,
          waits: [],
          settled: false,
          github: null,
          held: true,
          escalated: null,
          orphan: false,
          login: false,
        },
      ]),
    );
  });

  // 項目の語・実行の有無・中断の有無ごとに、入る組と、行の値を固定する（#3129 のリファクタリング）
  const entriesOf = (queue: SessionQueue) => {
    const { groups } = queueView(queue);
    return GROUPS.flatMap((group) => groups[group].map((entry) => ({ in: group, ...entry })));
  };
  const linesOf = (queue: SessionQueue): string =>
    entriesOf(queue)
      .map(({ in: group, name, state, reason, title, start, mergePhase, orderable, login, owner, run: of }) => JSON.stringify({ group, name, state, reason, title, start, mergePhase, orderable, login, owner, run: of?.result ?? null }))
      .join("\n");
  const RESULTS = ["running", "queued", "blocked", "locked", "answered", "asking", "approval_held", "human_work", "waiting_on", "stuck", "repeated", "auth_stopped", "escalated", "まだ知らない語"];

  it("項目の語ごとに、入る組と文言が変わらない", () => {
    expect(linesOf(queueOf({ items: RESULTS.map((result, i) => item(`#${i + 1}`, result)) }))).toMatchInlineSnapshot(`
      "{"group":"failed","name":"#10","state":{"key":"local.queue.result.stuck"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"referee","run":null}
      {"group":"failed","name":"#11","state":{"key":"local.queue.result.repeated"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"conversation","run":null}
      {"group":"failed","name":"#12","state":{"key":"local.queue.result.auth_stopped"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":true,"owner":null,"run":null}
      {"group":"running","name":"#1","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"approval_held","name":"#7","state":{"key":"local.queue.result.approval_held"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"asking","name":"#6","state":{"key":"local.queue.result.asking"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"elsewhere","name":"#4","state":{"key":"local.queue.result.locked"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"#2","state":{"key":"local.queue.result.queued"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":true,"login":false,"owner":null,"run":null}
      {"group":"answered","name":"#5","state":{"key":"local.queue.result.answered"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"blocked","name":"#3","state":{"key":"local.queue.result.blocked"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting_on","name":"#9","state":{"key":"local.queue.result.waiting_on"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"human_work","name":"#8","state":{"key":"local.queue.result.human_work"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"other","name":"#13","state":{"text":"escalated"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"other","name":"#14","state":{"text":"まだ知らない語"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}"
    `);
  });

  it("Issue でない項目（リリースの判断・版上げのロック待ち）の組と文言が変わらない", () => {
    const items = ["asking", "running", "locked", "queued"].flatMap((result) => [item(`patch-${result}`, result, { kind: "release" }), item(`auth-${result}`, result, { kind: "auth" })]);
    expect(linesOf(queueOf({ items }))).toMatchInlineSnapshot(`
      "{"group":"running","name":"auth-running","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"ci_merge","name":"patch-running","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"asking","name":"patch-asking","state":{"key":"local.queue.result.release"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"asking","name":"auth-asking","state":{"key":"local.queue.result.asking"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"patch-locked","state":{"key":"local.queue.result.locked"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"auth-locked","state":{"key":"local.queue.result.locked"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"patch-queued","state":{"key":"local.queue.result.queued"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"auth-queued","state":{"key":"local.queue.result.queued"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}"
    `);
  });

  it("止まった Issue の続きを流した行と、マージの工程にいる行は、実行の値を使う", () => {
    const items = [item("#1", "stuck", { reason: "前の止まり" }), item("#2", "stuck", { reason: "前の止まり" }), item("#3", "stuck", { reason: "前の止まり" }), item("#7", "escalated", { reason: "止まりが直らない（build: 検査が落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった" }), item("#4", "running"), item("#5", "running", { slot: "held", merge_phase: "fixing" }), item("#6", "running", { slot: "freed" })];
    const runs = [run(1, "running", { reason: "続き", title: "実行の題" }), run(2, "queued", { reason: "続き" }), run(3, "stopped", { reason: "続き" }), run(4, "running", { step: "merge", merge_phase: "waiting_ci" }), run(5, "running", { step: "merge" }), run(6, "running")];
    expect(linesOf(queueOf({ items, runs }))).toMatchInlineSnapshot(`
      "{"group":"failed","name":"#3","state":{"key":"local.queue.result.stuck"},"reason":"前の止まり","title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"referee","run":"stopped"}
      {"group":"failed","name":"#7","state":{"key":"local.queue.result.escalated"},"reason":"止まりが直らない（build: 検査が落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった","title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"conversation","run":null}
      {"group":"running","name":"#1","state":{"key":"local.queue.result.running"},"reason":"続き","title":"実行の題","start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"referee","run":"running"}
      {"group":"running","name":"#5","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":"fixing","orderable":false,"login":false,"owner":null,"run":"running"}
      {"group":"ci_merge","name":"#4","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":"waiting_ci","orderable":false,"login":false,"owner":null,"run":"running"}
      {"group":"ci_merge","name":"#6","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":"running"}
      {"group":"waiting","name":"#2","state":{"key":"local.queue.result.queued"},"reason":"続き","title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":"referee","run":"queued"}"
    `);
  });

  it("計画が中断していれば、実行中の行を中断に置く。動いているリリースは止めない", () => {
    const items = [item("#1", "running"), item("#2", "queued"), item("patch", "running", { kind: "release" }), item("minor", "running", { kind: "release", release_progress: { step: "tag" } as unknown as NonNullable<QueueItem["release_progress"]> })];
    expect(linesOf(queueOf({ state: "paused", items }))).toMatchInlineSnapshot(`
      "{"group":"ci_merge","name":"minor","state":{"key":"local.queue.result.running"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"paused","name":"#1","state":{"key":"local.queue.result.paused"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"paused","name":"patch","state":{"key":"local.queue.result.paused"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":false,"login":false,"owner":null,"run":null}
      {"group":"waiting","name":"#2","state":{"key":"local.queue.result.queued"},"reason":null,"title":null,"start":null,"mergePhase":null,"orderable":true,"login":false,"owner":null,"run":null}"
    `);
  });

  it("項目が持つ値を先に使い、無ければ実行の値、どちらも無ければ null か空にする", () => {
    const facts = { title: "項目の題", github: "acme/item", position: 1, start_position: 2, since: "2026-01-02T21:00:00.000Z", verifies: [9], holder: { step: "build" }, waits: [{ kind: "blocked_by", issues: [{ repo: "acme-app", number: 3 }] }] } as unknown as Partial<QueueItem>;
    const items = [item("#1", "queued", facts), item("#2", "queued"), item("#3", "queued"), item("#4", "queued", { title_missing: "unread" } as unknown as Partial<QueueItem>)];
    const given = { title: "実行の題", github: "acme/run", position: 7 };
    const runs = [run(1, "queued", given), run(2, "queued", given), run(3, "queued", { title_missing: "missing" } as unknown as Partial<QueueRun>)];
    expect(entriesOf(queueOf({ items, runs })).map(({ run: _run, ...entry }) => JSON.stringify(entry)).join("\n")).toMatchInlineSnapshot(`
      "{"in":"waiting","key":"acme-app/#1","repo":"acme-app","github":"acme/item","redmine":null,"issue":1,"name":"#1","release":false,"title":"項目の題","titleMissing":null,"group":"waiting","state":{"key":"local.queue.result.queued"},"reason":null,"position":1,"start":2,"waits":[{"key":"local.queue.wait.blocked_by","issues":"#3"}],"interrupted":null,"since":"2026-01-02T21:00:00.000Z","planned":true,"waitKinds":["blocked_by"],"actionable":false,"owner":null,"holder":null,"escalated":null,"orphan":false,"login":false,"verifies":[9],"built":true,"orderable":true,"elsewhereStep":"build","mergePhase":null,"operation":null,"releaseProgress":null}
      {"in":"waiting","key":"acme-app/#2","repo":"acme-app","github":"acme/run","redmine":null,"issue":2,"name":"#2","release":false,"title":"実行の題","titleMissing":null,"group":"waiting","state":{"key":"local.queue.result.queued"},"reason":null,"position":7,"start":null,"waits":[],"interrupted":null,"since":null,"planned":true,"waitKinds":[],"actionable":false,"owner":null,"holder":null,"escalated":null,"orphan":false,"login":false,"verifies":null,"built":true,"orderable":true,"elsewhereStep":null,"mergePhase":null,"operation":null,"releaseProgress":null}
      {"in":"waiting","key":"acme-app/#3","repo":"acme-app","github":null,"redmine":null,"issue":3,"name":"#3","release":false,"title":null,"titleMissing":"missing","group":"waiting","state":{"key":"local.queue.result.queued"},"reason":null,"position":null,"start":null,"waits":[],"interrupted":null,"since":null,"planned":true,"waitKinds":[],"actionable":false,"owner":null,"holder":null,"escalated":null,"orphan":false,"login":false,"verifies":null,"built":true,"orderable":true,"elsewhereStep":null,"mergePhase":null,"operation":null,"releaseProgress":null}
      {"in":"waiting","key":"acme-app/#4","repo":"acme-app","github":null,"redmine":null,"issue":4,"name":"#4","release":false,"title":null,"titleMissing":"unread","group":"waiting","state":{"key":"local.queue.result.queued"},"reason":null,"position":null,"start":null,"waits":[],"interrupted":null,"since":null,"planned":true,"waitKinds":[],"actionable":false,"owner":null,"holder":null,"escalated":null,"orphan":false,"login":false,"verifies":null,"built":false,"orderable":true,"elsewhereStep":null,"mergePhase":null,"operation":null,"releaseProgress":null}"
    `);
  });
});
