import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { reasonCode } from "../rows/common.ts";
import { sprintState } from "../rows/sprints.ts";
import { githubIssueRef } from "../values.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, SPRINT_A, uuid } from "./samples.ts";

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
  read("sprints.get", ["F9"]),
  read("lanes.list", ["F9"]),
  read("progress_events.list", ["F9"]),
  write("sprints.cancel", ["F10"], "run", IDEMPOTENT),
] as const;
