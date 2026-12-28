import type { CognitoAdmin } from "@nd-factory/core/auth";
import type { LinkExpectation, LinkVerdict } from "@nd-factory/core/auth/verify-login-link";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import type { AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import type { EnvironmentKind } from "@nd-factory/contracts/values";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { type ReleaseSeats, usersDeleteHandler } from "./delete.ts";
import { loginLinksCreateHandler, loginsCreateHandler } from "./link.ts";
import { usersGetHandler, usersUpdateHandler } from "./profile.ts";
import type { IdpNames } from "./readers.ts";
import { sessionsCreateHandler, sessionsDeleteHandler } from "./sessions.ts";
import { loginsDeleteHandler } from "./unlink.ts";

// 利用者のモジュール。ハンドラーが共有する依存と設定の型と、8 操作のハンドラーを組む createUserHandlers を置く

// api-fn.ts が環境変数から 1 回組む設定（環境変数の名前と値の形は詳細設計「内部のデータと定数」）
export type UserModuleConfig = {
  readonly appClientId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly webOrigin: string;
  // Cognito での IdP の名前（IDP_NAMES）
  readonly idpNames: IdpNames;
  // 連携を有効にする IdP（ENABLED_IDPS）。1 つ以上
  readonly enabledIdps: readonly ("google" | "github")[];
  // 認可の URL の prompt の値を IdP ごとに持つ（詳細設計の verifyLoginToLink (1)。Google は select_account、GitHub は login）。付けないときは null
  readonly loginPrompts: Readonly<Record<"google" | "github", string | null>>;
};

// ログインをつなぐ流れが外へ働きかける 2 つの口（api-fn.ts の配線が本物を渡し、単体テストは差し替える）。
// exchange: Cognito のトークンの端点で認可コードを access token に交換する。端点が拒んだときは ok: false、届かなければ投げる（要求全体の 503）。
// verify: 交換で得た access token を、つなぐログインとして照合する（core の verifyLoginToLink に AuthDeps を結んだもの）
type LinkPorts = {
  readonly exchange: (input: { readonly code: string; readonly codeVerifier: string; readonly redirectUri: string }) => Promise<{ readonly ok: true; readonly accessToken: string } | { readonly ok: false }>;
  readonly verify: (accessToken: string, expected: LinkExpectation) => Promise<LinkVerdict>;
};

// log は結果の種類だけを info で出す（token・sub・メールアドレス・IdP の主体は出さない）。api-fn.ts の配線が渡す
// releaseSeats は退会（users.delete）が席を外す件を組む、チームのモジュールの関数。modules/users は modules/teams を読まないので、api-fn の配線が渡す
// closeEditors は、そのサインインで開いたセッションのエディターと手元の Chrome への接続を切る、手元の会話のモジュールの関数（closeLoginLinks）。
// サインアウトと連携の解除が確定の後に呼ぶ。sessionId を省くと、その Cognito の主体のすべてのセッション。投げない。api-fn の配線が渡す
type EditorCloser = (db: Db, userId: Id<"usr">, opener: { readonly cognitoSub: string; readonly sessionId?: string }) => Promise<unknown>;
// SaaS オーナーの件を組む、SaaS 管理のモジュールの関数（modules/users は modules/saas を読まないので、api-fn の配線が渡す）。
// first は初回のサインインで利用者を作るトランザクションに入れる、最初の SaaS オーナーを付ける件（導入の時の移行が利用者の居ない環境で開けた印の行があり、まだ誰にも付いていないときだけ付ける）。release は退会で SaaS オーナーを外す件で、
// 最後の SaaS オーナーなら "last_saas_owner"。admin は users.get に載せる、SaaS オーナーだけに見せる値で、SaaS オーナーでなければ null
type SaasOwnerWrites = { readonly writes: readonly TransactItem[]; readonly changes: readonly AuditSaasChange[] };
export type SaasOwnerHooks = {
  readonly first: (db: Db, userId: Id<"usr">, nowIso: string) => Promise<SaasOwnerWrites>;
  readonly release: (db: Db, userId: Id<"usr">) => Promise<SaasOwnerWrites | "last_saas_owner">;
  readonly admin: (db: Db, userId: Id<"usr">) => Promise<{ readonly environment_kind: EnvironmentKind | null } | null>;
};
// beginnerModeOn は、その利用者にトグル guide.beginner_mode が効くか（SaaS 管理のモジュールの評価）。modules/users は modules/saas を読まないので、api-fn の配線が渡す。
// 無ければ Off として扱う（docs/nd-factory/beginner-mode.md の「フィーチャートグル」）
export type UserModuleDeps = {
  readonly cognito: CognitoAdmin;
  readonly beginnerModeOn?: (userId: Id<"usr">) => Promise<boolean>;
  /** 持ち主のマシンの接続へ、すぐハートビートを送るよう知らせる。無ければ、次のハートビートで伝わる */
  readonly wakeOwner?: (db: Db, userId: Id<"usr">) => Promise<void>;
  readonly clock: Clock;
  readonly config: UserModuleConfig;
  readonly link: LinkPorts;
  readonly log?: Logger;
  readonly releaseSeats?: ReleaseSeats;
  readonly closeEditors?: EditorCloser;
  readonly saasOwners?: SaasOwnerHooks;
};

type UserOperationName = "sessions.create" | "sessions.delete" | "users.get" | "users.update" | "users.delete" | "login_links.create" | "logins.create" | "logins.delete";

// 利用者の 8 操作のハンドラー。操作名とハンドラーの対応表（api-fn.ts）へ渡す
export function createUserHandlers(deps: UserModuleDeps): Readonly<Record<UserOperationName, Handler>> {
  return {
    "sessions.create": sessionsCreateHandler(deps),
    "sessions.delete": sessionsDeleteHandler(deps),
    "users.get": usersGetHandler(deps),
    "users.update": usersUpdateHandler(deps),
    "users.delete": usersDeleteHandler(deps),
    "login_links.create": loginLinksCreateHandler(deps),
    "logins.create": loginsCreateHandler(deps),
    "logins.delete": loginsDeleteHandler(deps),
  };
}
