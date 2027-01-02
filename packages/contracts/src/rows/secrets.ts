import { z } from "zod";
import { ssoRegion } from "../aws-sso.ts";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { groupedRowCodecs, heldAccountGroup } from "./account-groups.ts";
import { expireAt, overwriteRow, type RowKey, versionlessRow } from "./common.ts";

// db-secrets の行（シークレット・その暗号文・名前の重なりを防ぐ行・消した記録）。docs/nd-factory/detail/secrets.md の「保管」

// 値を KMS で暗号化するときの文脈（encryption context）の、用途の項目。アプリのロールの権限の境界が、この項目のある
// 直の暗号化と復号だけを許すので、書き手と読み手は必ずこれを文脈に入れる
export const SECRET_CONTEXT = { purpose: "secret" } as const;

// 暗号化と復号で同じ値を渡す文脈。置き場とシークレットの ID も入れ、別の行へ写した暗号文を復号できなくする。
// 文脈は CloudTrail に平文で載るので、名前と値は入れない
export const secretContextOf = ({ holder_id, secret_id }: SecretRef): Record<string, string> => ({ ...SECRET_CONTEXT, holder_id, secret_id });

// 受ける値の上限。AWS の SSO の設定（プロファイル 40 で約 5.3 KB）と kubeconfig が収まる（docs/nd-factory/secret-transfer.md の「上限」）
export const SECRET_VALUE_MAX_BYTES = 32_768;

// 1 回に届ける値の合計の上限。選んで渡すセッションでは渡す合計の上限で、超えたらどれも渡さない。アカウントの全部を渡すミッションのセッションでは、超えた分を次の回に分ける
export const SESSION_SECRET_VALUES_MAX_BYTES = 262_144;

// KMS の Encrypt で直に暗号化できる値の上限。超える値は AWS Encryption SDK でデータキーに包む（envelope: "esdk"）
export const KMS_DIRECT_MAX_BYTES = 4_096;

// KMS の Encrypt が返す暗号文の上限。受ける値は 4,096 バイトまでで、暗号文には鍵の情報などが足される
const CIPHERTEXT_MAX_BYTES = 6_144;
// AWS Encryption SDK の暗号文の上限。32 KB の値に、見出し（文脈・包んだデータキー）・枠ごとの認証の値・署名が足される
const ENVELOPE_CIPHERTEXT_MAX_BYTES = 40_960;

const bytesUpTo = (max: number) => z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= max);
// AWS Encryption SDK で包んだ暗号文の列。コネクタの行も使う
export const envelopeCiphertext = bytesUpTo(ENVELOPE_CIPHERTEXT_MAX_BYTES);

// 環境変数の名前。使えない名前（PATH など）は操作が断る
export const secretName = z.string().max(128).regex(/^[A-Z_][A-Z0-9_]*$/);

// 置き場の ID。利用者・プロジェクト・チームのどれか
export const secretHolderId = z.union([idOf("usr"), idOf("prj"), idOf("team")]);

export type SecretRef = { readonly holder_id: string; readonly secret_id: string };
const holderPk = (row: Pick<SecretRef, "holder_id">) => `HOLDER#${row.holder_id}`;

// 1 つのシークレットを渡すプロジェクトの数の上限
export const SECRET_PROJECTS_MAX = 100;
// env は環境変数に値を入れ、file は中身をファイルに置いて、環境変数にそのパスを入れる
export const secretKind = z.enum(["env", "file"]);
// いつも渡すか、始めるときに選んだ回だけ渡すか
export const secretDelivery = z.enum(["always", "ask"]);
export const SECRET_DESCRIPTION_MAX = 500;
export const secretDescription = z.string().min(1).max(SECRET_DESCRIPTION_MAX);
// 登録で選んだツールの ID。行と応答の読み手は一覧（secret-tools.ts）にあるかを見ない。一覧から外したツールの行も読めるままにする
export const secretToolId = z.string().regex(/^[a-z][a-z0-9_]*$/);

// シークレット（HOLDER#<置き場> / SECRET#<シークレット>）。上書き。値を持たず、暗号文は別の行に置く
const secretColumns = {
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
  // 登録で送られたツールの ID。次の value_updated_at と同じく、前からの行には無い
  tool: secretToolId.optional(),
  // 値を入れ替えた日時。updated_at は、値のほかを変えても進む
  value_updated_at: utcDateTime.optional(),
  // 登録した日時。動いているミッションのセッションへ、足したものとして知らせるのに使う（#2413 より前からの行には無い）
  created_at: utcDateTime.optional(),
  // AWS の開始 URL とリージョンの 2 つで登録したものだけが持つ、SSO のリージョン。あれば、暗号文は開始 URL である
  sso_region: ssoRegion.optional(),
  updated_by: idOf("usr"),
  updated_at: utcDateTime,
};
// 版 2 は、本人のシークレットが入るアカウントグループを持てる
const secretRowV1 = overwriteRow(1, secretColumns);
export const secretRow = overwriteRow(2, { ...secretColumns, account_group: heldAccountGroup.optional() });
export type SecretRow = z.infer<typeof secretRow>;
export const secretKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `SECRET#${row.secret_id}` });

// KMS の暗号文（HOLDER#<置き場> / VALUE#<シークレット>）。上書き。一覧の読み出しが触れないように分ける
const secretValueColumns = { secret_id: idOf("sec"), holder_id: secretHolderId };
const secretValueRowV1 = overwriteRow(1, { ...secretValueColumns, ciphertext: bytesUpTo(CIPHERTEXT_MAX_BYTES) });
// 版 2 は、AWS Encryption SDK で包んだ暗号文（envelope: "esdk"）を持てる。無ければ版 1 と同じ KMS の直の暗号文。
// 包んだ行だけを版 2 で書き、ほかは版 1 のまま書く（下の secretEnvelopeValueCodec）
export const secretValueRow = overwriteRow(2, { ...secretValueColumns, ciphertext: envelopeCiphertext, envelope: z.literal("esdk").optional() });
export type SecretValueRow = z.infer<typeof secretValueRow>;
export const secretValueKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `VALUE#${row.secret_id}` });

// 置き場の中の名前の重なりを防ぐ行（HOLDER#<置き場> / NAME#<名前>）。作ると消すだけ。
// 本人のシークレットが、追加したアカウントグループか「どのグループでも使う」に入っていれば、その値も並びの鍵に入れる（NAME#<名前>#<ID か any>）。同じ名前を、アカウントグループごとに 1 つずつ登録できる。
// 置き場がプロジェクトなら、登録したときのチームも並びの鍵に入れる。移した後のチームが、前のチームの名前とぶつからず、その存在も分からない
export const secretNameRow = versionlessRow(1, { secret_id: idOf("sec"), holder_id: secretHolderId, name: secretName, team_id: idOf("team").optional(), account_group: heldAccountGroup.optional() });
export type SecretNameRow = z.infer<typeof secretNameRow>;
export const secretNameKey = (row: Pick<SecretNameRow, "holder_id" | "name" | "team_id" | "account_group">): RowKey => ({
  pk: holderPk(row),
  // チームはプロジェクトの置き場だけ、アカウントグループは利用者の置き場だけが持つ
  sk: ["NAME", row.name, row.team_id ?? row.account_group].filter((part) => part !== undefined).join("#"),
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

// 渡しの行（HOLDER#<渡し先> / SHARED#<シークレット>。#3674）。元のプロジェクトのシークレットを、値を写さずに渡し先でも使えるようにする。作ると消すだけ。
// 渡し先の名前の行と、下の渡し先を探す行の 3 つを、同じトランザクションで足して消す。使える条件は apps/api の secrets/delivery.ts の sharedSecretRow だけが決める
export const secretShareRow = versionlessRow(1, {
  secret_id: idOf("sec"),
  // 渡し先のプロジェクトと、渡したときのそのチーム
  holder_id: idOf("prj"),
  team_id: idOf("team"),
  name: secretName,
  // 元のプロジェクトと、渡したときのそのチーム。渡し先の人へは返さない
  from_project_id: idOf("prj"),
  from_team_id: idOf("team"),
  shared_by: idOf("usr"),
  shared_at: utcDateTime,
});
export type SecretShareRow = z.infer<typeof secretShareRow>;
export const secretShareKey = (row: SecretRef): RowKey => ({ pk: holderPk(row), sk: `SHARED#${row.secret_id}` });

// 1 つのシークレットの渡し先の数の上限。元の削除で、渡し 1 件につき 3 つの行を 1 つのトランザクション（100 件まで）で消せる数にする
export const SECRET_SHARES_MAX = 20;

// 渡し先を探す行（HOLDER#<元> / SHARED_TO#<シークレット>#<渡し先>）。元の側から渡し先を引くための、渡しの行の写し。渡してよいかは決めない
export const secretShareTargetRow = versionlessRow(1, { secret_id: idOf("sec"), holder_id: idOf("prj"), to_project_id: idOf("prj"), to_team_id: idOf("team") });
export type SecretShareTargetRow = z.infer<typeof secretShareTargetRow>;
export const secretShareTargetKey = (row: Pick<SecretShareTargetRow, "holder_id" | "secret_id" | "to_project_id">): RowKey => ({ pk: holderPk(row), sk: `SHARED_TO#${row.secret_id}#${row.to_project_id}` });

// 1 人が続けて値を見られる回数（docs/nd-factory/secret-view.md の「回数の上限」）。実測の無い初めの値
export const SECRET_VIEWS_MAX = 30;
export const SECRET_VIEWS_WINDOW_MS = 10 * 60_000;

// 値を返した時刻（表 users の USER#<利用者> / SECRET_VIEWS）。1 人に 1 行で、置き場とブラウザーを替えても同じ数に足す。最後の時刻から 10 分で消える
export const secretViewsRow = overwriteRow(1, { user_id: idOf("usr"), viewed_at: z.array(utcDateTime).min(1).max(SECRET_VIEWS_MAX), expire_at: expireAt });
export type SecretViewsRow = z.infer<typeof secretViewsRow>;
export const secretViewsKey = (row: Pick<SecretViewsRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "SECRET_VIEWS" });
export const secretViewsCodec = rowCodec({ latest: { version: 1, schema: secretViewsRow }, writeVersion: 1, keyOf: secretViewsKey });

// #754 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const { codec: secretCodec, writerOf: secretWriterOf } = groupedRowCodecs({ v1: secretRowV1, v2: secretRow, keyOf: secretKey });
export const secretValueCodec = rowCodec({
  latest: { version: 2, schema: secretValueRow },
  previous: {
    version: 1,
    schema: secretValueRowV1,
    upgrade: (row): SecretValueRow => ({ ...(row as z.infer<typeof secretValueRowV1>), schema_version: 2 }),
    // 包んだ行は版 1 で表せない。この書き手で書くと writeRow が value_lost で投げる
    downgrade: (row: SecretValueRow): z.infer<typeof secretValueRowV1> => {
      const { envelope, ...previous } = row;
      void envelope;
      return { ...previous, schema_version: 1 };
    },
  },
  writeVersion: 1,
  keyOf: secretValueKey,
});
// 包んだ暗号文の行の書き手。4 KB を超える値は、版 2 を読める API と同じ反映からしか受けないので、前の読み手が版 2 の行に当たるのは
// API を前に戻したときだけで、そのときは包んだ値だけが渡せない（docs/nd-factory/detail/secrets.md の「保管」）
export const secretEnvelopeValueCodec = rowCodec({ latest: { version: 2, schema: secretValueRow }, writeVersion: 2, keyOf: secretValueKey });
export const secretNameCodec = rowCodec({ latest: { version: 1, schema: secretNameRow }, writeVersion: 1, keyOf: secretNameKey });
export const secretDeletedCodec = rowCodec({ latest: { version: 1, schema: secretDeletedRow }, writeVersion: 1, keyOf: secretDeletedKey });
export const secretShareCodec = rowCodec({ latest: { version: 1, schema: secretShareRow }, writeVersion: 1, keyOf: secretShareKey });
export const secretShareTargetCodec = rowCodec({ latest: { version: 1, schema: secretShareTargetRow }, writeVersion: 1, keyOf: secretShareTargetKey });
