import { z } from "zod";
import { awsSso } from "../../aws-sso.ts";
import { awsRoleArn, cloudName, gcpProvider, gcpServiceAccount } from "../../cloud-federation.ts";
import { SETUP_CANDIDATES_MAX, setupCandidate, setupFindings } from "../../cloud-setup-shapes.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";
import { authPublicKey, authUrl, authUserCode, sealedCode } from "./ndf-auths.ts";

// クラウドの自動設定の準備の行（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）。
// クラウドへ書き込める認証は持たない。貼り付けたコードは、ブラウザーで暗号化した暗号文だけを、PC が受け取るまで持つ

// requested 始めた → preparing PC が用意している → waiting ログインを待つ → choosing 対象を選ぶ → confirming 内容を確かめる →
// running 作っている → saved 保存した。どこからでも failed・cancelled になる
export const cloudSetupState = z.enum(["requested", "preparing", "waiting", "choosing", "confirming", "running", "saved", "failed", "cancelled"]);
export type CloudSetupState = z.infer<typeof cloudSetupState>;

// PC が知らせる失敗の種類。denied 権限が足りない・organization 組織の決まりで止められた・login ログインが切れた・billing 課金か API の有効化ができない・other そのほか
export const cloudSetupFailure = z.enum(["denied", "organization", "login", "billing", "other"]);
// 届いた結果を保存しなかった理由。owner_changed 始めた人がチームのオーナーか PC の持ち主でなくなった・project_changed 今のプロジェクトの結果でない・
// setting_changed 始めた後に連携が変わった・result_mismatch 確かめた内容と違う
export const cloudSetupUnsaved = z.enum(["owner_changed", "project_changed", "setting_changed", "result_mismatch"]);
export type CloudSetupUnsaved = z.infer<typeof cloudSetupUnsaved>;
// 失敗の種類。expired は期限を過ぎた
export const cloudSetupProblem = z.enum(["expired", ...cloudSetupFailure.options, ...cloudSetupUnsaved.options]);

// 実行の段。この順に進み、要らない段は飛ばす。look 既にあるものを調べる・services API を有効にする・pool プール・provider ID プロバイダ・role ロール・permission 権限・save 設定を保存する
export const cloudSetupStep = z.enum(["look", "services", "pool", "provider", "role", "permission", "save"]);
export type CloudSetupStep = z.infer<typeof cloudSetupStep>;
// 足りない権限の名前。クラウドの文をそのまま通さないよう、名前に使う文字だけを受ける
export const cloudSetupPermission = z.string().regex(/^[A-Za-z0-9_.:*-]{1,128}$/);
export const CLOUD_SETUP_PERMISSIONS_MAX = 20;
export const cloudSetupMissing = z.array(cloudSetupPermission).max(CLOUD_SETUP_PERMISSIONS_MAX);

// 全体の期限（秒）。過ぎた行は TTL で消える。ログインを待つ間の短い期限は、行の waiting が持つ
export const CLOUD_SETUP_TTL_SECONDS = 1_800;
// PC がログインの URL を知らせてから、ログインを待つ長さ（秒）
export const CLOUD_SETUP_LOGIN_SECONDS = 600;

export const signedInAs = z.string().min(1).max(320);

// 選べる対象。AWS のアカウントの番号とロールの名前か、Google Cloud のプロジェクトの ID
const targetId = z.string().regex(/^[a-z0-9.:-]{1,64}$/);
const targetRole = z.string().regex(/^[\w+=,.@-]{1,64}$/);
export const cloudSetupChoice = z.strictObject({ target_id: targetId, role: targetRole.nullable() });
export const cloudSetupTarget = cloudSetupChoice.extend({ name: z.string().min(1).max(200).nullable() });
export const CLOUD_SETUP_TARGETS_MAX = 200;

// 使うと確かめた候補
export const cloudSetupCandidateChoice = z.strictObject({ value: setupCandidate.shape.value, service_account: gcpServiceAccount.nullable() });

// 確かめに出す内容。revision は、調べ直すたびに 1 上げる
export const cloudSetupCheck = z.strictObject({ revision: z.int().min(1), ...setupFindings, account: setupFindings.account.strict(), candidates: z.array(setupCandidate.strict()).max(SETUP_CANDIDATES_MAX) });

// 始めた時の連携の値
export const cloudSetupBefore = z.union([z.strictObject({ role_arn: awsRoleArn }), z.strictObject({ provider: gcpProvider, service_account: gcpServiceAccount.nullable() })]);
// 保存したロールかプロバイダと、結果の時の権限。hidden は、読めない範囲があったか
export const cloudSetupSaved = setupCandidate.strict().extend({ hidden: setupFindings.hidden });

// 準備 1 回（MACHINE#<PC> / CLOUD_SETUP#<ID>）。上書き
export const cloudSetupRow = overwriteRow(1, {
  setup_id: idOf("cst"),
  machine_id: idOf("mch"),
  // 始めた人。PC の持ち主
  user_id: idOf("usr"),
  project_id: idOf("prj"),
  cloud: cloudName,
  // 会社のアクセスポータルでログインするときの、開始 URL とリージョン。普通のログインでは null
  portal: awsSso.nullable(),
  // 始めた時の、このクラウドの連携の値。保存の前に、変わっていないかを照らす
  before: cloudSetupBefore.nullable(),
  state: cloudSetupState,
  // PC が出したログインの URL・デバイスのコード・このログインだけの公開鍵と、ログインを待つ期限
  waiting: z.strictObject({ url: authUrl, user_code: authUserCode.nullable(), public_key: authPublicKey.nullable(), until: utcDateTime }).nullable(),
  // 貼り付けたコードの暗号文。PC が受け取るか、終わったら null にする。受け取った後も、渡した時刻は残る
  sealed: sealedCode.nullable(),
  code_sent_at: utcDateTime.nullable(),
  // ログインした人の名前かメールアドレス。本人のフロントにだけ出す
  signed_in_as: signedInAs.nullable(),
  targets: z.array(cloudSetupTarget).max(CLOUD_SETUP_TARGETS_MAX),
  // 一覧に入らなかった対象の数
  remaining_targets: z.int().nonnegative().optional(),
  target: cloudSetupChoice.nullable(),
  // 調べた内容。seen は、作る前に様子が変わっていないかをスクリプトが照らす値
  check: cloudSetupCheck.extend({ seen: sha256Hex }).nullable(),
  // 人が確かめた内容。candidate が null なら新しく作る。これが付くまで、PC へ実行の指示を渡さない
  confirmed: z.strictObject({ revision: cloudSetupCheck.shape.revision, candidate: cloudSetupCandidateChoice.nullable() }).nullable(),
  problem: cloudSetupProblem.nullable(),
  // 実行中に PC が知らせた今の段。止まった後は、止まった段
  step: cloudSetupStep.optional(),
  // 権限が足りずに止まったときの、足りない権限
  missing_permissions: cloudSetupMissing.optional(),
  saved: cloudSetupSaved.optional(),
  // 取り消した準備を、PC が止めて片付け終えた。付くまで、止める指示を渡す
  stopped: z.literal(true).optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type CloudSetupRow = z.infer<typeof cloudSetupRow>;
export const cloudSetupKey = (row: Pick<CloudSetupRow, "machine_id" | "setup_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `CLOUD_SETUP#${row.setup_id}` });
export const cloudSetupCodec = rowCodec({ latest: { version: 1, schema: cloudSetupRow }, writeVersion: 1, keyOf: cloudSetupKey });

// プロジェクトとクラウドごとの、最後に始めた準備（PROJECT#<プロジェクト> / CLOUD_SETUP_LATEST#<クラウド>）。上書き。
// 準備の行は PC の区切りにあるので、別の PC の準備と重ねて始めないよう、始めるときにこの 1 行を条件つきで書き換える。様子は持たず、準備の行から読む
export const cloudSetupLatestRow = overwriteRow(1, {
  project_id: idOf("prj"),
  cloud: cloudName,
  machine_id: idOf("mch"),
  setup_id: idOf("cst"),
  expire_at: expireAt,
});
export type CloudSetupLatestRow = z.infer<typeof cloudSetupLatestRow>;
export const cloudSetupLatestKey = (row: Pick<CloudSetupLatestRow, "project_id" | "cloud">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `CLOUD_SETUP_LATEST#${row.cloud}` });
export const cloudSetupLatestCodec = rowCodec({ latest: { version: 1, schema: cloudSetupLatestRow }, writeVersion: 1, keyOf: cloudSetupLatestKey });
