import { z } from "zod";
import { flagName } from "../feature-flags.ts";
import { cloudName } from "../cloud-federation.ts";
import { rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { PLUGINS_MAX, pluginName, pluginPath } from "../plugins.ts";
import { commitSha, githubRepo, utcDateTime } from "../values.ts";
import { githubRepositoryId, NDF_PULL_CHANGES_MAX } from "./local.ts";
import { contextExtensionAnswer, contextExtensionWait } from "./local/context-extension.ts";
import { browserConnectionRow, browserEndReason } from "./local/browser-connections.ts";
import { mfaConfirmKind, mfaMethodKind, mfaPhoneSubject } from "./mfa.ts";
import { secretName } from "./secrets.ts";
import { auditRecordRow, expireAt, identifier, reasonCode, type RowKey } from "./common.ts";

// db-audit の行（操作の記録）。追記だけ（I9）。列は全体の設計のとおりで、
// 鍵を列から組むための audit_id・project_id・item_index と、要求の ID（request_id）は横断の部品の audit の書き手の列に合わせた

// 主体。人・委任・ランナー・手元のマシン・GitHub・見回り・DB セットアップ関数で項目が違うため、知らない項目を落とさない。
// 主体の決まらない 401 は kind が null
export const auditActor = z.looseObject({
  kind: identifier.nullable(),
  user_id: idOf("usr").optional(),
  team_id: idOf("team").optional(),
  project_id: idOf("prj").optional(),
  // ミッションの証明の主体の、ミッションのセッション
  session_id: idOf("ses").optional(),
});

export const auditResult = z.strictObject({
  outcome: z.enum(["ok", "partial", "rejected"]),
  status: z.int().min(100).max(599),
  reasons: z.array(reasonCode),
});

export const auditSetting = z.strictObject({ scope: z.enum(["user", "pc", "container", "repo"]), key: z.string().min(1).max(200), action: z.enum(["add", "change", "remove"]) });
export type AuditSetting = z.infer<typeof auditSetting>;

// GitHub の仲立ち（#1597）が扱った、ミッションのセッションの書き込み 1 件。宛先は変わらない数値の ID だけで、名前・文・差分・値は書かない。
// 宛先が決まる前に拒んだ要求は repository_id が null
export const auditGithub = z.strictObject({
  repository_id: githubRepositoryId.nullable(),
  kind: z.enum(["push", "issue", "comment", "pull_request", "merge", "publication", "grant", "other"]),
  // asked から後は仲立ちが止めて本人に頼んだ・規則で拒んだ・本人が答えた
  outcome: z.enum(["done", "failed", "asked", "refused", "allowed", "denied"]),
});
export type AuditGithub = z.infer<typeof auditGithub>;
// 手元の Chrome への接続（docs/nd-factory/local-browser.md の「記録の残り方」）。頼んだ・つないだ・切ったときのオリジンと、切れた理由だけで、目的の文・URL・命令・ページの中身は書かない。
// つないだ・切った記録には、開発者モードかどうかも残す（頼んだ記録と、足す前の記録には無い）
export const auditBrowser = z.strictObject({ event: z.enum(["requested", "connected", "disconnected"]), origins: browserConnectionRow.shape.origins, reason: browserEndReason.nullable(), developer_mode: z.boolean().optional() });
export type AuditBrowser = z.infer<typeof auditBrowser>;
// 開発者モードの接続（docs/nd-factory/local-browser.md の「記録の残り方」）の印。agent は、つないだタブからの AI の操作で、接続の ID を持つ。
// connected は、その接続が開いている間に、同じサインインから来た印の無い要求。AI がページから取り出した token で送ったかは見分けられない
export const developerMark = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("agent"), connection_id: idOf("bcn") }), z.strictObject({ kind: z.literal("connected") })]);
export type DeveloperMark = z.infer<typeof developerMark>;
// 読み出しが返す印の種類
export const developerMarkKind = z.enum(["agent", "connected"]);
// 会話の量の上限の延長への答え（docs/nd-factory/context-extension.md の「API とフロント」）
export const auditContextExtension = z.strictObject({ wait_id: contextExtensionWait.shape.wait_id, answer: contextExtensionAnswer });
export type AuditContextExtension = z.infer<typeof auditContextExtension>;
// コネクタの道具の呼び出し 1 回（docs/nd-factory/connectors.md の「決めたことの一覧」の「記録」）。渡した値と返った中身は書かない。
// 宣言に無い種類と道具の名前は、AI の書いた文字列なので写さず null にする
export const auditConnector = z.strictObject({ connector: identifier.nullable(), tool: z.string().min(1).max(128).nullable(), outcome: z.enum(["done", "tool_error", "waiting", "refused", "reauth_required", "failed"]) });
export type AuditConnector = z.infer<typeof auditConnector>;
// nd ランタイムがセッションに置いたプラグイン（docs/nd-factory/plugins.md の「API と記録」）。セッションごとに、置いてあるものの全部。空の並びは、全部を消した
// 1 回のハートビートで受けるセッションの数の上限。記録の 1 行が DynamoDB の 1 行の上限（400 KB）を超えないよう、ほかの並びの上限より小さくする
export const PLACED_SESSIONS_MAX = 10;
export const auditPlacedPlugins = z.array(z.strictObject({ session_id: idOf("ses"), plugins: z.array(z.strictObject({ name: pluginName, commit_sha: commitSha })).max(PLUGINS_MAX) })).min(1).max(PLACED_SESSIONS_MAX);
export type AuditPlacedPlugins = z.infer<typeof auditPlacedPlugins>;
// 足したか更新したプラグイン（docs/nd-factory/plugins.md の「API と記録」）。前の SHA は、足したときは null
export const auditPlugin = z.strictObject({ name: pluginName, repository: githubRepo, path: pluginPath, before_commit_sha: commitSha.nullable(), after_commit_sha: commitSha });
export type AuditPlugin = z.infer<typeof auditPlugin>;
// 多要素認証のできごと（docs/nd-factory/mfa.md の「知らせと記録」）。手段の種類と ID だけを持ち、コード・キー・パスキーの応答は書かない。codes_locked は、続けての失敗でコードを止めたこと、recovery_code_used と recovery_codes_created は、控えのコードを使ったことと作り直したこと。
// phone_ は、スマートフォンで確かめる依頼を出した・答えた・断った・番号か署名が違ったこと（docs/nd-factory/mfa-phone.md の「記録」）。番号と問いは書かない。locked_until は、この依頼で新しい依頼を止めたときの、また受ける時刻
const phoneSubject = { ...mfaPhoneSubject, operation: z.string() };
export const auditMfa = z.discriminatedUnion("event", [
  z.strictObject({ event: z.enum(["method_added", "method_deleted"]), kind: mfaMethodKind, method_id: idOf("mfa") }),
  z.strictObject({ event: z.literal("confirmed"), kind: mfaConfirmKind, method_id: idOf("mfa") }),
  z.strictObject({ event: z.enum(["codes_locked", "recovery_code_used", "recovery_codes_created"]) }),
  z.strictObject({ event: z.literal("phone_requested"), ...phoneSubject, locked_until: utcDateTime.nullable() }),
  z.strictObject({ event: z.literal("phone_answered"), ...phoneSubject, method_id: idOf("mfa") }),
  z.strictObject({ event: z.enum(["phone_refused", "phone_wrong"]), ...phoneSubject }),
]);
export type AuditMfa = z.infer<typeof auditMfa>;
// シークレットの値の表示（docs/nd-factory/secret-view.md の「記録」）。シークレットの名前と、プロジェクトとチームの置き場では登録したチーム。値と値の長さは書かない
export const auditSecretView = z.strictObject({ name: secretName, team_id: idOf("team").optional() });
export type AuditSecretView = z.infer<typeof auditSecretView>;
// SaaS 管理の変更（docs/nd-factory/detail/saas-admin.md の「操作の記録」）。SaaS オーナーを足したか外したか、フラグのどの段を前のどの値から後のどの値へ変えたか、だれのどのプロジェクトの開発者モードを入れたか切ったか。
// 値の無いこと（段の行が無い）は null。呼び名とメールアドレスは書かず、読むときに利用者の行から引く
export const auditSaasChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("owner"), user_id: idOf("usr"), action: z.enum(["add", "remove"]) }),
  z.strictObject({ kind: z.literal("flag"), name: flagName, level: z.enum(["global", "user"]), user_id: idOf("usr").optional(), before: z.boolean().nullable(), after: z.boolean().nullable() }),
  z.strictObject({ kind: z.literal("developer_mode"), user_id: idOf("usr"), project_id: idOf("prj"), before: z.boolean(), after: z.boolean() }),
]);
export type AuditSaasChange = z.infer<typeof auditSaasChange>;
// 1 つの要素で残す SaaS 管理の変更の数の上限
export const AUDIT_SAAS_CHANGES_MAX = 100;

// 同じ要求の続きを 1 行にまとめた件数（docs/nd-factory/detail/audit-records.md の「件数にまとめた行」）。行の形と読み出しの応答が使う
export const auditCount = z.int().min(1);

// 操作の記録（PROJECT#・USER#・TEAM#・ANON#<UTC の年月日> / <時刻>#<ID>）。記録を残す日数で TTL
export const auditRow = auditRecordRow(1, {
  audit_id: idOf("aud"),
  request_id: z.string().min(1),
  at: utcDateTime,
  actor: auditActor,
  channel: identifier,
  // 操作の表の名前。表に無い HTTP の経路は空の文字列
  operation: z.string(),
  target_ids: z.array(z.string()),
  // クラウドの自動設定の操作だけが持つ、どのクラウドの準備か。ID でないので target_ids と分ける
  clouds: z.array(cloudName).min(1).optional(),
  // 主体がそのプロジェクトを見られたときだけ
  project_id: idOf("prj").optional(),
  // 持ち主本人にだけ見せる対象（登録していないリポジトリの依頼）の行だけが持つ、その持ち主。行は、プロジェクトでなく持ち主の区切りに置く（#3796）
  owner_id: idOf("usr").optional(),
  // 要素の番号。要約の行は持たない
  item_index: z.int().min(0).optional(),
  // ndf設定の変更（#752）で、どのスコープのどのキーを追加・変更・削除したか。値は書かない。成功した要素の行だけが持つ
  setting: auditSetting.optional(),
  // 1 つの要素でまとめて変えるリポジトリの変更は、キーごとにここへ並べる
  settings: z.array(auditSetting).max(NDF_PULL_CHANGES_MAX).optional(),
  // 仲立ちが通したか拒んだ GitHub への書き込みの要素だけが持つ
  github: auditGithub.optional(),
  // 手元の Chrome への接続を頼んだ・つないだ・切った行だけが持つ
  browser: auditBrowser.optional(),
  // 開発者モードの接続が開いている間の、その接続の AI と、同じサインインの要求の行だけが持つ
  developer_mode: developerMark.optional(),
  // 会話の量の上限の延長に答えた要素だけが持つ
  context_extension: auditContextExtension.optional(),
  // コネクタの道具を呼んだ行だけが持つ
  connector: auditConnector.optional(),
  // セッションに置いたプラグインの報告を受けた、ハートビートの行だけが持つ
  placed_plugins: auditPlacedPlugins.optional(),
  // プラグインを足したか更新した要素だけが持つ
  plugin: auditPlugin.optional(),
  // 多要素認証の手段を足した・消した・追加認証を通した・コードを止めた要素だけが持つ
  mfa: auditMfa.optional(),
  // 専用の操作を呼ばずに機能を使った行だけが持つ、フィーチャートグルの名前。機能の使われ方を数えるのに使う（docs/nd-factory/feature-usage.md）。
  // 表から外したトグルの名前を持つ前の行も読めるよう、名前の形だけを見る
  feature: flagName.optional(),
  // シークレットの値を見た要素だけが持つ
  secret_view: auditSecretView.optional(),
  // SaaS 管理の変更。持つ行は区切り SAAS に置き、SaaS オーナーだけが読む。成功した要素の行と移行の行だけが持つ
  saas: z.array(auditSaasChange).min(1).max(AUDIT_SAAS_CHANGES_MAX).optional(),
  // 同じ要求の続きを件数にまとめた行だけが持つ。無い行は 1 件の要求
  count: auditCount.optional(),
  result: auditResult,
  expire_at: expireAt,
});
export type AuditRow = z.infer<typeof auditRow>;

// SaaS 管理の操作の記録の区切り
export const SAAS_AUDIT_PK = "SAAS";

// チームの操作の記録の区切り。プロジェクトに属さない、チームの置き場のシークレットの値を見た記録を置く
export const teamAuditPk = (teamId: string): string => `TEAM#${teamId}`;

// 区切りの鍵: SaaS 管理の変更 → 本人にだけ見せる対象の持ち主 → 見られたプロジェクト → 値を見たチームのシークレットのチーム → 主体の利用者（手元のマシンは持ち主の利用者） → 結んだプロジェクト → 主体の決まらない日ごとの区切り
function auditPartition(row: AuditRow): string {
  if (row.saas !== undefined) return SAAS_AUDIT_PK;
  if (row.owner_id !== undefined) return `USER#${row.owner_id}`;
  if (row.project_id !== undefined) return `PROJECT#${row.project_id}`;
  if (row.secret_view?.team_id !== undefined) return teamAuditPk(row.secret_view.team_id);
  const { actor } = row;
  if ((actor.kind === "human" || actor.kind === "delegation" || actor.kind === "mission" || actor.kind === "machine") && actor.user_id !== undefined) return `USER#${actor.user_id}`;
  if ((actor.kind === "runner" || actor.kind === "db_prep") && actor.project_id !== undefined) return `PROJECT#${actor.project_id}`;
  return `ANON#${row.at.slice(0, 10)}`;
}

// 要約の行と要素の行は同じ記録の ID を持つため、要素の行は並びの鍵の末尾に要素の番号を足して分ける
export const auditKey = (row: AuditRow): RowKey => ({
  pk: auditPartition(row),
  sk: row.item_index === undefined ? `${row.at}#${row.audit_id}` : `${row.at}#${row.audit_id}#${String(row.item_index).padStart(3, "0")}`,
});

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。incarnation を持たないため旧形式の補いも持たない
export const auditCodec = rowCodec({ latest: { version: 1, schema: auditRow }, writeVersion: 1, keyOf: auditKey });
