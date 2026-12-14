import type { z } from "zod";
import type { laneIssueState, stopReason } from "../rows/sprints.ts";
import { PROJECT_A, SPRINT_A, uuid } from "./samples.ts";

type LaneIssueState = z.infer<typeof laneIssueState>;
type StopReason = z.infer<typeof stopReason>;

// スプリントの詳細（R5）の見本。sprints.list の見本の先頭のスプリント（3 本のうち 1 本が終わった）のレーンと進捗の事象

// 承認の依頼と問いの見本（decisions.ts）が出したレーンと同じ ID を先頭に置く
const LANE_WEB = `lane_${uuid(0xd004)}`;
const LANE_UI = `lane_${uuid(0xd005)}`;
const LANE_DOCS = `lane_${uuid(0xd006)}`;

const lane = { project_id: PROJECT_A, sprint_id: SPRINT_A };

type IssueSample = {
  issue: string;
  state: LaneIssueState;
  step: string | null;
  pull_request: string | null;
  stop_reason: StopReason | null;
  stop_text: string | null;
  stop_config_dir: string | null;
  stop_resets_at: string | null;
  unmet: string[];
  unreadable: string | null;
  attach: string | null;
  usd: { amount_minor: number; currency: string } | null;
};

export const laneIssueSample = (issue: string, state: LaneIssueState, over: Partial<IssueSample> = {}): IssueSample => ({
  issue,
  state,
  step: null,
  pull_request: null,
  stop_reason: null,
  stop_text: null,
  stop_config_dir: null,
  stop_resets_at: null,
  unmet: [],
  unreadable: null,
  attach: null,
  usd: null,
  ...over,
});

const usd = (amount_minor: number) => ({ amount_minor, currency: "USD" });
const still = { stop_reason: null, status_unreadable: false, offline_since: null, canceling: false, can_resume: false, version: 1 };

export const LANES = [
  {
    lane_id: LANE_WEB,
    ...lane,
    ...still,
    repository: "acme/web",
    state: "running" as const,
    phase: "implement",
    after: [],
    issues: [
      laneIssueSample("acme/web#12", "running", { step: "implement", pull_request: "https://github.com/acme/web/pull/14", attach: "tmux -L ndf attach -t acme-web", usd: usd(125) }),
      laneIssueSample("acme/web#13", "waiting"),
    ],
    updated_at: "2026-01-02T02:55:00.000Z",
  },
  {
    lane_id: LANE_UI,
    ...lane,
    ...still,
    repository: "acme/ui",
    state: "waiting" as const,
    phase: null,
    after: [LANE_WEB],
    issues: [laneIssueSample("acme/ui#7", "waiting")],
    updated_at: "2026-01-02T00:00:00.000Z",
  },
  {
    lane_id: LANE_DOCS,
    ...lane,
    ...still,
    repository: "acme/docs",
    state: "finished" as const,
    phase: null,
    after: [],
    issues: [laneIssueSample("acme/docs#3", "partial", { pull_request: "https://github.com/acme/docs/pull/5", unmet: ["実機で確かめる"], usd: usd(180) })],
    updated_at: "2026-01-02T01:40:00.000Z",
  },
  {
    lane_id: `lane_${uuid(0xd007)}`,
    ...lane,
    ...still,
    repository: "acme/api",
    state: "stopped" as const,
    phase: "review",
    after: [],
    issues: [laneIssueSample("acme/api#9", "stopped", { step: "review", stop_reason: "run_stopped", stop_text: "レビューの指摘が残った", usd: usd(90) })],
    stop_reason: "run_stopped" as const,
    can_resume: true,
    updated_at: "2026-01-02T01:20:00.000Z",
  },
];

// 続きから流した後のレーン
export const RESUMED_LANE = { ...LANES[3]!, state: "waiting" as const, issues: [laneIssueSample("acme/api#9", "waiting", { step: "review", usd: usd(90) })], stop_reason: null, can_resume: false, version: 2 };

const KINDS = ["running", "assigned", "waiting_human", "done"] as const;
const START = Date.parse("2026-01-02T02:55:00.000Z");
const LANE_ORDER = [LANE_WEB, LANE_DOCS] as const;

// 新しい順の 50 件（最初のページ）。3 分おきに、2 本のレーンの事象を交互に置く
export const PROGRESS_EVENTS = Array.from({ length: 50 }, (_, i) => {
  const kind = KINDS[i % KINDS.length]!;
  return {
    ...lane,
    lane_id: LANE_ORDER[i % 2]!,
    seq: 100 - i,
    kind,
    occurred_at: new Date(START - i * 3 * 60_000).toISOString(),
    ...(kind === "assigned" ? { issue: null, step: null, pr: null } : { issue: i % 2 === 0 ? "acme/web#12" : "acme/docs#3", step: "implement", pr: 14 }),
  };
});

// 古い分の続きのカーソル（作り物の不透明な値）
export const PROGRESS_NEXT = "c-progress-2";

// ---- スプリントを始める（R4）の課題の候補 ----

// 課題の候補の 1 件。リポジトリごとに見出しを付けて出すので、リポジトリをまたいで並べる。
// 1 回に選べる上限（20 件）を超えて選べることを確かめるため、候補は 22 件にする
const CANDIDATE_REPOS = ["acme/web", "acme/ui", "acme/docs"] as const;
const CANDIDATE_TITLES = [
  "ログイン画面の文言を直す",
  "検索の結果を並べ替える",
  "通知の設定を足す",
  "一覧の読み込みを速くする",
  "エラーの表示をそろえる",
  "設定の画面に説明を足す",
  "古い API の呼び出しを外す",
  "テストの待ちを減らす",
];

export const CANDIDATES = Array.from({ length: 22 }, (_, i) => {
  const repository = CANDIDATE_REPOS[i % CANDIDATE_REPOS.length]!;
  const number = 40 + i;
  return {
    project_id: PROJECT_A,
    repository,
    issue: `${repository}#${number}`,
    number,
    title: CANDIDATE_TITLES[i % CANDIDATE_TITLES.length]!,
    url: `https://github.com/${repository}/issues/${number}`,
    author: "acme-dev",
    milestone: i % 4 === 3 ? null : `0${(i % 4) + 1}. 作り物の段階`,
    // 棚卸しの順位は先頭の 5 件だけが持つ
    rank: i < 5 ? i + 1 : null,
    updated_at: new Date(Date.UTC(2026, 0, 2, 3, 0) - i * 3_600_000).toISOString(),
  };
});
