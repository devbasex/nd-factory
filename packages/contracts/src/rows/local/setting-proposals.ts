import { z } from "zod";
import { awsRoleArn, gcpProvider, gcpServiceAccount } from "../../cloud-federation.ts";
import { docBranch, docPaths } from "../../document-outline.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { colorTheme, conversationLanguage, githubRepo, timeZone, utcDateTime } from "../../values.ts";
import { heldAccountGroupRef } from "../account-groups.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { digestHours } from "../notices.ts";
import { SECRET_PROJECTS_MAX, secretDelivery, secretDescription, secretKind, secretName, secretToolId } from "../secrets.ts";
import { invitedEmail, seatRole } from "../teams.ts";
import { firstMessage } from "./conversation-ids.ts";
import { CONTAINER_CONCURRENCY_MAX, MACHINE_CONCURRENCY_MAX } from "./machines.ts";
import { ndfWrittenSetting } from "./ndf-setting-changes.ts";
import { SECRET_TRANSFER_ENTRIES_MAX, secretTransferPlanEntry, secretTransferRequestTarget } from "./secret-transfers.ts";
import { branchName, sessionName, unsavedWork } from "./session-containers.ts";

// 設定の案の行。ファイルの名前に plan を使わない（理由は operations/setting-proposals.ts の先頭と同じ）

// ---- 設定の案（#1598。docs/nd-factory/detail/api.md の「設定の案」） ----

// 1 つの案の変更の数の上限
export const SETTING_PLAN_CHANGES_MAX = 10;
// 控えとの差分から、1 回に取り込みの案にできる項目の数の上限
export const SETTING_IMPORT_ITEMS_MAX = 100;
// 案の行を残す長さ（秒）。過ぎた案は確定できない
export const SETTING_PLAN_TTL_SECONDS = 86_400;
// プロジェクトに足すサブのリポジトリの数の上限（projects.create と同じ）
const SETTING_SUB_REPOSITORIES_MAX = 10;
const settingName = z.string().min(1).max(100);

const teamCreate = z.strictObject({ kind: z.literal("team_create"), name: settingName });
const teamRename = z.strictObject({ kind: z.literal("team_rename"), team_id: idOf("team"), name: settingName });
// 作るチーム（team_id）は、本人がフロントの確定で選ぶ（P2）。会話の AI の案に書いてあっても、案を受けるときに捨てる。取り込みの案には書けない
const projectCreate = z.strictObject({
  kind: z.literal("project_create"),
  team_id: idOf("team").optional(),
  name: settingName,
  primary_repository: githubRepo,
  sub_repositories: z.array(githubRepo).max(SETTING_SUB_REPOSITORIES_MAX).optional(),
});
const projectRename = z.strictObject({ kind: z.literal("project_rename"), project_id: idOf("prj"), name: settingName });
const account = z.strictObject({
  kind: z.literal("account"),
  display_name: z.string().min(1).max(32).optional(),
  locale: z.enum(["ja", "en"]).optional(),
  conversation_language: conversationLanguage.optional(),
  time_zone: timeZone.optional(),
  color_theme: colorTheme.optional(),
});

// 今あるプロジェクトに足すサブのリポジトリ。足すと、そのプロジェクトを読める人が読めるようになる。取り込みの案にも書ける
const repositoryAdd = z.strictObject({ kind: z.literal("repository_add"), project_id: idOf("prj"), github_repo: githubRepo });

// 割り当てと見られる範囲を変える種類（docs/nd-factory/mission-freedom.md の K6。残りは project_create と repository_add）
const ACCESS_CHANGES = [
  z.strictObject({ kind: z.literal("project_transfer"), project_id: idOf("prj"), to_team_id: idOf("team") }),
  z.strictObject({ kind: z.literal("project_transfer_accept"), transfer_id: idOf("trf"), team_id: idOf("team") }),
  z.strictObject({ kind: z.literal("project_archive"), project_id: idOf("prj") }),
  z.strictObject({ kind: z.literal("invitation_create"), team_id: idOf("team"), email: invitedEmail, role: seatRole }),
  // null は、置き場を外す
  z.strictObject({ kind: z.literal("shared_document_place"), project_id: idOf("prj"), github_repo: githubRepo.nullable() }),
  z.strictObject({ kind: z.literal("work_repository_create"), team_id: idOf("team"), github_repo: githubRepo }),
  // 今のリポジトリは、案を受けるときにサーバーが読んで「変える前の値」に残す
  z.strictObject({ kind: z.literal("work_repository_update"), project_id: idOf("prj"), github_repo: githubRepo }),
  z.strictObject({ kind: z.literal("work_repository_delete"), project_id: idOf("prj") }),
] as const;
// 消すと戻せない種類（同じ文書の K7）
const DELETE_CHANGES = [
  z.strictObject({ kind: z.literal("account_delete") }),
  z.strictObject({ kind: z.literal("team_delete"), team_id: idOf("team") }),
  z.strictObject({ kind: z.literal("machine_delete"), machine_id: idOf("mch"), removal_kind: z.enum(["no_longer_used", "compromised"]) }),
  // 失う未保存の変更は案に書かず、サーバーが数を読んで「変える前の値」に残し、本人が読んだ数だけを確かめたものとして渡す
  z.strictObject({ kind: z.literal("session_delete"), machine_id: idOf("mch"), session_id: idOf("ses") }),
] as const;

// プロジェクトのシークレットを、別のプロジェクトでも使えるようにする（docs/nd-factory/mission-setting-plans.md の「シークレットを別のプロジェクトへ渡す案」）。
// 値の欄を形に持たないので、値を足した案は受けない
const secretShareChange = z.strictObject({ kind: z.literal("secret_share"), project_id: idOf("prj"), name: secretName, to_project_id: idOf("prj") });

// ミッションのセッションの AI が書き、本人が確定する変更の種類（K6 と K7 と、シークレットを渡す変更）。種類ごとに、確定のときに呼ぶフロントの操作が 1 つ決まる（値の正しさはその操作の形が照らす）。
// ほかの設定は、AI がミッションの証明で元の操作を直に呼ぶ。シークレットは、これの secret_share と、値を持たない secret_entry と、移す先を持たない secret_move（どちらも下）だけがある
const CONFIRMED_CHANGES = [...ACCESS_CHANGES, ...DELETE_CHANGES, secretShareChange] as const;

// シークレットの入力のカード（docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」）。AI は値の無い案だけを書く。
// 値の欄を形に持たないので、値を足した案は受けない。値は本人がカードに入れ、フロントから secrets.create か secrets.update へ直に送る。
// secret_kind は値の渡し方（secrets.create の kind。変更の種類の kind と名前を分ける）
const entryProjects = z.array(idOf("prj")).max(SECRET_PROJECTS_MAX);
const secretEntryPlace = z.discriminatedUnion("holder", [
  z.strictObject({ holder: z.literal("user"), project_ids: entryProjects }),
  z.strictObject({ holder: z.literal("project"), project_id: idOf("prj") }),
  z.strictObject({ holder: z.literal("team"), team_id: idOf("team"), project_ids: entryProjects }),
]);
export type SecretEntryPlace = z.infer<typeof secretEntryPlace>;
const secretEntryChange = z.strictObject({
  kind: z.literal("secret_entry"),
  place: secretEntryPlace,
  name: secretName,
  secret_kind: secretKind,
  delivery: secretDelivery,
  tool: secretToolId.optional(),
  description: secretDescription.optional(),
});
export type SecretEntryChange = z.infer<typeof secretEntryChange>;

// 本人のシークレットを、別のアカウントグループか「どのグループでも使う」へ移す（docs/nd-factory/work-teams.md の「今の 2 つの決まりとの両立」）。
// 移す先の欄を形に持たない。AI はほかのグループが在ることを知らず、移す先は本人が確定で選ぶ
const secretMoveChange = z.strictObject({ kind: z.literal("secret_move"), secret_id: idOf("sec") });

export const sessionSettingChange = z.discriminatedUnion("kind", [projectCreate, repositoryAdd, ...CONFIRMED_CHANGES, secretEntryChange, secretMoveChange]);
export type SessionSettingChange = z.infer<typeof sessionSettingChange>;

// 開発のセッションの AI だけが書く、セッションの開始（#3673。docs/nd-factory/mission-setting-plans.md の「開発のセッションから出す案」）。始める PC は案を書いたセッションの PC で、
// どのプロジェクトで始めるかと一緒に、案を受けるときにサーバーが決める。ミッションのセッションの AI は、案にせず元の操作を直に呼ぶ
const startedSession = { repository: githubRepo, branch: branchName.optional(), name: sessionName, first_message: firstMessage };
export const sessionCreateChange = z.strictObject({ kind: z.literal("session_create"), project_id: idOf("prj"), machine_id: idOf("mch"), ...startedSession });

// 開発のセッションの AI が書ける種類。project_id を省くと、リポジトリの追加は案を書いたセッションのプロジェクトに、セッションの開始はリポジトリを登録したプロジェクトになる
const ownRepositoryAdd = repositoryAdd.partial({ project_id: true });
const ownSessionCreate = sessionCreateChange.omit({ machine_id: true }).partial({ project_id: true });
export const developmentSettingChange = z.discriminatedUnion("kind", [projectCreate, ownRepositoryAdd, ownSessionCreate]);
export type DevelopmentSettingChange = z.infer<typeof developmentSettingChange>;

// 開発のセッションの AI だけが書く、自分のプロジェクトの設定を変える種類（#3975。docs/nd-factory/mission-setting-plans.md の「自分のプロジェクトの設定を変える案」）。
// ミッションのセッションの AI は、書けるものを元の操作で直に変える
const secretTarget = z.discriminatedUnion("holder", [
  z.strictObject({ holder: z.literal("user") }),
  z.strictObject({ holder: z.literal("project"), project_id: idOf("prj") }),
  z.strictObject({ holder: z.literal("team"), team_id: idOf("team") }),
]);
// クラウドの連携の、1 つのクラウドの値。null は、案では連携を消すこと、変える前の値では連携が無かったことを指す
const awsFederation = z.strictObject({ role_arn: awsRoleArn, delivery: secretDelivery }).nullable();
const gcpFederation = z.strictObject({ provider: gcpProvider, service_account: gcpServiceAccount.nullable(), delivery: secretDelivery }).nullable();
// 用途と渡し方だけを変える。無い項目は変えず、用途の null は消す。値の欄は持たない（値の入れ直しは secret_entry）
const secretUpdate = z.strictObject({ kind: z.literal("secret_update"), target: secretTarget, name: secretName, secret_kind: secretKind.optional(), delivery: secretDelivery.optional(), description: secretDescription.nullable().optional() });
const seatUpdate = z.strictObject({ kind: z.literal("seat_update"), team_id: idOf("team"), user_id: idOf("usr"), role: seatRole });
const seatDelete = z.strictObject({ kind: z.literal("seat_delete"), team_id: idOf("team"), user_id: idOf("usr") });
// 無いクラウドは変えない
const cloudFederation = z.strictObject({ kind: z.literal("cloud_federation"), project_id: idOf("prj"), aws: awsFederation.optional(), gcp: gcpFederation.optional() });
const TARGETED_CHANGES = [
  z.strictObject({ kind: z.literal("secret_delete"), target: secretTarget, name: secretName }),
  z.strictObject({ kind: z.literal("repository_remove"), project_id: idOf("prj"), github_repo: githubRepo }),
  z.strictObject({ kind: z.literal("repository_documents"), project_id: idOf("prj"), github_repo: githubRepo, doc_branch: docBranch, doc_paths: docPaths }),
] as const;
const OWN_PROJECT_CHANGES = [secretUpdate, ...TARGETED_CHANGES, seatUpdate, seatDelete, cloudFederation] as const;
export const ownProjectSettingChange = z.discriminatedUnion("kind", OWN_PROJECT_CHANGES);
export type OwnProjectSettingChange = z.infer<typeof ownProjectSettingChange>;

// 案の要求だけで受ける書き方。AI は自分のプロジェクトのほかを読めないので、渡し先のプロジェクトとチームの人は、利用者が言った名前でも指せる。
// どれを指すかはサーバーが決め、案の行には ID を残す
const hasOne = (...values: readonly unknown[]): boolean => values.filter((value) => value !== undefined).length === 1;
const ONE_TARGET = "ID か名前の、どちらか 1 つで指してください";
const byName = { user_id: idOf("usr").optional(), display_name: z.string().min(1).max(32).optional() };
const proposedShare = secretShareChange.extend({ to_project_id: idOf("prj").optional(), to_project: settingName.optional() }).refine((share) => hasOne(share.to_project_id, share.to_project), ONE_TARGET);
const PROPOSED_OWN_CHANGES = [
  secretUpdate.refine((change) => change.secret_kind !== undefined || change.delivery !== undefined || change.description !== undefined, "secret_kind・delivery・description のどれかを書いてください"),
  ...TARGETED_CHANGES,
  seatUpdate.extend(byName).refine((seat) => hasOne(seat.user_id, seat.display_name), ONE_TARGET),
  seatDelete.extend(byName).refine((seat) => hasOne(seat.user_id, seat.display_name), ONE_TARGET),
  // 確定で呼ぶ操作が 1 回に 1 つのクラウドだけを変えるので、両方を変えるときは変更を 2 件に分ける
  cloudFederation.refine((change) => hasOne(change.aws, change.gcp), "aws か gcp の、どちらか 1 つを書いてください"),
] as const;

// 案の要求で受ける形。どちらのセッションから来たかで書ける種類が違うことは、サーバーが確かめる
export const proposedSettingChange = z.discriminatedUnion("kind", [projectCreate, ownRepositoryAdd, ownSessionCreate, ...ACCESS_CHANGES, ...DELETE_CHANGES, proposedShare, ...PROPOSED_OWN_CHANGES, secretEntryChange, secretMoveChange]);
export type ProposedSettingChange = z.infer<typeof proposedSettingChange>;

// PC から転送の案（secret-transfer.md の「相談しながら送る」）。書くのは machine.secret_transfer_plans.create だけで、設定の案の経路では受けない。
// note は AI が書いた理由の文で、人が確定した行には無い
const secretTransferChange = z.strictObject({
  kind: z.literal("secret_transfer"),
  machine_id: idOf("mch"),
  scan_id: idOf("scn"),
  entries: z.array(secretTransferPlanEntry.partial({ note: true })).min(1).max(SECRET_TRANSFER_ENTRIES_MAX),
});

// 設定の控えから取り込むときだけの種類（detail/settings-backup.md の「取り込みの案」）。ミッションのセッションの AI は書けない。値は控えの検査を通ったもの
const IMPORT_ONLY_CHANGES = [
  // ユーザーのスコープの ndf設定。value は値の JSON の文字列
  z.strictObject({ kind: z.literal("ndf_user_setting"), ...ndfWrittenSetting.shape }),
  // このサーバーに登録済みの通知先 1 つの受け取り方。宛先は控えに無いので、登録はしない
  z.strictObject({ kind: z.literal("notification_target"), destination_id: idOf("dst"), show_details: z.boolean(), digest: z.boolean(), digest_hours: digestHours }),
  // 1 人だけのチームの作成
  z.strictObject({ kind: z.literal("solo_team_create"), name: settingName }),
] as const;
// 今あるプロジェクトの共有文書の置き場。控えからは、決めるだけで外さない
const importedDocumentPlace = z.strictObject({ kind: z.literal("shared_document_place"), project_id: idOf("prj"), github_repo: githubRepo });

// 取り込みの案に書ける変更の種類。PC とセッションを指す種類と、控えに無い表示名は無い。作るプロジェクトのチームは案に書かず、本人が確定で選ぶ（P2）
export const importSettingChange = z.discriminatedUnion("kind", [teamCreate, teamRename, projectCreate.omit({ team_id: true }), projectRename, account.omit({ display_name: true }), ...IMPORT_ONLY_CHANGES, repositoryAdd, importedDocumentPlace]);
export type ImportSettingChange = z.infer<typeof importSettingChange>;

// 確定できる種類のうち、送る形が案の行と同じもの
const APPLIED_CHANGES = [teamCreate, teamRename, projectCreate, projectRename, account, ...CONFIRMED_CHANGES, ...IMPORT_ONLY_CHANGES, repositoryAdd, sessionCreateChange, ...OWN_PROJECT_CHANGES] as const;

// 前にミッションのセッションの AI が書いた案の行に残る種類。読めるだけで、もう書けず、確定もできない。session_create だけは、sessionCreateChange の形なら今も書け、確定できる
const madeByChange = z.int().min(0).max(SETTING_PLAN_CHANGES_MAX - 1).optional();
const FORMER_CHANGES = [
  z.strictObject({ kind: z.literal("machine_team"), machine_id: idOf("mch"), team_id: idOf("team"), use: z.enum(["on", "off_keep", "off_stop"]) }),
  z.strictObject({ kind: z.literal("machine_concurrency"), machine_id: idOf("mch"), container: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX), machine: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable() }),
  z.strictObject({
    kind: z.literal("session_create"),
    project_id: idOf("prj").optional(),
    project_change: madeByChange,
    machine_id: idOf("mch"),
    ...startedSession,
  }),
] as const;

// 預けた値を使う secret_entry は、後の版が書く（#3984）。読めるだけで、案の要求でも確定でも受けない。held は預けた値の ID で、値は持たない
const storedEntryChange = secretEntryChange.extend({ held: idOf("hld").optional() });

// 案の行が持つ変更の種類の全部。project_create の team_change（同じ案で作るチームの番号）も、前に書いた行にだけある
export const settingChange = z.discriminatedUnion("kind", [teamCreate, teamRename, projectCreate.extend({ team_change: madeByChange }), projectRename, account, ...CONFIRMED_CHANGES, storedEntryChange, secretMoveChange, secretTransferChange, ...IMPORT_ONLY_CHANGES, repositoryAdd, ...FORMER_CHANGES, ...OWN_PROJECT_CHANGES]);
export type SettingChange = z.infer<typeof settingChange>;

// 確定で受ける変更。PC から転送の行は、人が書いたシークレットの用途（description）も持てる。用途は転送の確定の行だけに書き、案の行には残さない
const appliedTransferChange = secretTransferChange.extend({
  entries: z.array(secretTransferPlanEntry.partial({ note: true }).extend({ description: secretTransferRequestTarget.shape.description, account_group: secretTransferRequestTarget.shape.account_group })).min(1).max(SECRET_TRANSFER_ENTRIES_MAX),
});
// 入力のカードの確定は、登録したシークレットの ID を持つ。値は持たない。ID は案の行に残さない
const appliedEntryChange = secretEntryChange.extend({ secret_id: idOf("sec") });
export type AppliedSecretEntry = z.infer<typeof appliedEntryChange>;
// シークレットを移す確定は、本人が選んだ移す先を持つ。案の行は AI も読めるので、移す先を残さない
const appliedMoveChange = secretMoveChange.extend({ account_group: heldAccountGroupRef });
export const appliedSettingChange = z.discriminatedUnion("kind", [...APPLIED_CHANGES, appliedEntryChange, appliedMoveChange, appliedTransferChange]);
export type AppliedSettingChange = z.infer<typeof appliedSettingChange>;

// 変える前の値 1 つ。鍵は変更の種類の項目の名前で、知っている鍵だけを持つ（record にすると、応答を読む側が知らない項目を落とせない）
const settingBeforeValue = z.union([z.string(), z.int(), z.null()]).optional();
const settingBefore = z.strictObject({
  name: settingBeforeValue,
  display_name: settingBeforeValue,
  locale: settingBeforeValue,
  conversation_language: settingBeforeValue,
  time_zone: settingBeforeValue,
  color_theme: settingBeforeValue,
  use: settingBeforeValue,
  container: settingBeforeValue,
  machine: settingBeforeValue,
  value: settingBeforeValue,
  github_repo: settingBeforeValue,
  show_details: z.boolean().optional(),
  digest: z.boolean().optional(),
  digest_hours: digestHours.optional(),
  // 移すシークレットが、案を書いたときに入っていたアカウントグループ
  account_group: heldAccountGroupRef.optional(),
  // 消すセッションの、サーバーが知っている未保存の変更
  unsaved: unsavedWork.nullable().optional(),
  // 渡すシークレットと、元と渡し先のプロジェクトの、案を書いたときのチームと渡し先の名前（元の名前は name）
  secret_id: idOf("sec").optional(),
  team_id: idOf("team").optional(),
  to_team_id: idOf("team").optional(),
  to_name: settingBeforeValue,
  // 自分のプロジェクトの設定を変える種類（OWN_PROJECT_CHANGES）の前の値。シークレットの名前は name、席の人の表示名は display_name
  secret_kind: secretKind.optional(),
  delivery: secretDelivery.optional(),
  description: secretDescription.nullable().optional(),
  doc_branch: docBranch.optional(),
  doc_paths: docPaths.optional(),
  role: seatRole.optional(),
  aws: awsFederation.optional(),
  gcp: gcpFederation.optional(),
});

// 変更 1 件。before は案を書いたときの値（確定のときに今の値と照らす。作るものと転送は空）、names は対象の呼び名（フロントに出す）
export const settingPlanChange = z.strictObject({
  change: settingChange,
  before: settingBefore,
  // to_project はシークレットの渡し先で、そのときの project は元のプロジェクト、team は渡し先のチーム
  names: z.strictObject({ team: z.string().nullable(), project: z.string().nullable(), machine: z.string().nullable(), session: z.string().nullable().optional(), to_project: z.string().nullable().optional() }),
  // open は確定を待つ、applied は変えた。reverted（元に戻した）は、前に書いた行にだけある
  state: z.enum(["open", "applied", "reverted"]),
});
export type SettingPlanChange = z.infer<typeof settingPlanChange>;

// 設定の案 1 つ（USER#<利用者> / SETTING_PLAN#<案の ID>）。上書き。確定するまで何も変えない。
// machine_id と session_id は案を書いたセッション。どちらも無い行は、どのセッションにも結ばない取り込みの案（importSettingChange の種類だけを持つ）。前の版の行はどちらも持つ。
// direct が真なのは、確定なしで変えた前の行だけで、今は書かない
export const settingPlanRow = overwriteRow(1, {
  user_id: idOf("usr"),
  plan_id: idOf("spl"),
  machine_id: idOf("mch").optional(),
  session_id: idOf("ses").optional(),
  // 案を書いた会話の役。開発のセッションで、トグル session_settings が On のときだけある。新しい案は、同じ役の前の案だけを置き換える
  role: z.enum(["organizer", "butler"]).optional(),
  direct: z.boolean(),
  changes: z.array(settingPlanChange).min(1).max(SETTING_PLAN_CHANGES_MAX),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SettingPlanRow = z.infer<typeof settingPlanRow>;
export const settingPlanKey = (row: Pick<SettingPlanRow, "user_id" | "plan_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `SETTING_PLAN#${row.plan_id}` });
export const settingPlanCodec = rowCodec({ latest: { version: 1, schema: settingPlanRow }, writeVersion: 1, keyOf: settingPlanKey });
