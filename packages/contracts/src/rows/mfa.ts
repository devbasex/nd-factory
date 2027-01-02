import { z } from "zod";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { deviceOs } from "./local/acceptance-environments.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, versionlessRow } from "./common.ts";

// db-users の、多要素認証の行（docs/nd-factory/mfa.md の「保存する行」）。どの行も #3499 で足した行で、前の版の行が無いため旧形式の補いを持たない。
// 期限は行の時刻と今の時刻で見る。DynamoDB の期限の削除は遅れるので、行が残っていても通さない

// 手段の種類。passkey はパスキー、totp は認証アプリ（6 桁のコード）
export const mfaMethodKind = z.enum(["passkey", "totp"]);
export type MfaMethodKind = z.infer<typeof mfaMethodKind>;

// 追加認証を通す確かめ方。phone は、スマートフォンで答えた依頼の引き換え（docs/nd-factory/mfa-phone.md）で、使う手段はパスキーである
export const mfaConfirmKind = z.enum([...mfaMethodKind.options, "phone"]);

// 1 人が持てる手段の数（docs/nd-factory/mfa.md の「手段」）
export const MFA_METHOD_LIMITS: Readonly<Record<MfaMethodKind, number>> = { passkey: 10, totp: 2 };

export const mfaMethodName = z.string().trim().min(1).max(64);

// 控えのコードの数。1 個 1 回だけ使える
export const MFA_RECOVERY_CODES = 10;

// 認証アプリのキーを KMS で暗号化するときの文脈（encryption context）の、用途の項目。api-fn に許す復号と、アプリのロールの権限の境界は、この項目で絞る
export const MFA_CONTEXT = { purpose: "mfa" } as const;

// 暗号化と復号で同じ値を渡す文脈。利用者と手段の ID も入れ、別の行へ写した暗号文を復号できなくする。文脈は CloudTrail に平文で載る
export const mfaContextOf = ({ user_id, method_id }: Pick<MfaMethodRow, "user_id" | "method_id">): Record<string, string> => ({ ...MFA_CONTEXT, user_id, method_id });

const changedMethod = z.strictObject({ kind: mfaMethodKind, name: mfaMethodName });
// 本人に知らせる変更（docs/nd-factory/mfa.md の「知らせと記録」）。帯と通知の文の材料で、コードとキーは持たない。
// locked_until は、認証アプリのコードをまた受ける時刻。パスキーか控えのコードで通るまで受けないときは null
export const mfaChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["method_added", "method_deleted"]), method: changedMethod }),
  z.strictObject({ kind: z.enum(["recovery_code_used", "recovery_codes_created"]) }),
  z.strictObject({ kind: z.literal("codes_locked"), locked_until: utcDateTime.nullable() }),
]);
export type MfaChange = z.infer<typeof mfaChange>;
// まとめの行に持つ、直近の変更の数。帯は閉じるまで出すので、次の変更で前の変更を消さない
export const MFA_RECENT_CHANGES_MAX = 10;

const signIn = { cognito_sub: z.string().min(1), session_id: z.string().min(1) };

// スマートフォンで確かめる依頼を出せる操作。印 stepUp の付いた操作と、手段の追加
export const MFA_PHONE_OPERATIONS = ["mfa_methods.create", "mfa_methods.delete", "mfa_recovery_codes.create", "secret_values.get"] as const;
// 見分けるブラウザーの名前
export const deviceBrowser = z.enum(["Chrome", "Edge", "Firefox", "Opera", "Safari", "Samsung Internet"]);
// 依頼の、何の操作か・どの PC か。PC の申告で、スマートフォンのページに出すため、決めた値だけを受ける。見分けられない OS とブラウザーは null
export const mfaPhoneSubject = {
  operation: z.enum(MFA_PHONE_OPERATIONS),
  os: deviceOs.nullable(),
  browser: deviceBrowser.nullable(),
};
// PC に出す 2 桁の番号
export const mfaPhoneNumber = z.string().regex(/^\d{2}$/);

// まとめ（USER#<利用者> / MFA）。利用者に 1 行。method_count は手段の数で、最初の登録は 0 を条件にする
export const mfaSummaryRow = overwriteRow(1, {
  user_id: idOf("usr"),
  method_count: z.int().min(0),
  // 続けてコードを違えた数と、正しいコードも断る期限。どの手段でも、成功すると 0 と null に戻す
  failed_codes: z.int().min(0),
  codes_locked_until: utcDateTime.nullable(),
  // まだ使っていない控えのコードの要約値。コードそのものは持たない
  recovery_code_hashes: z.array(sha256Hex).max(MFA_RECOVERY_CODES),
  // 直近の変更（新しい順）。session_id は変えたサインインで、そのほかのサインインの帯に出す。この項目を足す前の行には無い
  recent_changes: z.array(z.strictObject({ at: utcDateTime, session_id: z.string().min(1), change: mfaChange })).max(MFA_RECENT_CHANGES_MAX).optional(),
  // スマートフォンで確かめる依頼。1 度も出していない人の行には無い。current は最後に出した依頼で、依頼の行が無ければ、もう使えない。
  // failed_requests は続けて通らなかった依頼の数、locked_until は新しい依頼をまた受ける時刻
  phone: z.strictObject({ current: z.strictObject({ ...signIn, request_id: idOf("mfp") }), failed_requests: z.int().min(0), locked_until: utcDateTime.nullable() }).optional(),
});
export type MfaSummaryRow = z.infer<typeof mfaSummaryRow>;
export const mfaSummaryKey = (row: Pick<MfaSummaryRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "MFA" });
export const mfaSummaryCodec = rowCodec({ latest: { version: 1, schema: mfaSummaryRow }, writeVersion: 1, keyOf: mfaSummaryKey });

// 手段 1 つ（USER#<利用者> / MFA#<手段>）
export const mfaMethodRow = overwriteRow(1, {
  user_id: idOf("usr"),
  method_id: idOf("mfa"),
  name: mfaMethodName,
  created_at: utcDateTime,
  last_used_at: utcDateTime.nullable(),
  credential: z.discriminatedUnion("kind", [
    // host は登録したときのホスト名。パスキーはそのホスト名でだけ使える
    z.strictObject({ kind: z.literal("passkey"), credential_id: z.string().min(1), public_key: z.string().min(1), sign_count: z.int().min(0), host: z.string().min(1) }),
    // secret_ciphertext は認証アプリのキーの暗号文、last_step は最後に受けたコードの時刻の番号（同じか前の番号のコードを断る）
    z.strictObject({ kind: z.literal("totp"), secret_ciphertext: z.string().min(1), last_step: z.int().min(0) }),
  ]),
});
export type MfaMethodRow = z.infer<typeof mfaMethodRow>;
export const mfaMethodKey = (row: Pick<MfaMethodRow, "user_id" | "method_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MFA#${row.method_id}` });
export const mfaMethodCodec = rowCodec({ latest: { version: 1, schema: mfaMethodRow }, writeVersion: 1, keyOf: mfaMethodKey });

// 問い（USER#<利用者> / MFA_CHALLENGE#<問い>）。出したサインインでだけ受け、使ったときに消す
export const mfaChallengeRow = versionlessRow(1, {
  user_id: idOf("usr"),
  challenge_id: idOf("mfc"),
  ...signIn,
  use: z.discriminatedUnion("purpose", [
    z.strictObject({ purpose: z.literal("confirm_passkey"), challenge: z.string().min(1) }),
    z.strictObject({ purpose: z.literal("register_passkey"), challenge: z.string().min(1) }),
    // 確かめる前の認証アプリのキーの暗号文
    z.strictObject({ purpose: z.literal("register_totp"), secret_ciphertext: z.string().min(1) }),
  ]),
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type MfaChallengeRow = z.infer<typeof mfaChallengeRow>;
export const mfaChallengeKey = (row: Pick<MfaChallengeRow, "user_id" | "challenge_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MFA_CHALLENGE#${row.challenge_id}` });
export const mfaChallengeCodec = rowCodec({ latest: { version: 1, schema: mfaChallengeRow }, writeVersion: 1, keyOf: mfaChallengeKey });

// 確認済み（COGNITO#<Cognito の sub> / CONFIRMED#<origin_jti>）。サインイン 1 回の行で、追加認証を通した手段と、最後の重要な操作の時刻を持つ。
// 2 時間（STEP_UP_LIFETIME_MS）を数え直す書き込みは、この行がまだあることを条件にする。サインアウトと、手元の Chrome をつないだときに消す
export const mfaConfirmationRow = overwriteRow(1, {
  ...signIn,
  user_id: idOf("usr"),
  method_id: idOf("mfa"),
  last_critical_at: utcDateTime,
  expire_at: expireAt,
});
export type MfaConfirmationRow = z.infer<typeof mfaConfirmationRow>;
type SignInRef = { readonly cognito_sub: string; readonly session_id: string };
export const mfaConfirmationKey = (row: SignInRef): RowKey => ({ pk: `COGNITO#${row.cognito_sub}`, sk: `CONFIRMED#${row.session_id}` });
export const mfaConfirmationCodec = rowCodec({ latest: { version: 1, schema: mfaConfirmationRow }, writeVersion: 1, keyOf: mfaConfirmationKey });

// 登録し直し（COGNITO#<Cognito の sub> / MFA_RECOVERY#<origin_jti>）。控えのコードを使ってから、新しい手段を登録するまで。確認済みではないので、重要な操作は通さない
export const mfaRecoveryRow = versionlessRow(1, {
  ...signIn,
  user_id: idOf("usr"),
  started_at: utcDateTime,
  // 使った後に残った控えのコードの要約値。まとめの行にここに無い要約値があれば、後から登録し直したか作り直したので、途中とみなさない
  recovery_code_hashes: z.array(sha256Hex).max(MFA_RECOVERY_CODES),
  expire_at: expireAt,
});
export type MfaRecoveryRow = z.infer<typeof mfaRecoveryRow>;
export const mfaRecoveryKey = (row: SignInRef): RowKey => ({ pk: `COGNITO#${row.cognito_sub}`, sk: `MFA_RECOVERY#${row.session_id}` });
export const mfaRecoveryCodec = rowCodec({ latest: { version: 1, schema: mfaRecoveryRow }, writeVersion: 1, keyOf: mfaRecoveryKey });

// スマートフォンで確かめる依頼（COGNITO#<Cognito の sub> / MFA_PHONE_REQUEST#<origin_jti>）。依頼を出したサインインに 1 行で、次の依頼が置き換える。
// サインアウトと、手元の Chrome をつないだときに、有無を読まずに消す。番号は平文で持つ。100 通りしか無く、要約値にしても元の値をすぐ当てられる
export const mfaPhoneRequestRow = overwriteRow(1, {
  ...signIn,
  request_id: idOf("mfp"),
  user_id: idOf("usr"),
  ...mfaPhoneSubject,
  number: mfaPhoneNumber,
  // パスキーの問い
  challenge: z.string().min(1),
  state: z.enum(["waiting", "answered", "refused", "wrong"]),
  // 答えたパスキー。答えるまでは null
  method_id: idOf("mfa").nullable(),
  created_at: utcDateTime,
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type MfaPhoneRequestRow = z.infer<typeof mfaPhoneRequestRow>;
export const mfaPhoneRequestKey = (row: SignInRef): RowKey => ({ pk: `COGNITO#${row.cognito_sub}`, sk: `MFA_PHONE_REQUEST#${row.session_id}` });
export const mfaPhoneRequestCodec = rowCodec({ latest: { version: 1, schema: mfaPhoneRequestRow }, writeVersion: 1, keyOf: mfaPhoneRequestKey });
