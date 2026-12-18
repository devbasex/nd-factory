import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { docPaths } from "../document-outline.ts";
import { idOf } from "../ids.ts";
import { awsRoleArn, gcpProvider, gcpServiceAccount } from "../cloud-federation.ts";
import { gitBranch, githubRepo, utcDateTime } from "../values.ts";
import { expireAt, identifier, overwriteRow, type RowKey, seqKey, uuid, versionlessRow } from "./common.ts";
import { secretDelivery } from "./secrets.ts";

// db-projects の行（プロジェクト・割り当て・リポジトリ・メインの控え・渡した GitHub の token の記録・GitHub App の導入と、結ぶ流れの取引）。
// プロジェクトと割り当ては全体の設計の列のまま

// 索引 transfers の区切りの値
export const TRANSFER_PENDING = "1";

// 割り当ての行の ID。ID の頭の集まりに割り当ての頭が無いため、形を縛らない
const assignId = z.string().min(1);

// プロジェクト（PROJECT#<プロジェクト> / PROJECT）。上書き。全体の設計の「空」は列が無いことで表す（索引の鍵に空の文字列を置けない）
export const projectRow = overwriteRow(1, {
  project_id: idOf("prj"),
  name: z.string().min(1),
  current_team_id: idOf("team").optional(),
  current_assign_id: assignId.optional(),
  // 割り当てを移す途中だけある 4 つの列。transfer_pending と transfer_to_team_id は、移す途中の行だけが載る索引 transfers の鍵。
  // 止め終えたかは、動いているセッションの数で決まるので、別に持たない。withdrawn_at は、取り下げた後に止め終えるのを待つ間だけある
  transfer_in_progress: idOf("trf").optional(),
  transfer_pending: z.literal(TRANSFER_PENDING).optional(),
  transfer_to_team_id: idOf("team").optional(),
  transfer: z.looseObject({ confirmed_by: idOf("usr"), created_at: utcDateTime, withdrawn_at: utcDateTime.optional() }).optional(),
  // 進行表の DB の状態（全体の設計の 無い・作成中・有る）。識別子の対応は進行表の DB を書く子が決める
  progress_db_state: identifier,
  progress_db_name: z.string().min(1).optional(),
  progress_db_role: z.string().min(1).optional(),
  progress_db_prep_id: z.string().min(1).optional(),
  progress_db_rotation_seq: z.int().min(0),
  progress_db_rotation_pending: z.boolean(),
  progress_db_rotation_attempts: z.int().min(0),
  progress_db_secret: z.string().min(1).optional(),
  // 今の用意が DB の役割へ書くパスワードのシークレットのバージョンの ID（docs/nd-factory/detail/database.md の「パスワードのバージョン」）。DB セットアップ関数は非同期で呼ぶため、
  // 呼び出しの印（旧い progress_db_prep_task）を持たない（#13 に合わせて外した）
  progress_db_secret_version: z.string().min(1).optional(),
  // 廃止したスプリントの、終わっていない数（#632）。今の処理は読まず、新しい行には 0 を書く。この列を必ず読む前の版へ戻せるように残す
  running_sprints: z.int().min(0),
  gh_token_max_expiry: utcDateTime.optional(),
  gh_token_generation: z.int().min(0),
  // 共有文書の置き場（#860）。プロジェクトのリポジトリの行には足さない。別のチームへ移すと消す
  shared_documents: z.looseObject({ github_repo: githubRepo, installation_id: z.int().min(1) }).optional(),
  // クラウドの連携の設定（#1019）。前のチームのクラウドを使わせないよう、別のチームへ移すかアーカイブすると消す
  cloud_federation: z
    .looseObject({
      aws: z.looseObject({ role_arn: awsRoleArn, delivery: secretDelivery }).optional(),
      gcp: z.looseObject({ provider: gcpProvider, service_account: gcpServiceAccount.optional(), delivery: secretDelivery }).optional(),
    })
    .optional(),
  created_at: utcDateTime,
});
export type ProjectRow = z.infer<typeof projectRow>;
export const projectKey = (row: ProjectRow): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: "PROJECT" });

// 割り当て（PROJECT#<プロジェクト> / ASSIGN#<確定の時刻>#<ID>）。追記だけ。team_id の無い行は、プロジェクトを永久にアーカイブした記録。
// project_id は表と鍵の決まり（プロジェクトに属する行は区切りの鍵の外でも project_id を持つ）で持つ
export const assignmentRow = versionlessRow(1, {
  assign_id: assignId,
  project_id: idOf("prj"),
  team_id: idOf("team").optional(),
  confirmed_by: idOf("usr"),
  accepted_by: idOf("usr").optional(),
  confirmed_at: utcDateTime,
});
export type AssignmentRow = z.infer<typeof assignmentRow>;
export const assignmentKey = (row: AssignmentRow): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `ASSIGN#${row.confirmed_at}#${row.assign_id}` });

// リポジトリ（PROJECT#<プロジェクト> / REPO#<リポジトリ>）。上書き
export const repositoryRow = overwriteRow(1, {
  repo_id: idOf("repo"),
  project_id: idOf("prj"),
  github_repo: githubRepo,
  // GitHub の App の導入の ID（整数）
  installation_id: z.int().min(1),
  primary: z.boolean(),
  added_at: utcDateTime,
  // 文書ビューアが読むブランチと文書の置き場（#721）。無ければ、リポジトリの既定のブランチと DEFAULT_DOC_PATHS
  doc_branch: gitBranch.optional(),
  doc_paths: docPaths.optional(),
});
export type RepositoryRow = z.infer<typeof repositoryRow>;
export const repositoryKey = (row: RepositoryRow): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `REPO#${row.repo_id}` });

// チームの中で、リポジトリをメイン（主）にしているプロジェクトの控え（TEAM#<チーム> / PRIMARY#<リポジトリ>）。上書き。
// 並んだ作成と移しの受け入れを同じ行の条件で 1 つずつ通すための行で、主の正本はリポジトリの行。割り当てを外しても消さないので、
// 読む側は、指すプロジェクトが今もこのチームのものかを確かめる（docs/nd-factory/detail/users-and-teams.md の「メインの重なり」）
export const primaryRepositoryRow = overwriteRow(1, {
  team_id: idOf("team"),
  github_repo: githubRepo,
  project_id: idOf("prj"),
});
export type PrimaryRepositoryRow = z.infer<typeof primaryRepositoryRow>;
export const primaryRepositoryKey = (row: Pick<PrimaryRepositoryRow, "team_id" | "github_repo">): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `PRIMARY#${row.github_repo.toLowerCase()}` });

// 渡した GitHub の token の記録（PROJECT#<プロジェクト> / GHTOKEN#<期限>#<実行>#<連番>）。追記だけで、token の期限で TTL。
// lane_id はホステッドの 1 回の実行の ID（tokens.ts の runnerTokenClaims と同じ）
// 連番は記録を足したときのプロジェクトの行の gh_token_generation の値。token の値と識別は #33 の答えで足す
export const githubTokenRow = versionlessRow(1, {
  project_id: idOf("prj"),
  lane_id: idOf("lane"),
  generation: z.int().min(1),
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type GithubTokenRow = z.infer<typeof githubTokenRow>;
export const githubTokenKey = (row: GithubTokenRow): RowKey => ({
  pk: `PROJECT#${row.project_id}`,
  sk: `GHTOKEN#${row.expires_at}#${row.lane_id}#${seqKey(row.generation)}`,
});

const githubId = z.int().min(1);

// GitHub App の導入を結ぶ流れの取引（TEAM#<チーム> / GHFLOW#<取引>）。上書き。結ぶと消え、残りは TTL で消える。
// candidates は、結ぶ人の GitHub の token で読めると確かめた導入とリポジトリで、戻りを確かめた後だけ持つ
export const githubFlowRow = overwriteRow(1, {
  flow_id: uuid,
  team_id: idOf("team"),
  user_id: idOf("usr"),
  session_sub: z.string().min(1),
  session_id: z.string().min(1),
  candidates: z.array(z.strictObject({ installation_id: githubId, repository_ids: z.array(githubId) })).optional(),
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type GithubFlowRow = z.infer<typeof githubFlowRow>;
export const githubFlowKey = (row: Pick<GithubFlowRow, "team_id" | "flow_id">): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `GHFLOW#${row.flow_id}` });

// チームが結んだ GitHub App の導入（TEAM#<チーム> / GHINST#<利用者>#<導入>）。上書き。結んだ人ごとに 1 行で、
// repository_ids はその人が読めると確かめて選んだリポジトリの GitHub の ID。名前と導入の状態は GitHub が正本なので持たない
export const githubInstallationRow = overwriteRow(1, {
  team_id: idOf("team"),
  user_id: idOf("usr"),
  installation_id: githubId,
  repository_ids: z.array(githubId).min(1),
  linked_at: utcDateTime,
});
export type GithubInstallationRow = z.infer<typeof githubInstallationRow>;
export const githubInstallationKey = (row: Pick<GithubInstallationRow, "team_id" | "user_id" | "installation_id">): RowKey => ({
  pk: `TEAM#${row.team_id}`,
  sk: `GHINST#${row.user_id}#${row.installation_id}`,
});

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const projectCodec = rowCodec({ latest: { version: 1, schema: projectRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: projectKey });
export const assignmentCodec = rowCodec({ latest: { version: 1, schema: assignmentRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: assignmentKey });
export const repositoryCodec = rowCodec({ latest: { version: 1, schema: repositoryRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: repositoryKey });
export const githubTokenCodec = rowCodec({ latest: { version: 1, schema: githubTokenRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: githubTokenKey });
// #5 と #775 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const githubFlowCodec = rowCodec({ latest: { version: 1, schema: githubFlowRow }, writeVersion: 1, keyOf: githubFlowKey });
export const githubInstallationCodec = rowCodec({ latest: { version: 1, schema: githubInstallationRow }, writeVersion: 1, keyOf: githubInstallationKey });
export const primaryRepositoryCodec = rowCodec({ latest: { version: 1, schema: primaryRepositoryRow }, writeVersion: 1, keyOf: primaryRepositoryKey });
