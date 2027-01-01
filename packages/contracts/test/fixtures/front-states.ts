import type { LocalSessionStatus } from "../../src/local-session-status.ts";
import type { SessionQueue } from "../../src/rows/local/session-queues.ts";

// 照らしの要約値のテストに使う、すべての項目を持つ会話の状態と計画。足りない項目は front-states.test.ts が落とす

const AT = "2026-12-31T00:00:00.000Z";
const tracker = { kind: "redmine", url: "https://redmine.example.com/projects/web" } as const;
const talk = { form: "code", session: "talk-1", steps: ["implement"], steps_rest: 1, started_at: AT, ended_at: AT, keep_until: AT, transcript: true, fallback: "summary", outside: true as const };

export const FULL_STATUS: LocalSessionStatus = {
  schema: 1,
  updated_at: AT,
  model: { id: "claude-opus-5-6", display_name: "Opus 5.6" },
  effort: "high",
  context: { used_tokens: 1_000, used_percentage: 12.5, window_size: 200_000, decide_from: 400_000, limit: 450_000 },
  usd_metered: 0.1,
  rate_limits: { five_hour_used_percentage: 10.1, seven_day_used_percentage: 20 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme/web", branch: "main", commit: "a1b2c3d", tracker },
  account_label: "g1",
};

export const FULL_QUEUE: SessionQueue = {
  command: "supervisor",
  status_version: "1",
  unread: true,
  state: "running",
  concurrency: 5,
  running: 1,
  items: [
    {
      kind: "issue",
      repo: "web",
      name: "#1",
      result: "waiting",
      reason: "ほかの Issue を待っている",
      title: "作業の題",
      title_missing: "auth",
      position: 1,
      start_position: 2,
      waits: [{ kind: "issue", issues: [{ repo: "acme/web", number: 2 }], issues_rest: 1 }],
      github: "acme/web",
      tracker,
      since: AT,
      verifies: [3],
      holder: { step: "merge" },
      operation: { step: { number: 1, who: "person", text: "設定を変える", why: "権限が要る" }, together: [4] },
      release_progress: { step: "build", version: "1.2.3", pr: 5, started_at: AT },
      rest: { verifies: 1, waits: 1, together: 1 },
      slot: "holding",
      merge_phase: "waiting",
    },
  ],
  omitted: [{ repo: "web", result: "waiting", verifies: true, count: 2 }],
  runs: [
    {
      repo: "web",
      github: "acme/web",
      tracker,
      issue: 10,
      title: "実行の題",
      title_missing: "connect",
      result: "running",
      step: "implement",
      reason: "テストが落ちた",
      position: 1,
      pr: 20,
      usd: 0.25,
      tokens: { used: 100, cache_read: 50 },
      usd_metered: 0.1,
      started_at: AT,
      updated_at: AT,
      steps: [{ id: "implement", label: "実装する", state: "done", seconds: 60, retries: 1, output: { text: "済んだ", truncated: true } }],
      steps_rest: 1,
      steps_missing: "not_read",
      talks: [talk],
      talks_rest: 1,
      interrupted: true,
      continue_problem: "続きを始められない",
      settled: false,
      held: true,
      since: AT,
      slot: "holding",
      merge_phase: "waiting",
    },
  ],
  talks: [talk],
  order: true,
  outside_assignee: { none: 1, others: 2 },
  outside: 3,
  sub_patrols: [{ repository: "acme/docs", times: [{ kind: "release", triggers: [{ trigger: "interval", every: 10, at: AT, left: 3 }] }] }],
  sub_problems: [{ repository: "acme/docs", code: "clone_failed", at: AT }],
  delivery_flows: [
    { kind: "measured", repo: "acme/web", week: "2026-W52", compared_with: "2026-W51", merged: 3, pr_to_merge_seconds: 10.5, pr_to_merge_change: -1.5, reverted: 1, reverted_change: 1, worse: true, grown: { wait: "ci", seconds: 2.5 } },
    { kind: "not_shown", repo: "acme/docs", week: null, reason: "few" },
  ],
  rest: { items: 1, runs: 1, repositories: 1, talks: 1, sub_patrols: 1 },
} as SessionQueue;
