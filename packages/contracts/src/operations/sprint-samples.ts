import { PROJECT_A, SPRINT_A, uuid } from "./samples.ts";

// スプリントの詳細（R5）の見本。sprints.list の見本の先頭のスプリント（3 本のうち 1 本が終わった）のレーンと進捗の事象

// 承認の依頼と問いの見本（decisions.ts）が出したレーンと同じ ID を先頭に置く
const LANE_WEB = `lane_${uuid(0xd004)}`;
const LANE_UI = `lane_${uuid(0xd005)}`;
const LANE_DOCS = `lane_${uuid(0xd006)}`;

const lane = { project_id: PROJECT_A, sprint_id: SPRINT_A };

export const LANES = [
  {
    lane_id: LANE_WEB,
    ...lane,
    repository: "acme/web",
    state: "running" as const,
    phase: "実装",
    after: [],
    issues: [
      { issue: "acme/web#12", state: "running" as const },
      { issue: "acme/web#13", state: "waiting" as const },
    ],
    pull_request: { url: "https://github.com/acme/web/pull/14", ci: "pending" as const },
    updated_at: "2026-01-02T02:55:00.000Z",
  },
  {
    lane_id: LANE_UI,
    ...lane,
    repository: "acme/ui",
    state: "waiting" as const,
    phase: null,
    after: [LANE_WEB],
    issues: [{ issue: "acme/ui#7", state: "waiting" as const }],
    pull_request: null,
    updated_at: "2026-01-02T00:00:00.000Z",
  },
  {
    lane_id: LANE_DOCS,
    ...lane,
    repository: "acme/docs",
    state: "finished" as const,
    phase: null,
    after: [],
    issues: [{ issue: "acme/docs#3", state: "done" as const }],
    pull_request: { url: "https://github.com/acme/docs/pull/5", ci: "success" as const },
    updated_at: "2026-01-02T01:40:00.000Z",
  },
];

const KINDS = ["phase_started", "phase_finished", "segment_started", "segment_finished"] as const;
const SUMMARIES: Record<(typeof KINDS)[number], string> = {
  phase_started: "工程を始めました",
  phase_finished: "工程を終えました",
  segment_started: "区間を始めました",
  segment_finished: "区間を終えました",
};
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
    summary: SUMMARIES[kind],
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
    // 棚卸しの順位は先頭の 5 件だけが持つ
    rank: i < 5 ? i + 1 : null,
    updated_at: new Date(Date.UTC(2026, 0, 2, 3, 0) - i * 3_600_000).toISOString(),
  };
});
