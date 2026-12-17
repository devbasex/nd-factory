import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { approvalAnswerResultsRequest, approvalAnswersRequest, approvalRequest, cloudTokensRequest, authLoginsRequest, authReportsRequest, ndfSettingReportRequest, ndfSettingResultsRequest, ndfSettingsRequest, runtimeUpdateRequest, type RuntimeUpdateResponse, sessionInstructionsRequest, sessionReportsRequest, sessionSecretsRequest, RUNTIME_MIN_VERSION_HEADER, RUNTIME_FEATURES_HEADER, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import type { LocalInputRow, SealedSecrets } from "@nd-factory/contracts/rows/local";
import type { HttpEvent, HttpResponse } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { isContentRejected } from "@nd-factory/core/retry";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { ApprovalMachineRoutes } from "../decisions/session.ts";
import { heartbeatsCreate } from "./heartbeats.ts";
import { judgeRequestRate } from "./limits.ts";
import { authenticateMachine, machineAuditItem, type MachineAuthOk, type MachineEndpointDeps } from "./machine-auth.ts";
import { commitMachineRequest, readMachine } from "./rows.ts";
import type { RatePatch } from "./limits.ts";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { reportedUpdate, runtimeUpdateWanted } from "./runtime-updates.ts";
import { checkRuntimeVersion } from "./version.ts";
import { type RuntimeFacts, runtimeFacts, supportsFeature } from "./features.ts";
import { REGISTRATION_CLAIM_OPERATION, REGISTRATION_CONFIRM_OPERATION, registrationRequest } from "./registrations.ts";
import { operationByRoute } from "@nd-factory/contracts/operations";

// エンドポイント machine の HTTP の要求の処理。利用者向けの振り分け（dispatch）を通さない（本文のバイト列と要求の nonce のヘッダと応答のヘッダが要るため）。
// 順は 経路 → 版 → token と proof → 要求の数 → 本文の形 → 経路ごとの処理。拒んだ要求はマシンの行を書かない（持ち主へ結べる拒みは照合が持ち主の操作の記録へ残す）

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
const SESSION_INSTRUCTIONS_OPERATION = "machine.session_instructions.list";
const SESSION_REPORTS_OPERATION = "machine.session_reports.create";
const SESSION_SECRETS_OPERATION = "machine.session_secrets.list";
const CLOUD_TOKENS_OPERATION = "machine.cloud_tokens.list";
const AUTH_LOGINS_OPERATION = "machine.auth_logins.list";
const AUTH_REPORTS_OPERATION = "machine.auth_reports.create";
const RUNTIME_UPDATES_OPERATION = "machine.runtime_updates.create";
const NDF_SETTING_REPORTS_OPERATION = "machine.ndf_setting_reports.create";
const NDF_SETTINGS_OPERATION = "machine.ndf_settings.list";
const NDF_SETTING_RESULTS_OPERATION = "machine.ndf_setting_results.create";
// 最小の版より古い nd ランタイムからも受ける操作の、最小の版。古い版が自分を更新できるように、更新の受け渡しだけが使う
const ANY_VERSION = "0.0.0";
const SUPPORTED_OPERATIONS: ReadonlySet<string> = new Set([
  HEARTBEAT_OPERATION,
  CHUNK_OPERATION,
  INPUTS_OPERATION,
  INPUT_RESULTS_OPERATION,
  APPROVALS_OPERATION,
  ANSWERS_OPERATION,
  ANSWER_RESULTS_OPERATION,
  SESSION_INSTRUCTIONS_OPERATION,
  SESSION_REPORTS_OPERATION,
  SESSION_SECRETS_OPERATION,
  CLOUD_TOKENS_OPERATION,
  AUTH_LOGINS_OPERATION,
  AUTH_REPORTS_OPERATION,
  RUNTIME_UPDATES_OPERATION,
  NDF_SETTING_REPORTS_OPERATION,
  NDF_SETTINGS_OPERATION,
  NDF_SETTING_RESULTS_OPERATION,
  REGISTRATION_CLAIM_OPERATION,
  REGISTRATION_CONFIRM_OPERATION,
]);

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
  // 読み込みのときに残すと、画面の URL を使わない関数のログにも出る
  let webOriginReported = deps.webOrigin !== null;
  return async (event) => {
    const requestId = event.requestContext.requestId;
    const log = deps.logFor({ request_id: requestId, fn: FN, endpoint: "machine" });
    if (!webOriginReported) {
      webOriginReported = true;
      log.error("画面の URL の環境変数が無いか形が違うので、共有文書の置き場を伝えられない", { env: API_ENV_NAMES.webOrigin });
    }
    const response = await handle(event, deps, local, approvals, log).catch((error: unknown) => {
      const cause = error instanceof Error && error.cause instanceof Error ? { cause: error.cause.name } : {};
      log.error("エンドポイント machine の処理が投げた", { operation: operationByRoute(event.rawPath)?.name ?? null, error: error instanceof Error ? error.name : "unknown", ...cause });
      // nd ランタイムは 5xx を同じ中身で送り直し、4xx を送り直さない
      return isContentRejected(error) ? problem(422, "content_rejected") : problem(503, "unavailable");
    });
    return await signed(event, response, deps, log);
  };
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

async function handle(event: HttpEvent, deps: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes, log: Logger): Promise<HttpResponse> {
  const requestId = event.requestContext.requestId;
  const operation = operationByRoute(event.rawPath)?.name;
  if (operation === undefined || !SUPPORTED_OPERATIONS.has(operation)) return problem(404, null);
  if (event.requestContext.http.method.toUpperCase() !== "POST") return problem(405, null);

  // 版は token と proof より先に見る。古い nd ランタイムの要求は読まずに 426 を返し、何も書かない
  const version = checkRuntimeVersion(header(event, RUNTIME_VERSION_HEADER) ?? undefined, operation === RUNTIME_UPDATES_OPERATION ? ANY_VERSION : deps.limits.minRuntimeVersion);
  if (!version.ok) {
    log.warn("nd ランタイムの版が古い", { min_version: version.minVersion });
    return problem(426, "runtime_outdated", { [RUNTIME_MIN_VERSION_HEADER]: version.minVersion }, { min_version: version.minVersion });
  }

  const body = event.body === undefined ? new Uint8Array() : event.isBase64Encoded ? Buffer.from(event.body, "base64") : Buffer.from(event.body, "utf8");
  const runtime = runtimeFacts(version.version, header(event, RUNTIME_FEATURES_HEADER));
  // コマンド 1 つの登録は token を持つ前の要求。登録コードと、それに結んだ proof で照合する（registrations.ts）
  if (operation === REGISTRATION_CLAIM_OPERATION || operation === REGISTRATION_CONFIRM_OPERATION) {
    const result = await registrationRequest({ operation, code: bearerOf(event), proof: header(event, "dpop"), url: urlOf(event, deps.apiUrl), body, requestNonce: header(event, REQUEST_NONCE_HEADER), requestId, log }, deps);
    return reply(result.status, result.body);
  }
  const auth = await authenticateMachine(
    { token: bearerOf(event), proof: header(event, "dpop"), method: "POST", url: urlOf(event, deps.apiUrl), body, requestNonce: header(event, REQUEST_NONCE_HEADER), requestId, operation, log },
    deps,
  );
  if (!auth.ok) {
    log.warn("手元のマシンの要求を拒んだ", { row: auth.row, reason: auth.reason, ...(auth.principal === null ? {} : { machine_id: auth.principal.machineId }) });
    return problem(401, auth.reason, auth.nonce === undefined ? {} : { [DPOP_NONCE_HEADER]: auth.nonce }, auth.detail === undefined ? {} : { detail: auth.detail });
  }

  // 要求の数は、マシンの行を読んだ照合の後に見る。上限に達した要求は何も書かない（jti も記さない）
  const nowMs = deps.clock.epochMs();
  const rate = judgeRequestRate(auth.row, nowMs, deps.limits.maxRequestsPerMinute);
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

  const audited = { userId: auth.userId, machineId: auth.machineId, requestId, operation, status: 200, reasons: [], outcome: "ok" } as const;
  // 渡したシークレットと証明の ID を記録に残すので、記録の行を自分で組む
  if (operation === SESSION_SECRETS_OPERATION || operation === CLOUD_TOKENS_OPERATION) return sealedExchange(operation, auth, json, deps, local, { rate: rate.patch, auditOf: (more) => machineAuditItem(deps, { ...audited, ...more }), log, nowMs });
  const audit = machineAuditItem(deps, audited);
  if (operation === CHUNK_OPERATION) return chunksCreate(auth, json, deps, local, { rate: rate.patch, audit, log, nowMs });
  if (operation === INPUTS_OPERATION || operation === INPUT_RESULTS_OPERATION) return inputsExchange(operation, auth, json, deps, local, { runtime, rate: rate.patch, audit, log, nowMs });
  if (operation === APPROVALS_OPERATION || operation === ANSWERS_OPERATION || operation === ANSWER_RESULTS_OPERATION) return approvalsExchange(operation, auth, json, deps, local, approvals, { rate: rate.patch, audit, log, nowMs });
  if (operation === SESSION_INSTRUCTIONS_OPERATION || operation === SESSION_REPORTS_OPERATION) return sessionsExchange(operation, auth, json, deps, local, { rate: rate.patch, audit, log, nowMs });
  if (operation === AUTH_LOGINS_OPERATION || operation === AUTH_REPORTS_OPERATION) return authExchange(operation, auth, json, deps, local, { rate: rate.patch, audit, log, nowMs });
  if (operation === NDF_SETTING_REPORTS_OPERATION || operation === NDF_SETTINGS_OPERATION || operation === NDF_SETTING_RESULTS_OPERATION) return ndfSettingsExchange(operation, auth, json, deps, local, { rate: rate.patch, audit, log, nowMs });
  if (operation === RUNTIME_UPDATES_OPERATION) return runtimeUpdatesExchange(auth, json, deps, local, { runtime, rate: rate.patch, audit, log, nowMs });
  const result = await heartbeatsCreate(auth, json, deps, local, approvals, { runtime, rate: rate.patch, audit, log });
  if (result.kind === "invalid") return problem(400, "body_invalid");
  if (result.kind === "ok") {
    log.info("ハートビートを受けた", { machine_id: auth.machineId, status: 200 });
    return reply(200, result.body, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
  }
  return conflictResponse(deps, auth);
}

// チャンクの受け取り。local.messagesCreate が返した書き込みを、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる。
// 保存の量の上限では何も書かずに 429 storage_limit（jti も記さない）。token は送った未使用の値を使ったときだけ使用中へ上げる
async function chunksCreate(auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const result = await local.messagesCreate(deps.db, { machineId: auth.machineId, machine: auth.row, body: json, nowMs, maxStoredBytes: deps.limits.maxStoredBytes, log });
  if (result.kind === "invalid") return problem(400, "body_invalid");
  if (result.kind === "limited") return problem(429, "storage_limit", { "retry-after": String(result.retryAfterSeconds) });
  const outcome = await commitMachineRequest(
    deps.db,
    auth.row,
    auth.accept,
    { nowMs, expectState: "online", set: { ...context.rate, ...result.machineSet }, rotation: "promote", advanceNonce: true },
    [...result.writes, context.audit],
    log,
  );
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { results: result.results, inputs: [], request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// 手元の入力の受け渡し。一覧は渡す入力を返し、結果は入力の状態の書き込みをマシンの行の照合の書き込みと 1 回のトランザクションで確定させる
async function inputsExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { runtime: RuntimeFacts; rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  let body: Record<string, unknown>;
  let writes: readonly TransactItem[] = [];
  let ended: readonly LocalInputRow[] = [];
  if (operation === INPUTS_OPERATION) {
    const listed = await local.inputsList(deps.db, auth.machineId, json, nowMs, supportsFeature(context.runtime, "images"));
    if (listed === null) return problem(400, "body_invalid");
    body = listed;
  } else {
    const recorded = await local.inputResultsCreate(deps.db, auth.machineId, json, nowMs);
    if (recorded === null) return problem(400, "body_invalid");
    body = { results: recorded.results };
    writes = recorded.writes;
    ended = recorded.ended;
  }
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [...writes, context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  // 消しそこねても、結果は確定している。残った画像は、置き場のライフサイクルが 1 日の後に消す
  await local.removeInputImages(ended).catch((error: unknown) => log.warn("届けた画像を一時置き場から消せない", { machine_id: auth.machineId, input_ids: ended.map(({ input_id }) => input_id), error: error instanceof Error ? error.name : "unknown" }));
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// 承認資料と答えの受け渡し。要求の照合と記録を先に確定させ、依頼はその後に 1 つずつ別のトランザクションで書く。
// 途中で投げたら 503 にし、マシンが同じ要求を送り直す
async function approvalsExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes, context: { rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const request = operation === APPROVALS_OPERATION ? approvalRequest : operation === ANSWERS_OPERATION ? approvalAnswersRequest : approvalAnswerResultsRequest;
  if (!request.safeParse(json).success) return problem(400, "body_invalid");
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  let body: Record<string, unknown>;
  if (operation === APPROVALS_OPERATION) body = { result: await approvals.create(deps.db, auth.row, approvalRequest.parse(json), deps.clock, log) };
  else if (operation === ANSWERS_OPERATION) body = { answers: await approvals.answers(deps.db, auth.machineId, log) };
  else {
    const results: ("recorded" | "closed")[] = [];
    for (const result of approvalAnswerResultsRequest.parse(json).results) results.push(await approvals.answerFailed(deps.db, auth.row.machine_id, result, new Date(nowMs).toISOString(), log));
    body = { results };
  }
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// セッションのコンテナの指示と知らせの受け渡し。承認と同じく、要求の照合と記録を先に確定させ、行はその後に 1 つずつ書く
async function sessionsExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const reports = operation === SESSION_REPORTS_OPERATION ? sessionReportsRequest.safeParse(json) : null;
  const asked = sessionInstructionsRequest.safeParse(json);
  if (!(reports ?? asked).success) return problem(400, "body_invalid");
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  const body = reports?.data === undefined ? await local.sessionInstructions(deps.db, auth.row, { withTeams: asked.data?.teams === true, withSecrets: asked.data?.secrets === true, withConsultations: asked.data?.consultations === true, withRuns: asked.data?.runs === true, withClis: asked.data?.clis === true, nowMs }) : { results: await local.sessionReportsCreate(deps.db, auth.machineId, reports.data.reports, nowMs) };
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// セッションに渡すシークレットと、クラウドの 1 時間の証明。渡した記録と要求の照合を 1 回のトランザクションで確定させてから、包んだ値を返す。
// 渡せないときは、理由を返さずに null を返す。本文はログに出さない
type AuditMore = { readonly reasons?: readonly string[]; readonly targetIds: Readonly<Record<string, unknown>> };
type Sealed = { readonly ok: true; readonly sealed: SealedSecrets; readonly auditIds: Readonly<Record<string, unknown>>; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly refusal: string };

async function sealFor(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, nowMs: number): Promise<{ readonly sessionId: string; readonly sealed: Sealed } | null> {
  if (operation === CLOUD_TOKENS_OPERATION) {
    const request = cloudTokensRequest.safeParse(json);
    if (!request.success) return null;
    const issued = await local.issueCloudTokens(deps.db, auth.row, request.data, nowMs);
    return { sessionId: request.data.session_id, sealed: issued.ok ? { ...issued, writes: [] } : issued };
  }
  const request = sessionSecretsRequest.safeParse(json);
  if (!request.success) return null;
  const delivered = await local.deliverSecrets(deps.db, auth.row, request.data, nowMs);
  return { sessionId: request.data.session_id, sealed: delivered.ok ? { ...delivered, auditIds: { secret_ids: delivered.secretIds } } : delivered };
}

async function sealedExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { rate: RatePatch; auditOf: (more: AuditMore) => TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const answer = await sealFor(operation, auth, json, deps, local, nowMs);
  if (answer === null) return problem(400, "body_invalid");
  const { sessionId: session_id, sealed } = answer;
  const isCloud = operation === CLOUD_TOKENS_OPERATION;
  const audit = context.auditOf(sealed.ok ? { targetIds: { session_id, ...sealed.auditIds } } : { targetIds: { session_id }, reasons: [isCloud ? "cloud_tokens_unavailable" : "secrets_unavailable"] });
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [...(sealed.ok ? sealed.writes : []), audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  if (!sealed.ok) log.warn(isCloud ? "クラウドの証明を渡さない" : "シークレットを渡さない", { machine_id: auth.machineId, session_id, reason: sealed.refusal });
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { sealed: sealed.ok ? sealed.sealed : null, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// NDF の認証のログインの受け渡し。セッションのコンテナと同じく、要求の照合と記録を先に確定させ、行はその後に 1 つずつ書く。
// 応答の暗号文はマシンだけが開ける。本文はログに出さない
async function authExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const asked = operation === AUTH_LOGINS_OPERATION ? authLoginsRequest.safeParse(json) : null;
  if (!(asked ?? authReportsRequest.safeParse(json)).success) return problem(400, "body_invalid");
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  const body = asked !== null ? await local.authLoginsList(deps.db, auth.machineId, nowMs, asked.data?.removals === true) : { results: (await local.authReportsCreate(deps.db, auth.machineId, json, nowMs)) ?? [] };
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// ndf設定の読み取りの受け取りと、変更の受け渡し。セッションのコンテナと同じく、要求の照合と記録を先に確定させ、行はその後に書く。値はログに出さない
async function ndfSettingsExchange(operation: string, auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, log } = context;
  const report = operation === NDF_SETTING_REPORTS_OPERATION ? ndfSettingReportRequest.safeParse(json) : null;
  const results = operation === NDF_SETTING_RESULTS_OPERATION ? ndfSettingResultsRequest.safeParse(json) : null;
  if (!(report ?? results ?? ndfSettingsRequest.safeParse(json)).success) return problem(400, "body_invalid");
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set: context.rate, rotation: "promote", advanceNonce: true }, [context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  const body =
    report?.data !== undefined
      ? await local.ndfSettingReportsCreate(deps.db, auth.row, report.data, nowMs)
      : results?.data !== undefined
        ? { results: await local.ndfSettingResultsCreate(deps.db, auth.row, results.data, nowMs) }
        : await local.ndfSettingsForMachine(deps.db, auth.row, nowMs);
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs);
  return reply(200, { ...body, request_interval_seconds: interval }, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// nd ランタイムの更新の受け渡し。知らせた段階を行に残し、入れる版と、今入れるかを返す。最小の版より古い nd ランタイムは
// ハートビートを送れないので、版と最後に届いた時刻もここで書く
async function runtimeUpdatesExchange(auth: MachineAuthOk, json: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, context: { runtime: RuntimeFacts; rate: RatePatch; audit: TransactItem; log: Logger; nowMs: number }): Promise<HttpResponse> {
  const { nowMs, runtime, log } = context;
  const request = runtimeUpdateRequest.safeParse(json);
  if (!request.success) return problem(400, "body_invalid");
  const nowIso = new Date(nowMs).toISOString();
  const { report } = request.data;
  const update = report === undefined ? auth.row.runtime_update : reportedUpdate(auth.row.runtime_update, report, nowIso);
  const set = { ...context.rate, last_heartbeat_at: nowIso, ...runtime, ...(update === undefined ? {} : { runtime_update: update }) };
  const outcome = await commitMachineRequest(deps.db, auth.row, auth.accept, { nowMs, expectState: "online", set, rotation: "promote", advanceNonce: true }, [context.audit], log);
  if (outcome === "invalid") return problem(400, "body_invalid");
  if (outcome === "conflict") return conflictResponse(deps, auth);
  if (report !== undefined) log.info("nd ランタイムの更新の知らせを受けた", { machine_id: auth.machineId, phase: report.phase, version: report.version, problem: report.problem ?? null });
  const wanted = runtimeUpdateWanted({ ...auth.row, runtime_update: update }, runtime, deps.release, nowMs);
  const { release, downloads } = deps;
  const body: RuntimeUpdateResponse = {
    release: release === null || release.manifest === null || downloads === null ? null : { version: release.version, url: downloads.url, manifest: release.manifest },
    wanted,
    request_interval_seconds: await local.intervalFor(deps.db, auth.userId, nowMs),
  };
  return reply(200, body, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
}

// 書き込みの条件に外れた。行を読み直し、登録解除か止めた状態なら判定表の 2 の行の 401、そうでなければ 409 token_conflict
async function conflictResponse(deps: MachineEndpointDeps, auth: MachineAuthOk): Promise<HttpResponse> {
  const now = await readMachine(deps.db, auth.userId, auth.machineId);
  if (now === null || now.state === "deleted") return problem(401, "machine_deleted");
  if (now.state === "suspended") return problem(401, "machine_suspended");
  return problem(409, "token_conflict", now.server_nonce === undefined ? {} : { [DPOP_NONCE_HEADER]: now.server_nonce });
}
