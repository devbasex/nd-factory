import { z } from "zod";
import { idOf } from "../../ids.ts";
import { refusedRefusal } from "../../refusal.ts";
import { NDF_PULL_CHANGES_MAX, NDF_SETTING_TEXT_MAX, NDF_SETTING_VALUE_MAX, NDF_SETTINGS_MAX, ndfDefinitions, ndfDockerfileChange, ndfPullOutcome, ndfPullState, ndfRepositoryChange, ndfSettingKey, ndfSettingReading, ndfWrittenSetting, ndfWrittenValue } from "../../rows/local.ts";
import { subPatrolChange } from "../../rows/local/sub-patrols.ts";
import { githubRepo } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { batchItemResult, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#752");

export const NDF_SETTINGS_OPERATIONS = [
  self("machine", "machine.ndf_setting_reports.create", "write", PERIODIC),
  self("machine", "machine.ndf_settings.list", "write", PERIODIC),
  self("machine", "machine.ndf_setting_results.create", "write"),
] as const;

// ---- ndf設定（#752。detail/ndf-settings.md） ----

// 見る場所 1 つの読み取り。定義は要約値だけを送り、応答が求めたときに、同じ読み取りへ本体を添えて送り直す
export const ndfSettingReportRequest = z.strictObject({ reading: ndfSettingReading, definitions: ndfDefinitions.optional() });
export type NdfSettingReportRequest = z.infer<typeof ndfSettingReportRequest>;
// closed は、サーバーが知らない場所（削除したセッションなど）の読み取りで、何も残さない。definitions_wanted は、定義の本体を持っていないこと
export const ndfSettingReportResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), definitions_wanted: z.boolean(), request_interval_seconds: requestIntervalSeconds });
export type NdfSettingReportResponse = z.infer<typeof ndfSettingReportResponse>;

// 1 回に渡す変更の数の上限。残りは次の回に渡す
export const NDF_CHANGE_BATCH_MAX = 50;
export const ndfSettingsRequest = z.strictObject({});
// 所有PC のスコープの変更 1 つ。value が null なら削除。expected は、フロントで見ていた今の値（無ければ null）
export const machineNdfChange = z.strictObject({ change_id: idOf("nsc"), key: ndfSettingKey, value: ndfWrittenValue.nullable(), expected: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable() });
export type MachineNdfChange = z.infer<typeof machineNdfChange>;
// リポジトリの変更。number が null なら、changes と dockerfile（プロジェクトの Dockerfile。変えなければ無い）をまとめて Pull Request にする。
// 番号があれば、その Pull Request がまだ開いているかだけを確かめる。prepare なら、.ndf/ の無いリポジトリへ、NDF に作らせた設定を足す。
// sub_patrol なら、メインのリポジトリの設定 `queue.sub_patrols` のうち、1 つのサブリポジトリの値だけを変える。changes には載せない
export const machineNdfPull = z.strictObject({ change_id: idOf("nsc"), team_id: idOf("team"), repository: githubRepo, number: ndfPullOutcome.number, changes: z.array(ndfRepositoryChange).max(NDF_PULL_CHANGES_MAX), dockerfile: ndfDockerfileChange.optional(), prepare: z.literal(true).optional(), sub_patrol: subPatrolChange.optional() });
export type MachineNdfPull = z.infer<typeof machineNdfPull>;
// user はユーザーの設定の全体と版。フロントから 1 度も保存していなければ null で、PC のファイルには触れない
export const ndfSettingsResponse = z.strictObject({
  user: z.strictObject({ version: z.int().min(1), values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX) }).nullable(),
  changes: z.array(machineNdfChange).max(NDF_CHANGE_BATCH_MAX),
  // リポジトリの変更と、この PC で使用するチーム。渡すものが無いときと、受け取れない前の nd ランタイムには付けない
  repositories: z.strictObject({ enabled_team_ids: z.array(idOf("team")), pulls: z.array(machineNdfPull).min(1).max(NDF_CHANGE_BATCH_MAX) }).optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type NdfSettingsResponse = z.infer<typeof ndfSettingsResponse>;

// 変更ごとの結果と、ユーザーの設定を受け取った結果。current は conflict のときの、変える先の今の値（無ければ null）、text と problem は断った理由
export const ndfChangeResult = z.strictObject({
  change_id: idOf("nsc"),
  state: z.enum(["applied", "conflict", "failed"]),
  current: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
});
export type NdfChangeResult = z.infer<typeof ndfChangeResult>;
export const ndfPullResult = z.strictObject({ change_id: idOf("nsc"), state: ndfPullState.exclude(["pending", "handed", "withdrawn"]), ...ndfPullOutcome });
export type NdfPullResult = z.infer<typeof ndfPullResult>;
export const ndfSettingResultsRequest = z
  .strictObject({ results: z.array(ndfChangeResult).max(NDF_CHANGE_BATCH_MAX), user: z.strictObject({ version: z.int().min(1), problem: z.string().max(NDF_SETTING_TEXT_MAX).nullable() }).optional(), pulls: z.array(ndfPullResult).min(1).max(NDF_CHANGE_BATCH_MAX).optional() })
  .refine((v) => v.results.length > 0 || v.user !== undefined || v.pulls !== undefined, { message: "results・user・pulls のどれかを載せる" });
export type NdfSettingResultsRequest = z.infer<typeof ndfSettingResultsRequest>;
// results は変更の results の順の結果。refused_pulls は、pulls のうち形が誤っていて断った件（index は pulls の何番目か）で、使える機能 refusal_result を知らせる版にだけ、断った件があるときに載せる
export const ndfSettingResultsResponse = z.strictObject({ results: z.array(batchItemResult).max(NDF_CHANGE_BATCH_MAX), refused_pulls: z.array(refusedRefusal.extend({ index: z.int().nonnegative() })).max(NDF_CHANGE_BATCH_MAX).optional(), request_interval_seconds: requestIntervalSeconds });
