import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { identifier, inference, place, reasonCode, uuid as uuidValue } from "../rows/common.ts";
import { sprintState } from "../rows/sprints.ts";
import { githubIssueRef, githubRepo } from "../values.ts";
import { at, REASON_FIELDS, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem, sprintScopeItem } from "./paging.ts";
import { byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, SPRINT_A, uuid } from "./samples.ts";
import { CANDIDATES, LANES, PROGRESS_EVENTS, PROGRESS_NEXT } from "./sprint-samples.ts";

// F7〜F10: 待ちの数・課題の候補・スプリント・レーン・進捗の事象（受け持つ子 #6）
const { read, write } = ownedBy("#6");

// 枠のバッジの数。認可で絞った後の集まりから数えた値で、プロジェクトごとの内訳を持たない（docs/nd-factory/detail/api.md の「7 つの出口での絞り方」）
const count = z.number().int().min(0);
const waitingCounts = okItem(
  z.strictObject({
    // 人を待つもの（承認の依頼と問い）の数
    waiting: count,
    // 止まったオーガナイザーの数
    stopped: count,
  }),
);

// スプリントの一覧の行。rows/sprints.ts のスプリントの列に、一覧の 1 行の項目（screens.md の「承認待ちの一覧」の動いているスプリント）の
// レーンの進み具合・今の工程・最終更新の時刻を足す
const sprintListRow = z.strictObject({
  sprint_id: idOf("spr"),
  project_id: idOf("prj"),
  title: z.string().min(1).max(200),
  issues: z.array(githubIssueRef).min(1).max(20),
  state: sprintState,
  // 始めた利用者（委任なら委任した人）と、オーガナイザーが始めたときのオーガナイザー
  started_by: idOf("usr"),
  organizer_id: idOf("org").nullable(),
  started_at: at,
  ended_at: at.nullable(),
  end_reason: reasonCode.nullable(),
  lanes: z.strictObject({ finished: count, total: count }),
  // 今の工程の名前（NDF の値のまま）。まだ無ければ空
  phase: z.string().min(1).max(100).nullable(),
  updated_at: at,
  version,
});
type SprintListRow = z.infer<typeof sprintListRow>;

const sprint = (id: string, over: Partial<SprintListRow>): SprintListRow => ({
  sprint_id: id,
  project_id: PROJECT_A,
  title: "ログイン画面の課題を進める",
  issues: ["acme/web#12"],
  state: "running",
  started_by: `usr_${uuid(0xb001)}`,
  organizer_id: null,
  started_at: "2026-01-02T00:00:00.000Z",
  ended_at: null,
  end_reason: null,
  lanes: { finished: 1, total: 3 },
  phase: "実装",
  updated_at: "2026-01-02T02:55:00.000Z",
  version: 1,
  ...over,
});

// 動いているもの・止まったもの・終わったもの（承認待ちの一覧は終わったものを出さない）
const SPRINTS: SprintListRow[] = [
  sprint(SPRINT_A, { organizer_id: ORG_ACTIVE }),
  sprint(`spr_${uuid(0xd011)}`, {
    title: "検索の索引を作り直す",
    issues: ["acme/web#20", "acme/web#21"],
    state: "stopped",
    lanes: { finished: 0, total: 2 },
    phase: "設計",
    updated_at: "2026-01-02T01:10:00.000Z",
  }),
  sprint(`spr_${uuid(0xd021)}`, {
    title: "通知の文言をそろえる",
    state: "finished",
    ended_at: "2026-01-01T12:00:00.000Z",
    lanes: { finished: 1, total: 1 },
    phase: null,
    updated_at: "2026-01-01T12:00:00.000Z",
  }),
  sprint(`spr_${uuid(0xd031)}`, {
    project_id: PROJECT_B,
    title: "請求の API の型を直す",
    issues: ["acme/api#34"],
    lanes: { finished: 2, total: 4 },
    phase: "コードレビュー",
    updated_at: "2026-01-02T02:20:00.000Z",
  }),
];

// ---- スプリントの詳細（R5） ----

const name = z.string().min(1).max(100);

// スプリントの 1 件。一覧の行に、実行の場所・推論の手段・始めた人の表示名を足す（screens.md の「スプリントの詳細」の見出し）
const sprintDetail = z.strictObject({ ...sprintListRow.shape, place, inference, started_by_name: name });
type SprintDetail = z.infer<typeof sprintDetail>;

const DETAIL: SprintDetail = { ...SPRINTS[0]!, place: "hosted", inference: "managed", started_by_name: "acme" };
const one = <T>(item: T) => ({ ok: true, item });

// レーンの状態。docs/design/execution.md の「レーンの状態」の 9 つを 1 つずつ値にし、まとめも読み替えもしない。
// 待ち（waiting）・割り当て済み（assigned）・動いている（running）・人を待つ（waiting_human）・休止（paused）・
// 上限の待ち（waiting_cap）・完了（finished）・失敗（failed）・取り消した（canceled）。終わりの状態は完了・失敗・取り消したの 3 つ
const laneState = z.enum(["waiting", "assigned", "running", "waiting_human", "paused", "waiting_cap", "finished", "failed", "canceled"]);
// レーンの中の課題ごとの状態。外した課題は dropped
const laneIssueState = z.enum(["waiting", "running", "done", "failed", "dropped"]);
const ci = z.enum(["success", "failure", "pending", "none"]);

// レーンの行。リポジトリごとに 1 行（screens.md の「スプリントの詳細」のレーン）。after は始めるのを待つレーン
const laneListRow = z.strictObject({
  lane_id: idOf("lane"),
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  repository: githubRepo,
  state: laneState,
  // 今の工程の名前（NDF の値のまま）。まだ無ければ空
  phase: z.string().min(1).max(100).nullable(),
  after: z.array(idOf("lane")).max(20),
  issues: z.array(z.strictObject({ issue: githubIssueRef, state: laneIssueState })).min(1).max(20),
  pull_request: z.strictObject({ url: z.string().regex(/^https:\/\/github\.com\//).max(300), ci }).nullable(),
  updated_at: at,
});

// 進捗の事象の行。新しい順。summary は 1 行の要約（redact を通した値から作る）
const progressEventListRow = z.strictObject({
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  seq: z.int().min(1),
  kind: identifier,
  occurred_at: at,
  summary: z.string().min(1).max(200),
});

// 1 つのスプリントの一覧のアイテム。読む範囲は project_ids の 1 つのプロジェクトの中の、sprint_id のスプリントだけ
const sprintPageItem = z.strictObject({ ...sprintScopeItem, ...pageItem });

// ---- スプリントを始める（R4） ----

// 課題の候補の行。プロジェクトに登録したリポジトリの開いている GitHub の課題（docs/design/execution.md の「スプリントを始める流れ」の段 1）。
// rank は NDF の棚卸しの順位で、無ければ null（画面は順位順、無ければ更新の新しい順に並べる）
const issueCandidateRow = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  issue: githubIssueRef,
  number: z.int().min(1),
  title: z.string().min(1).max(256),
  url: z.string().regex(/^https:\/\/github\.com\//).max(300),
  rank: z.int().min(1).nullable(),
  updated_at: at,
});

// 候補の絞り込みの入力欄（題と番号。screens.md の「スプリントを始める」）
const CANDIDATE_FIELDS = z.strictObject({ query: z.string().min(1).max(100).optional() });

// 1 回に始められる課題の数（screens.md の「スプリントを始める」の課題の上限）
const START_ISSUES_MAX = 20;

// 始めるの入力欄。issues は選んだ課題（1〜20 件）、lanes はレーンの間の順（after は前に終わっているべきレーンのリポジトリ）。
// lanes を省くか after を空にしたレーンは並列に動く。輪になる順は API が 400 item_invalid で拒む
const START_FIELDS = z.strictObject({
  issues: z.array(githubIssueRef).min(1).max(START_ISSUES_MAX),
  lanes: z
    .array(z.strictObject({ repository: githubRepo, after: z.array(githubRepo).max(START_ISSUES_MAX) }))
    .max(START_ISSUES_MAX)
    .optional(),
});

// 始めた後のスプリント。成功の結果の k 件目と、sprints.list・sprints.get の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_SPRINTS = Array.from({ length: AFTER_ROWS }, (_, k) =>
  sprint(`spr_${uuid(0xd101 + k)}`, {
    title: "選んだ課題を進める",
    issues: ["acme/web#40"],
    started_at: "2026-01-02T03:00:00.000Z",
    lanes: { finished: 0, total: 1 },
    phase: null,
    updated_at: "2026-01-02T03:00:00.000Z",
  }),
);

// 取り消しの入力欄。理由は任意（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」）
const CANCEL_FIELDS = REASON_FIELDS;

export const SPRINT_OPERATIONS = [
  read("waiting_counts.get", ["F7", "F14"], {
    item: z.strictObject({}),
    result: waitingCounts,
    examples: {
      normal: [{ ok: true, item: { waiting: 2, stopped: 1 } }],
      // 枠は 99 を超えると 99+ にする
      edge: [{ ok: true, item: { waiting: 100, stopped: 0 } }],
      empty: { ok: true, item: { waiting: 0, stopped: 0 } },
    },
  }),
  read("issue_candidates.list", ["F8"], {
    fields: CANDIDATE_FIELDS,
    item: itemWith(CANDIDATE_FIELDS, { project_id: idOf("prj"), ...pageItem }),
    result: okList(issueCandidateRow),
    // 行はプロジェクトの ID も持つので、行自身の ID の項目を示す
    rowId: "issue",
    examples: {
      normal: [list(CANDIDATES)],
      edge: [list([{ ...CANDIDATES[0]!, title: "t".repeat(256), rank: null }])],
    },
  }),
  write("sprints.create", ["F8"], "run", IDEMPOTENT, {
    fields: START_FIELDS,
    item: itemWith(START_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ sprint_id: idOf("spr"), project_id: idOf("prj") })),
    after: [
      { read: "sprints.list", target: "result.item.sprint_id" },
      { read: "sprints.get", target: "result.item.sprint_id" },
    ],
    // 使える量の判定の理由は権限の喪失を示さない（docs/nd-factory/detail/contracts.md の「エラーの形」）。
    // 割り当ての移しと資格情報の差し替えの間は 409（I20）
    reasons: [
      { code: "monthly_cap_reached", status: 403, when: "always", keepsAccess: true },
      { code: "place_not_allowed", status: 403, when: "always", keepsAccess: true },
      { code: "inference_not_allowed", status: 403, when: "always", keepsAccess: true },
      { code: "currency_mismatch", status: 403, when: "always", keepsAccess: true },
      { code: "project_transfer_in_progress", status: 409, when: "always" },
      { code: "credential_rotation_in_progress", status: 409, when: "always" },
    ],
    examples: {
      normal: CREATED_SPRINTS.map((s) => one({ sprint_id: s.sprint_id, project_id: s.project_id })),
      edge: [],
    },
  }),
  read("sprints.list", ["F7", "F9"], {
    // states は読む状態の絞り込み。承認待ちの一覧は running と stopped を指して、プロジェクトごとに読む
    item: z.strictObject({ states: z.array(sprintState).min(1).optional(), ...projectsItem, ...pageItem }),
    result: okList(sprintListRow),
    // 行はプロジェクトとオーガナイザーの ID も持つので、行自身の ID の項目を示す
    rowId: "sprint_id",
    examples: {
      normal: [list(SPRINTS)],
      edge: [
        list([
          sprint(SPRINT_A, {
            title: "t".repeat(200),
            issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`),
            lanes: { finished: 20, total: 20 },
            phase: null,
          }),
        ]),
      ],
      byProject: byProject(SPRINTS),
      after: { "sprints.create": CREATED_SPRINTS },
    },
  }),
  read("sprints.get", ["F9"], {
    item: z.strictObject({ sprint_id: idOf("spr") }),
    result: okItem(sprintDetail),
    targetId: "sprint_id",
    examples: {
      normal: [one(DETAIL)],
      edge: [one({ ...DETAIL, title: "t".repeat(200), issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`), started_by_name: "n".repeat(100), phase: null })],
      after: {
        "sprints.create": CREATED_SPRINTS.map((s) => one({ ...DETAIL, ...s })),
        "sprints.cancel": [one({ ...DETAIL, state: "canceled", ended_at: "2026-01-02T03:00:00.000Z", end_reason: "canceled", version: 2 })],
      },
    },
  }),
  read("lanes.list", ["F9"], {
    item: sprintPageItem,
    result: okList(laneListRow),
    rowId: "lane_id",
    examples: {
      normal: [list(LANES)],
      edge: [
        list([
          {
            ...LANES[0]!,
            phase: null,
            after: Array.from({ length: 20 }, (_, i) => `lane_${uuid(0xe100 + i)}`),
            issues: Array.from({ length: 20 }, (_, i) => ({ issue: `acme/web#${i + 1}`, state: "waiting" as const })),
            pull_request: null,
          },
        ]),
      ],
    },
  }),
  read("progress_events.list", ["F9"], {
    item: sprintPageItem,
    result: okList(progressEventListRow),
    examples: {
      normal: [{ ok: true, items: PROGRESS_EVENTS, next_cursor: PROGRESS_NEXT }],
      edge: [list([{ ...PROGRESS_EVENTS[0]!, summary: "s".repeat(200) }])],
    },
  }),
  write("sprints.cancel", ["F10"], "run", IDEMPOTENT, {
    fields: CANCEL_FIELDS,
    item: itemWith(CANCEL_FIELDS, { sprint_id: idOf("spr"), version, idempotency_key: uuidValue }),
    sameTarget: ["sprint_id"],
    result: okItem(z.strictObject({ sprint_id: idOf("spr"), state: sprintState, version })),
    after: [{ read: "sprints.get", target: "item.sprint_id" }],
    examples: { normal: [one({ sprint_id: SPRINT_A, state: "canceled", version: 2 })], edge: [] },
  }),
] as const;
