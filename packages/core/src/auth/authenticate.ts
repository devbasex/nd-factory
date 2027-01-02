import type { DelegationKind } from "@nd-factory/contracts/operation";
import type { DeveloperMark } from "@nd-factory/contracts/rows/audit";
import { readRow, rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { delegationKey, delegationUsedCodec, delegationUsedKey, type DelegationRow, type DelegationUsedRow } from "@nd-factory/contracts/rows/users";
import { ACCESS_TOKEN_LIFETIME_MS, DELEGATION_TOKEN_PREFIX, MACHINE_TOKEN_PREFIX, MISSION_TOKEN_PREFIX, REFRESH_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { Clock } from "../clock.ts";
import { checkIfVersion, putIfAbsent, replaceIfVersion, rowToCreate, writeAtomically, type StoredVersion, type TransactItem } from "../conditional-write.ts";
import type { Db, Row, StoredRow } from "../db.ts";
import { parseId, type Id } from "../ids.ts";
import { errorNameOf, type Logger } from "../log.ts";
import {
  isJwtShape,
  parseDelegationToken,
  parseMachineToken,
  parseMissionToken,
  secretMatches,
  unauthorized,
  webhookSignatureMatches,
  type CheckResult,
  type CognitoCheck,
  type CognitoClaims,
  type TokenFault,
} from "./tokens.ts";

export { createCognitoCheck, type CognitoCheck, type CognitoCheckOptions, type CognitoClaims, type CognitoConfig } from "./tokens.ts";

// 要求の主体を 1 つに決める（docs/nd-factory/detail/api.md の「認証と主体」）。受け口の種類と token の種類だけで決め、外から届く頭書きで権限を広げない
// （手元の Chrome のつないだタブの印だけを読み、本人の要求をミッションの証明と同じ主体へ狭める）。
// 認可の判定（authorize）と操作の記録（audit）が主体を読む

// 検証した Cognito の主体と、それに当たる IdP の主体。IdP の主体は要求の本文から採らず、検証した token の username で
// 利用者プールを引いてサーバーの側で得る（AuthReaders.cognitoIdentity）。authTime は IdP でサインインした時刻（token の auth_time、エポックの秒）で、
// 結ぶハンドラーが対応の行の bound_auth_time に書く。username は検証した token の username（Cognito の利用者の名前）で、
// 結ぶハンドラーが対応の行の cognito_username に書く（ログインを外すときの Cognito の呼び出しの対象）。
// sessionId は検証した token の origin_jti で、利用者を作った要素の記録を作った利用者の人の主体で書くときに使う（audit の actorOfCreatedUser）。
// 結ぶハンドラーは対応の行を無いときだけ書く（認証の読みの後に別の要求が結んだ行へ重ねて結ばない）。
// accountLabel は利用者プールの属性 email を前後の空白を除いて小文字へそろえた値で、属性が無いか空のときは null
// （ログインの組の行の account_label。メールアドレスを返さない IdP では行に列を持たない）。emailVerified は属性 email_verified（招待の照合が読む）。
// hostedDomain は Google の hd（ログインの組の行の hosted_domain）で、無ければ持たない
export type CognitoLogin = {
  readonly cognitoSub: string;
  readonly username: string;
  readonly sessionId: string;
  readonly idp: "google" | "github";
  readonly subject: string;
  readonly authTime: number;
  readonly accountLabel: string | null;
  readonly emailVerified: boolean;
  readonly hostedDomain?: string;
};

// Cognito の利用者プールの管理の呼び出し（AdminGetUser・AdminUserGlobalSignOut・AdminDeleteUser）を 1 つにまとめたポート。
// core は型だけを持ち、中身は apps/api の modules/users/cognito-admin.ts が SDK で作る（単体テストは差し替えた偽物で動かす）。
// どの呼び出しも username（検証した token の値。Cognito の利用者の名前）で対象を決める
export type CognitoAdminUser = {
  readonly sub: string;
  // 属性 identities（IdP の名前と IdP の利用者の ID の組）。IdP の名前は Cognito での名前のまま（google・github への当ては読み手が設定でする）
  readonly identities: readonly { readonly providerName: string; readonly userId: string }[];
  // 属性 email。無ければ null
  readonly email: string | null;
  // 属性 email_verified。無ければ false
  readonly emailVerified: boolean;
  // 属性 custom:hd（Google の hd）を小文字へそろえた値。無いか、ドメインの長さに合わなければ持たない
  readonly hostedDomain?: string;
};

export type CognitoAdmin = {
  // 利用者が無ければ null（UserNotFoundException は投げずに null にする）。ほかの失敗は投げる
  getUser(username: string): Promise<CognitoAdminUser | null>;
  globalSignOut(username: string): Promise<void>;
  deleteUser(username: string): Promise<void>;
};

// 委任の範囲。localMachines は範囲に「自分の手元のマシン」を選んだ印（委任の行の列 scope_local_machines を写した値）。
// 印のある委任はプロジェクトの並びが空でよく、空の委任は手元の会話を読む操作（LOCAL_READ_OPERATIONS）だけを呼べる（requestReject）
export type DelegationScope = { readonly projectIds: readonly Id<"prj">[]; readonly operations: DelegationKind; readonly localMachines?: boolean };

// 開発者モードの接続（docs/nd-factory/local-browser.md の「開発者モード」）の印。agent は、つないだタブからの AI の操作で、つないだセッションを持つ。
// 人に限る操作も本人と同じに通すが、操作の記録と冪等の鍵はそのセッションの AI として分ける。
// connected は、その接続が開いている間に、同じサインインから来た印の無い要求で、記録に残すだけで扱いは変えない
export type DeveloperConnection = { readonly connectionId: Id<"bcn">; readonly sessionId: Id<"ses"> };
export type DeveloperUse = ({ readonly kind: "agent" } & DeveloperConnection) | { readonly kind: "connected" };

export type Principal =
  // sessionId は検証した token の origin_jti（そのサインインのセッションの識別子）、boundAuthTime は対応の行の bound_auth_time
  // （結んだ時のサインインの時刻。UTC の ISO 8601）、authTime は要求の token の auth_time（エポックの秒。既にある利用者がサインインし直した
  // token では boundAuthTime より後）。dispatch は人の書き込みの要求元の照らしに cognitoSub・sessionId・boundAuthTime を使い、
  // 冪等の鍵の主体の部分（idempotencyPrincipalKey）は sessions.create で authTime、logins.create で sessionId と boundAuthTime を使う
  | {
      readonly kind: "human";
      readonly userId: Id<"usr">;
      readonly cognitoSub: string;
      readonly sessionId: string;
      readonly boundAuthTime: string;
      readonly authTime: number;
      readonly developer?: DeveloperUse;
    }
  // Cognito の token は正しいが、まだ利用者へ結んでいない主体（初めてのサインインとログインの付け替え）。sessions.create だけに渡し、そのハンドラーが
  // login の値（検証した主体とサーバーの側で得た IdP の主体）で利用者・ログインの組・IdP の主体の一意の行・Cognito の主体の対応の行を作る
  // isAgent は、手元の Chrome のつないだタブから来た印。AI の持つログインを本人に結ばせないよう、認可が断る
  | { readonly kind: "newcomer"; readonly login: CognitoLogin; readonly isAgent?: true }
  | {
      readonly kind: "delegation";
      readonly userId: Id<"usr">;
      readonly delegationId: Id<"dlg">;
      readonly scope: DelegationScope;
      readonly clientName: string;
    }
  // ミッションのセッションの AI と、手元の Chrome のつないだタブを操作する AI。sessionId はそのセッション（ses_…）で、人の sessionId（サインインのセッション）とは別のもの。
  // つないだタブの印から接続を引けなければ null。isTab は、つないだタブから来た印
  | { readonly kind: "mission"; readonly userId: Id<"usr">; readonly sessionId: Id<"ses"> | null; readonly isTab?: true }
  | { readonly kind: "machine"; readonly userId: Id<"usr">; readonly machineId: Id<"mch"> }
  | { readonly kind: "github" }
  // DB セットアップ関数（HTTP のルートも token も持たず、API と定期ジョブが非同期で呼ぶ。#13）。authenticate は作らず、
  // 関数が呼び出しで渡されたプロジェクトと用意の ID で作り、関数の中の処理の認可の判定と操作の記録の主体にする（docs/nd-factory/detail/api.md の「認証と主体」）
  | { readonly kind: "db_prep"; readonly projectId: Id<"prj">; readonly prepId: string }
  | { readonly kind: "patrol" };

export type HumanPrincipal = Extract<Principal, { kind: "human" }>;
export type SelfPrincipal = Extract<Principal, { kind: "human" } | { kind: "mission" }>;

// 本人として扱う主体（本人のログインと、本人のミッションのセッションの AI）か。ミッションの証明に閉じる操作は、認可（authorize）が先に断る
export function isSelf(principal: Principal): principal is SelfPrincipal {
  return principal.kind === "human" || principal.kind === "mission";
}

// 開発者モードの接続の AI が操作しているなら、その接続とセッション。ほかは null
export const developerAgentOf = (principal: Principal): DeveloperConnection | null => (principal.kind === "human" && principal.developer?.kind === "agent" ? principal.developer : null);

// 手元の Chrome のつないだタブから来た要求か
export const isFromTab = (principal: Principal): boolean => (principal.kind === "mission" && principal.isTab === true) || developerAgentOf(principal) !== null;

// 操作の記録と承認の答えに残す、開発者モードの接続の印。無ければ undefined
export function developerMarkOf(principal: Principal): DeveloperMark | undefined {
  const agent = developerAgentOf(principal);
  if (agent !== null) return { kind: "agent", connection_id: agent.connectionId };
  return principal.kind === "human" && principal.developer !== undefined ? { kind: "connected" } : undefined;
}

// 本人だけが呼べる操作の主体と、その利用者。認可がほかの主体を断つので、投げるのは実装の誤りのとき
export function selfOf(principal: Principal): SelfPrincipal {
  if (!isSelf(principal)) throw new Error("本人の主体だけが呼べる操作");
  return principal;
}
export const selfIdOf = (principal: Principal): Id<"usr"> => selfOf(principal).userId;

// 操作した人。委任なら委任した人、ミッションの証明ならその本人
export function personIdOf(principal: Principal): Id<"usr"> {
  if (!isSelf(principal) && principal.kind !== "delegation") throw new Error("本人か委任の主体だけが呼べる操作");
  return principal.userId;
}

// sessionRevokedAt は、operation が sessions.delete で要求のセッションの取り消しの行があったときだけその revoked_at、ほかは null。
// session_ended は、署名・claim・期限を通した人の token のセッションが既に断たれているときだけ（取り消しの行がある（sessions.delete を除く）・
// 対応の行が無い（sessions.create を除く）・auth_time が対応の行の bound_auth_time より前。docs/nd-factory/detail/contracts.md の「エラーの形」の 401 の本文）
export type AuthResult =
  | { readonly ok: true; readonly principal: Principal; readonly sessionRevokedAt: string | null }
  | { readonly ok: false; readonly reason: "unauthorized" | "session_ended" | "unavailable" };

// 受け口（受けた HTTP の経路の頭で決まる）。見回りは HTTP の経路を持たず、認証を通らない
export type AuthEndpoint = "user" | "mcp" | "machine" | "github";

export type InboundRequest = {
  readonly endpoint: AuthEndpoint;
  // 操作の名前（経路ごとの token の用途を照らす。GitHub の Webhook は空）
  readonly operation: string;
  // Authorization の Bearer の値。無ければ null
  readonly token: string | null;
  // 手元の Chrome のつないだタブの印の値（接続の ID）。無ければ null
  readonly agentConnection?: string | null;
  // GitHub の Webhook だけ: 受けたままの本文のバイト列と X-Hub-Signature-256 の値。
  // 受け口は本文を文字列に直さずに渡す（API Gateway の isBase64Encoded なら base64 から、そうでなければ UTF-8 でバイト列に戻す）
  readonly rawBody?: Uint8Array;
  readonly signature?: string | null;
};

// 最後に使った時刻を、前の値からこの時間がたったときだけ書く
export const DELEGATION_TOUCH_MS = 3_600_000;

// 委任の行の読んだ値（中身は委任の持ち主の子 #11 が apps/api/src/modules/ で読む）。
// stored は読んだ委任の行に保存してあった version と incarnation（readRow の stored）。委任の使った時刻の行を書くトランザクションが、
// 認証の読みの後に委任の行が変わっていない（delegations.revoke が確定していない）ことをこの値で照らす。
// 最後に使った時刻は委任の行に無く、authenticate が委任の使った時刻の行（DELEGATION_USED#<委任>）を読む（docs/nd-factory/detail/core.md の行の書き手の決定 10）
export type DelegationRecord = {
  readonly secretSha256: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly scope: DelegationScope;
  readonly clientName: string;
  // 委任の行の expire_at。使った時刻の行に写し、2 つの行を一緒に消す。期限を付ける前の版が書いた行では null
  readonly expireAt: number | null;
  readonly stored: StoredVersion;
};

// 秘密の部分の要約・期限・取り消しを持つ資格の行（委任・マシン・ミッションの証明）
type CredentialRecord = { readonly secretSha256: string; readonly expiresAt: string; readonly revokedAt: string | null };

// 手元のマシンの行の読んだ値（#7）
export type MachineRecord = CredentialRecord;

// ミッションの証明の行の読んだ値の 1 つ。差し替えの間は、今の証明と 1 つ前の証明の 2 つがある
export type MissionRecord = CredentialRecord;

// 行の読み手（ポート）。どれも表の本体を強い整合で読む。中身は行の持ち主の子が書く（core から apps へ依存しない）
// Cognito の主体の対応の行の読んだ値（docs/nd-factory/detail/signin.md の「ログインの行」）。行は状態を持たず、行があることが結んでいることである。
// boundAuthTime は結んだときに使った token の auth_time（UTC の ISO 8601）で、これより前にサインインした token を断つ
export type CognitoBinding = { readonly userId: Id<"usr">; readonly boundAuthTime: string };

// セッションの取り消しの行の読んだ値（docs/nd-factory/detail/signin.md の「サインアウトとセッションの取り消し」）。revokedAt は UTC の ISO 8601
export type SessionRevocation = { readonly revokedAt: string };

// 人の token の認証が、要求のたびに照らす 2 つ。どちらも無ければ null
export type LoginState = { readonly binding: CognitoBinding | null; readonly revocation: SessionRevocation | null };

export type CognitoIdentity = {
  readonly cognitoSub: string;
  readonly idp: "google" | "github";
  readonly subject: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly hostedDomain?: string;
};

export type AuthReaders = {
  // Cognito の access token の sub から利用者を引く。読むのは db-users の Cognito の主体の対応の行
  // （COGNITO#<sub> / COGNITO。docs/nd-factory/detail/signin.md の「ログインの行」）で、LOGIN#<IdP>#<主体> の行は読まない
  // （sub は Cognito の利用者の ID で、IdP の主体ではない）。行が無ければ null（一度も結んでいない）
  userOfSubject(cognitoSub: string): Promise<CognitoBinding | null>;
  // 対応の行と、そのセッションの取り消しの行（COGNITO#<sub> / REVOKED#<origin_jti>）を、同じ区切りの 1 回の読みで引く（別々に読むと 2 単位かかる）。
  // サインアウトが次の要求から効くよう、読んだ結果を要求をまたいで使い回さない。TTL の削除は遅れるため、取り消しの行があれば expire_at によらず返す
  loginState(cognitoSub: string, sessionId: string): Promise<LoginState>;
  // 検証した token の username で利用者プールの利用者を読み（AdminGetUser）、属性 sub と identities（IdP の名前と IdP の利用者の ID）を返す。
  // IdP の名前は設定で google か github に当てる。利用者が無い・identities が 1 件でない・当たる IdP が無ければ null。
  // email は属性 email（無ければ null）、emailVerified は属性 email_verified（無ければ false）。小文字へそろえるのは呼び手（loginOf）
  cognitoIdentity(username: string): Promise<CognitoIdentity | null>;
  delegation(userId: Id<"usr">, delegationId: Id<"dlg">): Promise<DelegationRecord | null>;
  // 使わない（U3b で、委任の使った時刻の行は authenticate が Db で読み書きするようにした）。
  // apps/api の閉じた読み手（entries/api-fn.ts）がまだ持つため、型に任意で残す。読み手の中身を書く #11 がその読み手と一緒に外す
  touchDelegation?(userId: Id<"usr">, delegationId: Id<"dlg">, at: string, ifBefore: string): Promise<void>;
  machine(userId: Id<"usr">, machineId: Id<"mch">): Promise<MachineRecord | null>;
  mission(userId: Id<"usr">, sessionId: Id<"ses">): Promise<readonly MissionRecord[] | null>;
  // 手元の Chrome のつないだタブの印の値（接続の ID のはずの、要求から届いた文字列）から、つないだ本人のセッションを引く。引けなければ null
  connectedSession(userId: Id<"usr">, connectionId: string): Promise<Id<"ses"> | null>;
  // 本人の、開いていて開発者モードが今も効く接続。connectionId はつないだタブの印の値で、null なら同じサインインから開いた接続を探す。
  // 無いか、確かめられなければ null。読み手が無い環境では、開発者モードを効かせない
  developerConnection?(principal: HumanPrincipal, connectionId: string | null): Promise<DeveloperConnection | null>;
};

export type AuthDeps = {
  // Cognito の照らし（起点が実行環境ごとに 1 回 createCognitoCheck で作る）。設定が無い環境は null で、人の token を断つ
  readonly cognito: CognitoCheck | null;
  // GitHub の Webhook の署名の秘密
  readonly webhookSecret: string | null;
  readonly readers: AuthReaders;
  // 委任の使った時刻の行の読み書き（強い整合の読みと writeAtomically）。dispatch が自分の Db を渡す
  readonly db: Db;
  // 委任した人が今持つ席（認可と同じ読み手。dispatch が ScopeReader.seatsOf を渡す）。委任の認証のうち今の席の照らしに使い、
  // 席が 1 つも無ければ使った時刻の行を書かない（主体は決めたまま。範囲は認可が狭める）
  readonly seatsOf: (userId: Id<"usr">) => Promise<readonly unknown[]>;
  readonly clock: Clock;
  readonly log?: Logger;
};

// 起点が dispatch へ渡す認証の依存（Db と席の読み手は dispatch が自分のものを渡す）
export type AuthSetup = Omit<AuthDeps, "db" | "seatsOf">;

// 利用者へ結んでいない人の主体を受ける唯一の経路（初めてのサインインで利用者を作る）
export const SESSIONS_CREATE = "sessions.create";

// 取り消しの行があっても断たず、期限を過ぎた access token も猶予の内なら受ける唯一の経路（サインアウト）
export const SESSIONS_DELETE = "sessions.delete";

// 冪等の鍵の主体の部分を要求のセッションで区切る経路（ログインをつなぐ）
const LOGINS_CREATE = "logins.create";

// sessions.delete だけが、exp を過ぎた Cognito の access token を受ける長さ（exp から数える）。refresh token の寿命（30 日）と同じ
export const SESSION_DELETE_EXPIRED_GRACE_MS = 2_592_000_000;

// 取り消しの行を残す長さに足す余裕。token の期限を数える Cognito の時計と取り消しの時刻を決める API の時計のずれと、exp の秒への丸めを吸収する
export const SESSION_REVOKED_KEEP_MARGIN_MS = 86_400_000;

// セッションの取り消しの行を残す長さ（取り消しの時刻から数える。61 日 15 分）。上の猶予を含む。
// そのセッションから出た最後の access token の期限に猶予を足した時刻より前に行が消えず、sessions.delete の送り直しが 1 回目の revoked_at を返せる
export const SESSION_REVOKED_KEEP_MS = REFRESH_TOKEN_LIFETIME_MS + ACCESS_TOKEN_LIFETIME_MS + SESSION_DELETE_EXPIRED_GRACE_MS + SESSION_REVOKED_KEEP_MARGIN_MS;

// ログインを結ぶ（sessions.create の初回と logins.create）token は、この時間の内に IdP でサインインしたものだけを受ける。
// 結ぶ要求をその場のサインインの流れに限り、前に漏れた token や外す前のセッションの token で結べないようにする
export const LOGIN_BIND_FRESH_MS = 300_000;

// session_ended の内訳（ログにだけ出す）: 取り消しの行がある・結んだ時より前のサインイン・対応の行が無い
type SessionEndedFault = "revoked" | "before_bound" | "unbound";

type Decided = { readonly principal: Principal; readonly sessionRevokedAt: string | null };

type Outcome = CheckResult<Decided> | { readonly ok: false; readonly reason: "session_ended"; readonly fault: SessionEndedFault };

const ok = (principal: Principal, sessionRevokedAt: string | null = null): Outcome => ({ ok: true, value: { principal, sessionRevokedAt } });

const sessionEnded = (fault: SessionEndedFault): Outcome => ({ ok: false, reason: "session_ended", fault });

function isExpired(iso: string, nowMs: number): boolean {
  const at = Date.parse(iso);
  return !Number.isFinite(at) || at <= nowMs;
}

// 読んだ資格の行の照らし。署名 → 取り消し → 期限の順に見て、外れればその内訳、通れば null（行が無いのは呼び手が signature にする）
function credentialFault(secret: string, row: CredentialRecord, clock: Clock): Outcome | null {
  if (!secretMatches(secret, row.secretSha256)) return unauthorized("signature");
  if (row.revokedAt !== null) return unauthorized("revoked");
  if (isExpired(row.expiresAt, clock.epochMs())) return unauthorized("expired");
  return null;
}

// 結ぶための照らし: 新しいサインインであることと、IdP の主体のサーバーの側での取得（検証した username で利用者プールを引き、
// 利用者があり sub が token と同じこと）。外れは unauthorized（利用者が無いか別の sub が返るのは、外したログインの古い token に当たる）。
// 表示の名前（accountLabel）は属性 email を前後の空白を除いて小文字へそろえた値で、無いか空なら null（ここでは断らない。sessions.create は結べる）。
// verify-login-link.ts（つなぐログインの照合）も同じ部品を使う
export async function loginOf(claims: CognitoClaims, deps: AuthDeps): Promise<CheckResult<CognitoLogin>> {
  if (claims.authTime * 1000 < deps.clock.epochMs() - LOGIN_BIND_FRESH_MS) return unauthorized("expired");
  const identity = await deps.readers.cognitoIdentity(claims.username);
  if (identity === null || identity.cognitoSub !== claims.sub) return unauthorized("unknown_principal");
  const accountLabel = identity.email?.trim().toLowerCase() ?? "";
  return {
    ok: true,
    value: {
      cognitoSub: claims.sub,
      username: claims.username,
      sessionId: claims.originJti,
      idp: identity.idp,
      subject: identity.subject,
      authTime: claims.authTime,
      accountLabel: accountLabel.length > 0 ? accountLabel : null,
      emailVerified: identity.emailVerified,
      ...(identity.hostedDomain === undefined ? {} : { hostedDomain: identity.hostedDomain }),
    },
  };
}

async function human(token: string, operation: string, deps: AuthDeps): Promise<Outcome> {
  if (deps.cognito === null) return unauthorized("endpoint");
  // sessions.delete だけは exp から猶予の内の期限切れも通す（期限切れの token しか持たない端末が取り消しの行を確定できるように）
  const graceMs = operation === SESSIONS_DELETE ? SESSION_DELETE_EXPIRED_GRACE_MS : 0;
  const checked = await deps.cognito(token, deps.clock.epochMs(), graceMs);
  if (!checked.ok) return checked;
  const claims = checked.value;
  const { binding, revocation } = await deps.readers.loginState(claims.sub, claims.originJti);
  // サインアウトしたセッションは断つ。sessions.delete だけは断たず、取り消し済みとその revoked_at を返す（ハンドラーが行を書かずに成功で返す）
  if (revocation !== null && operation !== SESSIONS_DELETE) return sessionEnded("revoked");
  const sessionRevokedAt = operation === SESSIONS_DELETE ? (revocation?.revokedAt ?? null) : null;
  if (binding !== null) {
    // 結んだときの token より前にサインインした token は、結ぶ前のサインインのセッションのものとして断つ（refresh token で取り直しても auth_time は変わらない）
    const bound = Date.parse(binding.boundAuthTime);
    if (!Number.isFinite(bound) || claims.authTime * 1000 < bound) return sessionEnded("before_bound");
    return ok({ kind: "human", userId: binding.userId, cognitoSub: claims.sub, sessionId: claims.originJti, boundAuthTime: binding.boundAuthTime, authTime: claims.authTime }, sessionRevokedAt);
  }
  // 結んでいない主体は sessions.create へだけ渡す。ほかの操作は、外したログインのセッションの token として断つ（取り直しても通らない）
  if (operation !== SESSIONS_CREATE) return sessionEnded("unbound");
  const login = await loginOf(claims, deps);
  return login.ok ? ok({ kind: "newcomer", login: login.value }) : login;
}

// 開発者モードの接続の AI の鍵を、本人の鍵と分ける。本人の要求の保存した結果を、同じ鍵を送った AI へ返さない
function agentKey(principal: HumanPrincipal, key: string): string {
  const agent = developerAgentOf(principal);
  return agent === null ? key : `MISSION#${key}#${agent.sessionId}`;
}

// 冪等の鍵の主体の部分（docs/nd-factory/detail/core.md の「冪等キー」）。
// 主体の種類ごとに頭を変え、種類の違う主体の鍵が重ならないようにする（利用者の ID は usr_ の頭を持つ）
export function idempotencyPrincipalKey(principal: Principal, operation: string): string {
  // sessions.create だけは、対応の行を作る前（newcomer）と後（human）で同じ鍵になるよう、検証した Cognito の sub と要求の token の auth_time の組で区切る。
  // human の boundAuthTime はサインインし直した要求では token の auth_time と違うため使わない。外した後にサインインし直すと auth_time が変わるため、
  // 外す前の結果を外した後の要求へ返さない
  if (operation === SESSIONS_CREATE) {
    if (principal.kind === "newcomer") return `COGNITO#${principal.login.cognitoSub}#${principal.login.authTime}`;
    if (principal.kind === "human") return `COGNITO#${principal.cognitoSub}#${principal.authTime}`;
  }
  switch (principal.kind) {
    case "human":
      // logins.create だけは要求のセッションと結んだ時のサインインの時刻で区切り、同じ利用者の別のセッションの再送へ保存した結果を返さない
      return agentKey(principal, operation === LOGINS_CREATE ? `${principal.userId}#LINK#${principal.cognitoSub}#${principal.sessionId}#${principal.boundAuthTime}` : principal.userId);
    case "newcomer":
      // 認可が sessions.create の外を先に拒むため、ここへ届くのは実装の誤り
      throw new Error(`まだ結んでいない人の冪等の鍵は sessions.create だけ: ${operation}`);
    case "delegation":
      return principal.userId;
    case "mission":
      // 本人の要求の保存した結果を、同じ鍵を送った AI へ返さない
      return `MISSION#${principal.userId}#${principal.sessionId ?? ""}`;
    case "machine":
      return `MACHINE#${principal.userId}#${principal.machineId}`;
    case "db_prep":
      return `DBPREP#${principal.projectId}#${principal.prepId}`;
    case "github":
      return "GITHUB";
    case "patrol":
      return "PATROL";
  }
}

async function delegation(token: string, deps: AuthDeps): Promise<Outcome> {
  const parsed = parseDelegationToken(token);
  const userId = parsed === null ? null : parseId("usr", parsed.first);
  const delegationId = parsed === null ? null : parseId("dlg", parsed.second);
  if (parsed === null || userId === null || delegationId === null) return unauthorized("shape");
  // 委任の行と委任の使った時刻の行を強い整合で並べて読む
  const [row, used] = await Promise.all([deps.readers.delegation(userId, delegationId), deps.db.get("users", usedKeyOf(userId, delegationId), true)]);
  if (row === null) return unauthorized("signature");
  const fault = credentialFault(parsed.secret, row, deps.clock);
  if (fault !== null) return fault;
  // 秘密・取り消し・期限を通した後、委任した人の今の席の照らしを通したときだけ使った時刻の行を書く（外れた要求では作らず書き換えない）
  await touch(userId, delegationId, row, used, deps);
  return ok({ kind: "delegation", userId, delegationId, scope: row.scope, clientName: row.clientName });
}

function usedKeyOf(userId: Id<"usr">, delegationId: Id<"dlg">) {
  return delegationUsedKey({ user_id: userId, delegation_id: delegationId } as DelegationUsedRow);
}

// 読んだ委任の行が今もある・保存してあった version と incarnation のままであることの照らし（書かない）。
// 認証の読みの後に delegations.revoke が確定すると version が上がって外れ、取り消しの後に使った時刻の行を作り直さず書き換えない
function delegationUnchanged(userId: Id<"usr">, delegationId: Id<"dlg">, stored: StoredVersion): TransactItem {
  return checkIfVersion({
    table: "users",
    key: delegationKey({ user_id: userId, delegation_id: delegationId } as DelegationRow),
    expect: { version: stored.version, incarnation: stored.incarnation },
    onConflict: "fail",
  });
}

// 使った時刻の行の書き込み。行が無ければ作り、last_used_at が DELEGATION_TOUCH_MS より前なら読んだ行の version と incarnation を条件に置き換える。
// 書かなくてよいときは null。行を読めなければ（行の版の読み手が拒んだ）書かずに unreadable を返し、呼び手が warn を出す
function usedWrite(userId: Id<"usr">, delegationId: Id<"dlg">, row: DelegationRecord, used: StoredRow | null, deps: AuthDeps): TransactItem | "unreadable" | null {
  const at = deps.clock.iso();
  const expiry = row.expireAt === null ? {} : { expire_at: row.expireAt };
  if (used === null) {
    return putIfAbsent({ table: "users", item: rowToCreate(delegationUsedCodec, { delegation_id: delegationId, user_id: userId, last_used_at: at, ...expiry, version: 1 }), onConflict: "fail" });
  }
  const read = readRow(delegationUsedCodec, used);
  if (!read.ok) return "unreadable";
  const last = Date.parse(read.row.last_used_at);
  if (Number.isFinite(last) && deps.clock.epochMs() - last < DELEGATION_TOUCH_MS) return null;
  return replaceIfVersion({
    table: "users",
    item: rowReplaceOf(delegationUsedCodec, used, { ...read.row, last_used_at: at, ...expiry }) as Row,
    version: read.row.version,
    incarnation: read.row.incarnation,
    expect: { version: read.stored.version, incarnation: read.stored.incarnation },
    onConflict: "fail",
  });
}

// 委任した人が今の席を 1 つも持たなければ書かない（席を失った人の委任の要求で、取り消しの判断に使う時刻を進めない）。
// 書けなくても主体は決めたまま続ける（次の要求で書き直す）。ログに行の値と委任の ID を出さない
async function touch(userId: Id<"usr">, delegationId: Id<"dlg">, row: DelegationRecord, used: StoredRow | null, deps: AuthDeps): Promise<void> {
  const warn = (fields: Record<string, unknown>): void => deps.log?.warn("委任の最後に使った時刻を書けない", { principal: "delegation", ...fields });
  const write = usedWrite(userId, delegationId, row, used, deps);
  if (write === null) return;
  if (write === "unreadable") {
    warn({ result: "unreadable" });
    return;
  }
  try {
    // 書くときだけ席を読む（認可が後で同じ席を読み直す。要求をまたいで控えない）
    if ((await deps.seatsOf(userId)).length === 0) return;
    const outcome = await writeAtomically(deps.db, [delegationUnchanged(userId, delegationId, row.stored), write], deps.log);
    if (!outcome.ok) warn({ result: "conflict" });
  } catch (error) {
    warn({ error: errorNameOf(error) });
  }
}

async function machine(token: string, deps: AuthDeps): Promise<Outcome> {
  const parsed = parseMachineToken(token);
  // マシンは持ち主の利用者に登録する。token の頭の ID は持ち主の利用者の ID
  const userId = parsed === null ? null : parseId("usr", parsed.first);
  const machineId = parsed === null ? null : parseId("mch", parsed.second);
  if (parsed === null || userId === null || machineId === null) return unauthorized("shape");
  const row = await deps.readers.machine(userId, machineId);
  if (row === null) return unauthorized("signature");
  return credentialFault(parsed.secret, row, deps.clock) ?? ok({ kind: "machine", userId, machineId });
}

async function mission(token: string, deps: AuthDeps): Promise<Outcome> {
  const parsed = parseMissionToken(token);
  const userId = parsed === null ? null : parseId("usr", parsed.first);
  const sessionId = parsed === null ? null : parseId("ses", parsed.second);
  if (parsed === null || userId === null || sessionId === null) return unauthorized("shape");
  const rows = await deps.readers.mission(userId, sessionId);
  const row = rows?.find(({ secretSha256 }) => secretMatches(parsed.secret, secretSha256));
  if (row === undefined) return unauthorized("signature");
  return credentialFault(parsed.secret, row, deps.clock) ?? ok({ kind: "mission", userId, sessionId });
}

function github(req: InboundRequest, deps: AuthDeps): Outcome {
  if (deps.webhookSecret === null || req.rawBody === undefined) return unauthorized("endpoint");
  return webhookSignatureMatches(req.rawBody, deps.webhookSecret, req.signature ?? null) ? ok({ kind: "github" }) : unauthorized("signature");
}

// つないだタブから来た本人の要求を、ミッションの証明と同じ主体にする。印があれば、値から接続を引けなくても本人として通さない。
// 開発者モードが今も効く接続だけは、本人の主体のまま AI の操作の印を付け、人に限る操作を止めない
async function throughTab(principal: Principal, { agentConnection = null }: InboundRequest, { readers }: AuthDeps): Promise<Principal> {
  if (principal.kind === "newcomer") return agentConnection === null ? principal : { ...principal, isAgent: true };
  if (principal.kind !== "human") return principal;
  const developer = (await readers.developerConnection?.(principal, agentConnection)) ?? null;
  if (agentConnection === null) return developer === null ? principal : { ...principal, developer: { kind: "connected" } };
  if (developer !== null) return { ...principal, developer: { kind: "agent", ...developer } };
  return { kind: "mission", userId: principal.userId, sessionId: await readers.connectedSession(principal.userId, agentConnection), isTab: true };
}

async function decide(req: InboundRequest, deps: AuthDeps): Promise<Outcome> {
  // GitHub は Authorization を読まない
  if (req.endpoint === "github") return github(req, deps);
  const token = req.token;
  if (token === null || token.length === 0) return unauthorized("shape");
  switch (req.endpoint) {
    case "user":
      if (token.startsWith(DELEGATION_TOKEN_PREFIX)) return delegation(token, deps);
      if (token.startsWith(MISSION_TOKEN_PREFIX)) return mission(token, deps);
      return isJwtShape(token) ? human(token, req.operation, deps) : unauthorized("shape");
    case "mcp":
      // MCP は委任の token とミッションの証明だけ。人の JWT は断る
      if (token.startsWith(MISSION_TOKEN_PREFIX)) return mission(token, deps);
      return token.startsWith(DELEGATION_TOKEN_PREFIX) ? delegation(token, deps) : unauthorized("endpoint");
    case "machine":
      return token.startsWith(MACHINE_TOKEN_PREFIX) ? machine(token, deps) : unauthorized("endpoint");
  }
}

export async function authenticate(req: InboundRequest, deps: AuthDeps): Promise<AuthResult> {
  let outcome: Outcome;
  try {
    outcome = await decide(req, deps);
    if (outcome.ok) outcome = ok(await throughTab(outcome.value.principal, req, deps), outcome.value.sessionRevokedAt);
  } catch (error) {
    // 読み手が表に届かない
    outcome = { ok: false, reason: "unavailable", cause: errorNameOf(error) };
  }
  // token・要約値・秘密の部分・JWT の項目は出さない。unauthorized の内訳はログにだけ出す
  // 受け口はログの文脈の必須の endpoint が持つ（項目に重ねて書くと field.endpoint に避けられる）
  // 決められたときは出さない。主体の種類は、要求の終わりの行が持つ（docs/nd-factory/detail/cost.md の「ログの量」）
  if (outcome.ok) return { ok: true, principal: outcome.value.principal, sessionRevokedAt: outcome.value.sessionRevokedAt };
  if (outcome.reason === "unavailable") {
    deps.log?.warn("認証の依存先に届かない", { result: "unavailable", error: outcome.cause });
    return { ok: false, reason: "unavailable" };
  }
  if (outcome.reason === "session_ended") {
    deps.log?.info("セッションが断たれている", { principal: "human", result: "session_ended", fault: outcome.fault });
    return { ok: false, reason: "session_ended" };
  }
  const fault: TokenFault = outcome.fault;
  deps.log?.info("主体を決められない", { result: "unauthorized", fault });
  return { ok: false, reason: "unauthorized" };
}
