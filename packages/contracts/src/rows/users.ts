import { z } from "zod";
import { allowedDomain } from "../allowed-domain.ts";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { PLUGIN_CONTENTS_MAX, pluginManifest, pluginName, pluginPath } from "../plugins.ts";
import { colorTheme, commitSha, conversationLanguage, githubIssueRef, githubRepo, guideMode, languageTag, releaseChannel, timeZone, understandingStage, type UnderstandingViewpoint, understandingViewpoint, utcDateTime } from "../values.ts";
import { expireAfterDays, expireAt, overwriteRow, type RowKey, sha256Hex, uuid, versionlessRow } from "./common.ts";
import { authPublicKey } from "./local/ndf-auths.ts";

// db-users の行（利用者・ログインの組・解除の予約・IdP の主体の一意の行・Cognito の主体の対応の行・セッションの取り消しの行・使った認可コードの印の行・ログインをつなぐ流れの行・委任・委任の使った時刻・許可されたドメイン・手元の Chrome・入れたプラグインの選択・理解の記録）

export const idp = z.enum(["google", "github"]);

// メールアドレスの正規形。前後の空白を除き小文字へそろえ、1〜254 字。
// ログインの組の account_label・招待の email・invitations.create の入力が同じこの定義を使い、照合（招待を受ける人のメールとの一致）が大文字小文字に左右されない
export const emailLabel = z.string().trim().toLowerCase().min(1).max(254);

// サインインに使った Google アカウントの会社のドメイン（Google の hd）。小文字へそろえ、1〜253 字
export const hostedDomain = z.string().trim().toLowerCase().min(1).max(253);

// 利用者（USER#<利用者> / USER）。上書き。
// login_count は結んだログインの数（1 以上）。初めてのサインインの sessions.create が 1 で書き、logins.create が 1 足し、
// logins.delete が「2 以上」を条件に 1 引く（docs/nd-factory/detail/signin.md の「ログインを外す」）
export const userRow = overwriteRow(1, {
  user_id: idOf("usr"),
  login_count: z.int().min(1),
  display_name: z.string().max(32),
  language: languageTag.optional(),
  // 対話の言語（セッションの AI が応答する言語）。選んでいなければ持たず、フロントの表示の言語（language）に従う
  conversation_language: conversationLanguage.optional(),
  time_zone: timeZone.optional(),
  // フロントの配色テーマ。選んでいなければ持たず、標準（standard）として返す
  color_theme: colorTheme.optional(),
  // 進め方。選んでいなければ持たず、通常モード（standard）として返す
  guide_mode: guideMode.optional(),
  // 仕事のリポジトリのプロジェクト。1 人に 1 つで、プロジェクトの行には印を付けない。アーカイブした後も残る
  work_project_id: idOf("prj").optional(),
  // リリースチャンネル。持たなければ dev と読む
  release_channel: releaseChannel.optional(),
  // 本人だけの行を書いた、データの形の番号。下げない。上げるのは packages/core/src/data-form-writes.ts だけ。持たなければ、まだ上げていない
  data_form: z.int().min(1).optional(),
  created_at: utcDateTime,
});
export type UserRow = z.infer<typeof userRow>;
export const userKey = (row: UserRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "USER" });

// ログインの組（USER#<利用者> / LOGIN#<IdP>#<主体>）。上書き（作ると消すのほかは、ログインの付け替えで cognito_sub と bound_auth_time を書き換えるため、
// docs/nd-factory/detail/core.md の行の書き手の決定 2 で version を持つ）。
// cognito_sub は外すときに Cognito の主体の対応の行の鍵を組む値、bound_auth_time は対応の行の bound_auth_time を写した値
// （結んだ時のサインインの時刻。users.get がログインごとに返し、logins.delete の要素が読んだ値として持って照らす）
export const loginRow = overwriteRow(1, {
  user_id: idOf("usr"),
  idp,
  subject: z.string().min(1),
  cognito_sub: z.string().min(1),
  bound_auth_time: utcDateTime,
  linked_at: utcDateTime,
  // IdP が返したメールアドレス（利用者が見分ける表示の名前）。IdP が返さなかったアカウントは持たない
  account_label: emailLabel.optional(),
  // IdP がそのメールアドレスを確かめ済みとして返したか。招待を受けるときのメールの照合は、真のログインだけを数える
  email_verified: z.boolean(),
  // Google の hd。個人の Google アカウントと GitHub のログイン、この列を足す前の行は持たない。認可には使わない
  hosted_domain: hostedDomain.optional(),
});
export type LoginRow = z.infer<typeof loginRow>;
export const loginKey = (row: LoginRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `LOGIN#${row.idp}#${row.subject}` });

// IdP の主体の一意の行（LOGIN#<IdP>#<主体> / LOGIN、I16）。上書き（ログインの付け替えで書き換えるため、決定 2 で version を持つ）。
// 全体の設計の列は user_id・cognito_sub・bound_auth_time で、鍵を列から組むために idp と subject を持つ（全体の設計からの読み替え）。
// cognito_sub と bound_auth_time はログインの組の行と同じ値を写し、ログインの付け替えのときだけ書き換える
export const loginSubjectRow = overwriteRow(1, {
  user_id: idOf("usr"),
  idp,
  subject: z.string().min(1),
  cognito_sub: z.string().min(1),
  bound_auth_time: utcDateTime,
});
export type LoginSubjectRow = z.infer<typeof loginSubjectRow>;
export const loginSubjectKey = (row: LoginSubjectRow): RowKey => ({ pk: `LOGIN#${row.idp}#${row.subject}`, sk: "LOGIN" });

// 解除の予約（USER#<利用者> / LOGIN_DELETE。docs/nd-factory/detail/signin.md の「ログインを外す」）。ログインの連携を解除する要求が、
// Cognito を呼ぶ前に利用者ごとに 1 つだけ取る行。上書き（実行のリースの引き継ぎと延長で書き換えるため、行の書き手の決定 2 で version を持つ）。
// idp・subject・cognito_sub は解除するログインと、予約を取った時に照合した Cognito の利用者の sub。
// attempt_id は実行のリースを持つ実行の ID、lease_key はリースを取得した要求の冪等キー、lease_until はリースの期限。
// expire_at は持たない（不変条件 L5。予約は期限では消えず、解除の確定のトランザクションでだけ消える）
export const loginDeleteRow = overwriteRow(1, {
  user_id: idOf("usr"),
  idp,
  subject: z.string().min(1),
  cognito_sub: z.string().min(1),
  reserved_at: utcDateTime,
  attempt_id: uuid,
  lease_key: uuid,
  lease_until: utcDateTime,
});
export type LoginDeleteRow = z.infer<typeof loginDeleteRow>;
export const loginDeleteKey = (row: LoginDeleteRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "LOGIN_DELETE" });

// Cognito の主体の対応の行（COGNITO#<Cognito の sub> / COGNITO。docs/nd-factory/detail/signin.md の「ログインの行」）。
// Cognito の access token は IdP の主体でなく Cognito の利用者の sub を持つため、認証（userOfSubject）はこの行を強い整合で読んで利用者を引く。
// Cognito は IdP のアカウントごとに別の利用者（別の sub）を作るため、ログインの組と 1 対 1 に当たる。
// 行は状態を持たず、行があることがその sub を利用者へ結んでいることである。結ぶときに無いときだけ書き、外すときに消す。
// 書き換えるのは、ログインの移し（#720）で user_id・cognito_username・bound_auth_time を今の利用者へ替えるときだけ。
// cognito_username は結ぶのに使った token の username（外すときの Cognito の呼び出しに渡す）、
// bound_auth_time は結ぶのに使った token の auth_time（認証はこれより前にサインインした token を断つ）
export const cognitoSubjectRow = overwriteRow(1, {
  cognito_sub: z.string().min(1),
  cognito_username: z.string().min(1),
  idp,
  subject: z.string().min(1),
  user_id: idOf("usr"),
  bound_auth_time: utcDateTime,
});
export type CognitoSubjectRow = z.infer<typeof cognitoSubjectRow>;
export const cognitoSubjectKey = (row: CognitoSubjectRow): RowKey => ({ pk: `COGNITO#${row.cognito_sub}`, sk: "COGNITO" });

// セッションの取り消しの行（COGNITO#<Cognito の sub> / REVOKED#<origin_jti>。docs/nd-factory/detail/signin.md の「サインアウトとセッションの取り消し」）。
// sessions.delete が無いときだけ書き、TTL で消える（version を持たない）。session_id は取り消したセッションの origin_jti。
// expire_at は revoked_at に SESSION_REVOKED_KEEP_MS を足した時刻を expireAtSeconds で秒にした値。認証は行があれば expire_at によらず断つ。
// SESSION_REVOKED_KEEP_MS は packages/core/src/auth/authenticate.ts にあり、期限を過ぎた token の sessions.delete を受ける猶予を含む長さ
export const sessionRevocationRow = versionlessRow(1, {
  cognito_sub: z.string().min(1),
  session_id: z.string().min(1),
  revoked_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionRevocationRow = z.infer<typeof sessionRevocationRow>;
export const sessionRevocationKey = (row: SessionRevocationRow): RowKey => ({ pk: `COGNITO#${row.cognito_sub}`, sk: `REVOKED#${row.session_id}` });

// 使った認可コードの印の行（GHCODE#<認可コードの SHA-256> / GHCODE。docs/nd-factory/detail/signin.md の「GitHub の仲介の端点」）。
// GitHub のサインインの仲介が、GitHub との交換に成功した認可コードを無いときだけ書き、同じコードの 2 回目の交換を拒む。
// TTL で消える（version を持たない）。認可コードの値そのものは持たず、SHA-256 の 16 進を持つ。
// expire_at は used_at に GITHUB_CODE_KEEP_MS を足した時刻を expireAtSeconds で秒にした値
export const GITHUB_CODE_KEEP_MS = 15 * 60 * 1000;
export const githubCodeRow = versionlessRow(1, {
  code_sha256: sha256Hex,
  used_at: utcDateTime,
  expire_at: expireAt,
});
export type GithubCodeRow = z.infer<typeof githubCodeRow>;
export const githubCodeKey = (row: GithubCodeRow): RowKey => ({ pk: `GHCODE#${row.code_sha256}`, sk: "GHCODE" });

// ログインをつなぐ流れの状態。open: 交換の前・verified: 交換して照らし、利用者の確かめを待つ・used: 結んだ
export const loginLinkState = z.enum(["open", "verified", "used"]);

// ログインをつなぐ流れの行（USER#<利用者> / LINK#<流れの ID>。docs/nd-factory/detail/signin.md の「ログインをつなぐ」）。
// login_links.create が open で無いときだけ書き、logins.create の交換の要素が open を条件に verified へ、確定の要素が結ぶのと同じトランザクションで used へ書き換える。
// 上書き（決定 2 で version を持つ。状態の遷移の条件はハンドラーが読んだ行で照らし、確定の条件は読んだ version にする）。列の有無の決まり（code_verifier は open の間だけ・candidate_*（candidate_owner_id を含む）は verified の間だけ・
// exchange_*・account_label は verified と used の間・used_idempotency_key・linked_* は used の間）は書き手（#4）が守る。
// code_verifier はサーバーだけが持ち、フロントへ返さずログに出さない。
// expires_at は確定を受け付ける期限（作成から LOGIN_LINK_TTL_MS。書き換えで変えない）、expire_at は TTL（交換と確定がそれぞれ延ばす）
export const loginLinkRow = overwriteRow(1, {
  link_id: uuid,
  state: loginLinkState,
  created_at: utcDateTime,
  user_id: idOf("usr"),
  session_sub: z.string().min(1),
  session_id: z.string().min(1),
  session_bound_auth_time: utcDateTime,
  idp,
  code_verifier: z.string().min(1).optional(),
  exchange_idempotency_key: uuid.optional(),
  exchange_fingerprint: sha256Hex.optional(),
  candidate_sub: z.string().min(1).optional(),
  candidate_username: z.string().min(1).optional(),
  candidate_idp: idp.optional(),
  candidate_subject: z.string().min(1).optional(),
  candidate_auth_time: utcDateTime.optional(),
  // 交換のときに、つなぐ主体が結ばれていた別の利用者（ログインの移しの元）。結ばれていなければ持たない。verified の間だけ
  candidate_owner_id: idOf("usr").optional(),
  account_label: z.string().min(1).optional(),
  used_idempotency_key: uuid.optional(),
  linked_idp: idp.optional(),
  linked_subject: z.string().min(1).optional(),
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type LoginLinkRow = z.infer<typeof loginLinkRow>;
export const loginLinkKey = (row: LoginLinkRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `LINK#${row.link_id}` });

// 委任（USER#<利用者> / DELEGATION#<委任>）。上書き。状態は expires_at・revoked_at から導き、列に持たない。
// 最後に使った時刻は委任の使った時刻の行に置き、使うたびにこの行の version を上げない（決定 10）
export const delegationRow = overwriteRow(1, {
  delegation_id: idOf("dlg"),
  user_id: idOf("usr"),
  client_name: z.string().min(1).max(64),
  scope_project_ids: z.array(idOf("prj")),
  // 範囲に「自分の手元のマシン」を選んだ印。立つ委任だけ scope_project_ids が空でよい（下の refine）
  scope_local_machines: z.boolean().optional(),
  scope_kind: z.enum(["read", "run", "manage"]),
  secret_sha256: sha256Hex,
  expires_at: utcDateTime,
  created_at: utcDateTime,
  revoked_at: utcDateTime.optional(),
  // delegationExpireAt の値。期限を付ける前の版が書いた行には無い
  expire_at: expireAt.optional(),
}).refine((row) => row.scope_project_ids.length >= 1 || row.scope_local_machines === true, {
  message: "プロジェクトの並びは、範囲に自分の手元のマシンを選んだ委任のほかは 1 件以上",
  path: ["scope_project_ids"],
});
export type DelegationRow = z.infer<typeof delegationRow>;
// 委任の行は、操作の記録にある委任の ID から名前を引くために残す。使えなくなった後も、最後に書かれた記録が消えるまでの日数を残す。
// 記録を 1 年残す版（#3339 より前）の間に作られた委任は 1 年、ほかは 90 日（packages/core の AUDIT_RETENTION_DAYS と同じ）
export const DELEGATION_KEEP_DAYS = 90;
export const DELEGATION_LONG_KEEP_DAYS = 365;
// 委任の期限か取り消しの、早い方から keepDays 日。新しく作る委任には DELEGATION_KEEP_DAYS を渡す
export const delegationExpireAt = (row: Pick<DelegationRow, "expires_at" | "revoked_at">, keepDays: number): number =>
  Math.min(...[row.expires_at, ...(row.revoked_at === undefined ? [] : [row.revoked_at])].map((at) => expireAfterDays(at, keepDays)));
export const delegationKey = (row: DelegationRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `DELEGATION#${row.delegation_id}` });

// 委任の使った時刻（USER#<利用者> / DELEGATION_USED#<委任>。docs/nd-factory/detail/core.md の行の書き手の決定 10）。上書き。
// authenticate が委任の認証に成功した後だけ、委任の行の version と incarnation の照らしと一緒に書く。expire_at は委任の行の値を写し、委任の行と一緒に消える
export const delegationUsedRow = overwriteRow(1, {
  delegation_id: idOf("dlg"),
  user_id: idOf("usr"),
  last_used_at: utcDateTime,
  // 委任の行に期限が無ければ持たない
  expire_at: expireAt.optional(),
});
export type DelegationUsedRow = z.infer<typeof delegationUsedRow>;
export const delegationUsedKey = (row: DelegationUsedRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `DELEGATION_USED#${row.delegation_id}` });

// 許可されたドメイン（USER#<利用者> / ALLOWED_DOMAIN#<ドメイン>。#770）。作ると消すだけで、消すときに読んだ version を照らす
export const allowedDomainRow = overwriteRow(1, { user_id: idOf("usr"), domain: allowedDomain, created_at: utcDateTime });
export type AllowedDomainRow = z.infer<typeof allowedDomainRow>;
export const allowedDomainKey = (row: AllowedDomainRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `ALLOWED_DOMAIN#${row.domain}` });

// 手元の Chrome の OS。操作の対象は macOS と Windows で、linux は開発用のコンテナと e2e の Chrome
export const localBrowserOs = z.enum(["macos", "windows", "linux"]);
export const LOCAL_BROWSER_NAME_MAX = 64;
export const localBrowserName = z.string().trim().min(1).max(LOCAL_BROWSER_NAME_MAX);
// 許したオリジン。URL が解釈した後の形（小文字・既定のポートを書かない）だけを受け、同じオリジンを 2 通りに書かせない
const browserOrigin = z
  .string()
  .max(300)
  .regex(/^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/)
  .refine((value) => URL.canParse(value) && new URL(value).origin === value, { message: "オリジンの形でない" });
export const LOCAL_BROWSER_ORIGINS_MAX = 100;
/** 数の上限の無い形。拡張機能が知らせる、つないでから頼まれたオリジンの全部に使う */
export const askedBrowserOrigins = z.array(browserOrigin).refine((origins) => new Set(origins).size === origins.length, { message: "オリジンが重なる" });
export const localBrowserOrigins = askedBrowserOrigins.max(LOCAL_BROWSER_ORIGINS_MAX);

// 登録した手元の Chrome（USER#<利用者> / LOCAL_BROWSER#<拡張機能の公開鍵>。docs/nd-factory/local-browser.md の「接続の保存」）。上書き。
// 公開鍵を鍵に入れ、同じ拡張機能を 2 行にしない（2 行あると、1 行を消しても使えたままになる）。
// 開いた URL・タブの題・ページの中身・Cookie は持たない
export const localBrowserRow = overwriteRow(1, {
  local_browser_id: idOf("lbr"),
  user_id: idOf("usr"),
  name: localBrowserName,
  os: localBrowserOs,
  // 拡張機能が作った P-256 の公開鍵
  public_key: authPublicKey,
  origins: localBrowserOrigins,
  created_at: utcDateTime,
  // 最後につないだ時刻。まだつないでいなければ持たない
  last_used_at: utcDateTime.optional(),
});
export type LocalBrowserRow = z.infer<typeof localBrowserRow>;
export const LOCAL_BROWSER_PREFIX = "LOCAL_BROWSER#";
export const localBrowserKey = (row: LocalBrowserRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `${LOCAL_BROWSER_PREFIX}${row.public_key}` });

// 登録した Chrome で、フロントを開いていること（USER#<利用者> / BROWSER_PRESENCE#<Chrome の ID>。docs/nd-factory/detail/browser-choice.md）。上書き。
// 登録の行と分け、数十秒ごとの知らせで登録の行の版（名前の変更の照合に使う）を進めない
/** ready はつなげる、in_use はほかの接続を持っている、not_allowed は「すべてのサイト」をまだ許していない */
export const browserPresenceState = z.enum(["ready", "in_use", "not_allowed"]);
export const browserPresenceRow = overwriteRow(1, {
  user_id: idOf("usr"),
  local_browser_id: idOf("lbr"),
  state: browserPresenceState,
  seen_at: utcDateTime,
  // 本人がほかの端末から、この Chrome でつなぐと選んだ接続。選んだことが無ければ null
  choice: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), connection_id: idOf("bcn"), chosen_at: utcDateTime }).nullable(),
  expire_at: expireAt,
});
export type BrowserPresenceRow = z.infer<typeof browserPresenceRow>;
export const BROWSER_PRESENCE_PREFIX = "BROWSER_PRESENCE#";
export const browserPresenceKey = (row: Pick<BrowserPresenceRow, "user_id" | "local_browser_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `${BROWSER_PRESENCE_PREFIX}${row.local_browser_id}` });

// 選択を使う範囲（docs/nd-factory/plugins.md の「委任の範囲」）。all は外したプロジェクトのほかの全部で、これから作るプロジェクトも含む。
// selected は並べたプロジェクトだけで、これから作るプロジェクトでは使わない。並びが空になっても all には変えない
export const pluginScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("all"), excluded_project_ids: z.array(idOf("prj")) }),
  z.strictObject({ kind: z.literal("selected"), project_ids: z.array(idOf("prj")) }),
]);
export type PluginScope = z.infer<typeof pluginScope>;

// アカウントに入れたプラグインか Skill の選択（USER#<利用者> / PLUGIN#<ID>。docs/nd-factory/plugins.md の「保存するもの」）。上書き。
// 中身は持たず、リポジトリとコミットの SHA だけを持つ。フォルダと PC の写しは、この行から作り直せる
export const pluginRow = overwriteRow(1, {
  plugin_id: idOf("plg"),
  user_id: idOf("usr"),
  // Claude Code が読む plugin.json の名前。単独の Skill は Skill の名前
  name: pluginName,
  kind: z.enum(["plugin", "skill"]),
  // 選んだ検索の元。official は Anthropic の公式の一覧、github は本人が指した GitHub のリポジトリ
  source: z.enum(["official", "github"]),
  repository: githubRepo,
  path: pluginPath,
  commit_sha: commitSha,
  // 更新の前の SHA（元に戻すときに使う）。更新していなければ持たない
  previous_commit_sha: commitSha.optional(),
  // marketplace.json の側だけに中身の一覧があるものの、plugin.json にする文字列と、更新の前の SHA のもの。フォルダに plugin.json か SKILL.md があって要らないものと、前の版の行は持たない
  manifest: pluginManifest.optional(),
  previous_manifest: pluginManifest.optional(),
  // 中身の一覧の写し。SHA が決まれば変わらないので、一覧を出すたびに GitHub を読まないために持つ
  contents: z.array(z.strictObject({ kind: z.enum(["skill", "command", "agent", "hook", "mcp_server", "lsp_server", "monitor", "mod", "executable"]), name: z.string().min(1).max(200) })).max(PLUGIN_CONTENTS_MAX),
  enabled: z.boolean(),
  scope: pluginScope,
  // 新しいバージョンを最後に調べた時刻と、見つけた SHA（無ければ null）。まだ調べていなければ持たない
  latest: z.strictObject({ commit_sha: commitSha.nullable(), checked_at: utcDateTime }).optional(),
  // 足した入口と、AI のエージェントが足したか（一覧の「AI が追加」）
  added_via: z.strictObject({ channel: z.enum(["screen", "api", "mcp"]), agent: z.boolean() }),
  created_at: utcDateTime,
});
export type PluginRow = z.infer<typeof pluginRow>;
export const PLUGIN_PREFIX = "PLUGIN#";
export const pluginKey = (row: Pick<PluginRow, "user_id" | "plugin_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `${PLUGIN_PREFIX}${row.plugin_id}` });

// 理解の記録（docs/nd-factory/beginner-mode.md の「理解をどう見るか」）。段が変わるたびに 1 行を追記し、今の段は観点ごとの最新の行から引く。
// 会話の文・点数・回数・時間（答えるのにかかった時間）は、列に持たない
export const understandingRow = versionlessRow(1, {
  user_id: idOf("usr"),
  viewpoint: understandingViewpoint,
  stage: understandingStage,
  at: utcDateTime,
  // きっかけの Issue。Issue を作る前の会話と、段を戻したときは持たない
  issue: githubIssueRef.optional(),
});
export type UnderstandingRow = z.infer<typeof understandingRow>;
export const understandingPrefix = (viewpoint: UnderstandingViewpoint): string => `UNDERSTANDING#${viewpoint}#`;
export const understandingKey = (row: Pick<UnderstandingRow, "user_id" | "viewpoint" | "at">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `${understandingPrefix(row.viewpoint)}${row.at}` });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const userCodec = rowCodec({ latest: { version: 1, schema: userRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: userKey });
export const loginCodec = rowCodec({ latest: { version: 1, schema: loginRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: loginKey });
export const loginSubjectCodec = rowCodec({ latest: { version: 1, schema: loginSubjectRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: loginSubjectKey });
// 解除の予約は #106 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const loginDeleteCodec = rowCodec({ latest: { version: 1, schema: loginDeleteRow }, writeVersion: 1, keyOf: loginDeleteKey });
export const cognitoSubjectCodec = rowCodec({ latest: { version: 1, schema: cognitoSubjectRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: cognitoSubjectKey });
export const sessionRevocationCodec = rowCodec({ latest: { version: 1, schema: sessionRevocationRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: sessionRevocationKey });
export const githubCodeCodec = rowCodec({ latest: { version: 1, schema: githubCodeRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: githubCodeKey });
export const loginLinkCodec = rowCodec({ latest: { version: 1, schema: loginLinkRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: loginLinkKey });
export const delegationCodec = rowCodec({ latest: { version: 1, schema: delegationRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: delegationKey });
export const delegationUsedCodec = rowCodec({ latest: { version: 1, schema: delegationUsedRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: delegationUsedKey });
// 許可されたドメインは #770 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const allowedDomainCodec = rowCodec({ latest: { version: 1, schema: allowedDomainRow }, writeVersion: 1, keyOf: allowedDomainKey });
// 手元の Chrome は #2206 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const localBrowserCodec = rowCodec({ latest: { version: 1, schema: localBrowserRow }, writeVersion: 1, keyOf: localBrowserKey });
// フロントを開いていることは #2208 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const browserPresenceCodec = rowCodec({ latest: { version: 1, schema: browserPresenceRow }, writeVersion: 1, keyOf: browserPresenceKey });
// 選択は #2961 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const pluginCodec = rowCodec({ latest: { version: 1, schema: pluginRow }, writeVersion: 1, keyOf: pluginKey });
// 理解の記録は #1710 で足した行で、前の版の行が無いため旧形式の補いを持たない
export const understandingCodec = rowCodec({ latest: { version: 1, schema: understandingRow }, writeVersion: 1, keyOf: understandingKey });
