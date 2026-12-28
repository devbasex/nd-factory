import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";
import { containerId } from "./conversation-ids.ts";
import { NDF_SETTING_TEXT_MAX, NDF_SETTING_VALUE_MAX, NDF_SETTINGS_MAX, ndfSettingKey } from "./ndf-settings.ts";
import { subPatrolChange } from "./sub-patrols.ts";

// ndf設定の、変更とリポジトリの変更の行

// PC の 2 つのファイルが持ち、各コンテナへ渡すスコープ。フロントから 1 つのキーずつ変える先でもある。
// コンテナのスコープは NDF が廃止したので（#1196）、ここに無い
export const ndfPcFileScope = z.enum(["user", "pc"]);
export type NdfPcFileScope = z.infer<typeof ndfPcFileScope>;
// フロントから変えられるスコープ。リポジトリの変更は、まとめて Pull Request にする
export const ndfWritableScope = z.enum([...ndfPcFileScope.options, "repo"]);
export type NdfWritableScope = z.infer<typeof ndfWritableScope>;
// フロントから書く値（値の JSON の文字列）の上限
export const NDF_WRITTEN_VALUE_MAX = 1_000;
// フロントに返す変更の数の上限（新しい順）
export const NDF_CHANGES_SHOWN_MAX = 100;
export const ndfWrittenValue = z.string().min(1).max(NDF_WRITTEN_VALUE_MAX);
export const ndfWrittenSetting = z.strictObject({ key: ndfSettingKey, value: ndfWrittenValue });
export type NdfWrittenSetting = z.infer<typeof ndfWrittenSetting>;

// ユーザーの設定の正本の行（USER#<利用者> / NDF_SETTINGS）。version は、PC が受け取ったかを比べる版でもある
export const ndfUserSettingsRow = overwriteRow(1, { user_id: idOf("usr"), values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX), updated_at: utcDateTime });
export type NdfUserSettingsRow = z.infer<typeof ndfUserSettingsRow>;
export const ndfUserSettingsKey = (row: Pick<NdfUserSettingsRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "NDF_SETTINGS" });

// PC がユーザーの設定を受け取った結果の行（MACHINE#<マシン> / NDF_USER）。settings_version は最後に試した版で、problem は書けなかった理由（書けたら null）。
// reported_at はその結果を最初に知らせた時刻で、同じ結果の知らせ直しでは進めない（#967）
export const ndfUserReceiptRow = overwriteRow(1, { machine_id: idOf("mch"), settings_version: z.int().min(1), problem: z.string().max(NDF_SETTING_TEXT_MAX).nullable(), reported_at: utcDateTime });
export type NdfUserReceiptRow = z.infer<typeof ndfUserReceiptRow>;
export const ndfUserReceiptKey = (row: Pick<NdfUserReceiptRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "NDF_USER" });

// 変更 1 つの行。所有PC の変更は MACHINE#<マシン>、ユーザーの変更は USER#<利用者> の下の NDF_CHANGE#<変更の ID>。value が null なら削除。
// place（見る場所）を持つ行は、廃止したコンテナのスコープの変更で、MACHINE#<マシン> の下の NDF_CHANGE_IN#<変更の ID> にある。新しくは作らず、
// 残っている行は PC へ渡さずに取り消し、フロントにも返さない（#1196）。期限で消えたら place を消す。
// pending 渡す前・handed PC に渡した（結果待ち）・applied 反映した（ユーザーの変更は保存した）・conflict 待つ間に PC かコンテナの値が変わった・
// failed PC かコンテナの NDF が断った・withdrawn 取り下げたか、後の変更に置き換えたか、コンテナが無くなった。expected はフロントで見ていた値、current は断ったときの値。
// settings_version は、ユーザーの変更を保存した版
export const ndfChangeState = z.enum(["pending", "handed", "applied", "conflict", "failed", "withdrawn"]);
export type NdfChangeState = z.infer<typeof ndfChangeState>;
const seenValue = z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable();
export const ndfChangeRow = overwriteRow(1, {
  change_id: idOf("nsc"),
  user_id: idOf("usr"),
  machine_id: idOf("mch").nullable(),
  place: containerId.optional(),
  key: ndfSettingKey,
  value: ndfWrittenValue.nullable(),
  expected: seenValue,
  state: ndfChangeState,
  current: seenValue,
  text: z.string().max(NDF_SETTING_TEXT_MAX),
  settings_version: z.int().min(1).nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type NdfChangeRow = z.infer<typeof ndfChangeRow>;
export const ndfChangeKey = (row: Pick<NdfChangeRow, "change_id" | "user_id" | "machine_id" | "place">): RowKey => ({
  pk: row.machine_id === null ? `USER#${row.user_id}` : `MACHINE#${row.machine_id}`,
  sk: `${row.place === undefined ? "NDF_CHANGE" : "NDF_CHANGE_IN"}#${row.change_id}`,
});

// リポジトリの変更 1 回分の行（MACHINE#<マシン> / NDF_PULL#<変更の ID>）。まとめて 1 つの Pull Request にする。place は、値を見ていたセッション。
// pending 渡す前・handed PC に渡した（結果待ち）・open Pull Request が開いている・merged マージした・closed マージせずに閉じた・unchanged 宛て先の値がもう同じ・
// conflict 宛て先の値がフロントで見ていた値と違う（conflicts に今の値）・failed 作れなかった・withdrawn 取り下げた。updated_at は、open の間は最後に GitHub で確かめた時刻
export const NDF_PULL_CHANGES_MAX = 50;
export const ndfRepositoryChange = z.strictObject({ key: ndfSettingKey, value: ndfWrittenValue.nullable(), expected: seenValue });
export type NdfRepositoryChange = z.infer<typeof ndfRepositoryChange>;
export const ndfPullState = z.enum(["pending", "handed", "open", "merged", "closed", "unchanged", "conflict", "failed", "withdrawn"]);
export type NdfPullState = z.infer<typeof ndfPullState>;
export const ndfPullProblem = z.enum(["github_login_required", "repo_not_writable", "repo_not_allowed", "clone_failed", "push_refused", "setting_refused", "pull_request_failed"]);
export type NdfPullProblem = z.infer<typeof ndfPullProblem>;
// プロジェクトの Dockerfile（主リポジトリの .ndf/session.Dockerfile）の大きさの上限（バイト。UTF-8）。守りの検査（packages/core の session-dockerfile.ts）もこれで測る
export const SESSION_DOCKERFILE_MAX_BYTES = 64 * 1024;
const dockerfileText = z.string().min(1).max(SESSION_DOCKERFILE_MAX_BYTES);
// リポジトリの変更で、プロジェクトの Dockerfile を書くこと（docs/nd-factory/detail/project-images.md の「編集のしかた」）。content は書く中身で、null なら消す。
// expected は、フロントが見ていた中身の SHA-256（UTF-8 の中身の 16 進）で、無いと見ていたか、まだ読んでいなければ null。宛て先の今の中身と違えば書かない
export const ndfDockerfileChange = z.strictObject({ content: dockerfileText.nullable(), expected: sha256Hex.nullable() });
export type NdfDockerfileChange = z.infer<typeof ndfDockerfileChange>;
// PC が返す中身。number は Pull Request の番号（無ければ null）、text は失敗の理由。
// dockerfile_conflict は、宛て先の Dockerfile がフロントの見ていた中身と違ったときだけ付け、宛て先の今の中身（無ければ null）を持つ
export const ndfPullOutcome = {
  number: z.int().min(1).nullable(),
  conflicts: z.array(z.strictObject({ key: ndfSettingKey, current: seenValue })).max(NDF_PULL_CHANGES_MAX),
  dockerfile_conflict: z.strictObject({ current: dockerfileText.nullable() }).optional(),
  problem: ndfPullProblem.nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
};
// prepare の付いた行は、プロジェクトに足したリポジトリの .ndf/ の用意（docs/nd-factory/detail/ndf-settings.md の「.ndf/ の用意」）。足すときに PC があるとは限らないので
// USER#<利用者> の下に置き、place は無く、machine_id は渡した PC（渡す前は null）を持つ
export const ndfPullRow = overwriteRow(1, {
  change_id: idOf("nsc"),
  user_id: idOf("usr"),
  machine_id: idOf("mch").nullable(),
  project_id: idOf("prj"),
  place: idOf("ses").optional(),
  prepare: z.literal(true).optional(),
  repository: githubRepo,
  // ndf設定の変更。Dockerfile だけを変えるときは空
  changes: z.array(ndfRepositoryChange).max(NDF_PULL_CHANGES_MAX),
  // プロジェクトの Dockerfile の変更。変えなければ無い
  dockerfile: ndfDockerfileChange.optional(),
  // サブリポジトリの巡回の変更（sub_patrols.update）。この行は changes と dockerfile を持たない。
  // conflict のときの conflicts は、キー `queue.sub_patrols` の、このサブリポジトリの今の値（NDF の形の JSON。書いていなければ null）を持つ
  sub_patrol: subPatrolChange.optional(),
  state: ndfPullState,
  ...ndfPullOutcome,
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type NdfPullRow = z.infer<typeof ndfPullRow>;
export const ndfMachinePullKey = (row: { readonly machine_id: string; readonly change_id: string }): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_PULL#${row.change_id}` });
export const ndfPullKey = ({ prepare, user_id, machine_id, change_id }: Pick<NdfPullRow, "machine_id" | "change_id" | "user_id" | "prepare">): RowKey =>
  prepare === true || machine_id === null ? { pk: `USER#${user_id}`, sk: `NDF_PULL#${change_id}` } : ndfMachinePullKey({ machine_id, change_id });
export const ndfUserSettingsCodec = rowCodec({ latest: { version: 1, schema: ndfUserSettingsRow }, writeVersion: 1, keyOf: ndfUserSettingsKey });
export const ndfUserReceiptCodec = rowCodec({ latest: { version: 1, schema: ndfUserReceiptRow }, writeVersion: 1, keyOf: ndfUserReceiptKey });
export const ndfChangeCodec = rowCodec({ latest: { version: 1, schema: ndfChangeRow }, writeVersion: 1, keyOf: ndfChangeKey });
export const ndfPullCodec = rowCodec({ latest: { version: 1, schema: ndfPullRow }, writeVersion: 1, keyOf: ndfPullKey });
