import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { identifier, inference, place, reasonCode, uuid as uuidValue } from "../rows/common.ts";
import { sprintState } from "../rows/sprints.ts";
import { githubIssueRef, githubRepo } from "../values.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem, sprintScopeItem } from "./paging.ts";
import { byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, SPRINT_A, uuid } from "./samples.ts";
import { LANES, PROGRESS_EVENTS, PROGRESS_NEXT } from "./sprint-samples.ts";

// F7〜F10: 待ちの数・課題の候補・スプリント・レーン・進捗の事象（受け持つ子 #6）
const { read, write } = ownedBy("#6");

// 枠のバッジの数。認可で絞った後の集まりから数えた値で、プロジェクトごとの内訳を持たない（docs/design/api.md の「件数」）
const count = z.number().int().min(0);
const waitingCounts = okItem(
  z.strictObject({
    // 人を待つもの（承認の依頼と問い）の数
    waiting: count,
    // 止まったオーガナイザーの数
    stopped: count,
  }),
);

// スプリントの一覧の行。data.md のスプリントの列に、一覧の 1 行の項目（screens.md の「承認待ちの一覧」の動いているスプリント）の
// レーンの進み具合・今の工程・最終更新の時刻を足す
const at = z.iso.datetime();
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
  version: z.int().min(1),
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

// 取り消しの入力欄。理由は任意（docs/design/api.md の「承認する以外の答えの理由」）
const CANCEL_FIELDS = z.strictObject({ reason: z.string().min(1).max(10_000).optional() });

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
  read("issue_candidates.list", ["F8"]),
  write("sprints.create", ["F8"], "run", IDEMPOTENT),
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
    },
  }),
  read("sprints.get", ["F9"], {
    item: z.strictObject({ sprint_id: idOf("spr") }),
    result: okItem(sprintDetail),
    targetId: "sprint_id",
    examples: {
      normal: [one(DETAIL)],
      edge: [one({ ...DETAIL, title: "t".repeat(200), issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`), started_by_name: "n".repeat(100), phase: null })],
      after: { "sprints.cancel": [one({ ...DETAIL, state: "canceled", ended_at: "2026-01-02T03:00:00.000Z", end_reason: "canceled", version: 2 })] },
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
    item: itemWith(CANCEL_FIELDS, { sprint_id: idOf("spr"), version: z.int().min(1), idempotency_key: uuidValue }),
    result: okItem(z.strictObject({ sprint_id: idOf("spr"), state: sprintState, version: z.int().min(1) })),
    after: [{ read: "sprints.get", target: "item.sprint_id" }],
    examples: { normal: [one({ sprint_id: SPRINT_A, state: "canceled", version: 2 })], edge: [] },
  }),
] as const;
