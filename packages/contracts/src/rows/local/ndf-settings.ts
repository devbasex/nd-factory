import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, restCount, type RowKey, sha256Hex } from "../common.ts";
import { containerId } from "./conversation-ids.ts";

// ndf設定の、読んだ値と定義の行

// ---- ndf設定（#752。detail/ndf-settings.md） ----

// 見る場所。セッションと開発コンテナは会話のコンテナの ID で、PC だけのときは pc
export const NDF_PC_PLACE = "pc";
export const NDF_SETTINGS_MAX = 500;
export const NDF_SCOPES_MAX = 16;
export const NDF_SETTING_VALUE_MAX = 4_000;
export const NDF_SETTING_TEXT_MAX = 1_000;
export const ndfSettingKey = z.string().min(1).max(200);
// スコープ・区分・使わなかった理由の語は NDF が決める。NDF が語を足しても受けられるよう、形だけを縛る
const ndfSettingWord = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const ndfSettingPath = z.string().min(1).max(300).nullable();

// フロントから値を入れられるキーの形（NDF の定義の JSON Schema のうち、1 つの欄で表せるもの）。ほかの語を使う定義には付けず、変えられないキーとして扱う
export const ndfSettingRule = z.strictObject({
  type: z.enum(["string", "integer", "number", "boolean"]),
  enum: z.array(z.union([z.string().max(200), z.number()])).min(1).max(100).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  minLength: z.int().min(0).optional(),
  maxLength: z.int().min(0).optional(),
  pattern: z.string().min(1).max(500).optional(),
});
export type NdfSettingRule = z.infer<typeof ndfSettingRule>;

// キーの定義（`ndf settings schema`）のうち、フロントが使うもの。pending は、NDF がまだこの設定を使わないこと（書いても動きは変わらない）。
// settable は NDF がコマンドからの書き込みを受けるか、managed は別のページで決めるので ndf設定では変えないこと。rule とこの 2 つを付けない前の nd ランタイムのキーは、変えられない
export const ndfSettingDefinition = z.strictObject({
  key: ndfSettingKey,
  description: z.string().max(NDF_SETTING_TEXT_MAX),
  description_en: z.string().max(NDF_SETTING_TEXT_MAX).nullable(),
  unit: z.string().min(1).max(64).nullable(),
  class: ndfSettingWord,
  scopes: z.array(ndfSettingWord).max(NDF_SCOPES_MAX),
  // 上限で切った、値を置けるスコープの数
  scopes_rest: restCount,
  pending: z.boolean(),
  settable: z.boolean().optional(),
  rule: ndfSettingRule.optional(),
  managed: z.literal("concurrency").optional(),
});
export type NdfSettingDefinition = z.infer<typeof ndfSettingDefinition>;

// スコープ 1 つの値。value は値の JSON の文字列。omitted は値を送らなかった理由で、command は実行の中身を決める区分（知らない区分も同じ扱い）、too_large は大きすぎる値
const ndfScopeValue = {
  scope: ndfSettingWord,
  value: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  omitted: z.enum(["command", "too_large"]).optional(),
  path: ndfSettingPath,
};
const checkOmitted = (v: { value: string | null; omitted?: string | undefined }): boolean => (v.value === null) === (v.omitted !== undefined);
const OMITTED = { message: "値が無いのは、送らなかった理由があるときだけ" };
// 効いている値と、決めたスコープ（`ndf settings list`）。unused は使わなかった値と、その理由。merged は重ねて 1 つの値にしたスコープ。
// after_removal は、removed のスコープの値を消した後に効く値と、決めるスコープ（NDF に、そのスコープの無い設定を読ませた答え）
export const ndfSettingValue = z
  .strictObject({
    key: ndfSettingKey,
    ...ndfScopeValue,
    merged: z.array(ndfSettingWord).max(NDF_SCOPES_MAX),
    unused: z.array(z.strictObject({ ...ndfScopeValue, reason: ndfSettingWord }).refine(checkOmitted, OMITTED)).max(NDF_SCOPES_MAX),
    after_removal: z.array(z.strictObject({ ...ndfScopeValue, removed: ndfSettingWord }).refine(checkOmitted, OMITTED)).max(NDF_SCOPES_MAX).optional(),
    // 上限で切った、重ねたスコープ（merged）と使わなかった値（unused）の数
    rest: z.strictObject({ merged: restCount, unused: restCount }).optional(),
  })
  .refine(checkOmitted, OMITTED);
export type NdfSettingValue = z.infer<typeof ndfSettingValue>;

// 値を出せない理由。unsupported は settings の無い前の NDF、format_unknown は nd ランタイムが知らない出力の形、
// ndf_missing は NDF が見つからない、unreadable は NDF が設定のファイルを読めない（text は NDF の理由）
export const ndfSettingProblem = z.strictObject({ code: z.enum(["unsupported", "format_unknown", "ndf_missing", "unreadable"]), text: z.string().max(NDF_SETTING_TEXT_MAX) });
export type NdfSettingProblem = z.infer<typeof ndfSettingProblem>;

// 見る場所 1 つの読み取り。definitions_digest はキーの定義の要約値で、読めなければ null。unknown は、その NDF が知らないキー。
// undelivered は、PC の設定をこの場所の NDF へ渡せなかったスコープと、NDF の断った理由
export const ndfSettingReading = z.strictObject({
  place: containerId,
  ndf_version: z.string().min(1).max(64).nullable(),
  definitions_digest: sha256Hex.nullable(),
  problem: ndfSettingProblem.nullable(),
  values: z.array(ndfSettingValue).max(NDF_SETTINGS_MAX),
  unknown: z.array(z.strictObject({ key: ndfSettingKey, scope: ndfSettingWord, path: ndfSettingPath })).max(NDF_SETTINGS_MAX),
  undelivered: z.array(z.strictObject({ scope: ndfSettingWord, text: z.string().max(NDF_SETTING_TEXT_MAX) })).max(NDF_SCOPES_MAX).optional(),
  // 上限で切った、定義・値・知らないキーの数
  rest: z.strictObject({ definitions: restCount, values: restCount, unknown: restCount }).optional(),
  read_at: utcDateTime,
});
export type NdfSettingReading = z.infer<typeof ndfSettingReading>;

// 最後に届いた読み取りの行（MACHINE#<マシン> / NDF_VALUES#<場所>）。届くたびに丸ごと上書きし、セッションを削除すると消す
export const ndfValuesRow = overwriteRow(1, { machine_id: idOf("mch"), ...ndfSettingReading.shape, received_at: utcDateTime, expire_at: expireAt });
export type NdfValuesRow = z.infer<typeof ndfValuesRow>;
export const ndfValuesKey = (row: Pick<NdfValuesRow, "machine_id" | "place">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_VALUES#${row.place}` });

// キーの定義の行（MACHINE#<マシン> / NDF_SCHEMA#<要約値>）。同じ定義の NDF を使う場所で共有し、使われなくなると期限で消える
export const ndfDefinitions = z.array(ndfSettingDefinition).max(NDF_SETTINGS_MAX);
export const ndfSchemaRow = overwriteRow(1, { machine_id: idOf("mch"), digest: sha256Hex, definitions: ndfDefinitions, expire_at: expireAt });
export type NdfSchemaRow = z.infer<typeof ndfSchemaRow>;
export const ndfSchemaKey = (row: Pick<NdfSchemaRow, "machine_id" | "digest">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_SCHEMA#${row.digest}` });

// 持ち主が ndf設定のページで見ている場所と、最後に読んだ時刻の行（MACHINE#<マシン> / NDF_VIEW）。見ている間だけ、nd ランタイムに読み直しを頼む
export const ndfViewRow = overwriteRow(1, { machine_id: idOf("mch"), place: containerId, viewed_at: utcDateTime, expire_at: expireAt });
export type NdfViewRow = z.infer<typeof ndfViewRow>;
export const ndfViewKey = (row: Pick<NdfViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "NDF_VIEW" });
export const ndfValuesCodec = rowCodec({ latest: { version: 1, schema: ndfValuesRow }, writeVersion: 1, keyOf: ndfValuesKey });
export const ndfSchemaCodec = rowCodec({ latest: { version: 1, schema: ndfSchemaRow }, writeVersion: 1, keyOf: ndfSchemaKey });
export const ndfViewCodec = rowCodec({ latest: { version: 1, schema: ndfViewRow }, writeVersion: 1, keyOf: ndfViewKey });
