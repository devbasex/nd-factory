import { cloudName } from "@nd-factory/contracts/cloud-federation";
import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { OperationDef } from "@nd-factory/contracts/operation";
import { ID_KINDS, UUID_V7_PATTERN } from "@nd-factory/contracts/ids";
import { REASON_CODE } from "@nd-factory/contracts/reasons";
import { utcDateTime } from "@nd-factory/contracts/values";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { auditCodec, type AuditBrowser, type AuditConnector, type AuditContextExtension, type AuditGithub, type AuditMfa, type AuditPlacedPlugins, type AuditPlugin, type AuditRow, type AuditSaasChange, type AuditSecretView, type AuditSetting } from "@nd-factory/contracts/rows/audit";
import { developerAgentOf, developerMarkOf, isFromTab, type Principal } from "./auth/authenticate.ts";
import type { Clock } from "./clock.ts";
import { putIfAbsent, WriteSpecError, writeOne, WriteUnavailableError, type TransactItem } from "./conditional-write.ts";
import type { Db, Row } from "./db.ts";
import type { Id } from "./ids.ts";
import { redact } from "./redact.ts";
import { classifyFailure } from "./retry.ts";

// 操作の記録（docs/nd-factory/detail/audit-records.md の「操作の記録」、I9）。書くかは isAuditKept が決める。追記だけで、許した鍵の ID だけを写し、本文・秘密・個人情報を持たない。
// 状態を書く要素の行は auditItem をそのトランザクションへ入れ、状態を書かない要求の行は appendAudit で 1 行追記する。
// 同じ要求の続きは audit-folds.ts が件数にまとめる

// 入口
export type AuditChannel = "screen" | "api" | "mcp" | "machine" | "github" | "patrol" | "db_prep" | "migration";

export type AuditResult = {
  // ok（すべての要素が成功）・partial（一部の要素が失敗）・rejected（要求全体を断った）
  readonly outcome: "ok" | "partial" | "rejected";
  readonly status: number;
  // 理由のコードの並び
  readonly reasons: readonly string[];
};

// 要求の主体でなく、サーバーが自分で決めて行ったこと（同じ問いへの前の答えを送り直すなど）の主体
export type SystemActor = { readonly kind: "system" };

// 導入の時の移行（表の移しの関数が流す。最初の SaaS オーナーを付けるなど）の主体
export type MigrationActor = { readonly kind: "migration" };

export type AuditActor = {
  // 決まらなかった 401 は null
  readonly principal: Principal | SystemActor | MigrationActor | null;
  // MCP の要求が名乗るクライアントの名前（確かめられないため委任のクライアントの名前と分けて持つ）。行へは MCP_CLIENT_NAME の形の値だけを写す
  readonly mcpClientName: string | null;
  // 手元のマシンの要求を、コンテナの中のどの会話が出したか。バトラーかオーガナイザーが依頼を捌いた返しだけが持つ
  readonly conversationRole?: "organizer" | "butler";
};

export type AuditEntry = {
  readonly auditId: Id<"aud">;
  readonly requestId: string;
  // 受けた時刻（UTC、ミリ秒まで）
  readonly at: string;
  readonly actor: AuditActor;
  readonly channel: AuditChannel;
  // 操作の名前。表に無い HTTP の経路は null
  readonly operation: string | null;
  // 対象の ID を取り出す元（要素の値）。行へは op.auditKeys の鍵の値だけを写す
  readonly targetIds: Readonly<Record<string, unknown>>;
  // 主体がそのプロジェクトを見られたときだけ
  readonly projectId: Id<"prj"> | null;
  // 持ち主本人にだけ見せる対象の、その持ち主。持つ行はプロジェクトの区切りに置かない
  readonly ownerId?: Id<"usr">;
  readonly result: AuditResult;
  // 要素の番号。要約の行は null
  readonly itemIndex: number | null;
  // ndf設定の変更の要素だけが持つ
  readonly setting?: AuditSetting;
  readonly settings?: readonly AuditSetting[];
  // GitHub の仲立ちの記録の要素だけが持つ
  readonly github?: AuditGithub;
  // 手元の Chrome への接続を頼んだ・つないだ・切った記録だけが持つ
  readonly browser?: AuditBrowser;
  readonly contextExtension?: AuditContextExtension;
  // コネクタの道具を呼んだ記録だけが持つ
  readonly connector?: AuditConnector;
  // セッションに置いたプラグインの報告を受けた記録だけが持つ
  readonly placedPlugins?: AuditPlacedPlugins;
  // プラグインを足したか更新した要素だけが持つ
  readonly plugin?: AuditPlugin;
  // 多要素認証のできごとの要素だけが持つ
  readonly mfa?: AuditMfa;
  // 専用の操作を持たない機能を使った記録だけが持つ
  readonly feature?: FeatureFlagName;
  // シークレットの値を見た要素だけが持つ
  readonly secretView?: AuditSecretView;
  // SaaS 管理の変更。持つ行は区切り SAAS に置く
  readonly saas?: readonly AuditSaasChange[];
};

// 決まった事実の列。持つ記録は、どの要求でも残す（ownerId は置き場を決めるだけで、事実ではない）。AuditEntry に省ける列を足すと、ここに書くまで型検査が落ちる
type AuditFact = { [K in Exclude<keyof AuditEntry, "ownerId">]-?: Record<never, never> extends Pick<AuditEntry, K> ? K : never }[Exclude<keyof AuditEntry, "ownerId">];
const AUDIT_FACTS = Object.keys({
  setting: true, settings: true, github: true, browser: true, contextExtension: true, connector: true, placedPlugins: true, plugin: true, mfa: true, feature: true, secretView: true, saas: true,
} satisfies Record<AuditFact, true>) as readonly AuditFact[];

const hasFacts = (entry: AuditEntry): boolean => AUDIT_FACTS.some((fact) => entry[fact] !== undefined);

// 人のフロントの要求か。つないだ Chrome の要求（つないだタブと、開発者モードの接続中の本人）は、AI の操作が混ざるので当てない。
// 認証の依存先に届かず主体の決まらなかった要求は、入口で見る
const isFromFront = ({ actor: { principal }, channel }: AuditEntry): boolean => channel === "screen" && (principal === null || (principal.kind === "human" && principal.developer === undefined));

/** 操作の記録を書くか。書かないのは、人のフロントの読むだけの要求（サーバーの失敗を含む）と、成功した定期の通信だけで、ほかは書く側に倒す（docs/nd-factory/detail/audit-records.md） */
export function isAuditKept(entry: AuditEntry, op: Pick<OperationDef, "access" | "periodic"> | null): boolean {
  if (op === null || hasFacts(entry)) return true;
  const fromFront = isFromFront(entry);
  const { outcome, status, reasons } = entry.result;
  // 手元のマシンの要求は、断っても outcome が ok のまま理由だけを残す
  if (outcome !== "ok" || reasons.length > 0) return !(status >= 500 && op.access === "read" && fromFront);
  if (op.periodic) return !fromFront && entry.actor.principal?.kind !== "machine";
  return !(op.access === "read" && fromFront);
}

// つないだ Chrome の要求か（つないだタブと、開発者モードの接続中の本人）
const isFromChrome = ({ principal }: AuditActor): boolean => principal !== null && principal.kind !== "system" && principal.kind !== "migration" && (isFromTab(principal) || developerMarkOf(principal) !== undefined);

/** 残す記録のうち、続く分を件数にまとめるか。まとめるのは、断っただけの要求と、つないだ Chrome の読み取り・定期の通信だけで、変えた操作と決まった事実を持つ記録は 1 件ずつ残す */
export function isAuditFolded(entry: AuditEntry, op: Pick<OperationDef, "access" | "periodic"> | null, isRefused: boolean): boolean {
  if (hasFacts(entry)) return false;
  return isRefused || (op !== null && (op.access === "read" || op.periodic) && isFromChrome(entry.actor));
}

// まだ利用者へ結んでいない人（newcomer）が利用者を作った要素（sessions.create の初回）の記録の主体。作った利用者の人の主体に替え、
// 区切りの鍵もその利用者（USER#<利用者>）にして、本人が自分の記録として読めるようにする。dispatch はハンドラーが利用者を作った要素の行と
// その要求の要約の行をこの主体で組み、要素の行を利用者の行と同じトランザクションへ入れる。利用者を作らなかった要素と要求は newcomer のまま書く
// （主体の種類だけで、Cognito の sub・username・IdP の主体を写さない）。newcomer でない主体はそのまま返す
export function actorOfCreatedUser(actor: AuditActor, userId: Id<"usr">): AuditActor {
  const p = actor.principal;
  if (p === null || p.kind !== "newcomer") return actor;
  return {
    ...actor,
    // 作った対応の行は要求の token の auth_time を bound_auth_time に持つため、結んだ時のサインインの時刻と要求のサインインの時刻は同じ
    principal: { kind: "human", userId, cognitoSub: p.login.cognitoSub, sessionId: p.login.sessionId, boundAuthTime: new Date(p.login.authTime * 1000).toISOString(), authTime: p.login.authTime },
  };
}

// 状態を書かない要求の記録を書けない（表に届かない・表が断った）。呼び手は要求全体の 503 audit_unavailable にし、読む操作は値を返さない
export class AuditUnavailableError extends Error {
  override name = "AuditUnavailableError";
}

// 記録を残す日数の既定（設置の設定のファイルで長くできる。設定の形が置かれるまで既定だけを持つ）
export const AUDIT_RETENTION_DAYS = 90;

const SECONDS_PER_DAY = 86_400;

// 記録に写す MCP の名乗りの形（英数字で始まり、英数字と . _ - だけの 64 字まで）。名乗りは確かめられない自由な文字列なので、
// メールアドレス（@）や空白を含む呼び名のような個人情報の入りうる値は写さずに捨てる（docs/nd-factory/detail/audit-records.md の「操作の記録」）
const MCP_CLIENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// 主体の種類と、当たる ID と形を縛った MCP の名乗りだけ。委任の範囲と、人が付けた委任のクライアントの名前は写さない
// （名前は読むときに delegation_id から委任の行を引く）
function actorColumns(actor: AuditActor): Record<string, unknown> {
  const p = actor.principal;
  const mcp = actor.mcpClientName === null || !MCP_CLIENT_NAME.test(actor.mcpClientName) ? {} : { mcp_client_name: actor.mcpClientName };
  if (p === null) return { kind: null, ...mcp };
  switch (p.kind) {
    case "human": {
      // 開発者モードの接続の AI の操作は、本人でなく、つないだセッションの AI として残す
      const agent = developerAgentOf(p);
      return agent === null ? { kind: p.kind, user_id: p.userId, ...mcp } : { kind: "mission", user_id: p.userId, session_id: agent.sessionId, ...mcp };
    }
    case "mission":
      return { kind: p.kind, user_id: p.userId, ...(p.sessionId === null ? {} : { session_id: p.sessionId }), ...mcp };
    case "delegation":
      return { kind: p.kind, user_id: p.userId, delegation_id: p.delegationId, ...mcp };
    case "machine":
      return { kind: p.kind, user_id: p.userId, machine_id: p.machineId, ...(actor.conversationRole === undefined ? {} : { conversation_role: actor.conversationRole }), ...mcp };
    case "db_prep":
      return { kind: p.kind, project_id: p.projectId, prep_id: p.prepId, ...mcp };
    // まだ利用者へ結んでいない人は種類だけ（Cognito の sub・username・IdP の主体は写さない。作った利用者は actorOfCreatedUser で人の主体にする）
    case "newcomer":
    case "github":
    case "patrol":
    case "system":
    case "migration":
      return { kind: p.kind, ...mcp };
  }
}

// 開発者モードの接続の印の列
function developerColumn({ principal }: AuditActor): Pick<AuditRow, "developer_mode"> {
  const mark = principal === null || principal.kind === "system" || principal.kind === "migration" ? undefined : developerMarkOf(principal);
  return mark === undefined ? {} : { developer_mode: mark };
}

// ID の形（<種類の頭>_<UUIDv7>）。許した鍵に個人情報（メールアドレスなど）や本文が入っても写さないよう、鍵に加えて値の形も照らす
const ID_SHAPE = new RegExp(`^(?:${ID_KINDS.join("|")})_${UUID_V7_PATTERN}$`);

function isIdShaped(value: unknown): value is string {
  return typeof value === "string" && ID_SHAPE.test(value);
}

// 許した鍵の値のうち、ID の形の文字列（と、その配列の ID の形の要素）だけ。形の外れた値は写さずに捨てる
function targetIdsOf(entry: AuditEntry, op: OperationDef | null): string[] {
  if (op === null) return [];
  return op.auditKeys.flatMap((key) => {
    const value = entry.targetIds[key];
    if (isIdShaped(value)) return [value];
    if (Array.isArray(value)) return value.filter(isIdShaped);
    return [];
  });
}

// 許した鍵に cloud がある操作（クラウドの自動設定）の、どのクラウドか。決めた名前だけを写す
function cloudsOf(entry: AuditEntry, op: OperationDef | null): Pick<AuditRow, "clouds"> {
  if (op === null || !op.auditKeys.includes("cloud")) return {};
  const clouds = new Set([entry.targetIds["cloud"]].flat().flatMap((value) => cloudName.safeParse(value).data ?? []));
  return clouds.size === 0 ? {} : { clouds: [...clouds] };
}

// 記録の行の中身を組む。行の形の版・鍵（PK・SK）の組み立て・形の照らしは行の版の書き手（auditCodec と writeRow）が持ち、ここでは持たない
export function auditItem(entry: AuditEntry, op: OperationDef | null, clock: Clock): TransactItem {
  if (!utcDateTime.safeParse(entry.at).success) throw new WriteSpecError("auditItem: at は UTC の日時");
  if (entry.itemIndex !== null && (!Number.isInteger(entry.itemIndex) || entry.itemIndex < 0)) throw new WriteSpecError("auditItem: itemIndex は 0 以上の整数");
  const columns = {
    audit_id: entry.auditId,
    request_id: entry.requestId,
    at: entry.at,
    actor: actorColumns(entry.actor),
    channel: entry.channel,
    operation: entry.operation ?? "",
    target_ids: targetIdsOf(entry, op),
    ...cloudsOf(entry, op),
    ...(entry.projectId === null ? {} : { project_id: entry.projectId }),
    ...(entry.ownerId === undefined ? {} : { owner_id: entry.ownerId }),
    ...(entry.itemIndex === null ? {} : { item_index: entry.itemIndex }),
    ...(entry.setting === undefined ? {} : { setting: entry.setting }),
    ...(entry.settings === undefined ? {} : { settings: entry.settings }),
    ...(entry.github === undefined ? {} : { github: entry.github }),
    ...(entry.browser === undefined ? {} : { browser: entry.browser }),
    ...developerColumn(entry.actor),
    ...(entry.contextExtension === undefined ? {} : { context_extension: entry.contextExtension }),
    ...(entry.connector === undefined ? {} : { connector: entry.connector }),
    ...(entry.placedPlugins === undefined ? {} : { placed_plugins: entry.placedPlugins }),
    ...(entry.plugin === undefined ? {} : { plugin: entry.plugin }),
    ...(entry.mfa === undefined ? {} : { mfa: entry.mfa }),
    ...(entry.feature === undefined ? {} : { feature: entry.feature }),
    ...(entry.saas === undefined || entry.saas.length === 0 ? {} : { saas: entry.saas }),
    result: {
      outcome: entry.result.outcome,
      status: entry.result.status,
      // 理由のコードの形の値だけ（文を運ばない）
      reasons: entry.result.reasons.filter((r) => REASON_CODE.test(r)),
    },
    expire_at: Math.floor(clock.epochMs() / 1000) + AUDIT_RETENTION_DAYS * SECONDS_PER_DAY,
  };
  // 写した値にも秘密の形が紛れうる（ID の欄に token を入れた要素など）ため、行全体を redact へ通す
  // secret_view は列の名前が秘密の鍵の名前に当たり、通すと丸ごと伏せられるので、通さずに足す。中身はシークレットの名前とチームの ID だけで、形は writeRow が確かめる
  const safe = { ...(redact(columns) as Omit<AuditRow, "schema_version">), ...(entry.secretView === undefined ? {} : { secret_view: entry.secretView }) };
  const item = writeRow(auditCodec, { ...safe, schema_version: auditCodec.latest.version }) as Row;
  return putIfAbsent({ table: "audit", item, onConflict: "fail" });
}

export const appendAudit = (db: Db, entry: AuditEntry, op: OperationDef | null, clock: Clock): Promise<void> => appendAuditItem(db, auditItem(entry, op, clock));

export async function appendAuditItem(db: Db, item: TransactItem): Promise<void> {
  let outcome;
  try {
    outcome = await writeOne(db, item);
  } catch (error) {
    if (error instanceof WriteUnavailableError) throw new AuditUnavailableError("操作の記録を書けない", { cause: error });
    // 表が断った失敗（rejected。SerializationException・取り消しの理由の ValidationError など）も記録を書けなかったことに変わりないため、
    // 汎用の unavailable でなく audit_unavailable に分けられるよう包む。組み立ての誤り（WriteSpecError など）は包まない
    if (classifyFailure(error) === "rejected") throw new AuditUnavailableError("操作の記録を表が断った", { cause: error });
    throw error;
  }
  // 同じ記録の行が既にある（記録の ID の重なり）。上書きせず、書けなかったと同じに扱う
  if (!outcome.ok) throw new AuditUnavailableError("操作の記録の行が既にある");
}
