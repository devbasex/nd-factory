import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { foundCandidatesShape, SECRET_CANDIDATES_MAX, secretLocation } from "../../secret-sources.ts";
import { utcDateTime } from "../../values.ts";
import { heldAccountGroup, heldAccountGroupRef } from "../account-groups.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { secretDelivery, secretDescription, secretKind, secretName } from "../secrets.ts";
import { heldEntryChange } from "./secret-entries.ts";

// PC の認証情報の転送の行

// ---- PC の認証情報の転送（#1505。docs/nd-factory/secret-transfer.md の「操作と行」） ----

// 探す依頼の進み。requested フロントが依頼した → scanned マシンが候補を返した
export const secretScanState = z.enum(["requested", "scanned"]);
export type SecretScanState = z.infer<typeof secretScanState>;
// 探した結果を残す長さ（秒）。名前と場所はサーバーに 1 日だけ残す
export const SECRET_SCAN_TTL_SECONDS = 86_400;

// 確定の行の進み。confirmed 本人が確定した → delivered マシンが値を送り、候補ごとの登録を終えた
export const secretTransferState = z.enum(["confirmed", "delivered"]);
export type SecretTransferState = z.infer<typeof secretTransferState>;
// 確定から、マシンが値を送れる長さ（秒）。過ぎた確定の値は受けない（secret-transfer.md の「値の届け方」）
export const SECRET_TRANSFER_DELIVER_SECONDS = 600;
// 1 回の確定で送れる候補の数。1 セッションへ渡すシークレットの数（SESSION_SECRETS_MAX）と同じにする（packages/contracts/test/local-operations.test.ts が確かめる）
export const SECRET_TRANSFER_ENTRIES_MAX = 64;

// 候補 1 件の登録先。candidate は探した結果の候補の並びの番号。置き場は利用者かチームで、team_id はチームの置き場のときだけ持つ。
// replace は同じ名前の登録済みの値を置き換えるか。置き場と team_id が食い違う行は、受け取りの関数が not_found で断る（入力欄に refine を使わない決まり）
export const secretTransferTarget = z.strictObject({
  candidate: z.int().min(0).max(SECRET_CANDIDATES_MAX - 1),
  holder: z.enum(["user", "team"]),
  team_id: idOf("team").nullable(),
  name: secretName,
  project_ids: z.array(idOf("prj")).max(100),
  delivery: secretDelivery,
  replace: z.boolean(),
});
export type SecretTransferTarget = z.infer<typeof secretTransferTarget>;
// 確定の入力の 1 件。description はシークレットの用途。名前がツールのものか、置き換えなら省ける（ほかは操作が description_required で断る）。
// account_group は、利用者の置き場の登録先のアカウントグループ（docs/nd-factory/work-teams.md）。AI の案の行には欄が無く、確定で本人が選ぶ
export const secretTransferRequestTarget = z.strictObject({ ...secretTransferTarget.shape, description: secretDescription.optional(), account_group: heldAccountGroupRef.optional() });

// 「ndf-home」のセッションの AI が書いた転送の案（secret-transfer.md の「相談しながら送る」）。行は候補の番号・登録先と、行ごとの理由の文だけで、値の欄を形の上で持たない。
// 確定は、フロントが案を初期値に出した行を人が確定したときだけで、案そのものは何も送らない
export const SECRET_PLAN_NOTE_MAX = 200;
export const secretTransferPlanEntry = z.strictObject({ ...secretTransferTarget.shape, note: z.string().min(1).max(SECRET_PLAN_NOTE_MAX) });
export type SecretTransferPlanEntry = z.infer<typeof secretTransferPlanEntry>;
// session_id は案を書いたセッション
export const secretTransferPlan = z.strictObject({ session_id: idOf("ses"), entries: z.array(secretTransferPlanEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX), created_at: utcDateTime });
export type SecretTransferPlan = z.infer<typeof secretTransferPlan>;

// 探す依頼 1 回と、マシンが返した候補（MACHINE#<マシン> / SECRET_SCAN#<依頼の ID>）。上書き。候補は名前・種類・場所・大きさ・推す扱いだけで、値の欄を形の上で持たない
export const secretScanRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  scan_id: idOf("scn"),
  state: secretScanState,
  ...foundCandidatesShape,
  scanned_at: utcDateTime.nullable(),
  // 前の版が書いた AI の案。今は設定の案の行（setting-proposals.ts の secret_transfer）に書き、ここには書かない。期限で消えるまで読む
  plan: secretTransferPlan.optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretScanRow = z.infer<typeof secretScanRow>;
export const secretScanKey = (row: Pick<SecretScanRow, "machine_id" | "scan_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `SECRET_SCAN#${row.scan_id}` });

// 候補 1 件の結果。registered は新しく登録した、replaced は登録済みの値を置き換えた、refused は登録しなかった（reason に理由）
export const secretTransferStatus = z.enum(["registered", "replaced", "refused"]);
// 登録しなかった理由。断る名前と値の 3 つはフロントからの登録と同じコード。name_taken は置き換えを選ばずに同じ名前があった、
// not_found は置き場か渡すプロジェクトに書けない、unreadable は PC で値を読めなかった、not_copyable は「写す」でない候補、conflict は並んだ書き込みに外れた
export const secretTransferProblem = z.enum(["name_not_allowed", "cloud_key_not_allowed", "value_too_long", "name_taken", "not_found", "unreadable", "not_copyable", "conflict"]);
export type SecretTransferProblem = z.infer<typeof secretTransferProblem>;
export const secretTransferResult = z.strictObject({ status: secretTransferStatus, reason: secretTransferProblem.nullable(), secret_id: idOf("sec").nullable() });
export type SecretTransferResult = z.infer<typeof secretTransferResult>;

// 確定した候補 1 件。kind・location・source_name は探した結果の候補から写したもので、マシンはこれで値を読む。値の欄は形の上で持たない
export const secretTransferEntry = z.strictObject({
  target: secretTransferTarget,
  kind: secretKind,
  location: secretLocation,
  // PC での名前（環境変数の名前か、ファイルを指す名前）。登録する名前は target.name
  source_name: secretName.nullable(),
  result: secretTransferResult.nullable(),
});
export type SecretTransferEntry = z.infer<typeof secretTransferEntry>;

// 預けた値の登録の結果。転送の候補の理由に、預けた値が PC にもう無い（held_value_missing）を足す
const heldTransferProblem = z.enum([...secretTransferProblem.options, "held_value_missing"]);
export type HeldTransferProblem = z.infer<typeof heldTransferProblem>;
export const heldTransferResult = secretTransferResult.extend({ reason: heldTransferProblem.nullable() });
export type HeldTransferResult = z.infer<typeof heldTransferResult>;

// 本人が確定した、預けた値の登録 1 件（issues/3877/design.md の「値を出さずに登録の案へ渡す」）。change は本人がカードで読んだ案の中身で、案が後で置き換わっても、読んだとおりに登録する。
// account_group は登録先のアカウントグループで、null は初めのものか、本人のほかの置き場
const heldTransfer = z.strictObject({
  session_id: idOf("ses"),
  plan_id: idOf("spl"),
  index: z.int().min(0),
  change: heldEntryChange,
  replace: z.boolean(),
  account_group: heldAccountGroup.nullable(),
  result: heldTransferResult.nullable(),
});
export type HeldTransfer = z.infer<typeof heldTransfer>;

// 預けた値の登録の進み。確定していなければ無い。waiting は PC が値を送るのを待っている、expired は期限（deliver_by）までに結果が届かなかった、refused は登録できなかった（reason に理由）。
// 登録できたら変更の state が applied になる。waiting のほかは、もう一度確定できる
export const heldProgress = z.strictObject({ state: z.enum(["waiting", "expired", "refused"]), deliver_by: utcDateTime, reason: heldTransferProblem.nullable() });
export type HeldProgress = z.infer<typeof heldProgress>;

// 本人が確定した転送 1 回（MACHINE#<マシン> / SECRET_TRANSFER#<確定の ID>）。上書き。マシンが値を送れるのは deliver_by までの 1 回だけで、
// 受けたら delivered にして候補ごとの結果を書く。名前と場所は探した結果と同じく 1 日で消す
export const secretTransferRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  transfer_id: idOf("stf"),
  // 確定した本人。受け取りの関数は、この人の書ける置き場にだけ登録する
  user_id: idOf("usr"),
  // 探した結果。預けた値の登録には無い
  scan_id: idOf("scn").optional(),
  state: secretTransferState,
  // 預けた値の登録では空
  entries: z.array(secretTransferEntry).max(SECRET_TRANSFER_ENTRIES_MAX),
  // entries と同じ順の、シークレットの用途。送られなかった候補は null。entries の中に足すと、前の版の読み手（知らない項目を断る）が行を読めなくなるので、
  // 行の直下に置く。前の版が書いた行には無い
  descriptions: z.array(secretDescription.nullable()).max(SECRET_TRANSFER_ENTRIES_MAX).optional(),
  // entries と同じ順の、登録先のアカウントグループ。null は、初めのものかチームの置き場。行の直下に置く理由は descriptions と同じで、前の版が書いた行には無い
  account_groups: z.array(heldAccountGroup.nullable()).max(SECRET_TRANSFER_ENTRIES_MAX).optional(),
  // 預けた値の登録。前の版の API はこの欄のある行を読めないので、預けた値を扱える nd ランタイム（この版の後に配る）の PC にだけ書く
  held: heldTransfer.optional(),
  deliver_by: utcDateTime,
  delivered_at: utcDateTime.nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretTransferRow = z.infer<typeof secretTransferRow>;
export const secretTransferKey = (row: Pick<SecretTransferRow, "machine_id" | "transfer_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `SECRET_TRANSFER#${row.transfer_id}` });
export const secretScanCodec = rowCodec({ latest: { version: 1, schema: secretScanRow }, writeVersion: 1, keyOf: secretScanKey });
export const secretTransferCodec = rowCodec({ latest: { version: 1, schema: secretTransferRow }, writeVersion: 1, keyOf: secretTransferKey });
