import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- コネクタの暗号化のポートへ渡す KMS のクライアントを作る（横断の部品に KMS の呼び出しは無い）
import { KMSClient } from "@aws-sdk/client-kms";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- GitHub App の秘密鍵の読み手へ渡す Secrets Manager のクライアントを作る（横断の部品に Secrets Manager の呼び出しは無い）
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { AUTH_WAIT_PATH, CONNECTORS, customConnectorOf, GWSCLI_TOKEN_PATH, isCustomConnector } from "@nd-factory/contracts/connectors";
import { appendAudit } from "@nd-factory/core/audit";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { createDb, type Db, dynamoDocumentClient } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import { createLogger, errorNameOf, type Logger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { askForAuth } from "../modules/connectors/auth-asks.ts";
import { createAuthWaits } from "../modules/connectors/auth-waits.ts";
import { type Exchange, exchangeCode } from "../modules/connectors/authorization.ts";
import { type ConnectorCipher, createConnectorCipher, type ToolArguments } from "../modules/connectors/cipher.ts";
import { clientOf } from "../modules/connectors/clients.ts";
import { type ConnectionRef, readToolsOf, type ToolsReading } from "../modules/connectors/connection-tools.ts";
import { settleConnections } from "../modules/connectors/connection-teams.ts";
import type { TeamCode, TeamTokens } from "../modules/connectors/connections.ts";
import type { ConfirmationRef } from "../modules/connectors/confirmations.ts";
import { createGwscliTokens, GOOGLE_ID, type GwscliAdmission } from "../modules/connectors/gwscli.ts";
import type { Admission, ConnectorCallRecord, ConnectorGrant, ConnectorRelayDeps } from "../modules/connectors/ports.ts";
import { purgeConnectors } from "../modules/connectors/purge.ts";
import { disconnect, type DisconnectTarget, type Removal, revokeTokens } from "../modules/connectors/removal.ts";
import { createConnectorRelay } from "../modules/connectors/relay.ts";
import { createConnectorStore } from "../modules/connectors/store.ts";
import { type ConnectorCaller, readConnectorCaller, readCustomConnectors, readUsableConnector } from "../modules/local/connector-proofs.ts";
import { createGithubApp, githubAppConfigOf, secretReader } from "../modules/projects/github-app.ts";
import { type FeatureFlags, featureFlagsOf } from "../modules/saas/flags.ts";
import { createPrivateRepositoriesCheck, isOpenProject, type PrivateRepositoryCheck } from "../modules/secrets/delivery.ts";
import { tableNamesOf } from "./api-fn.ts";
import { createConnectorBrowser } from "./connector-browser.ts";

// コネクタの中継の関数（Lambda）の起点（docs/nd-factory/connectors.md の「コネクタの中継」）。関数の URL で受け、証明の確かめ・表・鍵・操作の記録を
// 中継の本体につなぎ、応答を少しずつ流す。相手の token を復号できるのはこの関数だけなので、残せない接続の取り消しと削除（「消し方」）も、
// 定期のスケジュールに起こされて行う。本人の切断・書き込みの確認が持つ値の読み出し・チームのアプリでの認可コードの交換・保存しない token の取り消し・本人に見せる道具の読み出しも、api-fn に呼ばれて行う

const FN = "connector-fn";
// 接続に取りかかる前に、残り時間がこれより短ければ止めて次の回に回す。取り消しの要求の全体の期限（http-connector-token の 20 秒）より長くする
const PURGE_RESERVE_MS = 60_000;

/** スケジュールが渡す入力。関数の URL の要求はいつも requestContext を持つので、外からこの形では呼べない */
type PurgeEvent = { readonly scheduled: "purge" };

/** api-fn が切断のときに渡す入力（connector-disconnect.ts）。呼べるのは、この関数を呼ぶ権限を持つ api-fn だけ */
export type DisconnectEvent = { readonly disconnect: DisconnectTarget };
/** api-fn が、本人に書き込みの確認の中身を見せるときに渡す入力。本人の確認であることは、api-fn が先に確かめる */
export type OpenArgumentsEvent = { readonly open_arguments: ConfirmationRef };
/** api-fn が、チームのアプリで受けた認可コードの交換を頼むときに渡す入力。始めた本人と席は、api-fn が先に確かめる */
export type ExchangeEvent = { readonly exchange_code: TeamCode };
/** api-fn が、チームのアプリで受け取ったが保存しない token の取り消しを頼むときに渡す入力 */
export type RevokeEvent = { readonly revoke_tokens: TeamTokens };
/** api-fn が、本人に見せて認めさせる道具を相手から読むときに渡す入力。本人の接続であることは、api-fn が先に確かめる */
export type ReadToolsEvent = { readonly read_tools: ConnectionRef };

export type ConnectorFnDeps = Pick<ConnectorRelayDeps, "fetch" | "customFetch" | "wait" | "browser"> & {
  readonly db: Db;
  readonly flags: FeatureFlags;
  readonly cipher: ConnectorCipher;
  readonly webOrigin: string;
  // 呼ぶたびに、要求 1 つの間だけ使う判定を返す
  readonly privateRepositories: () => PrivateRepositoryCheck;
  readonly clock: Clock;
  readonly logFor: (requestId: string) => Logger;
};

/** 種類 1 つの今の状態。トグルが Off の種類は、在ることも知らせないよう null にする */
async function grantOf({ db, flags }: ConnectorFnDeps, log: Logger, caller: ConnectorCaller, connector: ConnectorGrant["connector"], isOpen: () => Promise<boolean>): Promise<ConnectorGrant | null> {
  const usable = await readUsableConnector(db, log, flags, caller, connector.id, isOpen);
  // 自分で足したコネクタは、使う接続の行が宣言を持つ
  if (usable.ok) return { connector: customConnectorOf(usable.connection) ?? connector, connection: usable.connection, access: usable.access, stopped: false };
  switch (usable.refusal) {
    case "disabled":
      return null;
    case "stopped_by_team":
      return { connector, connection: null, access: "read", stopped: true };
    case "turned_off":
      return { connector, connection: null, access: "read", stopped: false, turnedOff: true };
    case "not_connected":
      // 自分で足したコネクタでは、ほかのチームのものか、チームの決まっていないもの。在ることも知らせない
      if (isCustomConnector(connector)) return null;
      return { connector, connection: null, access: "read", stopped: false };
    case "no_team":
    case "team_changed":
      // 自分で足したコネクタは、どのチームにつないだかを見分けずに、在ることも知らせない
      if (isCustomConnector(connector)) return null;
      return { connector, connection: null, access: "read", stopped: false, noTeam: usable.refusal === "no_team" ? "none" : "changed" };
    case "reauth_required":
      return { connector: customConnectorOf(usable.connection) ?? connector, connection: usable.connection, access: "read", stopped: false };
  }
}

/** 証明を確かめ、その人の前からの接続を、決まるものだけチームに入れる */
async function callerOf({ db, flags, clock }: ConnectorFnDeps, log: Logger, proof: string): Promise<ConnectorCaller | null> {
  const caller = await readConnectorCaller(db, flags, proof, clock.epochMs());
  if (caller !== null) await settleConnections(db, log, caller.userId);
  return caller;
}

async function admit(deps: ConnectorFnDeps, log: Logger, proof: string): Promise<Admission | null> {
  const caller = await callerOf(deps, log, proof);
  if (caller === null) return null;
  // 種類ごとに読み直さない
  let open: Promise<boolean> | undefined;
  const isOpen = () => (open ??= isOpenProject(deps.db, deps.privateRepositories(), caller.projectId));
  const custom = await readCustomConnectors(deps.db, deps.flags, caller);
  const grants = await Promise.all([...CONNECTORS, ...custom].map((connector) => grantOf(deps, log, caller, connector, isOpen)));
  return { userId: caller.userId, sessionId: caller.sessionId, projectId: caller.projectId, teamId: caller.team.kind === "team" ? caller.team.teamId : null, isOpen, grants: grants.filter((grant) => grant !== null) };
}

/** gwscli の token を求める要求を、道具の呼び出しと同じ確かめに通す */
async function admitGwscli(deps: ConnectorFnDeps, log: Logger, proof: string): Promise<GwscliAdmission | null> {
  const caller = await callerOf(deps, log, proof);
  if (caller === null) return null;
  const { userId, sessionId, projectId, team } = caller;
  let open: Promise<boolean> | undefined;
  const isOpen = () => (open ??= isOpenProject(deps.db, deps.privateRepositories(), projectId));
  const connector = CONNECTORS.find(({ id }) => id === GOOGLE_ID);
  const grant = connector?.type === "oauth" ? await grantOf(deps, log, caller, connector, isOpen) : null;
  return { userId, sessionId, projectId, teamId: team.kind === "team" ? team.teamId : null, isOpen, grant: grant !== null && connector?.type === "oauth" ? { ...grant, connector } : null };
}

/** 認証の依頼の状態を聞く要求を、道具の呼び出しと同じ確かめに通す */
async function admitWaiter(deps: ConnectorFnDeps, log: Logger, proof: string) {
  const caller = await callerOf(deps, log, proof);
  if (caller === null) return null;
  const isOpen = () => isOpenProject(deps.db, deps.privateRepositories(), caller.projectId);
  return { ...caller, usable: (connector: string) => readUsableConnector(deps.db, log, deps.flags, caller, connector, isOpen) };
}

/** 呼び出し 1 回を操作の記録に足す。主体は、証明を示したセッションの AI */
const record = ({ db, clock }: ConnectorFnDeps, requestId: string, { at, userId, sessionId, projectId, connector, tool, outcome, feature }: ConnectorCallRecord): Promise<void> =>
  appendAudit(
    db,
    {
      auditId: newId("aud", clock),
      requestId,
      at,
      actor: { principal: { kind: "mission", userId: userId as Id<"usr">, sessionId: sessionId as Id<"ses"> }, mcpClientName: null },
      channel: "mcp",
      operation: "connectors.call",
      targetIds: {},
      projectId: projectId as Id<"prj">,
      result: { outcome: outcome === "done" ? "ok" : "rejected", status: 200, reasons: [] },
      itemIndex: null,
      connector: { connector, tool, outcome },
      ...(feature === null ? {} : { feature }),
    },
    null,
    clock,
  );

function requestOf({ rawPath, rawQueryString, headers, body, isBase64Encoded, requestContext }: LambdaFunctionURLEvent): Request {
  const { method } = requestContext.http;
  const url = `https://${requestContext.domainName}${rawPath}${rawQueryString === "" ? "" : `?${rawQueryString}`}`;
  const given = new Headers(Object.entries(headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as [string, string]])));
  return new Request(url, { method, headers: given, ...(body === undefined || method === "GET" || method === "HEAD" ? {} : { body: isBase64Encoded ? Buffer.from(body, "base64") : body }) });
}

type Start = (head: { statusCode: number; headers: Record<string, string> }) => Writable;

// 状態とヘッダーは初めの書き込みの前に出るので、本文が無くても 1 回書く
function respondEmpty(start: Start, statusCode: number, headers: Record<string, string>): void {
  const out = start({ statusCode, headers });
  out.write("");
  out.end();
}

/** 要求 1 つに答えるか、定期の削除を行う。start は、状態とヘッダーを先に出して、本文の流れを返す */
export function createConnectorHandler(deps: () => ConnectorFnDeps): (event: LambdaFunctionURLEvent | PurgeEvent, start: Start, remainingMs: () => number) => Promise<void> {
  return async (event, start, remainingMs) => {
    const ready = deps();
    if (!("requestContext" in event)) {
      const log = ready.logFor("-");
      try {
        await purgeConnectors({ db: ready.db, cipher: ready.cipher, clock: ready.clock, log, ...(ready.fetch === undefined ? {} : { fetch: ready.fetch }), ...(ready.customFetch === undefined ? {} : { customFetch: ready.customFetch }) }, () => remainingMs() < PURGE_RESERVE_MS);
      } catch (error) {
        // 投げると、Lambda が例外の文をログに残す。残りは次の回が消す
        log.error("残せないコネクタの行を調べられない", { error: errorNameOf(error) });
      }
      respondEmpty(start, 204, {});
      return;
    }
    const { requestId } = event.requestContext;
    const log = ready.logFor(requestId);
    const shared = {
      store: createConnectorStore(ready.db),
      cipher: ready.cipher,
      record: (call: ConnectorCallRecord) => record(ready, requestId, call),
      clock: ready.clock,
      log,
      ...(ready.fetch === undefined ? {} : { fetch: ready.fetch }),
      ...(ready.wait === undefined ? {} : { wait: ready.wait }),
    };
    const settingsUrl = `${ready.webOrigin}/me?item=plugins`;
    const relay = createConnectorRelay({
      ...shared,
      admit: (proof) => admit(ready, log, proof),
      askForAuth: (admission, grant) => askForAuth({ db: ready.db, log, clock: ready.clock }, admission, grant),
      settingsUrl,
      ...(ready.customFetch === undefined ? {} : { customFetch: ready.customFetch }),
      browser: ready.browser,
    });
    const gwscli = createGwscliTokens({ ...shared, admit: (proof) => admitGwscli(ready, log, proof), webOrigin: ready.webOrigin });
    const authWaits = createAuthWaits({ db: ready.db, log, admit: (proof) => admitWaiter(ready, log, proof), settingsUrl });
    const answer = event.rawPath === GWSCLI_TOKEN_PATH ? gwscli : event.rawPath.startsWith(AUTH_WAIT_PATH) ? authWaits : relay;
    const response = await answer(requestOf(event));
    const headers = Object.fromEntries(response.headers);
    if (response.body === null) {
      respondEmpty(start, response.status, headers);
      return;
    }
    const out = start({ statusCode: response.status, headers });
    try {
      await pipeline(response.body, out);
    } catch (error) {
      // 投げると、Lambda が例外の文をログに残す
      log.warn("コネクタの中継の応答を流し終えられない", { error: errorNameOf(error) });
    }
  };
}

/** 本人の接続 1 つを、相手へ取り消しを求めてから消す */
export const disconnectConnection = ({ db, cipher, clock, logFor, fetch, customFetch }: ConnectorFnDeps, { disconnect: target }: DisconnectEvent, requestId: string): Promise<Removal> =>
  disconnect({ db, cipher, clock, log: logFor(requestId), policy: "http-connector-connect", ...(fetch === undefined ? {} : { fetch }), ...(customFetch === undefined ? {} : { customFetch }) }, target);

/** 書き込みの確認が持つ、道具に渡す値。確認が無ければ null */
export async function openConfirmationArguments({ db, cipher }: Pick<ConnectorFnDeps, "db" | "cipher">, { open_arguments: ref }: OpenArgumentsEvent): Promise<ToolArguments | null> {
  const row = await createConnectorStore(db).confirmation(ref);
  return row === null ? null : cipher.openArguments(row.arguments_ciphertext, { ...row, target_id: row.confirmation_id });
}

/** 認可コードを、チームのアプリの秘密を添えて token に交換する。登録か秘密が無ければ、相手へ送らずに断る */
export async function exchangeTeamCode({ db, cipher, clock, logFor, fetch, webOrigin }: ConnectorFnDeps, { exchange_code: { connector: id, app, ...returned } }: ExchangeEvent, requestId: string): Promise<Exchange> {
  const connector = CONNECTORS.find((one) => one.id === id);
  const client = await clientOf({ store: createConnectorStore(db), cipher }, { app, connector: id });
  if (connector?.type !== "oauth" || client?.client_secret === undefined) return { kind: "rejected" };
  return exchangeCode({ clock, log: logFor(requestId), ...(fetch === undefined ? {} : { fetch }) }, connector, client, returned, webOrigin);
}

/** チームのアプリで受け取り、保存しない token の取り消しを、アプリの秘密を添えて求める。登録か秘密が無ければ、相手へ送らずに false */
export async function revokeTeamTokens({ db, cipher, clock, logFor, fetch }: ConnectorFnDeps, { revoke_tokens: { connector: id, app, tokens } }: RevokeEvent, requestId: string): Promise<boolean> {
  const connector = CONNECTORS.find((one) => one.id === id);
  const client = await clientOf({ store: createConnectorStore(db), cipher }, { app, connector: id });
  if (connector?.type !== "oauth" || client?.client_secret === undefined) return false;
  return revokeTokens({ clock, log: logFor(requestId), policy: "http-connector-connect", ...(fetch === undefined ? {} : { fetch }) }, connector, client, tokens);
}

/** 本人の接続 1 つの相手から、本人に見せる道具を読む */
export const readConnectionTools = ({ db, cipher, clock, logFor, fetch, customFetch, wait }: ConnectorFnDeps, { read_tools: ref }: ReadToolsEvent, requestId: string): Promise<ToolsReading> =>
  readToolsOf({ store: createConnectorStore(db), cipher, clock, log: logFor(requestId), ...(fetch === undefined ? {} : { fetch }), ...(customFetch === undefined ? {} : { customFetch }), ...(wait === undefined ? {} : { wait }) }, ref);

function defaultConnectorFnDeps(env: Readonly<Record<string, string | undefined>>): ConnectorFnDeps {
  const webOrigin = env[API_ENV_NAMES.webOrigin];
  const keyId = env[API_ENV_NAMES.connectorsKeyId];
  if (!webOrigin || !keyId) throw new Error("フロントの URL かコネクタの鍵の環境変数が無い");
  const clock = createClock();
  const logFor = (requestId: string): Logger => createLogger({ request_id: requestId, fn: FN, endpoint: "mcp" });
  const db = createDb(dynamoDocumentClient(), tableNamesOf(env));
  const log = logFor("-");
  const githubConfig = githubAppConfigOf(env);
  const github = githubConfig === null ? null : createGithubApp(githubConfig, secretReader(awsClient(SecretsManagerClient, "aws-control"), clock), { log, clock });
  return { db, flags: featureFlagsOf(db, clock, log), privateRepositories: createPrivateRepositoriesCheck(github, log), cipher: createConnectorCipher(keyId, awsClient(KMSClient, "aws-control")), webOrigin, clock, logFor, browser: createConnectorBrowser(env[API_ENV_NAMES.connectorBrowserFunctionName]) };
}

// 実行環境ごとに 1 回だけ組む。フラグの読んだ値を使い回す
let ready: ConnectorFnDeps | undefined;
const deps = (): ConnectorFnDeps => (ready ??= defaultConnectorFnDeps(process.env));
const handle = createConnectorHandler(deps);

export const handler = awslambda.streamifyResponse<LambdaFunctionURLEvent | PurgeEvent | DisconnectEvent | OpenArgumentsEvent | ExchangeEvent | RevokeEvent | ReadToolsEvent>(async (event, stream, context) => {
  if ("disconnect" in event) {
    // 関数の URL への応答でないので、状態とヘッダーを付けずに、結果だけを返す
    stream.end(JSON.stringify(await disconnectConnection(deps(), event, context.awsRequestId)));
    return;
  }
  if ("open_arguments" in event) {
    stream.end(JSON.stringify(await openConfirmationArguments(deps(), event)));
    return;
  }
  if ("exchange_code" in event) {
    stream.end(JSON.stringify(await exchangeTeamCode(deps(), event, context.awsRequestId)));
    return;
  }
  if ("revoke_tokens" in event) {
    stream.end(JSON.stringify(await revokeTeamTokens(deps(), event, context.awsRequestId)));
    return;
  }
  if ("read_tools" in event) {
    stream.end(JSON.stringify(await readConnectionTools(deps(), event, context.awsRequestId)));
    return;
  }
  await handle(event, (head) => awslambda.HttpResponseStream.from(stream, head), () => context.getRemainingTimeInMillis());
});
