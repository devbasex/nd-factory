import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { inference, place, reasonCode, uuid as uuidValue } from "../rows/common.ts";
import { progressEventKind } from "../rows/events.ts";
import { ATTACH_MAX, CONFIG_DIR_MAX, ISSUE_RESULT, ISSUE_STEP, issueUnmet, laneIssueState, laneState, SPRINT_ISSUES_MAX, sprintState, STOP_TEXT_MAX, stopReason } from "../rows/sprints.ts";
import { githubIssueRef, githubRepo, money } from "../values.ts";
import { at, REASON_FIELDS, version } from "./fields.ts";
import { TEAM_NOT_ENABLED } from "./machines.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem, sprintScopeItem } from "./paging.ts";
import { byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, SPRINT_A, uuid } from "./samples.ts";
import { CANDIDATES, laneIssueSample, LANES, RESUMED_LANE, PROGRESS_EVENTS, PROGRESS_NEXT } from "./sprint-samples.ts";

// F7〜F10: 待ちの数・課題の候補・スプリント・レーン・進捗の事象と、止まったレーンを続きから流す操作（受け持つ子 #6）
const { read, write, human } = ownedBy("#6");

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

// スプリントの一覧の行。rows/sprints.ts のスプリントの列に、一覧の 1 行の項目（画面の「承認待ちの一覧」の動いているスプリント）の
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
  // failed は失敗したレーンの数
  lanes: z.strictObject({ finished: count, failed: count, total: count }),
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
  lanes: { finished: 1, failed: 0, total: 3 },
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
    lanes: { finished: 0, failed: 0, total: 2 },
    phase: "設計",
    updated_at: "2026-01-02T01:10:00.000Z",
  }),
  sprint(`spr_${uuid(0xd021)}`, {
    title: "通知の文言をそろえる",
    state: "finished",
    ended_at: "2026-01-01T12:00:00.000Z",
    lanes: { finished: 1, failed: 0, total: 1 },
    phase: null,
    updated_at: "2026-01-01T12:00:00.000Z",
  }),
  sprint(`spr_${uuid(0xd031)}`, {
    project_id: PROJECT_B,
    title: "請求の API の型を直す",
    issues: ["acme/api#34"],
    lanes: { finished: 2, failed: 0, total: 4 },
    phase: "コードレビュー",
    updated_at: "2026-01-02T02:20:00.000Z",
  }),
];

// ---- スプリントの詳細（R5） ----

const name = z.string().min(1).max(100);
const githubUrl = z.string().regex(/^https:\/\/github\.com\//).max(300);

// スプリントの 1 件。一覧の行に、実行の場所・推論の手段（手元のマシンなら null）・始めた人の表示名を足す（画面の「スプリントの詳細」の見出し）
const sprintDetail = z.strictObject({ ...sprintListRow.shape, place, inference: inference.nullable(), started_by_name: name });
type SprintDetail = z.infer<typeof sprintDetail>;

const DETAIL: SprintDetail = { ...SPRINTS[0]!, place: "machine", inference: null, started_by_name: "acme" };
const one = <T>(item: T) => ({ ok: true, item });

// レーンの課題。unreadable は訳せなかった NDF の値で、そのとき state は前のまま（I6）。
// stop_text（止まった理由の文）は、マシンの持ち主本人のログインにだけ返し、ほかの主体には null を返す。
// usd は NDF が見積もった累計の参考の額で、請求の額ではない
const laneIssueRow = z.strictObject({
  issue: githubIssueRef,
  state: laneIssueState,
  step: ISSUE_STEP.nullable(),
  pull_request: githubUrl.nullable(),
  stop_reason: stopReason.nullable(),
  stop_text: z.string().max(STOP_TEXT_MAX).nullable(),
  // 見ていた Claude の設定のディレクトリと、利用上限の戻る時刻。マシンの持ち主本人のログインにだけ返す
  stop_config_dir: z.string().max(CONFIG_DIR_MAX).nullable(),
  stop_resets_at: at.nullable(),
  unmet: issueUnmet,
  unreadable: ISSUE_RESULT.nullable(),
  // 動いているか、入力を待っている画面に端末からつなぐコマンド。マシンの持ち主本人のログインにだけ返す
  attach: z.string().max(ATTACH_MAX).nullable(),
  usd: money.nullable(),
});

// レーンの行。リポジトリごとに 1 行（画面の「スプリントの詳細」のレーン）。after は始めるのを待つレーン
const laneListRow = z.strictObject({
  lane_id: idOf("lane"),
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  repository: githubRepo,
  state: laneState,
  // 今の工程の名前（NDF の値のまま）。まだ無ければ空
  phase: ISSUE_STEP.nullable(),
  after: z.array(idOf("lane")).max(SPRINT_ISSUES_MAX),
  issues: z.array(laneIssueRow).min(1).max(SPRINT_ISSUES_MAX),
  stop_reason: stopReason.nullable(),
  // 知らない形の版の進みを受けていて、状態が新しくない
  status_unreadable: z.boolean(),
  // マシンと 600 秒つながらないとき、最後に届いた時刻。状態は変えない
  offline_since: at.nullable(),
  // 取り消しを求めて、マシンで止まるのを待っている
  canceling: z.boolean(),
  // 呼んだ人が続きから流せるか。続ける操作をやめたので（#632 の段 2）、いつも偽を返す。前の画面が読むので、廃止の最後の段まで項目を残す
  can_resume: z.boolean(),
  updated_at: at,
  version,
});

// 進捗の事象の行。新しい順。seq はスプリントの中の連番。文は画面が種類から作る
const progressEventListRow = z.strictObject({
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  seq: z.int().min(1),
  kind: progressEventKind,
  occurred_at: at,
  // 課題の事象だけが持つ
  issue: githubIssueRef.nullable(),
  step: ISSUE_STEP.nullable(),
  pr: z.int().min(1).nullable(),
});

// 1 つのスプリントの一覧のアイテム。読む範囲は project_ids の 1 つのプロジェクトの中の、sprint_id のスプリントだけ
const sprintPageItem = z.strictObject({ ...sprintScopeItem, ...pageItem });

// ---- スプリントを始める（R4） ----

// 課題の候補の行。プロジェクトに登録したリポジトリの開いている GitHub の課題（docs/nd-factory/detail/sprints.md の「始める流れ」）。
// rank は NDF の棚卸しの順位で、無ければ null（画面は順位順、無ければ更新の新しい順に並べる）
const issueCandidateRow = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  issue: githubIssueRef,
  number: z.int().min(1),
  title: z.string().min(1).max(256),
  url: githubUrl,
  // 起票した人の GitHub の名前と、マイルストーンの名前。無ければ null
  author: z.string().min(1).max(100).nullable(),
  milestone: z.string().min(1).max(300).nullable(),
  rank: z.int().min(1).nullable(),
  updated_at: at,
});

// 候補の絞り込みの入力欄（題と番号・リポジトリ・マイルストーンの名前）。issue は課題を 1 つだけ指して確かめるときに使い、ほかの絞り込みは効かない。
// 1 ページは 1 つのリポジトリの中だけを見るので、絞り込むと行が空で next_cursor だけがあるページが返りうる
const CANDIDATE_FIELDS = z.strictObject({
  query: z.string().min(1).max(100).optional(),
  repository: githubRepo.optional(),
  milestone: z.string().min(1).max(300).optional(),
  issue: githubIssueRef.optional(),
});

// 課題を指せない理由。プロジェクトに登録していないリポジトリの課題・GitHub App がそのリポジトリの課題を読めない（App の権限か導入の範囲）・
// 開いている課題が無い（閉じた・無い番号・Pull Request の番号）
const REPO_NOT_IN_PROJECT = { code: "repo_not_in_project", status: 409, when: "always" } as const;
const ISSUE_REASONS = [REPO_NOT_IN_PROJECT, { code: "issues_unreadable", status: 409, when: "always" }, { code: "issue_not_open", status: 409, when: "always" }] as const;

// 手元のマシンでレーンを流せない理由（docs/nd-factory/detail/sprints.md の「始める流れ」）。続きから流すときも同じものを返す
const RUN_REASONS = [
  { code: "monthly_cap_reached", status: 403, when: "always", keepsAccess: true },
  { code: "place_not_allowed", status: 403, when: "always", keepsAccess: true },
  { code: "currency_mismatch", status: 403, when: "always", keepsAccess: true },
  { code: "project_transfer_in_progress", status: 409, when: "always" },
  { code: "credential_rotation_in_progress", status: 409, when: "always" },
  // 選んだマシンの持ち主でない（ほかの人のマシンと、無い・登録を解除したマシンを見分けない）
  { code: "not_machine_owner", status: 403, when: "always", keepsAccess: true },
  TEAM_NOT_ENABLED,
  { code: "repo_not_allowed", status: 409, when: "always" },
  { code: "ndf_unusable", status: 409, when: "always" },
] as const;

// 始めると続けるのをやめた（#632 の段 2）。開発はセッションのキュー（`ndf queue`）が流すので、画面は新しいセッションへ案内する。
// 入力と結果の形は、廃止の最後の段で操作ごと消すまで残す（docs/nd-factory/detail/sprints.md の「段取り」）
const SPRINTS_RETIRED = { code: "sprints_retired", status: 409, when: "always" } as const;

// 始めるの入力欄。machine_id はレーンを流す自分のマシン、title はスプリントの題（省けば課題の番号から作る）、issues は選んだ課題（1〜20 件）、lanes はレーンの間の順（after は前に終わっているべきレーンのリポジトリ）。
// lanes を省くか after を空にしたレーンは並列に動く。輪になる順は API が 400 item_invalid で拒む
const START_FIELDS = z.strictObject({
  machine_id: idOf("mch"),
  title: z.string().min(1).max(200).optional(),
  issues: z.array(githubIssueRef).min(1).max(SPRINT_ISSUES_MAX),
  lanes: z
    .array(z.strictObject({ repository: githubRepo, after: z.array(githubRepo).max(SPRINT_ISSUES_MAX) }))
    .max(SPRINT_ISSUES_MAX)
    .optional(),
});

// 始めた後のスプリント。成功の結果の k 件目と、sprints.list・sprints.get の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_SPRINTS = Array.from({ length: AFTER_ROWS }, (_, k) =>
  sprint(`spr_${uuid(0xd101 + k)}`, {
    title: "選んだ課題を進める",
    issues: ["acme/web#40"],
    started_at: "2026-01-02T03:00:00.000Z",
    lanes: { finished: 0, failed: 0, total: 1 },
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
    reasons: [...ISSUE_REASONS],
    examples: {
      normal: [list(CANDIDATES)],
      edge: [list([{ ...CANDIDATES[0]!, title: "t".repeat(256), rank: null }])],
    },
  }),
  // 始められるのはマシンの持ち主本人のログインだけで、委任のアイテムは 403 human_only にする。今は持ち主にも sprints_retired を返す
  write("sprints.create", ["F8"], "run", { ...IDEMPOTENT, humanOnly: "per_item" }, {
    fields: START_FIELDS,
    item: itemWith(START_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ sprint_id: idOf("spr"), project_id: idOf("prj") })),
    after: [
      { read: "sprints.list", target: "result.item.sprint_id" },
      { read: "sprints.get", target: "result.item.sprint_id" },
    ],
    // 使える量の判定の理由は権限の喪失を示さない（docs/nd-factory/detail/contracts.md の「エラーの形」）。
    // 割り当ての移しと資格情報の差し替えの間は 409（I20）。issue_in_progress は同じ課題の終わっていないレーンがある（I7）
    reasons: [...RUN_REASONS, { code: "inference_not_allowed", status: 403, when: "always", keepsAccess: true }, REPO_NOT_IN_PROJECT, { code: "issue_in_progress", status: 409, when: "always" }, SPRINTS_RETIRED],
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
            lanes: { finished: 20, failed: 0, total: 20 },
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
      after: { "lanes.resume": Object.fromEntries(LANES.map((l) => [l.lane_id, { row: l.lane_id === RESUMED_LANE.lane_id ? RESUMED_LANE : l }])) },
      edge: [
        list([
          {
            ...LANES[0]!,
            phase: null,
            after: Array.from({ length: 20 }, (_, i) => `lane_${uuid(0xe100 + i)}`),
            issues: Array.from({ length: 20 }, (_, i) => laneIssueSample(`acme/web#${i + 1}`, "waiting")),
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
      edge: [list([{ ...PROGRESS_EVENTS[0]!, step: "s".repeat(64) }])],
    },
  }),
  // 止まったレーンの、終わっていない課題だけを続きから流す。新しいスプリントを作らず、マシンの持ち主本人のログインだけが押せる。今は sprints_retired を返す
  human("lanes.resume", ["F13"], "lanes.list", IDEMPOTENT, {
    item: z.strictObject({ project_id: idOf("prj"), sprint_id: idOf("spr"), lane_id: idOf("lane"), version, idempotency_key: uuidValue }),
    sameTarget: ["lane_id"],
    result: okItem(z.strictObject({ lane_id: idOf("lane"), state: laneState, version })),
    after: [{ read: "lanes.list", target: "item.sprint_id" }],
    reasons: [...RUN_REASONS, SPRINTS_RETIRED],
    examples: {
      normal: [one({ lane_id: RESUMED_LANE.lane_id, state: RESUMED_LANE.state, version: RESUMED_LANE.version })],
      edge: [],
      refusals: Object.fromEntries(LANES.filter((l) => l.state !== "stopped").map((l) => [l.lane_id, "state_mismatch"])),
    },
  }),
  // ndf run が動いていないレーンはすぐ取り消し、動いているレーンはマシンに止めさせてから取り消す。どのレーンも止めている途中なら lane_running
  write("sprints.cancel", ["F10"], "run", IDEMPOTENT, {
    fields: CANCEL_FIELDS,
    item: itemWith(CANCEL_FIELDS, { sprint_id: idOf("spr"), version, idempotency_key: uuidValue }),
    sameTarget: ["sprint_id"],
    result: okItem(z.strictObject({ sprint_id: idOf("spr"), state: sprintState, version })),
    after: [{ read: "sprints.get", target: "item.sprint_id" }],
    reasons: [{ code: "lane_running", status: 409, when: "always" }],
    examples: { normal: [one({ sprint_id: SPRINT_A, state: "canceled", version: 2 })], edge: [] },
  }),
] as const;
