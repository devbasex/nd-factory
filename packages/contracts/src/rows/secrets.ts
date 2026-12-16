import { z } from "zod";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { expireAt, overwriteRow, type RowKey, versionlessRow } from "./common.ts";

// db-secrets の行（シークレット・その暗号文・名前の重なりを防ぐ行・消した記録）。docs/nd-factory/detail/secrets.md の「保管」

// 値を KMS で暗号化するときの文脈（encryption context）の、用途の項目。アプリのロールの権限の境界が、この項目のある
// 直の暗号化と復号だけを許すので、書き手と読み手は必ずこれを文脈に入れる
export const SECRET_CONTEXT = { purpose: "secret" } as const;

// 暗号化と復号で同じ値を渡す文脈。置き場とシークレットの ID も入れ、別の行へ写した暗号文を復号できなくする。
// 文脈は CloudTrail に平文で載るので、名前と値は入れない
export const secretContextOf = ({ holder_id, secret_id }: SecretRef): Record<string, string> => ({ ...SECRET_CONTEXT, holder_id, secret_id });

// 受ける値の上限。KMS の Encrypt が 1 回に受ける長さ
export const SECRET_VALUE_MAX_BYTES = 4_096;

// KMS の Encrypt が返す暗号文の上限。受ける値は 4,096 バイトまでで、暗号文には鍵の情報などが足される
const CIPHERTEXT_MAX_BYTES = 6_144;

// 環境変数の名前。使えない名前（PATH など）は操作が断る
export const secretName = z.string().max(128).regex(/^[A-Z_][A-Z0-9_]*$/);

// 置き場の ID。利用者・プロジェクト・チームのどれか
export const secretHolderId = z.union([idOf("usr"), idOf("prj"), idOf("team")]);

export type SecretRef = { readonly holder_id: string; readonly secret_id: string };
const holderPk = (row: Pick<SecretRef, "holder_id">) => `HOLDER#${row.holder_id}`;

// env は環境変数に値を入れ、file は中身をファイルに置いて、環境変数にそのパスを入れる
export const secretKind = z.enum(["env", "file"]);
// いつも渡すか、始めるときに選んだ回だけ渡すか
export const secretDelivery = z.enum(["always", "ask"]);
export const secretDescription = z.string().min(1).max(500);

// シークレット（HOLDER#<置き場> / SECRET#<シークレット>）。上書き。値を持たず、暗号文は別の行に置く
export const secretRow = overwriteRow(1, {
  secret_id: idOf("sec"),
  holder_id: secretHolderId,
  name: secretName,
  kind: secretKind,
  delivery: secretDelivery,
  description: secretDescription.optional(),
  // 渡すプロジェクト。置き場がプロジェクトなら、その 1 つだけに渡すので持たない
  project_ids: z.array(idOf("prj")).optional(),
  // 登録したときのチーム。置き場がプロジェクトのときだけ持ち、今の割り当てと違えば渡さない
  team_id: idOf("team").optional(),
  has_value: z.boolean(),
  updated_by: idOf("usr"),
  updated_at: utcDateTime,
});
export type SecretRow = z.infer<typeof secretRow>;
export const secretKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `SECRET#${row.secret_id}` });

// KMS の暗号文（HOLDER#<置き場> / VALUE#<シークレット>）。上書き。一覧の読み出しが触れないように分ける
export const secretValueRow = overwriteRow(1, {
  secret_id: idOf("sec"),
  holder_id: secretHolderId,
  ciphertext: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= CIPHERTEXT_MAX_BYTES),
});
export type SecretValueRow = z.infer<typeof secretValueRow>;
export const secretValueKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `VALUE#${row.secret_id}` });

// 置き場の中の名前の重なりを防ぐ行（HOLDER#<置き場> / NAME#<名前>）。作ると消すだけ。
// 置き場がプロジェクトなら、登録したときのチームも並びの鍵に入れる。移した後のチームが、前のチームの名前とぶつからず、その存在も分からない
export const secretNameRow = versionlessRow(1, { secret_id: idOf("sec"), holder_id: secretHolderId, name: secretName, team_id: idOf("team").optional() });
export type SecretNameRow = z.infer<typeof secretNameRow>;
export const secretNameKey = (row: Pick<SecretNameRow, "holder_id" | "name" | "team_id">): RowKey => ({
  pk: holderPk(row),
  sk: row.team_id === undefined ? `NAME#${row.name}` : `NAME#${row.name}#${row.team_id}`,
});

// 消したシークレットの名前（HOLDER#<置き場> / DELETED#<シークレット>）。操作の記録は ID だけを持つので、記録と同じ期間だけ名前を引けるように残す
export const secretDeletedRow = versionlessRow(1, {
  secret_id: idOf("sec"),
  holder_id: secretHolderId,
  name: secretName,
  team_id: idOf("team").optional(),
  deleted_by: idOf("usr"),
  deleted_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretDeletedRow = z.infer<typeof secretDeletedRow>;
export const secretDeletedKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `DELETED#${row.secret_id}` });

// #754 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const secretCodec = rowCodec({ latest: { version: 1, schema: secretRow }, writeVersion: 1, keyOf: secretKey });
export const secretValueCodec = rowCodec({ latest: { version: 1, schema: secretValueRow }, writeVersion: 1, keyOf: secretValueKey });
export const secretNameCodec = rowCodec({ latest: { version: 1, schema: secretNameRow }, writeVersion: 1, keyOf: secretNameKey });
export const secretDeletedCodec = rowCodec({ latest: { version: 1, schema: secretDeletedRow }, writeVersion: 1, keyOf: secretDeletedKey });
