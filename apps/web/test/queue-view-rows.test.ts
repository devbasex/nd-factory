import { describe, expect, it } from "vitest";
import {
  askingOf,
  failuresOf,
  type QueueItem,
  type QueueRow,
  type QueueRun,
  type SessionQueue,
} from "../src/screens/local/queue-view.ts";

// 現状固定テスト（#1384 のリファクタリング）: 失敗・中断の行と承認待ちの行が、キューの項目から作る値と鍵の並びを固定する。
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
    expect(JSON.stringify(failuresOf(rowOf(queue)))).toBe(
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
          askedAt: null,
          github: null,
          refereeHeld: false,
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
          askedAt: null,
          github: null,
          refereeHeld: false,
        },
      ]),
    );
  });

  it("承認待ちの行は、値と鍵の並びが変わらない", () => {
    const queue = queueOf({
      items: [
        item("#6", "asking", {
          title: "本番へ出す",
          reason: "本番へのマージの承認を待っている",
        }),
      ],
      runs: [run(7, "asking", { reason: "設計の承認" })],
    });
    expect(JSON.stringify(askingOf(rowOf(queue)))).toBe(
      JSON.stringify([
        {
          machine_id: "mch_1",
          session_id: "ses_1",
          repo: "acme-app",
          name: "#6",
          title: "本番へ出す",
          issue: 6,
          reason: "本番へのマージの承認を待っている",
          since: null,
          item: {
            repo: "acme-app",
            name: "#6",
            reason: "本番へのマージの承認を待っている",
          },
        },
      ]),
    );
  });
});
