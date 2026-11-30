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
