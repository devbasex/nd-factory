import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { githubIssueRef, githubRepo, utcDateTime } from "../values.ts";
import { inference, overwriteRow, place, reasonCode, type RowKey, sha256Hex, versionlessRow } from "./common.ts";

// db-sprints の行（スプリント・レーン・レーンの枠・進めている課題の印・スプリントの ID の引き当て）。
// 規則は docs/nd-factory/detail/sprints.md にある

export const sprintState = z.enum(["running", "finished", "stopped", "canceled"]);
// 待ち・割り当て済み・動いている・人を待つ・止まった・完了・失敗・取り消した。終わりの状態は後ろの 3 つ
export const laneState = z.enum(["waiting", "assigned", "running", "waiting_human", "stopped", "finished", "failed", "canceled"]);
// 待ち・動いている・人を待つ・止まった・終わった・終わった（条件が残る）・失敗・外した。終わりの状態は後ろの 4 つ
export const laneIssueState = z.enum(["waiting", "running", "waiting_human", "stopped", "done", "partial", "failed", "dropped"]);
// 止まった・失敗した理由の種類。理由の文からは決めない（I6）
export const stopReason = z.enum(["launch_failed", "ndf_unusable", "run_stopped", "run_lost", "login_required", "account_limit", "machine_lost", "run_not_started", "stopped_by_user", "input_wait", "relaunch_limit"]);

// 1 つのスプリントの課題とレーンの数の上限
export const SPRINT_ISSUES_MAX = 20;
export const STOP_TEXT_MAX = 2_000;
export const ATTACH_MAX = 300;
export const ISSUE_TITLE_MAX = 256;
export const CONFIG_DIR_MAX = 1_000;
export const ISSUE_STEP = z.string().min(1).max(64);
export const ISSUE_RESULT = z.string().min(1).max(64);
export const issueUnmet = z.array(z.string().min(1).max(200)).max(10);

// スプリント（PROJECT#<プロジェクト> / SPRINT#<スプリント>）。上書き
export const sprintRow = overwriteRow(1, {
  sprint_id: idOf("spr"),
  project_id: idOf("prj"),
  team_id: idOf("team"),
  title: z.string().min(1).max(200),
  issues: z.array(githubIssueRef).min(1).max(SPRINT_ISSUES_MAX),
  place,
  // 手元のマシンでは、サービスが推論の手段を持たない（マシンの Claude のログインを使う）ので null
  inference: inference.nullable(),
  state: sprintState,
  // 始めた利用者。委任なら委任した人
  started_by: idOf("usr"),
  started_at: utcDateTime,
  ended_at: utcDateTime.optional(),
  end_reason: reasonCode.optional(),
  // レーンの数え直しの結果。レーンの状態が変わるトランザクションの中で書く
  lanes: z.object({ finished: z.int().min(0), failed: z.int().min(0), total: z.int().min(1) }),
  phase: ISSUE_STEP.optional(),
  updated_at: utcDateTime,
  // 進捗の事象の最後の連番
  last_seq: z.int().min(0),
});
export type SprintRow = z.infer<typeof sprintRow>;
export const sprintKey = (row: Pick<SprintRow, "project_id" | "sprint_id">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `SPRINT#${row.sprint_id}` });

// レーンの課題。NDF の値の訳と、最後に受けた進み
export const laneIssue = z.object({
  issue: githubIssueRef,
  // 始めたときに GitHub から読んだ題。読めなければ無い。詳しい内容を出す通知先への文だけに使う（decisions.md の「通知先」）
  title: z.string().min(1).max(ISSUE_TITLE_MAX).optional(),
  state: laneIssueState,
  step: ISSUE_STEP.optional(),
  pr: z.int().min(1).optional(),
  stop_reason: stopReason.optional(),
  // 止まった理由の文。マシンの持ち主本人にだけ見せる
  stop_text: z.string().max(STOP_TEXT_MAX).optional(),
  // ログインを確かめるときに見ていた Claude の設定のディレクトリ（login_required）と、利用上限の戻る時刻（account_limit）。マシンの持ち主本人にだけ見せる
  stop_config_dir: z.string().min(1).max(CONFIG_DIR_MAX).optional(),
  stop_resets_at: utcDateTime.optional(),
  unmet: issueUnmet.optional(),
  // 訳せなかった result の値。状態は前のまま残す（I6）
  unreadable: ISSUE_RESULT.optional(),
  // 動いているか、入力を待っている画面に端末からつなぐコマンド（NDF の文のまま）。マシンの持ち主本人にだけ見せる
  attach: z.string().min(1).max(ATTACH_MAX).optional(),
  // NDF の累計の額（足さずに上書きする。米ドルの最小単位）
  usd_minor: z.int().min(0).optional(),
  // プロセスが消えたと最初に知った時刻
  lost_since: utcDateTime.optional(),
  // 待っている承認（decisions.md）。承認資料の要約値と、依頼を作った後はその ID、答えが確定した後は印を持つ
  approval: z.object({ digest: sha256Hex, id: idOf("apr").optional(), answered: z.literal(true).optional() }).optional(),
});
export type LaneIssue = z.infer<typeof laneIssue>;

// レーン（PROJECT#<プロジェクト> / LANE#<スプリント>#<レーン>）。上書き。指示は、割り当て済みのレーンの世代と課題そのもので、別の行を持たない
export const laneRow = overwriteRow(1, {
  lane_id: idOf("lane"),
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  team_id: idOf("team"),
  repo_id: idOf("repo"),
  repository: githubRepo,
  after: z.array(idOf("lane")).max(SPRINT_ISSUES_MAX),
  place,
  machine_id: idOf("mch"),
  // マシンの持ち主（始めた人）
  owner_id: idOf("usr"),
  // 指示を出すたびに 1 上がる。まだ出していなければ 0
  generation: z.int().min(0),
  state: laneState,
  issues: z.array(laneIssue).min(1).max(SPRINT_ISSUES_MAX),
  // 待ち始めた時刻。割り当ての順を決める
  queued_at: utcDateTime,
  assigned_at: utcDateTime.optional(),
  // マシンが今の世代の指示を受け取った時刻
  received_at: utcDateTime.optional(),
  stop_reason: stopReason.optional(),
  // 取り消しを求めたが、マシンで止まったとまだ届いていない。理由は、取り消しが確定したときのスプリントの終わりの理由になる
  cancel_requested: z.object({ reason: reasonCode }).optional(),
  // 知らない status_version の進みを受けた
  status_unreadable: z.boolean(),
  // 人を待つ課題の数。承認に答え終わった課題は数えない
  waiting_issues: z.int().min(0),
  // 終わっていないレーンだけが持つ、索引の鍵
  open_machine_id: idOf("mch").optional(),
  open_team_id: idOf("team").optional(),
  updated_at: utcDateTime,
});
export type LaneRow = z.infer<typeof laneRow>;
export const laneKey = (row: Pick<LaneRow, "project_id" | "sprint_id" | "lane_id">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `LANE#${row.sprint_id}#${row.lane_id}` });

// 枠（TEAM#<チーム> か MACHINE#<マシン> / LANE_SLOTS）。割り当て済みと動いているレーンの数。上書き
export const laneSlotsRow = overwriteRow(1, { scope: z.union([idOf("team"), idOf("mch")]), running: z.int().min(0) });
export type LaneSlotsRow = z.infer<typeof laneSlotsRow>;
export const laneSlotsKey = (row: Pick<LaneSlotsRow, "scope">): RowKey => ({ pk: `${row.scope.startsWith("team_") ? "TEAM" : "MACHINE"}#${row.scope}`, sk: "LANE_SLOTS" });

// 進めている課題の印（ISSUE#<小文字の owner/name#番号> / RUN）。終わっていないレーンの間だけある（I7）。
// 同じ GitHub のリポジトリを別のプロジェクトに登録できるので、プロジェクトで分けない
export const issueRunRow = versionlessRow(1, { issue: githubIssueRef, project_id: idOf("prj"), sprint_id: idOf("spr"), lane_id: idOf("lane") });
export type IssueRunRow = z.infer<typeof issueRunRow>;
export const issueRunKey = (row: Pick<IssueRunRow, "issue">): RowKey => ({ pk: `ISSUE#${row.issue.toLowerCase()}`, sk: "RUN" });

// スプリントの ID からプロジェクトを引く行（SPRINT#<スプリント> / REF）。スプリントの ID だけを受ける操作の認可が、強い整合で読む
export const sprintRefRow = versionlessRow(1, { sprint_id: idOf("spr"), project_id: idOf("prj") });
export type SprintRefRow = z.infer<typeof sprintRefRow>;
export const sprintRefKey = (row: Pick<SprintRefRow, "sprint_id">): RowKey => ({ pk: `SPRINT#${row.sprint_id}`, sk: "REF" });

// 行の版の読み手と書き手。どれも版 1 で、前の版を持たない
const repair = repairIdentity({ version: false });
export const sprintCodec = rowCodec({ latest: { version: 1, schema: sprintRow }, writeVersion: 1, repair, keyOf: sprintKey });
export const laneCodec = rowCodec({ latest: { version: 1, schema: laneRow }, writeVersion: 1, repair, keyOf: laneKey });
export const laneSlotsCodec = rowCodec({ latest: { version: 1, schema: laneSlotsRow }, writeVersion: 1, repair, keyOf: laneSlotsKey });
export const issueRunCodec = rowCodec({ latest: { version: 1, schema: issueRunRow }, writeVersion: 1, repair, keyOf: issueRunKey });
export const sprintRefCodec = rowCodec({ latest: { version: 1, schema: sprintRefRow }, writeVersion: 1, repair, keyOf: sprintRefKey });
