import { z } from "zod";
import { hostName } from "../allowed-domain.ts";
import { gcpProjectId } from "../cloud-federation.ts";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import type { RowSpec } from "../tables.ts";
import { awsAccountId, utcDateTime } from "../values.ts";
import { groupedRowCodecs, heldAccountGroup } from "./account-groups.ts";
import { expireAt, identifier, overwriteRow, type RowKey, sha256Hex, uuid, versionlessRow } from "./common.ts";
import { envelopeCiphertext } from "./secrets.ts";
import { pluginScope } from "./users.ts";

// 表 connectors の行（docs/nd-factory/connectors.md の「保管と更新」「コネクタの証明」）

// 種類の ID。行の読み手は宣言（connectors.ts）にあるかを見ない。宣言から外した種類の行も、読んで消せるままにする
export const connectorId = identifier;
// 道具の読む・書くの区別と、本人が選んだ範囲（write は読むことも含む）
export const connectorAccess = z.enum(["read", "write"]);
const toolName = z.string().min(1).max(128);
// 自分で足したコネクタの道具の名前。相手が決めるので、MCP の仕様の文字だけを受ける
export const customToolName = toolName.regex(/^[\w.-]+$/);

// 相手の token とアプリの秘密を包むときの文脈（encryption context）。用途・持ち主・種類・行の ID を入れ、別の行へ写した暗号文を復号できなくする。
// 文脈は CloudTrail に平文で載るので、秘密の値と名前は入れない
export const CONNECTOR_CONTEXT = { purpose: "connector" } as const;
// target_id は、暗号文の行の対象か、書き込みの確認の ID
export type ConnectorValueRef = Pick<ConnectorValueRow, "holder_id"> & { readonly connector: string; readonly target_id: ConnectorValueRow["target_id"] | ConnectorConfirmationRow["confirmation_id"] };
export const connectorContextOf = ({ holder_id, connector, target_id }: ConnectorValueRef): Record<string, string> => ({ ...CONNECTOR_CONTEXT, holder_id, connector, target_id });

// 道具の説明と引数の形。どちらも相手が書いた文で、AI が読む。大きさを限り、1 行の上限（400 KB）を超えさせない
const toolText = {
  description: z.string().max(16_384),
  input_schema: z.record(z.string(), z.unknown()).refine((schema) => JSON.stringify(schema).length <= 32_768, { message: "引数の形が大きすぎる" }),
};
// 相手から読んだ道具のうち、宣言にあるもの。前と変わった説明は changed に置き、本人が見るまでその道具を止める
export const connectorStoredTool = z.strictObject({ name: toolName, ...toolText, changed: z.strictObject(toolText).optional() });
export type ConnectorStoredTool = z.infer<typeof connectorStoredTool>;

// 自分で足したコネクタ（docs/nd-factory/plugins.md の「URL を自分で足すコネクタの守り」）の ID。用意した種類の ID と重ならず、道具の名前の区切り（__）を含まない
export const customConnectorId = connectorId.regex(/^custom_[a-z0-9]+$/);
const isPlainHttps = (url: string): boolean => {
  const parsed = URL.parse(url);
  return parsed !== null && parsed.port === "" && parsed.username === "" && parsed.password === "";
};
/** 自分で足したコネクタのために送ってよい URL の形。つなぐ先のアドレスは、送るときに public-fetch が確かめる */
export const customConnectorUrl = z.url({ protocol: /^https$/ }).max(2_048).refine(isPlainHttps, { message: "URL は 443 番だけで、認証の欄を持たない" });
// 相手から見つけた許可の先。issuer は戻りの発行元（iss）と照らし、resource は token を使う相手として添える（相手が示さなければ無く、url を使う）
const customAuthorization = z.strictObject({ issuer: z.string().min(1).max(2_048), resource: z.url().max(2_048).optional(), token_url: customConnectorUrl, revoke_url: customConnectorUrl.optional() });
// 自分で足したコネクタの宣言。送る先のホストは url から読む。tools は、本人が名前と説明を見て認めた道具で、read は「確認を省く」と本人が選んだもの。
// 空なら、まだ何も認めていない
const customConnector = z.strictObject({
  url: customConnectorUrl,
  tools: z.array(z.strictObject({ name: customToolName, access: connectorAccess })).refine((tools) => new Set(tools.map(({ name }) => name)).size === tools.length, { message: "道具の名前が重なる" }),
  // 列を足す前の行には無い。無ければ、token の更新も取り消しも送る先が無い
  authorization: customAuthorization.optional(),
});

type HolderRef = { readonly holder_id: string };
const holderPk = ({ holder_id }: HolderRef): string => `HOLDER#${holder_id}`;

// つないだアプリ。auto は相手が接続ごとに出したクライアントの ID を持ち、team はチームの登録を指す（登録を消すと、この接続も使えない）
const connectedApp = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("auto"), client_id: z.string().min(1).max(2_048) }), z.strictObject({ kind: z.literal("team"), team_id: idOf("team"), app_id: idOf("cap") })]);
// login は、アプリを使わず、本人のログイン（サービスの Cookie）でつないだもの
const connectionApp = z.discriminatedUnion("kind", [...connectedApp.options, z.strictObject({ kind: z.literal("login") })]);

// 接続（HOLDER#<持ち主> / CONNECTION#<接続>）。一覧が読む行で、token を持たない。持ち主は、今は利用者だけ
const connectorConnectionColumns = {
  connection_id: idOf("cnn"),
  holder_id: idOf("usr"),
  connector: connectorId,
  app: connectionApp,
  access: connectorAccess,
  // reauth_required は「再認証が要る」
  state: z.enum(["connected", "reauth_required"]),
  // 相手から読んで保存した道具の一覧と、読んだ日時。まだ読めていない接続には無い
  tools: z.array(connectorStoredTool).optional(),
  tools_read_at: utcDateTime.optional(),
  // 有効か。偽なら、つないだまま使わない。無ければ有効
  enabled: z.boolean().optional(),
  // 使う範囲（docs/nd-factory/plugins.md の「委任の範囲」）。無ければ、すべてのプロジェクト
  scope: pluginScope.optional(),
  // 使うプロジェクトに選んで入れたもの。公開のリポジトリを含むプロジェクトでは、ここにあるときだけ使う。無ければ、まだ選んでいない
  chosen_project_ids: z.array(idOf("prj")).optional(),
  // 自分で足したコネクタだけが持つ宣言。用意した種類の接続と、列を足す前の行には無い
  custom: customConnector.optional(),
  // つないだアカウントの会社のドメイン。会社を見分ける種類（宣言の company_claim）だけが持ち、列を足す前の行には無い
  company_domain: hostName.optional(),
  // この接続を使うチーム。このチームのセッションからだけ使う。列を足す前の行には無く、入れるチームが決まるまで使わない
  team_id: idOf("team").optional(),
  connected_at: utcDateTime,
  updated_at: utcDateTime,
};
// 宣言は、自分で足したコネクタの行だけが持つ。宣言の道具は、本人が見た説明を保存してあること。無ければ、後から読んだ説明を、見ていないまま通してしまう
type CustomColumns = { readonly connector: string; readonly custom?: z.infer<typeof customConnector> | undefined; readonly tools?: readonly ConnectorStoredTool[] | undefined };
const hasCustomInPlace = ({ connector, custom, tools = [] }: CustomColumns): boolean =>
  customConnectorId.safeParse(connector).success === (custom !== undefined) && (custom?.tools ?? []).every(({ name }) => tools.some((tool) => tool.name === name));
const CUSTOM_MISPLACED = { message: "自分で足したコネクタの宣言と、ID か保存した道具が合わない" };
// 版 2 は、チームに入る前の接続が入っていたアカウントグループを持てる。チームに入れると外す
const connectorConnectionRowV1 = overwriteRow(1, connectorConnectionColumns).refine(hasCustomInPlace, CUSTOM_MISPLACED);
export const connectorConnectionRow = overwriteRow(2, { ...connectorConnectionColumns, account_group: heldAccountGroup.optional() }).refine(hasCustomInPlace, CUSTOM_MISPLACED);
export type ConnectorConnectionRow = z.infer<typeof connectorConnectionRow>;
/** 使うプロジェクトに、選んで入れたか */
export const isChosenProject = ({ chosen_project_ids = [] }: Pick<ConnectorConnectionRow, "chosen_project_ids">, projectId: string): boolean => chosen_project_ids.some((id) => id === projectId);
export const connectorConnectionKey = (row: Pick<ConnectorConnectionRow, "holder_id" | "connection_id">): RowKey => ({ pk: holderPk(row), sk: `CONNECTION#${row.connection_id}` });

// 許可の途中（HOLDER#<利用者> / FLOW#<state>）。つなぐかつなぎ直すのを始めると作り、戻りを受け取ると消し、残りは TTL で消える
export const connectorFlowRow = overwriteRow(1, {
  // 相手の許可のページへ渡し、戻りで照らす値
  state: uuid,
  holder_id: idOf("usr"),
  connector: connectorId,
  // 終えたときに書く接続。つなぎ直すなら今ある接続、つなぐなら新しい ID
  connection_id: idOf("cnn"),
  reconnects: z.boolean(),
  app: connectedApp,
  access: connectorAccess,
  // PKCE の検証の値。本人のブラウザーが持ち帰る 1 回限りの認可コードと組にしなければ使えないので、暗号文の行に分けない
  code_verifier: z.string().min(43).max(128),
  // 接続を入れるチームと、使う範囲。つなぎ直すときは持たず、接続の行のものを変えない
  team_id: idOf("team").optional(),
  // もう書かない。前の版が始めた途中の行を読むために残す
  account_group: heldAccountGroup.optional(),
  scope: pluginScope.optional(),
  // 自分で足したコネクタだけが持つ、足すときに本人が選んだプロジェクトと、始めたときに相手から見つけた許可の先
  chosen_project_ids: z.array(idOf("prj")).optional(),
  custom: customConnector.pick({ url: true }).extend({ authorization: customAuthorization }).optional(),
  // 戻りを受け取る期限。TTL の削除は遅れるので、読み手はこの列で照らす
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type ConnectorFlowRow = z.infer<typeof connectorFlowRow>;
export const connectorFlowKey = (row: Pick<ConnectorFlowRow, "holder_id" | "state">): RowKey => ({ pk: holderPk(row), sk: `FLOW#${row.state}` });

// 暗号文（HOLDER#<持ち主> / VALUE#<接続かアプリの登録>）。接続なら相手の token、アプリの登録ならアプリの秘密。一覧の読み出しが触れないように分ける
export const connectorValueRow = overwriteRow(1, {
  target_id: z.union([idOf("cnn"), idOf("cap")]),
  holder_id: z.union([idOf("usr"), idOf("team")]),
  ciphertext: envelopeCiphertext,
  // access token の期限。復号せずに、更新するかを決める。相手が期限を返さないものとアプリの秘密には無い
  token_expires_at: utcDateTime.optional(),
  // 「更新中」の印。条件つきで書けた 1 つだけが token を更新し、終わるか諦めたら外す
  refresh_started_at: utcDateTime.optional(),
  // 途中で落ちた更新を、前の token で試し直している印。これがあれば、もう試さない
  refresh_retried: z.literal(true).optional(),
  updated_at: utcDateTime,
});
export type ConnectorValueRow = z.infer<typeof connectorValueRow>;
export const connectorValueKey = (row: Pick<ConnectorValueRow, "holder_id" | "target_id">): RowKey => ({ pk: holderPk(row), sk: `VALUE#${row.target_id}` });

// 本人のログイン（HOLDER#<利用者> / LOGIN#<接続>）。ログインの型の接続が持つ、サービスの Cookie の暗号文。使うたびに保存し直す
export const connectorLoginRow = overwriteRow(1, {
  connection_id: idOf("cnn"),
  holder_id: idOf("usr"),
  ciphertext: envelopeCiphertext,
  updated_at: utcDateTime,
});
export type ConnectorLoginRow = z.infer<typeof connectorLoginRow>;
export const connectorLoginKey = (row: Pick<ConnectorLoginRow, "holder_id" | "connection_id">): RowKey => ({ pk: holderPk(row), sk: `LOGIN#${row.connection_id}` });

// ログインを使う順番（HOLDER#<利用者> / TURN#<種類>）。1 人の 1 つのサービスを、1 回ずつ順に使うための印。書けた 1 つだけが使い、終わると消す
export const connectorTurnRow = overwriteRow(1, {
  holder_id: idOf("usr"),
  connector: connectorId,
  // これを過ぎた印は、途中で落ちた呼び出しのもの。TTL の削除は遅れるので、読み手はこの列で照らす
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type ConnectorTurnRow = z.infer<typeof connectorTurnRow>;
export const connectorTurnKey = (row: Pick<ConnectorTurnRow, "holder_id" | "connector">): RowKey => ({ pk: holderPk(row), sk: `TURN#${row.connector}` });

// アプリの登録（HOLDER#<チーム> / APP#<種類>）。1 つのチームに種類ごとに 1 つ。アプリの秘密は暗号文の行に置く
export const connectorAppRow = overwriteRow(1, {
  app_id: idOf("cap"),
  holder_id: idOf("team"),
  connector: connectorId,
  client_id: z.string().min(1).max(2_048),
  updated_by: idOf("usr"),
  updated_at: utcDateTime,
});
export type ConnectorAppRow = z.infer<typeof connectorAppRow>;
export const connectorAppKey = (row: Pick<ConnectorAppRow, "holder_id" | "connector">): RowKey => ({ pk: holderPk(row), sk: `APP#${row.connector}` });

// チームの上限（HOLDER#<チーム> / LIMIT#<種類>）。止めるか、読むだけにする。上限が無ければ行も無い
export const connectorLimitRow = overwriteRow(1, {
  holder_id: idOf("team"),
  connector: connectorId,
  limit: z.enum(["stopped", "read_only"]),
  updated_by: idOf("usr"),
  updated_at: utcDateTime,
});
export type ConnectorLimitRow = z.infer<typeof connectorLimitRow>;
export const connectorLimitKey = (row: Pick<ConnectorLimitRow, "holder_id" | "connector">): RowKey => ({ pk: holderPk(row), sk: `LIMIT#${row.connector}` });

// 会社の値の一覧。1 行の上限（400 KB）を超えないよう、件数を限る
const COMPANY_VALUES_MAX = 100;
// 会社のドメイン。まだ決めていないチームは、空の一覧でなく行が無いことで表す
export const companyDomains = z.array(hostName).min(1).max(COMPANY_VALUES_MAX);
// 会社のドメインと、書き込みを許す先（使ってよい先）
export const connectorCompanyColumns = { company_domains: companyDomains, google_cloud_projects: z.array(gcpProjectId).max(COMPANY_VALUES_MAX), aws_accounts: z.array(awsAccountId).max(COMPANY_VALUES_MAX) };
// チームの会社（HOLDER#<チーム> / COMPANY）。チームに 1 つ
export const connectorCompanyRow = overwriteRow(1, { holder_id: idOf("team"), ...connectorCompanyColumns, updated_by: idOf("usr"), updated_at: utcDateTime });
export type ConnectorCompanyRow = z.infer<typeof connectorCompanyRow>;
export const connectorCompanyKey = (row: Pick<ConnectorCompanyRow, "holder_id">): RowKey => ({ pk: holderPk(row), sk: "COMPANY" });

// 書き込みの確認（HOLDER#<利用者> / CONFIRMATION#<確認>）。渡す値は暗号文で持ち、見せた値のまま 1 回だけ送る
export const connectorConfirmationRow = overwriteRow(1, {
  confirmation_id: idOf("cnf"),
  holder_id: idOf("usr"),
  connector: connectorId,
  connection_id: idOf("cnn"),
  session_id: idOf("ses"),
  tool: toolName,
  arguments_ciphertext: envelopeCiphertext,
  // 答えを待つ → 行う（approved）か行わない（declined）。sent は送る前に書き、同じ確認で 2 回送らせない
  state: z.enum(["waiting", "approved", "declined", "sent"]),
  created_at: utcDateTime,
  // 答えられる期限で、送れる期限でもある。TTL の削除は遅れるので、読み手はこの列で照らす
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type ConnectorConfirmationRow = z.infer<typeof connectorConfirmationRow>;
export const connectorConfirmationKey = (row: Pick<ConnectorConfirmationRow, "holder_id" | "confirmation_id">): RowKey => ({ pk: holderPk(row), sk: `CONFIRMATION#${row.confirmation_id}` });

// 認証の依頼（HOLDER#<利用者> / AUTH_REQUEST#<チーム>#<種類>）。接続と同じく本人・チーム・種類の組に 1 つで、待っているセッションを中に並べる。
// 認証が済むと行ごと消える。待つセッションが無い行は、本人が「今回は認証しない」と答えた後のもの
export const connectorAuthRequestRow = overwriteRow(1, {
  request_id: idOf("car"),
  holder_id: idOf("usr"),
  team_id: idOf("team"),
  connector: connectorId,
  waiting: z.array(z.strictObject({ session_id: idOf("ses"), asked_at: utcDateTime })),
  // 「今回は認証しない」と答えたときに待っていたセッション。本人が認証するまで、ここからは依頼を作らない
  declined_session_ids: z.array(idOf("ses")),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  // 使われなくなった行を片付けるためだけの期限。依頼の期限ではない
  expire_at: expireAt,
});
export type ConnectorAuthRequestRow = z.infer<typeof connectorAuthRequestRow>;
export const connectorAuthRequestKey = (row: Pick<ConnectorAuthRequestRow, "holder_id" | "team_id" | "connector">): RowKey => ({ pk: holderPk(row), sk: `AUTH_REQUEST#${row.team_id}#${row.connector}` });

// コネクタの証明（PROOF#<証明の SHA-256> / PROOF）。証明の値は持たない。証明は意味の無い乱数で持ち主を読めないので、ハッシュを区切りの鍵にして引く。
// 入れ替えは行を足すだけで、前の証明は期限で消える
export const connectorProofRow = versionlessRow(1, {
  proof_sha256: sha256Hex,
  user_id: idOf("usr"),
  session_id: idOf("ses"),
  machine_id: idOf("mch"),
  // 出したときの、セッションを始めたか再開した時刻（セッションの世代）。止めて再開した後は、前の証明を通さない
  session_started_at: utcDateTime,
  expires_at: utcDateTime,
  expire_at: expireAt,
});
export type ConnectorProofRow = z.infer<typeof connectorProofRow>;
export const connectorProofKey = (row: Pick<ConnectorProofRow, "proof_sha256">): RowKey => ({ pk: `PROOF#${row.proof_sha256}`, sk: "PROOF" });

export const { codec: connectorConnectionCodec, writerOf: connectorConnectionWriterOf } = groupedRowCodecs({ v1: connectorConnectionRowV1, v2: connectorConnectionRow, keyOf: connectorConnectionKey });
export const connectorFlowCodec = rowCodec({ latest: { version: 1, schema: connectorFlowRow }, writeVersion: 1, keyOf: connectorFlowKey });
export const connectorValueCodec = rowCodec({ latest: { version: 1, schema: connectorValueRow }, writeVersion: 1, keyOf: connectorValueKey });
export const connectorLoginCodec = rowCodec({ latest: { version: 1, schema: connectorLoginRow }, writeVersion: 1, keyOf: connectorLoginKey });
export const connectorTurnCodec = rowCodec({ latest: { version: 1, schema: connectorTurnRow }, writeVersion: 1, keyOf: connectorTurnKey });
export const connectorAppCodec = rowCodec({ latest: { version: 1, schema: connectorAppRow }, writeVersion: 1, keyOf: connectorAppKey });
export const connectorLimitCodec = rowCodec({ latest: { version: 1, schema: connectorLimitRow }, writeVersion: 1, keyOf: connectorLimitKey });
export const connectorCompanyCodec = rowCodec({ latest: { version: 1, schema: connectorCompanyRow }, writeVersion: 1, keyOf: connectorCompanyKey });
export const connectorConfirmationCodec = rowCodec({ latest: { version: 1, schema: connectorConfirmationRow }, writeVersion: 1, keyOf: connectorConfirmationKey });
export const connectorAuthRequestCodec = rowCodec({ latest: { version: 1, schema: connectorAuthRequestRow }, writeVersion: 1, keyOf: connectorAuthRequestKey });
export const connectorProofCodec = rowCodec({ latest: { version: 1, schema: connectorProofRow }, writeVersion: 1, keyOf: connectorProofKey });

export const CONNECTOR_ROWS: readonly RowSpec[] = [
  { name: "connector_connection", skPattern: /^CONNECTION#[^#]+$/, codec: connectorConnectionCodec, writes: "overwrite" },
  { name: "connector_flow", skPattern: /^FLOW#[^#]+$/, codec: connectorFlowCodec, writes: "overwrite" },
  { name: "connector_value", skPattern: /^VALUE#[^#]+$/, codec: connectorValueCodec, writes: "overwrite" },
  { name: "connector_login", skPattern: /^LOGIN#[^#]+$/, codec: connectorLoginCodec, writes: "overwrite" },
  { name: "connector_turn", skPattern: /^TURN#[^#]+$/, codec: connectorTurnCodec, writes: "overwrite" },
  { name: "connector_app", skPattern: /^APP#[^#]+$/, codec: connectorAppCodec, writes: "overwrite" },
  { name: "connector_limit", skPattern: /^LIMIT#[^#]+$/, codec: connectorLimitCodec, writes: "overwrite" },
  { name: "connector_company", skPattern: /^COMPANY$/, codec: connectorCompanyCodec, writes: "overwrite" },
  { name: "connector_confirmation", skPattern: /^CONFIRMATION#[^#]+$/, codec: connectorConfirmationCodec, writes: "overwrite" },
  { name: "connector_auth_request", skPattern: /^AUTH_REQUEST#[^#]+#[^#]+$/, codec: connectorAuthRequestCodec, writes: "overwrite" },
  { name: "connector_proof", skPattern: /^PROOF$/, codec: connectorProofCodec, writes: "append" },
];
