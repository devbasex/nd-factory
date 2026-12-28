import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// NDF の認証の様子と、フロントからのログインの行

// NDF の認証の種類。github・codex・kiro はデバイスの形で、フロントに URL とコードを出すだけ。claude は、フロントから認証コードの暗号文を戻す
export const ndfAuthKind = z.enum(["github", "claude", "codex", "kiro"]);
export type NdfAuthKind = z.infer<typeof ndfAuthKind>;
// 利用者が付けた Claude アカウントの名前。NDF の決まり（英小文字・数字・- と _ の 32 字まで）に合わせ、引数に渡すので - で始まるものを断つ
export const ndfAccountName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
// 1 台のマシンが持つ認証と、その印の数の上限
export const NDF_AUTHS_MAX = 32;
// 持ち主が「この PC では使わない」と決められる認証の種類（#896）。GitHub は、無いとセッションを始められないので入れない
export const unusableAuthKind = ndfAuthKind.exclude(["github"]);
// 使わないと決めた認証 1 つ。名前は Claude アカウントだけが持つ
export const unusedAuth = z.strictObject({ kind: unusableAuthKind, name: ndfAccountName.nullable() });
export type UnusedAuth = z.infer<typeof unusedAuth>;

// 相手のサービスの画面で認可する URL と、その画面に入れるコード
export const authUrl = z.string().max(2_000).regex(/^https:\/\/\S+$/);
export const authUserCode = z.string().regex(/^[A-Za-z0-9-]{1,32}$/);

// ---- NDF の認証（#626。machine-auth.md の「フロントからの認証」） ----

// フロントから暗号文を戻す種類
export const SEALED_AUTH_KINDS: readonly NdfAuthKind[] = ["claude"];
// 状態: 未設定 unset・設定済み ready・再ログインが必要 relogin
export const ndfAuthState = z.enum(["unset", "ready", "relogin"]);
export type NdfAuthState = z.infer<typeof ndfAuthState>;
// ndf relay account list の行の種類。oauth ログインしたアカウント・api_key API キー（#1238）
export const ndfRelayAccountKind = z.enum(["oauth", "api_key"]);
// ndf relay account list の行の状態（NDF の文言を符号にしたもの）。usable 使える・limited 上限・unknown 残量不明・unreadable 使用率を取れなかった・
// relogin 再登録が要る・broken 登録を読めない
export const ndfRelayAccountState = z.enum(["usable", "limited", "unknown", "unreadable", "relogin", "broken"]);
export type NdfRelayAccountState = z.infer<typeof ndfRelayAccountState>;
const ndfUsagePercent = z.int().min(0).max(100).nullable();
// ndf relay account list の 1 行の写し（#1238）。並びは NDF の項目の順。token は持たない。メールアドレスと組織の名前は、持ち主本人だけが読める（runner.md の決定 226）
export const ndfRelayAccount = z.strictObject({
  kind: ndfRelayAccountKind,
  email: z.string().max(320).nullable(),
  org_name: z.string().max(200).nullable(),
  state: ndfRelayAccountState,
  // 使った割合（%）。percent は NDF が使えるかを決める値、five_hour と seven_day は 5 時間と 7 日の枠。取れなければ null
  percent: ndfUsagePercent,
  five_hour: ndfUsagePercent,
  seven_day: ndfUsagePercent,
  five_hour_resets_at: utcDateTime.nullable(),
  seven_day_resets_at: utcDateTime.nullable(),
  pinned: z.boolean(),
  // 値を読んだ時刻と、読めなかった理由の符号（NDF の error）
  fetched_at: utcDateTime.nullable(),
  error: z.string().min(1).max(200).nullable(),
});
export type NdfRelayAccount = z.infer<typeof ndfRelayAccount>;
// マシンが知らせる認証 1 つの状態。名前は Claude アカウントだけが持つ。token は持たない（runner.md の決定 226）
export const ndfAuthStatus = z.strictObject({
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: ndfAuthState,
  // 使用率（%）と戻る時刻。分からなければ null
  usage_percent: ndfUsagePercent,
  resets_at: utcDateTime.nullable(),
  // GitHub のログインに、CI の定義を変える権限（workflow）が無い。有るときと、権限の一覧を読めないときは付けない（#781）
  workflow_missing: z.literal(true).optional(),
  // Claude アカウントの ndf relay account list の行（#1238）。この項目を送らない前の版の nd ランタイムでは無い
  account: ndfRelayAccount.optional(),
});
export type NdfAuthStatus = z.infer<typeof ndfAuthStatus>;

// P-256 の公開鍵（非圧縮の 65 バイト）と、暗号文の各部の base64url
const base64url = (min: number, max: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(min)},${String(max)}}$`));
export const authPublicKey = base64url(87, 87);
// 復号した認証コードの上限（バイト）
export const SEALED_PLAIN_MAX = 4_096;
// ブラウザーで暗号化した認証コード。epk は使い捨ての公開鍵、iv は 12 バイト、data は AES-256-GCM の暗号文とタグ
export const sealedCode = z.strictObject({ epk: authPublicKey, iv: base64url(16, 16), data: base64url(22, Math.ceil(((SEALED_PLAIN_MAX + 16) * 4) / 3)) });
export type SealedCode = z.infer<typeof sealedCode>;
// 同じ形で包んだ、1 つのセッションに渡すシークレットの一覧。1 件 4,096 バイトまでの 64 件が、JSON の書き方で伸びても入る長さ
const SEALED_SECRETS_DATA_MAX = 3_000_000;
export const sealedSecrets = z.strictObject({ epk: authPublicKey, iv: base64url(16, 16), data: z.string().min(22).max(SEALED_SECRETS_DATA_MAX).regex(/^[A-Za-z0-9_-]+$/) });
export type SealedSecrets = z.infer<typeof sealedSecrets>;

// ログイン 1 回の進み。requested フロントが始めた → waiting マシンが URL を出した → sent 暗号文を置いた → received マシンが受け取った（暗号文を消した）→ succeeded・failed
export const authLoginState = z.enum(["requested", "waiting", "sent", "received", "succeeded", "failed"]);
export type AuthLoginState = z.infer<typeof authLoginState>;
// 失敗の種類。expired 10 分を過ぎた・cancelled フロントで取り消した・rejected 違うコードか拒まれた・account_in_use 使うセッションが動いていて登録し直せないか外せない・
// cli_missing CLI が無い・cli_failed CLI がほかの理由で終わった・image_failed 初回の準備（コンテナのイメージの組み立て）に失敗した・
// ndf_mismatch NDF の結果 JSON の形が nd ランタイムの読む形と違う
export const authLoginProblem = z.enum(["expired", "cancelled", "rejected", "account_in_use", "cli_missing", "cli_failed", "image_failed", "ndf_mismatch"]);
export type AuthLoginProblem = z.infer<typeof authLoginProblem>;
// ログインの期限（秒）。ログインのプロセスも 10 分で終わる。マシンが準備を知らせている間は、知らせるたびに延ばし、URL を出した時点から数え直す（#691）
export const AUTH_LOGIN_TTL_SECONDS = 600;
// マシンがログインを受け取った後の、URL を出すまでの段階。image 初回の準備（コンテナのイメージの組み立て）・starting ログインの CLI を起こしている
export const authLoginPhase = z.enum(["image", "starting"]);
export type AuthLoginPhase = z.infer<typeof authLoginPhase>;
// イメージの組み立ての段（済んだ段の数と全体の数）
export const imageBuildSteps = z.strictObject({ step: z.int().min(0).max(1_000), total: z.int().min(1).max(1_000) });

// ログイン 1 回か、認証を外す指示 1 回（MACHINE#<マシン> / AUTH#<ログインの ID>）。上書き。10 分で TTL で消え、読み手も期限を過ぎた行の暗号文を渡さない
export const authLoginRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  login_id: idOf("aul"),
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: authLoginState,
  // 認証を外す指示なら付ける。requested からそのまま succeeded・failed へ進む
  removal: z.literal(true).optional(),
  // 取り消したログインの CLI を、マシンが止め終えた
  stopped: z.literal(true).optional(),
  // マシンが出した認可の URL・デバイスのコード・このログインだけの公開鍵。出す前は null
  url: authUrl.nullable(),
  user_code: authUserCode.nullable(),
  public_key: authPublicKey.nullable(),
  // フロントが置いた暗号文。マシンが受け取るか、閉じたら null にする
  sealed: sealedCode.nullable(),
  problem: authLoginProblem.nullable(),
  // マシンが知らせた準備の段階と、イメージの組み立ての段（分からなければ null）。最後に知らせた時刻と、初回の準備を始めた時刻（#691）
  phase: authLoginPhase.optional(),
  build_steps: imageBuildSteps.nullable().optional(),
  phase_reported_at: utcDateTime.optional(),
  image_started_at: utcDateTime.optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type AuthLoginRow = z.infer<typeof authLoginRow>;
export const authLoginKey = (row: Pick<AuthLoginRow, "machine_id" | "login_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `AUTH#${row.login_id}` });

// マシンが最後に知らせた認証の状態（MACHINE#<マシン> / AUTHS）。上書き
export const authStatesRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  items: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX),
  reported_at: utcDateTime,
});
export type AuthStatesRow = z.infer<typeof authStatesRow>;
export const authStatesKey = (row: Pick<AuthStatesRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "AUTHS" });
export const authLoginCodec = rowCodec({ latest: { version: 1, schema: authLoginRow }, writeVersion: 1, keyOf: authLoginKey });
export const authStatesCodec = rowCodec({ latest: { version: 1, schema: authStatesRow }, writeVersion: 1, keyOf: authStatesKey });
