// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 証明の署名のポートへ渡す KMS のクライアントを作る（#1019。横断の部品に KMS の呼び出しは無い）
import { KMSClient } from "@aws-sdk/client-kms";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- GitHub App と通知先の秘密のクライアントを awsClient で作る（横断の部品に Secrets Manager の呼び出しは無い）
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 画像の一時置き場のポートへ渡す S3 のクライアントを作る（#1045。横断の部品に S3 の呼び出しは無い）
import { S3Client } from "@aws-sdk/client-s3";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE } from "@nd-factory/contracts/app-mark";
import { API_ENV_NAMES, RESPONSE_CHAIN_OBJECT_KEY, SERVICE_VERSION_PATH } from "@nd-factory/contracts/api-env";
import { type OperationName, OPERATIONS, operationByRoute, UNROUTED_OPERATIONS } from "@nd-factory/contracts/operations";
import { isRetiredTable } from "@nd-factory/contracts/tables";
import { environmentKind, type EnvironmentKind } from "@nd-factory/contracts/values";
import { createCognitoCheck, type AuthReaders, type AuthSetup, type CognitoAdmin, type Principal } from "@nd-factory/core/auth";
import { verifyLoginToLink } from "@nd-factory/core/auth/verify-login-link";
import type { OperationDef } from "@nd-factory/contracts/operation";
import { confirmationStageOf, visibleProjectIds, type ScopeReader, type Target } from "@nd-factory/core/authorize";
import { createClock, type Clock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient, TABLE_PURPOSES, type Db, type TableNames } from "@nd-factory/core/db";
import { dispatch, readHttpCall, writeHttpResponse, type DispatchDeps, type Handler, type HttpEvent, type HttpResponse } from "@nd-factory/core/dispatch";
import { parseId } from "@nd-factory/core/ids";
import { createLogger, type LogContext, type Logger } from "@nd-factory/core/log";
import { createResponseSigner } from "@nd-factory/core/response-signature";
import { awsClient, callHttp, type OutboundDeps } from "@nd-factory/core/outbound";
import { readCloudIssuer, readCloudSigningConfig } from "../modules/cloud-oidc/config.ts";
import { createKmsSigner } from "../modules/oidc-signing/kms-signer.ts";
import { createAuditHandlers } from "../modules/audit/index.ts";
import { approvalTargetOf, createApprovalMachineRoutes, createDecisionHandlers, type DecisionModuleDeps } from "../modules/decisions/index.ts";
import { createImageStore, type ImageStore } from "../modules/local/input-images.ts";
import { type CarryAccess, createCarryStore } from "../modules/local/session-carries.ts";
import { createAnswerResume } from "../modules/local/session-containers/message-resumes.ts";
import { createOperate } from "../modules/operate.ts";
import { createLocalHandlers, createLocalMachineRoutes, localTargetOf } from "../modules/local/index.ts";
import { createConnectedSessionReader, createDeveloperConnectionReader, isSignInConnected } from "../modules/local/browser-connections.ts";
import { createMissionReader } from "../modules/local/mission-tokens.ts";
import { isMissionClosedItem } from "../modules/local/missions.ts";
import { createConnectionApi, wakeMachines } from "../modules/local/wake.ts";
import type { EditorAccess } from "../modules/local/editors.ts";
import { withMembersVersioned } from "../modules/local/session-members.ts";
import { closeChromeLinks, closeLoginLinks, type LinkClosing, withDeveloperLinksClosed } from "../modules/local/relay-links.ts";
import { createEditorStore } from "@nd-factory/core/editor-tickets";
import { stableReadsTo } from "@nd-factory/core/stable-reads";
import { createMachineHandler, createMachineHandlers, machineDepsOf, machineTargetOf } from "../modules/machines/index.ts";
import type { MachineEndpointDeps } from "../modules/machines/machine-auth.ts";
import { s3Declarations } from "../modules/machines/response-declarations.ts";
import { kmsResponseKey } from "../modules/machines/response-key.ts";
import { createAllowedDomainHandlers } from "../modules/allowed-domains/index.ts";
import { createLocalBrowserHandlers } from "../modules/local-browsers/index.ts";
import { createNoticeHandlers, type NoticeModuleDeps } from "../modules/notices/index.ts";
import { createSecretStore } from "../modules/notices/secrets.ts";
import { createSender, vapidOf } from "../modules/notices/send.ts";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from "aws-lambda";
import type { CatalogCopies } from "../modules/plugins/catalog.ts";
import { createCatalogCopies } from "../modules/plugins/catalog-copies.ts";
import { createConnectorCipher } from "../modules/connectors/cipher.ts";
import { createConnectorAppHandlers } from "../modules/connectors/apps.ts";
import { createConnectorCompanyHandlers } from "../modules/connectors/companies.ts";
import { createConnectorLimitHandlers } from "../modules/connectors/limits.ts";
import { createAuthRequestHandlers } from "../modules/connectors/auth-requests.ts";
import { createConfirmationHandlers } from "../modules/connectors/confirmations.ts";
import { createConnectionHandlers } from "../modules/connectors/connections.ts";
import { createConnectionToolHandlers } from "../modules/connectors/connection-tools.ts";
import { createMfaHandlers, createStepUpPorts } from "../modules/mfa/index.ts";
import { createPluginHandlers } from "../modules/plugins/index.ts";
import { createGithubApp, githubAppConfigOf, secretReader } from "../modules/projects/github-app.ts";
import { createProjectHandlers, type ProjectModuleDeps } from "../modules/projects/index.ts";
import { createProjectsOfTeams, projectTargetOf } from "../modules/projects/rows.ts";
import { createPrivateRepositoriesCheck, createPrivateRepositoryCheck } from "../modules/secrets/delivery.ts";
import { createDirectCipher, createSecretDecryptor, createSecretEncryptor } from "../modules/secrets/encrypt.ts";
import { createHeldRegister, createSecretEntryCheck, createSecretHandlers, createTransferCheck, createTransferRegister, type SecretModuleDeps } from "../modules/secrets/index.ts";
import { createSaasHandlers, featureFlagsOf, firstSaasOwnerAtSignin, releaseSaasOwnerOf, saasAdminOf } from "../modules/saas/index.ts";
import { createSeatsOf } from "../modules/teams/seats-of.ts";
import { releaseSeatsOf } from "../modules/teams/delete.ts";
import { createTeamHandlers } from "../modules/teams/index.ts";
import { firstGuideHandlers } from "../modules/first-guides/index.ts";
import { createUnderstandingHandlers } from "../modules/understandings/index.ts";
import { createCognitoAdmin, createCognitoClient } from "../modules/users/cognito-admin.ts";
import { createArgumentsOpener, createCodeExchanger, createDisconnector, createTokenRevoker, createToolsReader } from "./connector-disconnect.ts";
import { eventInvoker } from "./invoke.ts";
import { createUserHandlers, type UserModuleConfig, type UserModuleDeps } from "../modules/users/index.ts";
import { createAuthReaders } from "../modules/users/readers.ts";

// HTTP の振り分けの起点（docs/nd-factory/detail/api.md の「流れ」）。readHttpCall → dispatch → writeHttpResponse を通す。
// ハンドラーの表は、#4 の利用者とログインの 7 操作と、チーム・席・招待の 11 操作（#4 の詳細設計「API の起点の配線」）、
// プロジェクト・GitHub App の導入・リポジトリ・Issue の候補の 12 操作（#5）、割り当てを移す・プロジェクトを永久にアーカイブする 5 操作（#285）、待ちの数と承認の 4 操作（#8）、通知と通知先の 6 操作（#286）、操作の記録の読み出し（#287）、シークレットの 6 操作（#754）

// 関数の名前（ログの文脈の fn）
const FN = "api-fn";
const SERVICE_VERSION_HEADER = "nd-service-version";

// 振り分けの依存。ログの書き手は要求ごとに文脈（要求の ID と受け口）を持って作るため、作り方を渡す
export type ApiDeps = Omit<DispatchDeps, "log"> & {
  readonly log: (context: LogContext) => Logger;
  // エンドポイント machine（/v1/machine/…）の要求の処理。dispatch を通さず、本文のバイト列と応答のヘッダを扱う。無ければ今の振り分けへ流す
  readonly machine?: (event: HttpEvent) => Promise<HttpResponse>;
  // どの応答のヘッダにも載せる、サービスのバージョンとコミットの番号（2026.12.16-2230+0123456789ab）。無ければ載せない
  readonly serviceVersion?: string;
  // この関数が外から受ける操作か。受けない操作と、操作の表に無いパスは、認証の前に 404 で断る。無ければ、どの操作も振り分けへ渡す
  readonly accepts?: (op: OperationDef) => boolean;
};

// 残り時間がこれを切ったら、時間切れになりそうな操作の名前を残す。Lambda が関数を止めた後は、どの行も出せない（docs/nd-factory/server-diagnosis.md の「足すログ」）
const DEADLINE_MARGIN_MS = 500;

// run が終わる前に残り時間が DEADLINE_MARGIN_MS を切ったら、1 回だけ残す。間に合うこともあるので warn にする
async function warnNearDeadline<T>(remainingMs: number, operation: string | null, log: Logger, run: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => log.warn("関数の残り時間が尽きそう", { operation, error: "DeadlineNearError" }), Math.max(0, remainingMs - DEADLINE_MARGIN_MS));
  try {
    return await run();
  } finally {
    clearTimeout(timer);
  }
}

function unavailable(): HttpResponse {
  return writeHttpResponse({ kind: "problem", status: 503, reason: "unavailable" });
}

// 事前条件: deps.handlers の鍵は操作の表の名前。どの応答も Cache-Control: no-store を持ち、500 を返さない
export function createApiHandler(deps: ApiDeps): (event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2> {
  const { log: logOf, machine, serviceVersion, accepts, ...rest } = deps;
  const answer = async (event: APIGatewayProxyEventV2, context: Context, called: OperationDef | null): Promise<HttpResponse> => {
    // エンドポイント machine の要求は、dispatch を通さずに手元のマシンのモジュールへ渡す（本文のバイト列・要求の nonce・DPoP-Nonce のヘッダが要るため）。
    // 経路は形の正本の経路の登録から引く。表に無い経路は今の振り分けが 404 にする
    if (machine !== undefined && called?.endpoint === "machine") return await machine(event);
    const call = readHttpCall(event, () => context.getRemainingTimeInMillis());
    if ("kind" in call) return writeHttpResponse(call);
    const log = logOf({ request_id: call.requestId, fn: FN, endpoint: call.endpoint });
    return writeHttpResponse(await dispatch(call, { ...rest, log }));
  };
  const respond = async (event: APIGatewayProxyEventV2, context: Context): Promise<HttpResponse> => {
    // バージョンを読む経路は、下で載せるヘッダーだけを返す。操作でないので、振り分けにもログにも渡さない
    if (event.rawPath === SERVICE_VERSION_PATH) return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
    try {
      const called = operationByRoute(event.rawPath) ?? null;
      const log = logOf({ request_id: event.requestContext.requestId, fn: FN, endpoint: called?.endpoint ?? "user" });
      // dispatch へ渡すと操作の記録を 1 行書くので、外から決まらないパスで書かせないよう、ここで断る
      if (accepts !== undefined && (called === null || !accepts(called))) {
        log.warn("受けない経路の要求を断った", { operation: called?.name ?? null });
        return writeHttpResponse({ kind: "problem", status: 404, reason: null });
      }
      return await warnNearDeadline(context.getRemainingTimeInMillis(), called?.name ?? null, log, () => answer(event, context, called));
    } catch {
      // 要求を読めない（形の違うイベント）か、振り分けの外で投げた。ログの書き手を作れないこともあるため、値を出さずに 503 にする
      return unavailable();
    }
  };
  return async (event, context) => {
    const response = await respond(event, context);
    const marks = { [ND_FACTORY_APP_HEADER]: ND_FACTORY_APP_VALUE, ...(serviceVersion === undefined ? {} : { [SERVICE_VERSION_HEADER]: serviceVersion }) };
    return { ...response, headers: { ...response.headers, ...marks } };
  };
}

const UNROUTED: ReadonlySet<string> = new Set(UNROUTED_OPERATIONS);

// api-fn が受ける操作。API Gateway は api-fn へのすべてのパスを 1 件の経路で渡すので、何を受けるかはここで決める
const acceptsUserOperation = (op: OperationDef): boolean => op.endpoint === "user" && !UNROUTED.has(op.name);

// 表の用途ごとの環境変数の名前（USERS_TABLE・…・IDEMPOTENCY_TABLE）
const tableEnvOf = (purpose: string): string => `${purpose.toUpperCase()}_TABLE`;

// 表の名前を環境変数から組む。無いか空の表は空の名前にし、その表へ触れる操作だけを createDb が断る
// （表は課題ごとにアプリのスタックへ足し、スタックはある表だけを渡す。1 つでも欠けたら全体を断つと、全操作が 503 になる）。使わなくなった表の環境変数は読まず、いつも空の名前にする
export function tableNamesOf(env: Readonly<Record<string, string | undefined>>): TableNames {
  return Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, (isRetiredTable(purpose) ? undefined : env[tableEnvOf(purpose)]) ?? ""])) as TableNames;
}

// 認証の行の読み手のうち、委任・マシンは、行の持ち主の子（#7・#11）が書くまで「無い」を返す（その token を通さない）。
// 利用者の 3 つ（userOfSubject・loginState・cognitoIdentity）とミッションの証明は、設定がそろえば、それぞれのモジュールの読み手で置き換える
const closedReaders: AuthReaders = {
  userOfSubject: async () => null,
  loginState: async () => ({ binding: null, revocation: null }),
  cognitoIdentity: async () => null,
  delegation: async () => null,
  touchDelegation: async () => {},
  machine: async () => null,
  mission: async () => null,
  connectedSession: async () => null,
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

// 要素の対象。プロジェクトを指す要素は、プロジェクトの行の今の割り当てで見えるかと役割を認可が照らす。
// チームを指す要素は、そのチームの席で見えるかと役割を認可が照らす（持ち主だけの操作の判定を含む）。
// 招待を受ける要素は、受ける人がまだ席を持たないため既にある対象を指さない要素とし、招待の宛先のメールとの照合はハンドラーが行う。
// ほか（作る操作・自分の利用者・一覧）は既にある対象を指さない
// 手元のマシンと手元の会話の操作も対象を持たず、持ち主の照合はハンドラーが行う
// 開発者モードの操作も対象を持たせず、見えるプロジェクトかはハンドラーが照らす。対象にすると、断った要求の記録がプロジェクトの監査ログに残り、ほかのメンバーに開発者モードがあることが伝わる
async function targetOf(db: Db, op: OperationDef, item: unknown, principal: Principal): Promise<Target | null> {
  const local = machineTargetOf(op) ?? localTargetOf(op);
  if (local !== null) return local;
  if (op.entity === "saas_developer_modes") return { kind: "none" };
  const fields = isRecord(item) ? item : {};
  // 渡す先が決まる前の印は、どのプロジェクトも指さない
  if (op.name === "development_confirmations.create" && fields["project_id"] === null) return { kind: "none" };
  if ("project_id" in fields) return projectTargetOf(db, fields["project_id"]);
  if ("approval_id" in fields) return approvalTargetOf(db, fields["approval_id"], principal);
  if (op.name === "invitations.accept") return { kind: "none" };
  if ("team_id" in fields) {
    const teamId = typeof fields["team_id"] === "string" ? parseId("team", fields["team_id"]) : null;
    return teamId === null ? null : { kind: "team", teamId };
  }
  return { kind: "none" };
}

// 認可の読み手。手元のマシンに割り当てた実行（laneOf）は何も見せない。
// 移す先の持ち主が受け入れの前に読むのは、チームを指す project_transfers.list だけで、プロジェクトを指す要素は無い
export function createApiScope(db: Db): ScopeReader {
  return {
    seatsOf: createSeatsOf(db),
    projectsOfTeams: createProjectsOfTeams(db),
    projectOfTarget: (op, item, principal) => targetOf(db, op, item, principal),
    laneOf: async () => [],
    transferTargetOf: async () => null,
    // 変えられるのが名前だけの projects.update に、人だけの要素は無い
    isHumanOnlyItem: async (op) => op.name !== "projects.update",
    isMissionClosedItem: (op, item, userId) => isMissionClosedItem(db, op.name as OperationName, item, userId),
  };
}

// api-fn の環境変数の名前。アプリのスタックが設定する名前は packages/contracts の API_ENV_NAMES を読み、文字列を写さない。
// region は Lambda が渡し、loginPrompts は任意（アプリのスタックは設定しない）
export const API_ENV = {
  ...API_ENV_NAMES,
  region: "AWS_REGION",
  loginPrompts: "LOGIN_PROMPTS",
} as const;

const IDPS = ["google", "github"] as const;
type Idp = (typeof IDPS)[number];

// LOGIN_PROMPTS が無いときの値（全体の詳細設計の verifyLoginToLink の (1)。Google は select_account、GitHub は login）
const DEFAULT_LOGIN_PROMPTS: Readonly<Record<Idp, string | null>> = {
  google: "select_account",
  github: "login",
};

// 環境変数から組む Cognito と利用者のモジュールの設定
type ApiSettings = {
  readonly userPoolId: string;
  readonly region: string;
  readonly config: UserModuleConfig;
};

function httpsUrl(raw: string | undefined, originOnly = false): string | null {
  if (raw === undefined || raw.length === 0) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (originOnly && raw !== url.origin) return null;
  return raw;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

// IdP ごとの値の JSON（{"google": …, "github": …}）を読む。鍵が 2 つちょうどで、値が accept を通るときだけ返す
function perIdp<T>(raw: string, accept: (value: unknown) => value is T): Readonly<Record<Idp, T>> | null {
  const parsed = parseJson(raw);
  if (!isRecord(parsed) || Object.keys(parsed).length !== IDPS.length) return null;
  const out: Partial<Record<Idp, T>> = {};
  for (const idp of IDPS) {
    const value = parsed[idp];
    if (!accept(value)) return null;
    out[idp] = value;
  }
  return out as Record<Idp, T>;
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const promptValue = (value: unknown): value is string | null => value === null || nonEmptyString(value);

function enabledIdpsOf(raw: string | undefined): readonly Idp[] | null {
  if (raw === undefined || raw.length === 0) return null;
  const names = raw.split(",");
  if (new Set(names).size !== names.length) return null;
  if (!names.every((name): name is Idp => (IDPS as readonly string[]).includes(name))) return null;
  return names as Idp[];
}

// 必須の値が無いか形が違えば null（要求をすべて拒む構成で組む）
export function apiSettingsOf(env: Readonly<Record<string, string | undefined>>): ApiSettings | null {
  const text = (name: string): string | null => {
    const value = env[name];
    return value === undefined || value.length === 0 ? null : value;
  };
  const userPoolId = text(API_ENV.userPoolId);
  const appClientId = text(API_ENV.appClientId);
  const region = text(API_ENV.region);
  const authorizeUrl = httpsUrl(env[API_ENV.authorizeUrl]);
  const tokenUrl = httpsUrl(env[API_ENV.tokenUrl]);
  const webOrigin = httpsUrl(env[API_ENV.webOrigin], true);
  const idpNamesRaw = text(API_ENV.idpNames);
  const idpNames = idpNamesRaw === null ? null : perIdp(idpNamesRaw, nonEmptyString);
  const enabledIdps = enabledIdpsOf(env[API_ENV.enabledIdps]);
  const promptsRaw = env[API_ENV.loginPrompts];
  const loginPrompts = promptsRaw === undefined ? DEFAULT_LOGIN_PROMPTS : perIdp(promptsRaw, promptValue);
  if (
    userPoolId === null ||
    appClientId === null ||
    region === null ||
    authorizeUrl === null ||
    tokenUrl === null ||
    webOrigin === null ||
    idpNames === null ||
    enabledIdps === null ||
    loginPrompts === null
  ) {
    return null;
  }
  return {
    userPoolId,
    region,
    config: {
      appClientId,
      authorizeUrl,
      tokenUrl,
      webOrigin,
      idpNames,
      enabledIdps,
      loginPrompts,
    },
  };
}

// 設定が無い環境の利用者プールの管理ポート。認証が閉じているため呼ばれないが、呼ばれたら投げる（要求全体の 503）
const missingCognitoAdmin: CognitoAdmin = {
  getUser: async () => {
    throw new Error("Cognito の設定が無い");
  },
  globalSignOut: async () => {
    throw new Error("Cognito の設定が無い");
  },
  deleteUser: async () => {
    throw new Error("Cognito の設定が無い");
  },
};

// 設定が無い環境の利用者のモジュールの設定。認証が閉じているため、ハンドラーは呼ばれない
const CLOSED_CONFIG: UserModuleConfig = {
  appClientId: "",
  authorizeUrl: "",
  tokenUrl: "",
  webOrigin: "",
  idpNames: { google: "", github: "" },
  enabledIdps: [],
  loginPrompts: { google: null, github: null },
};

// Cognito のトークンの端点で認可コードを access token に交換する（ログインをつなぐ流れの交換のアイテム）。
// 認可コードは 1 回だけ使えるため冪等でない要求にする。端点が 4xx で拒めば ok: false、届かない・5xx・形の違う応答は投げる（要求全体の 503）。
// ログは callHttp の要約だけで、URL・本文・token を出さない
export function cognitoTokenExchange(tokenUrl: string, clientId: string, deps: OutboundDeps): UserModuleDeps["link"]["exchange"] {
  return async ({ code, codeVerifier, redirectUri }) => {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    });
    const result = await callHttp(
      {
        method: "post",
        url: tokenUrl,
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        idempotent: false,
        peer: "idp",
      },
      "http-notify",
      deps,
    );
    if (result.status >= 400 && result.status < 500) return { ok: false };
    const accessToken = isRecord(result.body) ? result.body["access_token"] : undefined;
    if (result.status !== 200 || !nonEmptyString(accessToken)) throw new Error(`トークンの端点の応答を読めない（状態 ${result.status}）`);
    return { ok: true, accessToken };
  };
}

// 利用者の 8 操作・チームの 12 操作・プロジェクトの 18 操作・待ちの数と承認の 4 操作・通知と通知先の 6 操作・シークレットの 6 操作と、操作の記録の読み出しのハンドラーの表。鍵は操作の表の名前
export function createApiHandlers(
  deps: UserModuleDeps,
  projects: Pick<ProjectModuleDeps, "github" | "visibleProjects" | "cloudIssuer"> & Pick<DecisionModuleDeps, "connections" | "answerResume">,
  notices: Pick<NoticeModuleDeps, "send" | "flags" | "secrets" | "secretPrefix">,
  secrets: Pick<SecretModuleDeps, "encrypt" | "isPrivateRepository">,
  environmentKind: EnvironmentKind | null = null,
): Readonly<Record<string, Handler>> {
  const log = deps.log === undefined ? {} : { log: deps.log };
  return {
    // 退会は席を外す件をチームのモジュールに組ませる（modules/users は modules/teams を読まない）
    ...createUserHandlers({ ...deps, releaseSeats: releaseSeatsOf, saasOwners: { first: firstSaasOwnerAtSignin, release: releaseSaasOwnerOf, admin: (db, userId) => saasAdminOf(db, userId, environmentKind) } }),
    ...createAuditHandlers(),
    ...createProjectHandlers({ ...projects, isPrivateRepository: secrets.isPrivateRepository, clock: deps.clock, webOrigin: deps.config.webOrigin, ...log }),
    ...createDecisionHandlers({ github: projects.github, visibleProjects: projects.visibleProjects, flags: notices.flags, answerResume: projects.answerResume, ...(projects.connections === undefined ? {} : { connections: projects.connections }), ...log }),
    ...createNoticeHandlers({ ...notices, visibleProjects: projects.visibleProjects, webOrigin: deps.config.webOrigin }),
    ...createSecretHandlers({ visibleProjects: projects.visibleProjects, ...secrets, flags: notices.flags }),
    ...createAllowedDomainHandlers(),
    ...createTeamHandlers({
      clock: deps.clock,
      // チームを消す前に、割り当てたプロジェクトを数える（modules/teams は modules/projects を読まない）
      projectsOf: async (db, teamId) => (await createProjectsOfTeams(db)([teamId])).length,
      ...log,
    }),
  };
}

// 依存の組み立てに外から差し替えるもの（単体テストだけが渡す）
export type ApiClients = {
  readonly cognitoAdmin?: CognitoAdmin;
  readonly fetch?: OutboundDeps["fetch"];
  readonly secrets?: SecretsManagerClient;
};

// セッションのエディターの中継（チケットの表と接続の管理）。3 つの環境変数がそろわない設置（中継を作る前のスタックなど）では持たず、開く操作が断る
export function editorAccessOf(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient): { editors?: EditorAccess } {
  const value = (name: string): string => env[name] ?? "";
  const [table, relayUrl, endpoint] = [value(API_ENV.editorTable), value(API_ENV.editorRelayUrl), value(API_ENV.editorRelayEndpoint)];
  if (table === "" || relayUrl === "" || endpoint === "") return {};
  return { editors: { store: createEditorStore(client ?? dynamoDocumentClient(), table), relay: createConnectionApi(endpoint), relayUrl } };
}

// 再開用のコピーの置き場。バケットの環境変数が無い設置では持たず、送り先も受け取り先も渡さない。定期ジョブの関数も使う
export function carryAccessOf(env: Readonly<Record<string, string | undefined>>, log: Logger): { carries?: CarryAccess } {
  const bucket = env[API_ENV.sessionCarriesBucket];
  return bucket === undefined || bucket === "" ? {} : { carries: { store: createCarryStore(awsClient(S3Client, "aws-control"), bucket), log } };
}

// プラグインの検索の元の写しの置き場。バケットの環境変数が無い設置では持たず、公式の一覧は読めないと答える
function catalogCopiesOf(env: Readonly<Record<string, string | undefined>>): { copies?: CatalogCopies } {
  const bucket = env[API_ENV.pluginCatalogBucket];
  return bucket === undefined || bucket === "" ? {} : { copies: createCatalogCopies(awsClient(S3Client, "aws-control"), bucket) };
}

// MCP Registry を取得する関数を起こす口。環境変数が無い設置では持たず、MCP Registry は読めないと答える
function registryFetchOf(env: Readonly<Record<string, string | undefined>>): { startRegistryFetch?: () => Promise<void> } {
  const functionName = env[API_ENV.registryFetchFunctionName];
  if (functionName === undefined || functionName === "") return {};
  const invoke = eventInvoker(functionName);
  return { startRegistryFetch: () => invoke({}) };
}

// 配布キーの切り替えの宣言の読み手。バケットの環境変数が無い設置（パイプラインの無い設置・宣言を置く前のスタック）では、宣言を付けない
function declarationsOf(env: Readonly<Record<string, string | undefined>>): { declarations?: () => Promise<string> } {
  const bucket = env[API_ENV.responseChainBucket];
  return bucket === undefined || bucket === "" ? {} : { declarations: s3Declarations(awsClient(S3Client, "aws-control"), bucket, RESPONSE_CHAIN_OBJECT_KEY) };
}

// エンドポイント machine の依存（HTTP の関数と WebSocket の関数が同じ形で使う）。管理 API の端点の環境変数が無ければ、接続を切らず・起こさない
export function machineEndpointDepsOf(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient): MachineEndpointDeps {
  const management = env["MACHINE_SOCKET_ENDPOINT"];
  const socketUrl = env["MACHINE_SOCKET_URL"];
  const responseKeyArn = env["RESPONSE_KEY_ARN"];
  const machineDeps = machineDepsOf(env);
  const { responseChain } = machineDeps;
  const declarations = declarationsOf(env);
  const clock = createClock();
  const db = createDb(client ?? dynamoDocumentClient(), tableNamesOf(env));
  return {
    ...machineDeps,
    ...(responseKeyArn === undefined || responseKeyArn.length === 0 || responseChain === null
      ? {}
      : { signResponse: createResponseSigner({ chain: responseChain, ...declarations, responseKey: () => kmsResponseKey(responseKeyArn), clock }) }),
    ...(management === undefined || management.length === 0 ? {} : { connections: createConnectionApi(management) }),
    ...editorAccessOf(env, client),
    db,
    clock,
    stableReads: stableReadsTo(env),
    featureFlags: featureFlagsOf(db, clock, createLogger({ request_id: "-", fn: FN, endpoint: "machine" })),
    logFor: (context) => createLogger(context),
    socketUrl: socketUrl === undefined || socketUrl.length === 0 ? null : socketUrl,
    webOrigin: httpsUrl(env[API_ENV.webOrigin], true),
  };
}

// 利用者が添える画像の置き場。バケットの環境変数が無い設置では持たない
function imageStoreOf(env: Readonly<Record<string, string | undefined>>): { images?: ImageStore } {
  const bucket = env[API_ENV.inputImagesBucket];
  return bucket === undefined || bucket === "" ? {} : { images: createImageStore(awsClient(S3Client, "aws-control"), bucket) };
}

// クラウドの 1 時間の証明の署名の部品。連携を使わない設置では持たない
function cloudSignerOf(env: Readonly<Record<string, string | undefined>>) {
  const config = readCloudSigningConfig(env);
  return config === null ? {} : { cloudSigner: { config, signer: createKmsSigner(awsClient(KMSClient, "aws-control"), config.signingKeys) } };
}

// GitHub App。設定が欠ける設置では null
function githubOf(env: Readonly<Record<string, string | undefined>>, secret: ReturnType<typeof secretReader>, outbound: OutboundDeps) {
  const config = githubAppConfigOf(env);
  return config === null ? null : createGithubApp(config, secret, outbound);
}

// Cognito の管理の操作。設定が無ければ、呼ぶと投げる
function cognitoAdminOf(settings: ReturnType<typeof apiSettingsOf>, given: CognitoAdmin | undefined, log: Logger): CognitoAdmin {
  if (settings === null) return missingCognitoAdmin;
  return given ?? createCognitoAdmin(createCognitoClient({ region: settings.region }), settings.userPoolId, log);
}

// 認証の部品。Cognito の設定が無ければ、照らしも利用者の読み手も持たない
function authSetupOf(settings: ReturnType<typeof apiSettingsOf>, cognitoAdmin: CognitoAdmin, db: Db, clock: Clock, developer: Parameters<typeof createDeveloperConnectionReader>[0]): AuthSetup {
  if (settings === null) return { cognito: null, webhookSecret: null, readers: closedReaders, clock };
  return {
    cognito: createCognitoCheck({ userPoolId: settings.userPoolId, clientId: settings.config.appClientId }),
    webhookSecret: null,
    readers: {
      ...closedReaders,
      ...createAuthReaders(db, cognitoAdmin, settings.config.idpNames),
      mission: createMissionReader(db),
      connectedSession: createConnectedSessionReader(db),
      developerConnection: createDeveloperConnectionReader(developer, db, clock),
    },
    clock,
  };
}

// つなぐログインの認可コードの交換。Cognito の設定が無ければ投げる
function linkExchangeOf(settings: ReturnType<typeof apiSettingsOf>, outbound: OutboundDeps): UserModuleDeps["link"]["exchange"] {
  if (settings !== null) return cognitoTokenExchange(settings.config.tokenUrl, settings.config.appClientId, outbound);
  return async () => {
    throw new Error("Cognito の設定が無い");
  };
}

// 通知を送る部品と、通知先の秘密の置き場
const notifierOf = (env: Readonly<Record<string, string | undefined>>, settings: ReturnType<typeof apiSettingsOf>, secrets: { readonly client: SecretsManagerClient; readonly read: ReturnType<typeof secretReader> }, outbound: OutboundDeps) => ({
  send: createSender({ secret: secrets.read, vapid: vapidOf(env), webOrigin: settings?.config.webOrigin ?? "", outbound }),
  secrets: createSecretStore(secrets.client),
  secretPrefix: env[API_ENV.notifySecretPrefix] ?? "",
});

// PC から転送とシークレットの入力の部品。
// PC から転送の値は、暗号化の権限を持つ受け取りの関数（secret-intake-fn）だけが登録できる。ほかの関数でも組むが、KMS が断る
const secretIntakeOf = (deps: Parameters<typeof createTransferRegister>[0]) => ({
  registerTransferred: createTransferRegister(deps),
  registerHeld: createHeldRegister(deps),
  checkTransfer: createTransferCheck(deps),
  checkSecretEntry: createSecretEntryCheck(deps),
});

// 既定の依存。時計・文書のクライアント・createDb・ログ・利用者とチームの 19 の操作・プロジェクトの 21 の操作・通知と通知先の 7 の操作・操作の記録の読み出し・手元のマシンの 4 つの操作・手元の会話の読み出しの 2 つの操作のハンドラーの表を組む。
// 環境変数がそろえば、Cognito の照らし（createCognitoCheck）・管理ポート・利用者の 3 つとミッションの証明の認証の読み手・席の読み手を本物にする。
// そろわなければ Cognito の照らしを持たずに組み（人の token を 401 で断つ）、ハンドラーは呼ばれない。
// Webhook の秘密は持たず、委任・マシンの読み手は「無い」を返す
export function defaultApiDeps(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient, clients: ApiClients = {}): ApiDeps {
  const clock: Clock = createClock();
  const db = createDb(client ?? dynamoDocumentClient(), tableNamesOf(env));
  const endpoint = machineEndpointDepsOf(env, client);
  // 要求の外で組む部品のログ（要求ごとの行は振り分けが書く）
  const log: Logger = createLogger({
    request_id: "-",
    fn: FN,
    endpoint: "user",
  });
  const settings = apiSettingsOf(env);
  const cognitoAdmin = cognitoAdminOf(settings, clients.cognitoAdmin, log);
  const scope = createApiScope(db);
  const flags = endpoint.featureFlags ?? featureFlagsOf(db, clock, log);
  // 無ければ欄ごと持たない
  const editors = endpoint.editors === undefined ? {} : { editors: endpoint.editors };
  const connections = endpoint.connections === undefined ? {} : { connections: endpoint.connections };
  const auth = authSetupOf(settings, cognitoAdmin, db, clock, { flags, ...editors, log });
  const outbound: OutboundDeps = {
    log,
    clock,
    ...(clients.fetch === undefined ? {} : { fetch: clients.fetch }),
  };
  const secretsClient = clients.secrets ?? awsClient(SecretsManagerClient, "aws-control");
  const secret = secretReader(secretsClient, clock);
  const github = githubOf(env, secret, outbound);
  const isPrivateRepository = createPrivateRepositoryCheck(github, log);
  const secretsKeyId = env[API_ENV.secretsKeyId];
  const serviceVersion = env[API_ENV.serviceVersion];
  const cloudIssuer = readCloudIssuer(env);
  const visibleProjects = (principal: Parameters<typeof visibleProjectIds>[0]) => visibleProjectIds(principal, scope);
  const encrypt = createSecretEncryptor(secretsKeyId);
  // 人の確定の段階は環境変数だけから決め、無ければ human（docs/nd-factory/detail/api.md の「人の確定の段階」）
  const confirmationStage = confirmationStageOf(env[API_ENV.confirmationStage]);
  // 設定の案は、下で組む同じハンドラーの表を引いて、フロントと同じ操作を呼ぶ
  const operate = createOperate({ scope, stage: confirmationStage, handlers: () => handlers });
  const stepUp = createStepUpPorts({ flags, db, clock, log, isBrowserConnected: (principal) => isSignInConnected(endpoint.editors, db, principal, clock.epochMs()) });
  const localDeps = { flags, stableReads: endpoint.stableReads, webOrigin: endpoint.webOrigin, connectorRelayUrl: httpsUrl(env[API_ENV.connectorRelayUrl]), ...imageStoreOf(env), ...carryAccessOf(env, log), ...cloudSignerOf(env), github, ...connections, ...editors, isPrivateRepository, decrypt: createSecretDecryptor(secretsKeyId), ...secretIntakeOf({ visibleProjects, encrypt, isPrivateRepository }), operate };
  const notices = { flags, ...notifierOf(env, settings, { client: secretsClient, read: secret }, outbound) };
  const link: UserModuleDeps["link"] = {
    exchange: linkExchangeOf(settings, outbound),
    verify: (accessToken, expected) =>
      verifyLoginToLink(accessToken, expected, {
        ...auth,
        db,
        seatsOf: scope.seatsOf,
        log,
      }),
  };
  const linkClosing = (on: Db): LinkClosing => ({ access: endpoint.editors, db: on, nowMs: clock.epochMs(), log });
  const connectorCipher = createConnectorCipher(env[API_ENV.connectorsKeyId] ?? "", awsClient(KMSClient, "aws-control"));
  const handlers: Readonly<Record<string, Handler>> = withMembersVersioned(withDeveloperLinksClosed({
    ...createApiHandlers(
      {
        cognito: cognitoAdmin,
        beginnerModeOn: (userId) => flags.isOn("guide.beginner_mode", userId),
        wakeOwner: async (on, userId) => void (await wakeMachines(localDeps, on, userId)),
        clock,
        config: settings?.config ?? CLOSED_CONFIG,
        link,
        log,
        closeEditors: (db, userId, opener) => closeLoginLinks(linkClosing(db), userId, opener),
      },
      { github, visibleProjects, ...(cloudIssuer === null ? {} : { cloudIssuer }), ...connections, answerResume: createAnswerResume(localDeps) },
      notices,
      { encrypt, isPrivateRepository },
      // 書いていないか形が違えば null（種類が分からないことをページに出す）
      environmentKind.safeParse(env[API_ENV.environmentKind]).data ?? null,
    ),
    ...createMachineHandlers({ ...endpoint, flags }),
    ...createLocalHandlers(localDeps),
    ...createLocalBrowserHandlers(flags, (db, userId, localBrowserId) => closeChromeLinks(linkClosing(db), userId, localBrowserId)),
    ...createPluginHandlers({ flags, github, log, ...catalogCopiesOf(env), ...registryFetchOf(env) }),
    ...createConnectionHandlers({
      flags,
      clock,
      log,
      ...connections,
      webOrigin: endpoint.webOrigin ?? "",
      privateRepositories: createPrivateRepositoriesCheck(github, log),
      seal: connectorCipher.seal,
      sealCookies: connectorCipher.sealCookies,
      disconnect: createDisconnector(env[API_ENV.connectorFunctionName]),
      exchangeTeamCode: createCodeExchanger(env[API_ENV.connectorFunctionName]),
      revokeTeamTokens: createTokenRevoker(env[API_ENV.connectorFunctionName]),
    }),
    ...createConnectionToolHandlers({ flags, clock, log, readTools: createToolsReader(env[API_ENV.connectorFunctionName]) }),
    ...createAuthRequestHandlers({ flags, log, ...connections }),
    ...createConfirmationHandlers({ flags, openArguments: createArgumentsOpener(env[API_ENV.connectorFunctionName]) }),
    ...createConnectorAppHandlers({ flags, sealAppSecret: connectorCipher.sealAppSecret }),
    ...createConnectorCompanyHandlers({ flags }),
    ...createConnectorLimitHandlers({ flags }),
    ...createUnderstandingHandlers(flags),
    ...firstGuideHandlers(localDeps),
    ...createMfaHandlers({ flags, stepUp, webOrigin: endpoint.webOrigin ?? "", cipher: createDirectCipher(secretsKeyId), log }),
    ...createSaasHandlers(flags, visibleProjects),
  }, linkClosing), log);
  return {
    ...(serviceVersion === undefined ? {} : { serviceVersion }),
    ...(env[API_ENV.servedEndpoint] === "user" ? { accepts: acceptsUserOperation } : {}),
    operations: OPERATIONS,
    handlers,
    machine: createMachineHandler(endpoint, createLocalMachineRoutes(localDeps), createApprovalMachineRoutes({ github, flags })),
    scope,
    confirmationStage,
    stepUp,
    webOrigin: endpoint.webOrigin,
    auth,
    db,
    clock,
    log: (context) => createLogger(context),
  };
}

// 実行環境ごとに 1 回組む
export const handler = createApiHandler(defaultApiDeps(process.env));
