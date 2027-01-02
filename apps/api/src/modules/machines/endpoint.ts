import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { heartbeatRequest, acceptanceTestsCreateRequest, approvalAnswerResultsRequest, browserConnectionsCreateRequest, browserConnectionsGetRequest, detachChangesUpdateRequest, registrationDeleteRequest, featureUsageRequest, approvalAnswersRequest, approvalRequest, approvalTriagesRequest, inputResultsRequest, githubRequestsRequest, cloudTokensRequest, missionTokensRequest, connectorProofsRequest, authLoginsRequest, authReportsRequest, cloudSetupReportRequest, cloudSetupsRequest, ndfSettingReportRequest, ndfSettingResultsRequest, ndfSettingsRequest, runtimeUpdateRequest, type RuntimeUpdateResponse, secretScanResultsRequest, secretScansRequest, secretTransferDeliverRequest, secretTransferPlanRequest, secretCheckResultRequest, secretChecksRequest, secretTransfersRequest, settingPlanRequest, settingsBackupGetRequest, settingsBackupUpdateRequest, sessionInstructionsRequest, sessionMessageRequest, sessionMessageStatusRequest, sessionHandoffGetRequest, sessionHandoffsRequest, consultationDiffsRequest, sessionReportsRequest, sessionCarryClaimRequest, sessionCarryGetRequest, sessionCarryPartRequest, sessionCarrySettleRequest, receivingKeysCreateRequest, receivingKeysListRequest, sessionSecretsRequest, RUNTIME_MIN_VERSION_HEADER, RUNTIME_FEATURES_HEADER, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { AuditBrowser, AuditGithub, AuditPlacedPlugins } from "@nd-factory/contracts/rows/audit";
import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import type { HttpEvent, HttpResponse } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { meterReads, readWarningOf, writtenOf } from "@nd-factory/core/read-meter";
import { isContentRejected } from "@nd-factory/core/retry";
import { withStateChangeLog } from "@nd-factory/core/state-changes";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { CarryAnswer } from "../local/session-carries.ts";
import { featureUsageForOwner } from "../saas/feature-usage.ts";
import type { ApprovalMachineRoutes, ResentAudit } from "../decisions/session.ts";
import { refused, type TriageContext } from "../decisions/triage.ts";
import { ITEM_INVALID, placeRefused, readBatch } from "./batches.ts";
import { refusalReply } from "./refusals.ts";
import type { Id } from "@nd-factory/core/ids";
import { disconnectedSet, type HeartbeatResult, heartbeatsCreate, shortHeartbeat } from "./heartbeats.ts";
import { detachReport } from "./machine-detaches.ts";
import { chooseHeartbeatPath, type CheckedBeat } from "./short-heartbeats.ts";
import { withTopRemaining } from "./storage-alerts.ts";
import { cutMachine } from "./registry.ts";
import { judgeRequestRate } from "./limits.ts";
import { authenticateMachine, commitUnchanged, keptMachineAudit, type MachineAudit, machineAuditItem, recordRefusal, type MachineAuthChecked, type MachineAuthOk, type MachineEndpointDeps, withMachine } from "./machine-auth.ts";
import { commitMachineRequest, readMachine, retireAlso, retiredColumns } from "./rows.ts";
import type { RatePatch } from "./limits.ts";
import { flushAudits } from "@nd-factory/core/audit-folds";
import { type TransactItem, writeOne } from "@nd-factory/core/conditional-write";
import { otherReceivingKeys, receivingKeyWrite } from "./receiving-keys.ts";
import { finishedUpdate, releaseManifestFor, reportedUpdate, runtimeUpdateWanted } from "./runtime-updates.ts";
import { checkRuntimeVersion } from "./version.ts";
import { type RuntimeFacts, runtimeFacts, supportsFeature } from "./features.ts";
import { REGISTRATION_CLAIM_OPERATION, REGISTRATION_CONFIRM_OPERATION, registrationRequest } from "./registrations.ts";
import { operationByRoute } from "@nd-factory/contracts/operations";
import type { z } from "zod";

// エンドポイント machine の HTTP の要求の処理。利用者向けの振り分け（dispatch）を通さない（本文のバイト列と要求の nonce のヘッダと応答のヘッダが要るため）。
// 順は 経路 → 版 → token と proof → 要求の数 → 本文の形 → 経路ごとの処理。拒んだ要求はマシンの行を書かない
// （持ち主の操作の記録へは、持ち主へ結べる照合の拒みは照合が、照合を通った後の拒みは authenticatedRequest が残す）

const FN = "machine-fn";
const DPOP_NONCE_HEADER = "DPoP-Nonce";
const REQUEST_NONCE_HEADER = "ND-Request-Nonce";

// 受け付ける操作の名前。経路は形の正本の経路の登録から引く（I14）
const HEARTBEAT_OPERATION = "machine.heartbeats.create";
const CHUNK_OPERATION = "machine.local_messages.create";
const INPUTS_OPERATION = "machine.local_inputs.list";
const INPUT_RESULTS_OPERATION = "machine.local_input_results.create";
const APPROVALS_OPERATION = "machine.approvals.create";
const ANSWERS_OPERATION = "machine.approval_answers.list";
const ANSWER_RESULTS_OPERATION = "machine.approval_answer_results.create";
const TRIAGES_OPERATION = "machine.approval_triages.create";
const SESSION_INSTRUCTIONS_OPERATION = "machine.session_instructions.list";
const SESSION_REPORTS_OPERATION = "machine.session_reports.create";
const SESSION_SECRETS_OPERATION = "machine.session_secrets.list";
const CLOUD_TOKENS_OPERATION = "machine.cloud_tokens.list";
const MISSION_TOKENS_OPERATION = "machine.mission_tokens.create";
const CONNECTOR_PROOFS_OPERATION = "machine.connector_proofs.create";
const SESSION_HANDOFFS_OPERATION = "machine.session_handoffs.create";
const CONSULTATION_DIFFS_OPERATION = "machine.consultation_diffs.create";
const SESSION_HANDOFF_GET_OPERATION = "machine.session_handoffs.get";
const SESSION_CARRY_CLAIM_OPERATION = "machine.session_carries.claim";
const SESSION_CARRY_CREATE_OPERATION = "machine.session_carries.create";
const SESSION_CARRY_COMPLETE_OPERATION = "machine.session_carries.complete";
const SESSION_CARRY_GET_OPERATION = "machine.session_carries.get";
const SESSION_CARRY_SETTLE_OPERATION = "machine.session_carries.settle";
const RECEIVING_KEYS_CREATE_OPERATION = "machine.receiving_keys.create";
const RECEIVING_KEYS_LIST_OPERATION = "machine.receiving_keys.list";
const AUTH_LOGINS_OPERATION = "machine.auth_logins.list";
const AUTH_REPORTS_OPERATION = "machine.auth_reports.create";
const CLOUD_SETUPS_OPERATION = "machine.cloud_setups.list";
const CLOUD_SETUP_REPORTS_OPERATION = "machine.cloud_setup_reports.create";
const RUNTIME_UPDATES_OPERATION = "machine.runtime_updates.create";
const NDF_SETTING_REPORTS_OPERATION = "machine.ndf_setting_reports.create";
const NDF_SETTINGS_OPERATION = "machine.ndf_settings.list";
const NDF_SETTING_RESULTS_OPERATION = "machine.ndf_setting_results.create";
const SECRET_SCANS_OPERATION = "machine.secret_scans.list";
const SECRET_SCAN_RESULTS_OPERATION = "machine.secret_scans.update";
const SECRET_TRANSFERS_OPERATION = "machine.secret_transfers.list";
const SECRET_TRANSFER_DELIVER_OPERATION = "machine.secret_transfers.deliver";
const SECRET_TRANSFER_PLANS_OPERATION = "machine.secret_transfer_plans.create";
const SECRET_CHECKS_OPERATION = "machine.secret_checks.list";
const SECRET_CHECK_RESULT_OPERATION = "machine.secret_checks.update";
const SETTING_PLANS_OPERATION = "machine.setting_plans.create";
const GITHUB_REQUESTS_OPERATION = "machine.github_requests.update";
const SESSION_MESSAGES_OPERATION = "machine.session_messages.create";
const SESSION_MESSAGE_STATUS_OPERATION = "machine.session_messages.get";
const RUN_TALK_CHUNK_OPERATION = "machine.run_talk_messages.create";
const ACCEPTANCE_TESTS_OPERATION = "machine.acceptance_tests.create";
const BROWSER_CONNECTIONS_OPERATION = "machine.browser_connections.create";
const BROWSER_CONNECTION_GET_OPERATION = "machine.browser_connections.get";
const FEATURE_USAGE_OPERATION = "machine.feature_usage.get";
const SETTINGS_BACKUP_GET_OPERATION = "machine.settings_backups.get";
const SETTINGS_BACKUP_UPDATE_OPERATION = "machine.settings_backups.update";
const DETACH_CHANGES_OPERATION = "machine.detach_changes.update";
const REGISTRATION_DELETE_OPERATION = "machine.registrations.delete";
// 最小の版より古い nd ランタイムからも受ける操作の、最小の版。古い版が自分を更新できるように、更新の受け渡しだけが使う
const ANY_VERSION = "0.0.0";

const isRegistration = (operation: string): operation is typeof REGISTRATION_CLAIM_OPERATION | typeof REGISTRATION_CONFIRM_OPERATION => operation === REGISTRATION_CLAIM_OPERATION || operation === REGISTRATION_CONFIRM_OPERATION;

// ヘッダの値（名前の大文字小文字を区別しない）。無ければ null。WebSocket の $connect の関数も使う
export function header(event: { readonly headers?: Readonly<Record<string, string | undefined>> }, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === wanted && value !== undefined) return value;
  }
  return null;
}

function bearerOf(event: HttpEvent): string {
  const value = header(event, "authorization");
  return (value === null ? null : /^Bearer\s+(\S+)$/i.exec(value)?.[1]) ?? "";
}

function reply(status: number, body: unknown, extra: Readonly<Record<string, string>> = {}): HttpResponse {
  const isProblem = status >= 400;
  return { statusCode: status, headers: { "cache-control": "no-store", "content-type": isProblem ? "application/problem+json" : "application/json", ...extra }, body: JSON.stringify(body) };
}

const problem = (status: number, reason: string | null, extra: Readonly<Record<string, string>> = {}, more: Record<string, unknown> = {}): HttpResponse =>
  reply(status, { type: "about:blank", status, ...(reason === null ? {} : { reason }), ...more }, extra);

// 要求の URL（proof の htu）。API の URL が分かればそれを、無ければ Host ヘッダから組む
function urlOf(event: HttpEvent, apiUrl: string | null): string {
  if (apiUrl !== null) return `${apiUrl.replace(/\/+$/, "")}${event.rawPath}`;
  return `https://${header(event, "host") ?? ""}${event.rawPath}`;
}

export function createMachineHandler(deps: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes): (event: HttpEvent) => Promise<HttpResponse> {
  // 実行環境ごとに 1 回だけ、最初の要求で残す。起点（api-fn.ts）は WebSocket・定期ジョブ・通知の関数にも束ねられ、
  // 読み込みのときに残すと、フロントの URL を使わない関数のログにも出る
  let webOriginReported = deps.webOrigin !== null;
  return (event) => meterReads(async (readUnits) => {
    const requestId = event.requestContext.requestId;
    const log = deps.logFor({ request_id: requestId, fn: FN, endpoint: "machine" });
    if (!webOriginReported) {
      webOriginReported = true;
      log.error("フロントの URL の環境変数が無いか形が違うので、共有文書の置き場を伝えられない", { env: API_ENV_NAMES.webOrigin });
    }
    const called = operationByRoute(event.rawPath);
    const operation = called?.name ?? null;
    const response = await withStateChangeLog(log.child({ operation }), () => handle(event, deps, local, approvals, log)).catch((error: unknown) => {
      const cause = error instanceof Error && error.cause instanceof Error ? { cause: error.cause.name } : {};
      log.error("エンドポイント machine の処理が投げた", { operation, error: error instanceof Error ? error.name : "unknown", ...cause });
      // nd ランタイムは 5xx を同じ中身で送り直し、4xx を送り直さない
      return isContentRejected(error) ? problem(422, "content_rejected") : problem(503, "unavailable");
    });
    await flushAudits(deps.db, deps.clock, log);
    const units = readUnits();
    // 結果の語は、振り分けの終わりの行と同じ（要求全体を断ったか失敗したら rejected）
    const read = { operation, access: called?.access ?? null, outcome: response.statusCode < 400 ? "ok" : "rejected", status: response.statusCode, read_units: units, ...writtenOf() };
    const warning = readWarningOf(units);
    if (warning !== null) log.warn("手元のマシンの要求を終えた", { ...read, ...warning });
    else log.info("手元のマシンの要求を終えた", read);
    return await signed(event, response, deps, log);
  });
}

// 拒む応答も含めて、応答に署名のヘッダを足す。署名できなければ、そのまま返す（検証する nd ランタイムは受けずに送り直し、検証を知らない版は動き続ける）
async function signed(event: HttpEvent, response: HttpResponse, deps: MachineEndpointDeps, log: Logger): Promise<HttpResponse> {
  const requestNonce = header(event, REQUEST_NONCE_HEADER);
  if (deps.signResponse === undefined || requestNonce === null) return response;
  try {
    const added = await deps.signResponse({ url: urlOf(event, deps.apiUrl), requestNonce, status: response.statusCode, body: Buffer.from(response.body, "utf8"), header: (name) => header(response, name) });
    return { ...response, headers: { ...response.headers, ...added } };
  } catch (error) {
    log.error("応答に署名できない", { error: error instanceof Error ? error.name : "unknown" });
    return response;
  }
}

function requestBody(event: HttpEvent): Uint8Array {
  return event.body === undefined ? new Uint8Array() : Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
}

// token か proof の照合で拒んだ要求
function unauthorized(refused: Exclude<Awaited<ReturnType<typeof authenticateMachine>>, MachineAuthChecked>, log: Logger): HttpResponse {
  log.warn("手元のマシンの要求を拒んだ", { row: refused.row, reason: refused.reason, ...(refused.principal === null ? {} : { machine_id: refused.principal.machineId }) });
  return problem(401, refused.reason, refused.nonce === undefined ? {} : { [DPOP_NONCE_HEADER]: refused.nonce }, refused.detail === undefined ? {} : { detail: refused.detail });
}

async function handle(event: HttpEvent, deps: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes, log: Logger): Promise<HttpResponse> {
  const requestId = event.requestContext.requestId;
  const operation = operationByRoute(event.rawPath)?.name;
  if (operation === undefined || !(isRegistration(operation) || operation === HEARTBEAT_OPERATION || EXCHANGES.has(operation))) return problem(404, null);
  if (event.requestContext.http.method.toUpperCase() !== "POST") return problem(405, null);

  // 版は token と proof より先に見る。古い nd ランタイムの要求は読まずに 426 を返し、何も書かない
  const version = checkRuntimeVersion(header(event, RUNTIME_VERSION_HEADER) ?? undefined, operation === RUNTIME_UPDATES_OPERATION ? ANY_VERSION : deps.limits.minRuntimeVersion);
  if (!version.ok) {
    log.warn("nd ランタイムの版が古い", { min_version: version.minVersion });
    return problem(426, "runtime_outdated", { [RUNTIME_MIN_VERSION_HEADER]: version.minVersion }, { min_version: version.minVersion });
  }

  const body = requestBody(event);
  const runtime = runtimeFacts(version.version, header(event, RUNTIME_FEATURES_HEADER));
  // コマンド 1 つの登録は token を持つ前の要求。登録コードと、それに結んだ proof で照合する（registrations.ts）
  if (isRegistration(operation)) {
    const result = await registrationRequest({ operation, code: bearerOf(event), proof: header(event, "dpop"), url: urlOf(event, deps.apiUrl), body, requestNonce: header(event, REQUEST_NONCE_HEADER), requestId, log }, deps);
    return reply(result.status, result.body);
  }
  return authenticatedRequest(event, { operation, body, runtime, deps, local, approvals, log });
}

type AuthenticatedInput = Pick<Exchange, "operation" | "runtime" | "deps" | "local" | "approvals" | "log"> & { readonly body: Uint8Array };

// 拒む応答（problem）の理由のコード
const reasonsOf = (response: HttpResponse): readonly string[] => {
  const { reason } = JSON.parse(response.body) as { readonly reason?: string };
  return reason === undefined ? [] : [reason];
};

// token を持つ要求。照合を通った後に断ったら、どの理由でも持ち主の操作の記録に残す
async function authenticatedRequest(event: HttpEvent, request: AuthenticatedInput): Promise<HttpResponse> {
  const { operation, body, deps, log } = request;
  const requestId = event.requestContext.requestId;
  const auth = await authenticateMachine(
    { token: bearerOf(event), proof: header(event, "dpop"), method: "POST", url: urlOf(event, deps.apiUrl), body, requestNonce: header(event, REQUEST_NONCE_HEADER), requestId, operation, log },
    deps,
  );
  if (!auth.ok) return unauthorized(auth, log);
  const response = await acceptedRequest(requestId, request, auth);
  if (response.statusCode >= 400) await recordRefusal(deps, auth, { requestId, operation, status: response.statusCode, reasons: reasonsOf(response) }, log);
  return response;
}

// 照合を通った要求。要求の数 → 本文の形 → 操作ごとの処理
async function acceptedRequest(requestId: string, request: AuthenticatedInput, auth: MachineAuthChecked): Promise<HttpResponse> {
  const { operation, body, deps, log } = request;
  // 要求の数は、照合の後、マシンの行を読む前に見る。上限に達した要求は何も書かない（jti も記さない）
  const nowMs = deps.clock.epochMs();
  const rate = judgeRequestRate(auth.check, nowMs, deps.limits.maxRequestsPerMinute);
  if (!rate.ok) {
    log.warn("要求の数が上限に達した", { machine_id: auth.machineId, reason: "request_limit" });
    return problem(429, "request_limit", { "retry-after": String(rate.retryAfterSeconds) });
  }

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return problem(400, "body_not_json");
  }

  // 渡したシークレットと証明の ID を記録に残す操作は、記録の行に足す
  const audited = (more: Partial<AuditMore>) => ({ userId: auth.userId, machineId: auth.machineId, requestId, operation, status: 200, reasons: [], outcome: "ok" as const, ...more });
  const auditOf = (more: Partial<AuditMore> = {}): TransactItem => machineAuditItem(deps, audited(more));
  const ownAudit = (more: Partial<AuditMore> = {}): readonly TransactItem[] => keptMachineAudit(deps, audited(more));
  const given = { operation, auth, json, deps, local: request.local, approvals: request.approvals, runtime: request.runtime, rate: rate.patch, ownAudit, auditOf, log, nowMs };
  // 最も多い、マシンの値を使わない要求では、マシンの行を読まない
  if (operation === INPUTS_OPERATION) return inputsList(given);
  if (operation === HEARTBEAT_OPERATION) return heartbeatExchange(given);
  const loaded = await withMachine(auth, deps, log);
  if (loaded === null) return problem(401, "machine_deleted");
  const exchange = EXCHANGES.get(operation);
  return exchange === undefined ? problem(404, null) : exchange({ ...given, auth: loaded });
}

// 照合を終えた 1 つの要求と、その処理に要るもの
type Exchange = {
  readonly operation: string;
  readonly auth: MachineAuthOk;
  readonly json: unknown;
  readonly deps: MachineEndpointDeps;
  readonly local: LocalMachineRoutes;
  readonly approvals: ApprovalMachineRoutes;
  readonly runtime: RuntimeFacts;
  readonly rate: RatePatch;
  // 要求そのものの記録。残さないと決まった要求（成功した定期の通信）では空
  readonly ownAudit: (more?: Partial<AuditMore>) => readonly TransactItem[];
  // 要求の中で行った別の操作や、要素ごとの記録。いつも残す
  readonly auditOf: (more?: Partial<AuditMore>) => TransactItem;
  readonly log: Logger;
  readonly nowMs: number;
};
// マシンの行をまだ読んでいない要求
type CheckedExchange = Omit<Exchange, "auth"> & { readonly auth: MachineAuthChecked };
// operation は、要求の操作と別の操作を記録するとき（ハートビートを受けて会話へ自動で対処を頼んだ文など）
// conversationRole と itemIndex は、バトラーかオーガナイザーが捌いた返しの要素ごとの行。system は、サーバーが自分で行ったこと（前の答えの送り直し）の行
type AuditMore = { readonly reasons: readonly string[]; readonly targetIds: Readonly<Record<string, unknown>>; readonly operation: string; readonly conversationRole: "organizer" | "butler"; readonly itemIndex: number; readonly projectId: Id<"prj">; readonly system: MachineAudit["system"]; readonly github: AuditGithub; readonly browser: AuditBrowser; readonly placedPlugins: AuditPlacedPlugins };

// 要求の照合と記録を writes と 1 回のトランザクションで確定させてから、bodyOf の値に要求の間隔を足して返す。set は、要求の数に重ねてマシンの行に書く列
async function commitAndReply(
  exchange: Exchange,
  writes: readonly TransactItem[],
  bodyOf: () => Promise<Record<string, unknown>>,
  set: Readonly<Record<string, unknown>> = {},
): Promise<HttpResponse> {
  const { auth, deps, rate, log, nowMs } = exchange;
  return replyAfter(exchange, await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", moves: auth.moves, set: { ...rate, ...set }, rotation: "promote", advanceNonce: true }, writes, log), bodyOf);
}

// 確定の結果を応答にする。bodyOf は確定した後にだけ呼ぶ
async function replyAfter({ auth, deps, local, log, nowMs }: CheckedExchange, outcome: Awaited<ReturnType<typeof commitMachineRequest>>, bodyOf: () => Promise<Record<string, unknown>>): Promise<HttpResponse> {
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  const body = await bodyOf();
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs, log);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// 変わっていない回は、マシンの行を読まずに短い道で終える
async function heartbeatExchange(exchange: CheckedExchange): Promise<HttpResponse> {
  const { auth, json, deps, log } = exchange;
  const { data } = heartbeatRequest.safeParse(json);
  if (data === undefined) return problem(400, "body_invalid");
  const request = withTopRemaining(data);
  const checked: CheckedBeat = { ...exchange, request };
  const path = await chooseHeartbeatPath(checked);
  if (path.kind === "short") return heartbeatReply(exchange, await shortHeartbeat(checked, path));
  const loaded = await withMachine(auth, deps, log);
  if (loaded === null) return problem(401, "machine_deleted");
  const { local, approvals, runtime, rate, ownAudit, auditOf } = exchange;
  // キューの失敗を会話へ自動で頼んだ文と、案内した PC がつながった知らせは、会話の文を作る操作（入口は手元のマシン）として 1 行ずつ残す（#1084）
  const askAudit = (targetIds: Readonly<Record<string, unknown>>) => auditOf({ operation: "local_inputs.create", targetIds });
  return heartbeatReply(exchange, await heartbeatsCreate(loaded, request, path, deps, local, approvals, { runtime, rate, ownAudit, askAudit, log }));
}

function heartbeatReply({ auth, deps }: CheckedExchange, result: HeartbeatResult): HttpResponse | Promise<HttpResponse> {
  if (result.kind === "invalid") return problem(400, "body_invalid");
  // 受けたことは「手元のマシンの要求を終えた」の行が表すので、ここではログを足さない（docs/nd-factory/detail/cost.md の「ログの量」）
  if (result.kind === "ok") return reply(200, result.body, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
  return conflictResponse(deps, auth);
}

// チャンクの受け取り。local.messagesCreate が返した書き込みを、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる。
// 保存の量の上限では、チャンクもマシンの行も書かずに 429 storage_limit（jti も記さない）。token は送った未使用の値を使ったときだけ使用中へ上げる
async function chunksCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const result = await local.messagesCreate(deps.db, { machineId: auth.machineId, machine: auth.row, body: json, nowMs, maxStoredBytes: deps.limits.maxStoredBytes, log });
  if (result.kind === "invalid") return problem(400, "body_invalid");
  if (result.kind === "limited") return problem(429, "storage_limit", { "retry-after": String(result.retryAfterSeconds) });
  return commitAndReply(exchange, [...result.writes, ...ownAudit()], async () => ({ results: result.results, inputs: [] }), result.machineSet);
}

// 実行の会話の会話ログのチャンクの受け取り（#1458）。受けるチャンクの書き込みを、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる。
// 保存の量の上限では、手元の会話のチャンクと同じく、どちらも書かずに 429 storage_limit。本文は記録とログに出さない
async function runTalkChunkCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const result = await local.runTalkChunkCreate(deps.db, auth.row, json, nowMs, deps.limits.maxStoredBytes);
  if (result.kind === "invalid") return problem(400, "body_invalid");
  if (result.kind === "limited") return problem(429, "storage_limit", { "retry-after": String(result.retryAfterSeconds) });
  log.info("実行の会話のチャンクを受けた", { machine_id: auth.machineId, result: result.result.result });
  return commitAndReply(exchange, [...result.writes, ...ownAudit()], async () => result.result, result.machineSet);
}

// 手元の入力の受け渡し。一覧は渡す入力を返し、結果は入力の状態の書き込みをマシンの行の照合の書き込みと 1 回のトランザクションで確定させる
async function inputsList(exchange: CheckedExchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, rate, ownAudit, log, nowMs } = exchange;
  const listed = await local.inputsList(deps.db, auth.machineId, json, nowMs, supportsFeature(runtime, "images"), supportsFeature(runtime, "message_cancel"));
  if (listed === null) return problem(400, "body_invalid");
  return replyAfter(exchange, await commitUnchanged(deps, auth, { nowMs, set: rate, rotation: "promote", advanceNonce: true }, ownAudit(), log), async () => listed);
}

// 束で送る操作の受け口に渡すもの（#3829）。request は形の正しい件だけの要求、reasons は断った件の理由（要求の記録に残す）、
// reply は通した件の結果の間に断った件の結果を戻した応答、positionOf は request の中の順を、送った並びの位置に直す
type BatchExchange<Request> = Exchange & { readonly request: Request; readonly reasons: readonly string[]; readonly reply: (results: readonly unknown[]) => Record<string, unknown>; readonly positionOf: (index: number) => number };

// 断った件の返し。新しい形を読めない版には、どの操作でも今読める closed で返す
const batchAnswer = (runtime: RuntimeFacts): unknown => refusalReply(runtime, "refusal_result", ITEM_INVALID, () => "closed");

// 形の誤った件だけを断り、ほかの件を handle に通す。正しい件が 1 つも無ければ、新しい形を読めない版には、これまでどおり要求ごと断る
// （closed で返すと、断ったことがその版から出した側へ届かない）
const batched =
  <Request>(schema: z.ZodType<Request>, keys: readonly [string, ...string[]], handle: (exchange: BatchExchange<Request>) => Promise<HttpResponse>, answerOf: (runtime: RuntimeFacts) => unknown = batchAnswer) =>
  async (exchange: Exchange): Promise<HttpResponse> => {
    const { auth, json, runtime, ownAudit, operation, log } = exchange;
    const isNew = supportsFeature(runtime, "refusal_result");
    const batch = readBatch(schema, json, keys);
    if (batch === null || (batch.request === null && !isNew)) return problem(400, "body_invalid");
    const bad = batch.refused.get(keys[0]) ?? [];
    const badPulls = batch.refused.get("pulls") ?? [];
    const count = bad.length + badPulls.length;
    if (count > 0) log.warn("束の中の形の誤った件を断った", { machine_id: auth.machineId, operation, reason: ITEM_INVALID.reason, items: count });
    const reasons = count > 0 ? [ITEM_INVALID.reason] : [];
    const reply = (results: readonly unknown[]): Record<string, unknown> => ({
      results: placeRefused(results, bad, answerOf(runtime)),
      ...(isNew && badPulls.length > 0 ? { refused_pulls: badPulls.map((index) => ({ ...ITEM_INVALID, index })) } : {}),
    });
    if (batch.request === null) return commitAndReply(exchange, [...ownAudit({ reasons })], async () => reply([]));
    return handle({ ...exchange, request: batch.request, reasons, reply, positionOf: (index) => bad.reduce((at, refusedAt) => (refusedAt <= at ? at + 1 : at), index) });
  };

// 人の文か回答が再開を求めたセッションに、始める指示を出す（#3599・#3834）。知らせは確定しているので、失敗しても投げず、次のハートビートで続ける。stopped は、今止まったと知らされたセッション
async function resumeWanted({ auth, deps, local, approvals, auditOf, log, nowMs }: Exchange, stopped: readonly string[] = []): Promise<void> {
  try {
    if (stopped.length > 0) await approvals.answersOnStop(deps.db, auth.row.machine_id, stopped, nowMs, log);
    await local.wantedResumes({ db: deps.db, clock: deps.clock }, auth, false, (targetIds) => auditOf({ operation: "local_inputs.create", targetIds }));
  } catch (error) {
    log.warn("人の文か回答で再開を指示できない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }
}

// 結果を確定させた後に、届け終えた入力の画像を一時置き場から消す。別のセッションから送った文が渡らなければ、送り元への知らせも同じトランザクションで残す
async function inputResultsCreate(exchange: BatchExchange<z.infer<typeof inputResultsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, local, ownAudit, auditOf, log, nowMs } = exchange;
  const recorded = await local.inputResultsCreate(deps.db, auth.machineId, request, nowMs);
  if (recorded === null) return problem(400, "body_invalid");
  const starts = await local.acceptanceDeliveredWrites(deps.db, auth.row.user_id as Id<"usr">, recorded.delivered, nowMs);
  const notices = await local.sessionMessageFailedWrites(deps.db, auth.userId, recorded.failed, deps.clock, (targetIds) => auditOf({ operation: "local_inputs.create", targetIds }));
  return commitAndReply(exchange, [...recorded.writes, ...starts, ...notices.writes, ...ownAudit({ reasons })], async () => {
    await Promise.all(notices.machineIds.map((machineId) => local.wakeForInput(deps.db, auth.userId, machineId)));
    if (recorded.hasStopped) await resumeWanted(exchange);
    // 消しそこねても、結果は確定している。残った画像は、置き場のライフサイクルが 1 日の後に消す
    await local.removeInputImages(recorded.ended).catch((error: unknown) => log.warn("届けた画像を一時置き場から消せない", { machine_id: auth.machineId, input_ids: recorded.ended.map(({ input_id }) => input_id), error: error instanceof Error ? error.name : "unknown" }));
    return reply(recorded.results);
  });
}

// 承認資料と答えの受け渡し。要求の照合と記録を先に確定させ、依頼はその後に 1 つずつ別のトランザクションで書く。
// 途中で投げたら 503 にし、マシンが同じ要求を送り直す。同じ問いへ前の答えを送り直したら、主体 system の行を依頼と同じトランザクションで残す。
// 待たせたか断ったら、理由のコードを要求の記録（プロジェクトでなくマシンの持ち主の記録）に残す（リポジトリの名前は書かない）。前の版には、今読める形で返す
async function approvalsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, approvals, ownAudit, auditOf, log, runtime } = exchange;
  const request = approvalRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const resent: ResentAudit = ({ approvalId, projectId, ownerId, reasons }) => auditOf({ system: { projectId, ownerId }, targetIds: { approval_id: approvalId }, reasons });
  const checked = await approvals.check(deps.db, auth.row, request.data);
  const reasons = checked.answer === null || checked.answer.result === "closed" ? [] : [checked.answer.reason];
  return commitAndReply(exchange, [...ownAudit({ reasons })], async () => {
    const created = await approvals.create(deps.db, auth.row, request.data, checked, { clock: deps.clock, log, resent });
    // 待たせている依頼は残っているので、前の版は受けたものとして待ち続けてよい
    return created === "recorded" ? { result: created } : refusalReply(runtime, "approval_refusals", created, ({ result }) => ({ result: result === "held" ? "recorded" : "closed" }));
  });
}

async function approvalAnswersList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, approvals, ownAudit, log, runtime } = exchange;
  if (!approvalAnswersRequest.safeParse(json).success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], async () => ({ answers: await approvals.answers(deps.db, auth.machineId, { answeredAt: supportsFeature(runtime, "approval_evidence"), revision: supportsFeature(runtime, "ask_revision") }, deps.clock.epochMs(), log) }));
}

async function approvalAnswerResultsCreate(exchange: BatchExchange<z.infer<typeof approvalAnswerResultsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, approvals, ownAudit, log, nowMs } = exchange;
  return commitAndReply(exchange, [...ownAudit({ reasons })], async () => {
    const results: ("recorded" | "closed")[] = [];
    for (const result of request.results) results.push(await approvals.answerFailed(deps.db, auth.row.machine_id, result, new Date(nowMs).toISOString(), log));
    return reply(results);
  });
}

// バトラーかオーガナイザーの返し（#1385・#1445）。承認と同じく、要求の照合と記録を先に確定させ、依頼はその後に 1 件ずつ書く。
// 当てた返しは、返した者（バトラーかオーガナイザー）を主体に添えて要素ごとに記録に残し、オーガナイザーへ知らせた文は会話の文を作る操作として残す
async function approvalTriagesCreate(exchange: BatchExchange<z.infer<typeof approvalTriagesRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons: refusedReasons, reply, positionOf, deps, approvals, ownAudit, auditOf, log, runtime } = exchange;
  const context = {
    clock: deps.clock,
    log,
    audit: ({ by, targetIds, index, reasons = [] }: Parameters<TriageContext["audit"]>[0]) => auditOf({ ...(by === undefined ? {} : { conversationRole: by }), targetIds, itemIndex: positionOf(index), reasons }),
    ask: { clock: deps.clock, audit: (targetIds: Readonly<Record<string, unknown>>) => auditOf({ operation: "local_inputs.create", targetIds }) },
  };
  return commitAndReply(exchange, [...ownAudit({ reasons: refusedReasons })], async () => {
    const results = await approvals.triages(deps.db, auth.row, request.triages, context);
    return reply(results.map((one) => (one.result === "held" ? refusalReply(runtime, "approval_refusals", one, () => refused(409, "triage_closed")) : one)));
  });
}

// セッションのコンテナの指示と知らせの受け渡し。承認と同じく、要求の照合と記録を先に確定させ、行はその後に 1 つずつ書く
async function sessionInstructionsList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, nowMs } = exchange;
  const asked = sessionInstructionsRequest.safeParse(json);
  if (!asked.success) return problem(400, "body_invalid");
  const { teams, secrets, consultations, runs, clis, cloud_tokens: cloudTokens, handoffs, languages, editors, terminals, browsers, handovers, materials, forces, machine_statuses: machineStatuses } = asked.data;
  return commitAndReply(exchange, [...ownAudit()], async () => {
    const withExtension = supportsFeature(runtime, "context_extension") && (await deps.featureFlags?.isOn("context_extension", auth.userId)) === true;
    const withPauses = supportsFeature(runtime, "pause") && (await deps.featureFlags?.isOn("session_pause", auth.userId)) === true;
    const instructions = await local.sessionInstructions(deps.db, auth.row, { withRestarts: supportsFeature(runtime, "local_environment"), withTeams: teams === true, withSecrets: secrets === true, withConsultations: consultations === true, withRuns: runs === true, withClis: clis === true, withCloudTokens: cloudTokens === true, withHandoffs: handoffs === true, withLanguages: languages === true, withHandovers: handovers === true, withMaterials: materials === true, withForces: forces === true, withExtension, withPauses, withMoves: supportsFeature(runtime, "session_move"), nowMs });
    // nd ランタイム用の接続チケットは応答にだけ載せる（操作の記録とログには出さない）
    return { ...instructions, ...(editors === true ? { editors: await local.editorInstructions(deps.db, { machine_id: auth.machineId, ...runtime }, nowMs) } : {}), ...(terminals === true ? { terminals: await local.terminalInstructions(deps.db, auth.machineId) } : {}), ...(browsers === true ? { browsers: await local.browserInstructions(deps.db, auth.machineId, nowMs) } : {}), ...(machineStatuses === true ? { machine_statuses: await local.machineStatusInstructions(deps.db, auth.machineId, nowMs) } : {}) };
  });
}

async function sessionReportsCreate(exchange: BatchExchange<z.infer<typeof sessionReportsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, local, ownAudit, auditOf, nowMs, log } = exchange;
  // 後から渡したシークレットを会話へ知らせた文は、会話の文を作る操作として 1 行ずつ残す（ハートビートの自動の依頼と同じ）
  const notice = { userId: auth.userId, clock: deps.clock, audit: (targetIds: Readonly<Record<string, unknown>>) => auditOf({ operation: "local_inputs.create", targetIds }) };
  return commitAndReply(exchange, [...ownAudit({ reasons })], async () => {
    const results = await local.sessionReportsCreate(deps.db, auth.machineId, request.reports, nowMs, notice, log);
    const stopped = request.reports.filter(({ kind }) => kind === "stopped").map(({ session_id }) => session_id);
    if (stopped.length > 0) await resumeWanted(exchange, stopped);
    return reply(results);
  });
}

// セッションに渡すシークレットと、クラウドの 1 時間の証明と、ミッションの証明と、コネクタの証明。渡した記録と要求の照合を 1 回のトランザクションで確定させてから、包んだ値を返す。
// 渡せないときは、理由を返さずに null を返す。本文はログに出さない
type Sealed = { readonly ok: true; readonly sealed: SealedSecrets; readonly auditIds: Readonly<Record<string, unknown>>; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly refusal: string };

async function sealFor({ operation, auth, json, deps, local, runtime, nowMs }: Exchange): Promise<{ readonly sessionId: string; readonly sealed: Sealed; readonly revision?: number; readonly nextAfter?: string | undefined } | null> {
  if (operation === CLOUD_TOKENS_OPERATION) {
    const request = cloudTokensRequest.safeParse(json);
    if (!request.success) return null;
    const issued = await local.issueCloudTokens(deps.db, auth.row, request.data, nowMs);
    return { sessionId: request.data.session_id, sealed: issued.ok ? { ...issued, writes: [] } : issued };
  }
  if (operation === MISSION_TOKENS_OPERATION) {
    const request = missionTokensRequest.safeParse(json);
    if (!request.success) return null;
    if (!supportsFeature(runtime, "mission_token")) return { sessionId: request.data.session_id, sealed: { ok: false, refusal: "runtime_unsupported" } };
    const issued = await local.issueMissionToken(deps.db, auth.row, request.data, nowMs);
    return { sessionId: request.data.session_id, sealed: issued.ok ? { ...issued, auditIds: {} } : issued };
  }
  if (operation === CONNECTOR_PROOFS_OPERATION) {
    const request = connectorProofsRequest.safeParse(json);
    if (!request.success) return null;
    const issued = await local.issueConnectorProof(deps.db, auth.row, request.data, nowMs);
    return { sessionId: request.data.session_id, sealed: issued.ok ? { ...issued, auditIds: {} } : issued };
  }
  const request = sessionSecretsRequest.safeParse(json);
  if (!request.success) return null;
  const delivered = await local.deliverSecrets(deps.db, auth.row, request.data, nowMs);
  return { sessionId: request.data.session_id, sealed: delivered.ok ? { ...delivered, auditIds: { secret_ids: delivered.secretIds } } : delivered, ...(delivered.ok ? { revision: delivered.revision, nextAfter: delivered.nextAfter } : {}) };
}

// 渡せなかったときの、操作の記録の理由とログの文
const SEALED_REFUSALS: Readonly<Record<string, { readonly reason: string; readonly message: string }>> = {
  [SESSION_SECRETS_OPERATION]: { reason: "secrets_unavailable", message: "シークレットを渡さない" },
  [CLOUD_TOKENS_OPERATION]: { reason: "cloud_tokens_unavailable", message: "クラウドの証明を渡さない" },
  [MISSION_TOKENS_OPERATION]: { reason: "mission_token_unavailable", message: "ミッションの証明を渡さない" },
  [CONNECTOR_PROOFS_OPERATION]: { reason: "connector_proof_unavailable", message: "コネクタの証明を渡さない" },
};

async function sealedExchange(exchange: Exchange): Promise<HttpResponse> {
  const answer = await sealFor(exchange);
  if (answer === null) return problem(400, "body_invalid");
  const { auth, ownAudit, log } = exchange;
  const { sessionId: session_id, sealed } = answer;
  const refusal = SEALED_REFUSALS[exchange.operation];
  if (refusal === undefined) throw new Error(`包んで渡す操作でない: ${exchange.operation}`);
  const audit = ownAudit(sealed.ok ? { targetIds: { session_id, ...sealed.auditIds } } : { targetIds: { session_id }, reasons: [refusal.reason] });
  return commitAndReply(exchange, [...(sealed.ok ? sealed.writes : []), ...audit], async () => {
    if (!sealed.ok) log.warn(refusal.message, { machine_id: auth.machineId, session_id, reason: sealed.refusal });
    return { sealed: sealed.ok ? sealed.sealed : null, ...(answer.revision === undefined ? {} : { revision: answer.revision }), ...(answer.nextAfter === undefined ? {} : { next_after: answer.nextAfter }) };
  });
}

// 持ち主に効くトグルが On のときだけ渡す。Off なら、証明の行に触れる前に断る
const sealedWhenOn =
  (flag: FeatureFlagName) =>
  async (exchange: Exchange): Promise<HttpResponse> =>
    (await exchange.deps.featureFlags?.isOn(flag, exchange.auth.userId)) === true ? sealedExchange(exchange) : problem(404, "feature_disabled");

// 引継ぎ文書の写しの受け取り（#1162）。要求の照合と記録を先に確定させ、写しはその後に 1 行ずつ書く。本文はログに出さない
async function sessionHandoffsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, nowMs } = exchange;
  const request = sessionHandoffsRequest.safeParse(json);
  if (!request.success || !local.handoffsConsistent(request.data.handoffs)) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id: request.data.session_id } })], async () => {
    const received = await local.sessionHandoffsCreate(deps.db, auth.machineId, request.data, nowMs);
    // 登録しているリポジトリの文書は書き終えているので、前の版には受けたと返す
    return received.result === "reduced" ? refusalReply(runtime, "handoff_refusals", received, () => ({ result: "recorded" })) : received;
  });
}

// 相談の push していない差分の受け取り（#819）。要求の照合と記録を先に確定させ、差分はその後に書く。本文とパスはログと記録に出さない
async function consultationDiffsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  const request = consultationDiffsRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id: request.data.session_id } })], async () => ({ result: await local.consultationDiffsCreate(deps.db, auth.row, request.data, nowMs) }));
}

// 始める途中のセッションへ、選ばれた引継ぎ文書を渡す。どのセッションの文書をどのセッションへ渡したかを記録に残し、本文は残さない。
// 渡せなければ、理由を返さずに null を返す
async function sessionHandoffGet(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const request = sessionHandoffGetRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id } = request.data;
  const handed = await local.sessionHandoffGet(deps.db, auth.row, request.data, nowMs);
  const audit = ownAudit(handed === null ? { targetIds: { session_id }, reasons: ["handoff_unavailable"] } : { targetIds: { session_id, from_session_id: handed.fromSessionId, name: handed.handoff.name } });
  return commitAndReply(exchange, [...audit], async () => {
    if (handed === null) log.warn("引継ぎ文書を渡さない", { machine_id: auth.machineId, session_id });
    return { handoff: handed?.handoff ?? null };
  });
}

// Claude Code を起こす直前の確かめ（session-move.md の「2 台で動かさない守り」）。元の行を移動済みにする書き込みを、要求の照合と 1 回のトランザクションで確定させてから返す。
// 並んだ書き込みに外れたら 409 で、nd ランタイムが送り直す
async function sessionCarryClaim(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const request = sessionCarryClaimRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id } = request.data;
  const claim = await local.claimSession(deps.db, auth.machineId, request.data, new Date(nowMs).toISOString());
  if (claim === null) return problem(404, "not_found");
  const { result, writes } = claim;
  return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { session_id }, reasons: result === "closed" ? ["claim_closed"] : [] })], async () => {
    if (result === "closed") log.warn("セッションを起こさせない", { machine_id: auth.machineId, session_id });
    return { result };
  });
}

// 再開用のコピーの受け渡し（session-move.md の「コピーの受け渡し」）。行の書き込みを要求の照合と 1 回のトランザクションで確定させてから、置き場の中身を消す。
// 署名した URL は応答にだけ載せ、ログにも操作の記録にも出さない
const sessionCarryExchange =
  <S extends z.ZodType<{ readonly session_id: string }>>(schema: S, answer: (exchange: Exchange, request: z.infer<S>) => Promise<CarryAnswer>) =>
  async (exchange: Exchange): Promise<HttpResponse> => {
    const { auth, json, ownAudit, log, operation } = exchange;
    const request = schema.safeParse(json);
    if (!request.success) return problem(400, "body_invalid");
    const answered = await answer(exchange, request.data);
    if ("refused" in answered) return problem(404, answered.refused);
    const { session_id } = request.data;
    const { body, writes, afterCommit } = answered;
    const closed = body.result === "closed";
    return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { session_id }, reasons: closed ? ["carry_closed"] : [] })], async () => {
      log.info("再開用のコピーの受け渡しを受けた", { machine_id: auth.machineId, session_id, operation, result: body.result });
      await afterCommit?.();
      return body;
    });
  };

// 受け取りキーの公開鍵の登録と読み出し（machine-security.md の「受け取りキー」）
const movesSessions = async ({ auth, deps }: Exchange): Promise<boolean> => (await deps.featureFlags?.isOn("session_move", auth.userId)) === true;

async function receivingKeysCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, ownAudit, nowMs } = exchange;
  const request = receivingKeysCreateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  if (!(await movesSessions(exchange))) return problem(404, "feature_disabled");
  const write = await receivingKeyWrite(deps.db, auth.row, request.data.signed_key, new Date(nowMs).toISOString());
  if (write === null) return problem(400, "body_invalid");
  return commitAndReply(exchange, [write, ...ownAudit()], async () => ({ result: "recorded" }));
}

async function receivingKeysList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, ownAudit } = exchange;
  if (!receivingKeysListRequest.safeParse(json).success) return problem(400, "body_invalid");
  if (!(await movesSessions(exchange))) return problem(404, "feature_disabled");
  return commitAndReply(exchange, [...ownAudit()], async () => ({ keys: await otherReceivingKeys(deps.db, auth.row) }));
}

// NDF の認証のログインの受け渡し。セッションのコンテナと同じく、要求の照合と記録を先に確定させ、行はその後に 1 つずつ書く。
// 応答の暗号文はマシンだけが開ける。本文はログに出さない
async function authLoginsList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  const asked = authLoginsRequest.safeParse(json);
  if (!asked.success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], () => local.authLoginsList(deps.db, auth.machineId, nowMs, asked.data.removals === true));
}

async function authReportsCreate(exchange: BatchExchange<z.infer<typeof authReportsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, local, ownAudit, nowMs } = exchange;
  return commitAndReply(exchange, [...ownAudit({ reasons })], async () => reply((await local.authReportsCreate(deps.db, auth.machineId, request, nowMs)) ?? []));
}

// クラウドの自動設定の指示の受け渡しと、知らせの受け取り（secrets.md の「自動設定の PC の経路」）。知らせの書き込みは、要求の照合と記録と 1 回のトランザクションで確定させ、
// 連携を変えたのに記録が無いことを起こさない。知らせの中身は、ログにも操作の記録にも出さない
const setsUpClouds = async ({ auth, deps }: Exchange): Promise<boolean> => (await deps.featureFlags?.isOn("cloud_setup", auth.userId)) === true;

async function cloudSetupsList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  if (!cloudSetupsRequest.safeParse(json).success) return problem(400, "body_invalid");
  if (!(await setsUpClouds(exchange))) return problem(404, "feature_disabled");
  const setups = await local.cloudSetupsList(deps.db, auth.row, nowMs);
  return commitAndReply(exchange, [...ownAudit({ targetIds: { setup_ids: setups.map(({ setup_id }) => setup_id) } })], async () => ({ setups }));
}

async function cloudSetupReportsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, auditOf, log, nowMs } = exchange;
  const request = cloudSetupReportRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  if (!(await setsUpClouds(exchange))) return problem(404, "feature_disabled");
  const { setup_id, kind } = request.data;
  const { result, writes, isSaved, audit } = await local.cloudSetupReport(deps.db, auth.row, request.data, nowMs);
  const reason = result === "recorded" ? undefined : result.reason;
  const more = { ...audit, reasons: reason === undefined ? [] : [reason] };
  return commitAndReply(exchange, [...writes, ...(isSaved ? [auditOf(more)] : ownAudit(more))], async () => {
    log.info("クラウドの自動設定の知らせを受けた", { machine_id: auth.machineId, setup_id, kind, ...(reason === undefined ? {} : { reason }) });
    return { result };
  });
}

// PC の認証情報を探す依頼の受け渡しと、候補の受け取り。要求の照合と記録を先に確定させ、行はその後に 1 つずつ書く。
// 候補の名前と場所は、ログにも操作の記録にも出さない（記録に残すのは依頼の ID だけ）
async function secretScansList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  if (!secretScansRequest.safeParse(json).success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], () => local.secretScansList(deps.db, auth.machineId, nowMs));
}

async function secretScanResultsCreate(exchange: BatchExchange<z.infer<typeof secretScanResultsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, local, ownAudit, nowMs } = exchange;
  return commitAndReply(exchange, [...ownAudit({ targetIds: { scan_ids: request.scans.map((scan) => scan.scan_id) }, reasons })], async () => reply(await local.secretScansUpdate(deps.db, auth.machineId, request, nowMs)));
}

// 「ndf-home」のセッションの中のコマンドが探した候補と、AI が書いた案の受け取り（secret-transfer.md の「相談しながら送る」）。要求の照合と記録を先に確定させ、
// 行はその後に書く。ミッションのセッションでは、案を残さずにその場で転送を始め、転送の ID を同じ要求の 2 行目の記録に残す。ほかのセッションでは、案を受けたら会話へ 1 行を送り、
// 会話の文を作る操作として記録に残す。名前と場所はログにも操作の記録にも出さない
async function secretTransferPlansCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, auditOf, log, nowMs } = exchange;
  const request = secretTransferPlanRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id } = request.data;
  const writing = { clock: deps.clock, webOrigin: deps.webOrigin, direct: supportsFeature(runtime, "direct_transfer"), audit: auditOf };
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id } })], async () => {
    const result = await local.secretTransferPlansCreate(deps.db, auth.row, request.data, nowMs, writing);
    log.info("PC の認証情報の転送の案を受けた", { machine_id: auth.machineId, session_id, result: result.result, ...(result.result === "refused" ? { reason: result.reason } : { scan_id: result.scan_id }), ...(result.result === "transferred" ? { transfer_id: result.transfer_id } : {}), candidates: request.data.candidates.length, entries: request.data.entries.length });
    return { result };
  });
}

// セッションの、今の設定の読み出しと設定の案の受け取り（setting-plans.md の「設定の案」）。要求の照合と記録を先に確定させ、行はその後に書く。
// 変更の中身は、ログにも操作の記録にも出さない
async function settingPlansCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, auditOf, log } = exchange;
  const request = settingPlanRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id, changes, role = "other", mode } = request.data;
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id } })], async () => {
    const result = await local.settingPlansCreate(deps.db, deps.clock, auth.row, request.data, auditOf, { detailed: supportsFeature(runtime, "current_settings"), project: supportsFeature(runtime, "session_settings"), held: supportsFeature(runtime, "held_secrets") });
    const outcome = {
      ...("reason" in result ? { reason: result.reason } : {}),
      ...("plan_id" in result ? { plan_id: result.plan_id } : {}),
      ...("changed" in result ? { change_ids: result.changed.map(({ change_id }) => change_id) } : {}),
    };
    log.info("設定の案を受けた", { machine_id: auth.machineId, session_id, result: result.result, kinds: changes.map((change) => change.kind), role, ...(mode === undefined ? {} : { mode }), ...outcome });
    return { result };
  });
}

// GitHub の仲立ちの依頼・結果・扱った書き込みの受け取りと、本人の答えの受け渡し（detail/work-repository.md の「GitHub の仲立ち」）。扱った書き込みは、
// 要求の照合と一緒に 1 件ずつ操作の記録に残す。残すのは宛先のリポジトリの ID・種類・結果だけで、名前と文はログにも記録にも出さない
async function githubRequestsUpdate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, auditOf, log, nowMs } = exchange;
  const request = githubRequestsRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { asks, results, writes } = request.data;
  const audits = writes.map(({ session_id, ...github }, itemIndex) => auditOf({ targetIds: { session_id }, itemIndex, github }));
  const notice = { clock: deps.clock, audit: (targetIds: Readonly<Record<string, unknown>>) => auditOf({ operation: "local_inputs.create", targetIds }) };
  return commitAndReply(exchange, [...ownAudit(), ...audits], async () => {
    const handed = await local.githubRequestsUpdate(deps.db, auth.row, request.data, nowMs, notice);
    log.info("GitHub の仲立ちの知らせを受けた", { machine_id: auth.machineId, asks: asks.length, results: results.length, writes: writes.length, publications: handed.publications.length });
    return handed;
  });
}

// 設定の控えの中身の受け渡し（detail/settings-backup.md の「控えの状態」）。中身は、ログにも操作の記録にも出さない
async function settingsBackupsGet(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  if (!settingsBackupGetRequest.safeParse(json).success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], async () => {
    const given = await local.settingsBackupGet(deps.db, auth.row, nowMs);
    log.info("設定の控えの中身を求められた", { machine_id: auth.machineId, given: given.backup !== null, ...(given.backup === null ? { reason: given.reason } : { skipped: given.skipped }) });
    return { backup: given.backup };
  });
}

// 控えを書いた結果の受け取り
async function settingsBackupsUpdate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const request = settingsBackupUpdateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], async () => {
    const result = await local.settingsBackupUpdate(deps.db, auth.row, request.data, nowMs);
    log.info("設定の控えの結果を受けた", { machine_id: auth.machineId, state: request.data.outcome.state, result });
    return { result };
  });
}

// 別のセッションへ送る文の受け取り（detail/session-messages.md）。文の行は、要求の照合と記録と 1 回のトランザクションで書く。
// 同じマシンの要求はマシンの行の版で 1 つずつ確定するので、送り直した依頼が並んでも二重に残らない。文はログにも操作の記録にも出さない
async function sessionMessagesCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log } = exchange;
  const request = sessionMessageRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id } = request.data;
  const { result, to, writes } = await local.sessionMessageCreate(deps.db, auth.row, request.data, deps.clock);
  const audit = ownAudit(result.result === "refused" ? { targetIds: { session_id }, reasons: [result.reason] } : { targetIds: { session_id, ...(to === null ? {} : { to_session_id: to.session_id }), input_id: result.input_id } });
  return commitAndReply(exchange, [...writes, ...audit], async () => {
    log.info("別のセッションへの文を受けた", { machine_id: auth.machineId, session_id, result: result.result, ...(result.result === "refused" ? { reason: result.reason } : { input_id: result.input_id }) });
    if (to !== null) await local.wakeForInput(deps.db, auth.userId, to.machine_id);
    return { result };
  });
}

// 送った文が渡ったかの読み取り（detail/session-messages.md の「渡ったかの確かめ方」）
async function sessionMessageGet(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  const request = sessionMessageStatusRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const status = await local.sessionMessageStatusOf(deps.db, auth.row, request.data, nowMs);
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id: request.data.session_id } })], async () => ({ status }));
}

// 受け入れテストの一覧の受け取り（detail/acceptance-tests.md）。行は、要求の照合と記録と 1 回のトランザクションで書く。中身はログにも操作の記録にも出さない
async function acceptanceTestsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log, nowMs } = exchange;
  const request = acceptanceTestsCreateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id, tests, heading } = request.data;
  const received = await local.acceptanceTestsCreate(deps.db, auth.row, request.data, nowMs);
  if (!received.ok) return problem(received.status, received.reason);
  const { result, writes, afterCommit } = received;
  return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { session_id } })], async () => {
    log.info("受け入れテストの一覧を受けた", { machine_id: auth.machineId, session_id, result, tests: tests.length, total: heading?.total ?? null });
    await afterCommit();
    return { result };
  });
}

// セッションの AI が手元の Chrome への接続を頼む（docs/nd-factory/detail/browser-connections.md）。行は、要求の照合と記録と 1 回のトランザクションで書く。
// 目的の文とオリジンはログに出さず、操作の記録にはオリジンだけを残す
async function browserConnectionCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, log } = exchange;
  const request = browserConnectionsCreateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id, origins } = request.data;
  const requested = await local.browserConnectionsCreate(deps.db, auth.row, request.data, deps.clock);
  if (!requested.ok) return problem(requested.status, requested.reason);
  const { connectionId: connection_id, writes } = requested;
  return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { session_id, connection_id }, browser: { event: "requested", origins, reason: null } })], async () => {
    log.info("手元の Chrome への接続の頼みを受けた", { machine_id: auth.machineId, session_id, connection_id });
    return { connection_id };
  });
}

// セッションの AI が、直前の接続が切れた理由と時刻を読む（nd-browser status）
async function browserConnectionGet(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, nowMs } = exchange;
  const request = browserConnectionsGetRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { session_id } = request.data;
  const status = await local.browserConnectionStatus(deps.db, auth.row, session_id, nowMs, supportsFeature(runtime, "browser_finished"));
  if (status === null) return problem(404, "feature_disabled");
  return commitAndReply(exchange, [...ownAudit({ targetIds: { session_id } })], async () => status);
}

// 機能の使われ方（docs/nd-factory/feature-usage.md の「セッションの中で読む」）。持ち主が SaaS オーナーでなければ、在ることも伝えずに断る
async function featureUsageGet(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, ownAudit } = exchange;
  if (!featureUsageRequest.safeParse(json).success) return problem(400, "body_invalid");
  const usage = await featureUsageForOwner(deps.db, auth.userId);
  if (usage === null) return problem(404, "not_found");
  return commitAndReply(exchange, [...ownAudit()], async () => usage);
}

// PC の認証情報の転送の確定の受け渡しと、確定した値の受け取り。値を受けるのは、暗号化だけができる受け取りの関数（secret-intake-fn）への経路だけで、
// ほかの関数へ届いても KMS の暗号化の権限が無く登録できない。値・名前・場所はログにも操作の記録にも出さず、記録に残すのは確定とシークレットの ID だけ
async function secretTransfersList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit, nowMs } = exchange;
  if (!secretTransfersRequest.safeParse(json).success) return problem(400, "body_invalid");
  const handed = await local.secretTransfersList(deps.db, auth.machineId, nowMs, supportsFeature(runtime, "held_secrets"));
  return commitAndReply(exchange, [...ownAudit({ targetIds: { transfer_ids: [...handed.transfers, ...(handed.held_transfers ?? [])].map((transfer) => transfer.transfer_id) } })], async () => handed);
}

async function secretTransferDeliver(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, auditOf, log } = exchange;
  const request = secretTransferDeliverRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { transfer_id } = request.data;
  let invalid = false;
  const response = await commitAndReply(exchange, [...ownAudit({ targetIds: { transfer_id } })], async () => {
    const delivered = await local.secretTransfersDeliver(deps.db, deps.clock, auth.row, request.data);
    if (delivered.result === "invalid") {
      invalid = true;
      return {};
    }
    const secretIds = delivered.entries.flatMap((entry) => (entry?.secret_id === null || entry?.secret_id === undefined ? [] : [entry.secret_id]));
    // 作るか置き換えたシークレットの ID を、同じ要求の 2 行目の記録に残す
    if (delivered.result === "recorded") await writeOne(deps.db, auditOf({ itemIndex: 1, targetIds: { transfer_id, secret_ids: secretIds } }));
    log.info("PC の認証情報の転送の値を受けた", { machine_id: auth.machineId, transfer_id, result: delivered.result, entries: delivered.entries.length, registered: secretIds.length });
    return { result: delivered.result, entries: delivered.entries };
  });
  return invalid ? problem(400, "body_invalid") : response;
}

// シークレットの接続の確認の依頼の受け渡しと、結果の受け取り（docs/nd-factory/mission-scenario-checks.md の「接続の確認」）。渡した印・結果・会話への文は、要求の照合と記録と
// 1 回のトランザクションで書く。形に合わない要求は、中身（値を含みうる）をどこにも残さずに断る
async function secretChecksList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, runtime, ownAudit } = exchange;
  if (!secretChecksRequest.safeParse(json).success) return problem(400, "body_invalid");
  const { checks, writes } = supportsFeature(runtime, "secret_check") ? await local.secretChecksList(deps.db, auth.row, deps.clock) : { checks: [], writes: [] };
  return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { check_ids: checks.map((check) => check.check_id) } })], async () => ({ checks }));
}

async function secretCheckResultCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, auditOf, log } = exchange;
  const request = secretCheckResultRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const { check_id } = request.data;
  const { result, toldMachine, writes } = await local.secretCheckUpdate(deps.db, auth.row, request.data, deps.clock, (targetIds) => auditOf({ operation: "local_inputs.create", targetIds }));
  return commitAndReply(exchange, [...writes, ...ownAudit({ targetIds: { check_id } })], async () => {
    log.info("シークレットの接続の確認の結果を受けた", { machine_id: auth.machineId, check_id, result });
    if (toldMachine !== null) await local.wakeForInput(deps.db, auth.userId, toldMachine);
    return { result };
  });
}

// ndf設定の読み取りの受け取りと、変更の受け渡し。セッションのコンテナと同じく、要求の照合と記録を先に確定させ、行はその後に書く。値はログに出さない
async function ndfSettingReportsCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  const report = ndfSettingReportRequest.safeParse(json);
  if (!report.success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], () => local.ndfSettingReportsCreate(deps.db, auth.row, report.data, nowMs));
}

async function ndfSettingsList(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, local, ownAudit, nowMs } = exchange;
  if (!ndfSettingsRequest.safeParse(json).success) return problem(400, "body_invalid");
  return commitAndReply(exchange, [...ownAudit()], () => local.ndfSettingsForMachine(deps.db, auth.row, nowMs));
}

async function ndfSettingResultsCreate(exchange: BatchExchange<z.infer<typeof ndfSettingResultsRequest>>): Promise<HttpResponse> {
  const { auth, request, reasons, reply, deps, local, ownAudit, nowMs } = exchange;
  return commitAndReply(exchange, [...ownAudit({ reasons })], async () => reply(await local.ndfSettingResultsCreate(deps.db, auth.row, request, nowMs)));
}

// nd ランタイムの更新の受け渡し。知らせた段階を行に残し、入れる版と、今入れるかを返す。最小の版より古い nd ランタイムは
// ハートビートを送れないので、版と最後に届いた時刻もここで書く
async function runtimeUpdatesCreate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, runtime, ownAudit, log, nowMs } = exchange;
  const request = runtimeUpdateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const nowIso = new Date(nowMs).toISOString();
  const { report } = request.data;
  // ここで行の版も書き替えるので、済んだかもここで決める。次のハートビートでは、版が上がったことが分からない
  const update = report === undefined ? (finishedUpdate(auth.row, runtime.runtime_version, nowIso) ?? auth.row.runtime_update) : reportedUpdate(auth.row.runtime_update, report, nowIso);
  const bodyOf = async (): Promise<Omit<RuntimeUpdateResponse, "request_interval_seconds">> => {
    if (report !== undefined) log.info("nd ランタイムの更新の知らせを受けた", { machine_id: auth.machineId, phase: report.phase, version: report.version, problem: report.problem ?? null });
    const wanted = runtimeUpdateWanted({ ...auth.row, runtime_update: update }, runtime, deps, nowMs);
    const { release } = deps;
    const pointed = releaseManifestFor(runtime, deps);
    // Release Manifest を渡すなら、年月日の版は渡さない
    const offered = pointed !== null
      ? { release: null, release_manifest: pointed }
      : { release: release === null || release.manifest === null || release.url === null ? null : { version: release.version, url: release.url, manifest: release.manifest } };
    return { ...offered, wanted, ...(runtime.runtime_features.includes("runtime_container") ? { auto_update: auth.row.runtime_auto_update ?? true } : {}) };
  };
  return commitAndReply(exchange, [...ownAudit()], bodyOf, { last_heartbeat_at: nowIso, ...disconnectedSet(auth.row, nowMs), ...runtime, ...(update === undefined ? {} : { runtime_update: update }) });
}

// つながっている PC の切り離しの進みと、変更の一覧の受け取り（detail/pc-stops.md の「つながっている PC の切り離しの受け渡し」）。一覧の場所と名前は、ログにも操作の記録にも出さない
async function detachChangesUpdate(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, ownAudit, log, nowMs } = exchange;
  const request = detachChangesUpdateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const report = await detachReport(deps.db, auth.row, request.data, new Date(nowMs).toISOString());
  const result = report === null ? "refused" : "recorded";
  const { phase } = request.data;
  return commitAndReply(
    exchange,
    [...(report?.writes ?? []), ...ownAudit()],
    async () => {
      log.info("切り離しの進みを受けた", { machine_id: auth.machineId, phase, result, ...(phase === "choosing" ? { changes: request.data.changes.length } : {}) });
      return { result };
    },
    report === null ? {} : { detach: report.detach },
  );
}

// PC が自分の登録を解除する。持ち主が machines.delete で外したときと同じ列と行を、要求の照合と 1 回のトランザクションで書く
async function registrationDelete(exchange: Exchange): Promise<HttpResponse> {
  const { auth, json, deps, ownAudit, log, nowMs } = exchange;
  if (!registrationDeleteRequest.safeParse(json).success) return problem(400, "body_invalid");
  const { row } = auth;
  const kind = row.detach?.removal_kind ?? "no_longer_used";
  // 接続の行は確定の書き込みで消えるので、先に切る。切れなくても、確定が外れても、nd ランタイムはつなぎ直せる
  await cutMachine({ ...deps, log }, deps.db, row, nowMs);
  return commitAndReply(
    exchange,
    [...retireAlso(row, kind, nowMs), ...ownAudit()],
    async () => {
      log.info("PC が自分の登録を解除した", { machine_id: auth.machineId, removal_kind: kind });
      return { result: "deleted" };
    },
    retiredColumns(kind, nowMs),
  );
}

// token と proof で照合した後の、操作ごとの処理
const EXCHANGES: ReadonlyMap<string, (exchange: Exchange) => Promise<HttpResponse>> = new Map([
  [CHUNK_OPERATION, chunksCreate],
  [INPUTS_OPERATION, inputsList],
  [INPUT_RESULTS_OPERATION, batched(inputResultsRequest, ["results"], inputResultsCreate)],
  [APPROVALS_OPERATION, approvalsCreate],
  [ANSWERS_OPERATION, approvalAnswersList],
  [ANSWER_RESULTS_OPERATION, batched(approvalAnswerResultsRequest, ["results"], approvalAnswerResultsCreate)],
  // 捌く返しは、断った件の形を前の版も読める
  [TRIAGES_OPERATION, batched(approvalTriagesRequest, ["triages"], approvalTriagesCreate, () => refused(400, "item_invalid"))],
  [SESSION_INSTRUCTIONS_OPERATION, sessionInstructionsList],
  [SESSION_REPORTS_OPERATION, batched(sessionReportsRequest, ["reports"], sessionReportsCreate)],
  [SESSION_SECRETS_OPERATION, sealedExchange],
  [CLOUD_TOKENS_OPERATION, sealedExchange],
  [MISSION_TOKENS_OPERATION, sealedWhenOn("mission_token")],
  [CONNECTOR_PROOFS_OPERATION, sealedWhenOn("connectors")],
  [SESSION_HANDOFFS_OPERATION, sessionHandoffsCreate],
  [CONSULTATION_DIFFS_OPERATION, consultationDiffsCreate],
  [SESSION_HANDOFF_GET_OPERATION, sessionHandoffGet],
  [SESSION_CARRY_CLAIM_OPERATION, sessionCarryClaim],
  [SESSION_CARRY_CREATE_OPERATION, sessionCarryExchange(sessionCarryPartRequest, ({ local, deps, auth, nowMs }, request) => local.createCarry(deps.db, auth.row, request, nowMs))],
  [SESSION_CARRY_COMPLETE_OPERATION, sessionCarryExchange(sessionCarryPartRequest, ({ local, deps, auth, nowMs }, request) => local.completeCarry(deps.db, auth.row, request, nowMs))],
  [SESSION_CARRY_GET_OPERATION, sessionCarryExchange(sessionCarryGetRequest, ({ local, deps, auth, nowMs }, request) => local.getCarry(deps.db, auth.row, request, nowMs))],
  [SESSION_CARRY_SETTLE_OPERATION, sessionCarryExchange(sessionCarrySettleRequest, ({ local, deps, auth }, request) => local.settleCarry(deps.db, auth.row, request))],
  [RECEIVING_KEYS_CREATE_OPERATION, receivingKeysCreate],
  [RECEIVING_KEYS_LIST_OPERATION, receivingKeysList],
  [AUTH_LOGINS_OPERATION, authLoginsList],
  [AUTH_REPORTS_OPERATION, batched(authReportsRequest, ["reports"], authReportsCreate)],
  [CLOUD_SETUPS_OPERATION, cloudSetupsList],
  [CLOUD_SETUP_REPORTS_OPERATION, cloudSetupReportsCreate],
  [RUNTIME_UPDATES_OPERATION, runtimeUpdatesCreate],
  [NDF_SETTING_REPORTS_OPERATION, ndfSettingReportsCreate],
  [NDF_SETTINGS_OPERATION, ndfSettingsList],
  [NDF_SETTING_RESULTS_OPERATION, batched(ndfSettingResultsRequest, ["results", "pulls"], ndfSettingResultsCreate)],
  [SECRET_SCANS_OPERATION, secretScansList],
  [SECRET_SCAN_RESULTS_OPERATION, batched(secretScanResultsRequest, ["scans"], secretScanResultsCreate)],
  [SECRET_TRANSFERS_OPERATION, secretTransfersList],
  [SECRET_TRANSFER_DELIVER_OPERATION, secretTransferDeliver],
  [SECRET_TRANSFER_PLANS_OPERATION, secretTransferPlansCreate],
  [SECRET_CHECKS_OPERATION, secretChecksList],
  [SECRET_CHECK_RESULT_OPERATION, secretCheckResultCreate],
  [SETTING_PLANS_OPERATION, settingPlansCreate],
  [GITHUB_REQUESTS_OPERATION, githubRequestsUpdate],
  [SESSION_MESSAGES_OPERATION, sessionMessagesCreate],
  [SESSION_MESSAGE_STATUS_OPERATION, sessionMessageGet],
  [ACCEPTANCE_TESTS_OPERATION, acceptanceTestsCreate],
  [BROWSER_CONNECTIONS_OPERATION, browserConnectionCreate],
  [BROWSER_CONNECTION_GET_OPERATION, browserConnectionGet],
  [FEATURE_USAGE_OPERATION, featureUsageGet],
  [SETTINGS_BACKUP_GET_OPERATION, settingsBackupsGet],
  [SETTINGS_BACKUP_UPDATE_OPERATION, settingsBackupsUpdate],
  [RUN_TALK_CHUNK_OPERATION, runTalkChunkCreate],
  [DETACH_CHANGES_OPERATION, detachChangesUpdate],
  [REGISTRATION_DELETE_OPERATION, registrationDelete],
]);

// 書き込みの条件に外れた。行を読み直し、登録解除か止めた状態なら判定表の 2 の行の 401、そうでなければ 409 token_conflict
async function conflictResponse(deps: MachineEndpointDeps, auth: MachineAuthChecked): Promise<HttpResponse> {
  const now = await readMachine(deps.db, auth.userId, auth.machineId);
  if (now === null || now.state === "deleted") return problem(401, "machine_deleted");
  if (now.state === "suspended") return problem(401, "machine_suspended");
  return problem(409, "token_conflict", now.server_nonce === undefined ? {} : { [DPOP_NONCE_HEADER]: now.server_nonce });
}
