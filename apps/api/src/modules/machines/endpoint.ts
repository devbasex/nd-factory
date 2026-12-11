import { RUNTIME_MIN_VERSION_HEADER, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import type { HttpEvent, HttpResponse } from "@nd-factory/core/dispatch";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import type { LocalMachineRoutes } from "../local/index.ts";
import { heartbeatsCreate } from "./heartbeats.ts";
import { judgeRequestRate } from "./limits.ts";
import { authenticateMachine, machineAuditEntry, machineAuditItem, type MachineAuthOk, type MachineEndpointDeps } from "./machine-auth.ts";
import { readMachine } from "./rows.ts";
import { checkRuntimeVersion } from "./version.ts";
import { auditItem } from "@nd-factory/core/audit";
import { operationByName, operationByRoute } from "@nd-factory/contracts/operations";

// エンドポイント machine の HTTP の要求の処理。利用者向けの振り分け（dispatch）を通さない（本文のバイト列と要求の nonce のヘッダと応答のヘッダが要るため）。
// 順は 経路 → 版 → token と proof → 要求の数 → 本文の形 → 経路ごとの処理。拒んだ要求は何も書かない

const FN = "machine-fn";
const DPOP_NONCE_HEADER = "DPoP-Nonce";
const REQUEST_NONCE_HEADER = "ND-Request-Nonce";

// 受け付ける操作の名前（レーンの割り当ては #7、チャンクの受け取りは後の単位が足す）。経路は形の正本の経路の登録から引く（I14）
const SUPPORTED_OPERATIONS: ReadonlySet<string> = new Set(["machine.heartbeats.create"]);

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

export function createMachineHandler(deps: MachineEndpointDeps, local: LocalMachineRoutes): (event: HttpEvent) => Promise<HttpResponse> {
  return async (event) => {
    const requestId = event.requestContext.requestId;
    const log = deps.logFor({ request_id: requestId, fn: FN, endpoint: "machine" });
    try {
      return await handle(event, deps, local, log);
    } catch (error) {
      log.error("エンドポイント machine の処理が投げた", { error: error instanceof Error ? error.name : "unknown" });
      return problem(503, "unavailable");
    }
  };
}

async function handle(event: HttpEvent, deps: MachineEndpointDeps, local: LocalMachineRoutes, log: Logger): Promise<HttpResponse> {
  const requestId = event.requestContext.requestId;
  const operation = operationByRoute(event.rawPath)?.name;
  if (operation === undefined || !SUPPORTED_OPERATIONS.has(operation)) return problem(404, null);
  if (event.requestContext.http.method.toUpperCase() !== "POST") return problem(405, null);

  // 版は token と proof より先に見る。古い nd ランタイムの要求は読まずに 426 を返し、何も書かない
  const version = checkRuntimeVersion(header(event, RUNTIME_VERSION_HEADER) ?? undefined, deps.limits.minRuntimeVersion);
  if (!version.ok) {
    log.warn("nd ランタイムの版が古い", { min_version: version.minVersion });
    return problem(426, "runtime_outdated", { [RUNTIME_MIN_VERSION_HEADER]: version.minVersion }, { min_version: version.minVersion });
  }

  const body = event.body === undefined ? new Uint8Array() : event.isBase64Encoded ? Buffer.from(event.body, "base64") : Buffer.from(event.body, "utf8");
  const auth = await authenticateMachine(
    { token: bearerOf(event), proof: header(event, "dpop"), method: "POST", url: urlOf(event, deps.apiUrl), body, requestNonce: header(event, REQUEST_NONCE_HEADER), requestId, log },
    deps,
  );
  if (!auth.ok) {
    log.warn("手元のマシンの要求を拒んだ", { row: auth.row, reason: auth.reason, ...(auth.principal === null ? {} : { machine_id: auth.principal.machineId }) });
    if (auth.principal !== null) await recordRejected(deps, log, auth.principal, requestId, operation, auth.reason);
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

  const audit = machineAuditItem(deps, { userId: auth.userId, machineId: auth.machineId, requestId, operation, status: 200, reasons: [], outcome: "ok" });
  const result = await heartbeatsCreate(auth, json, deps, local, { runtimeVersion: version.version, rate: rate.patch, audit, log });
  if (result.kind === "invalid") return problem(400, "body_invalid");
  if (result.kind === "ok") {
    log.info("ハートビートを受けた", { machine_id: auth.machineId, status: 200 });
    return reply(200, result.body, { [DPOP_NONCE_HEADER]: auth.accept.nextServerNonce });
  }
  return conflictResponse(deps, auth);
}

// 書き込みの条件に外れた。行を読み直し、登録解除か止めた状態なら判定表の 2 の行の 401、そうでなければ 409 token_conflict
async function conflictResponse(deps: MachineEndpointDeps, auth: MachineAuthOk): Promise<HttpResponse> {
  const now = await readMachine(deps.db, auth.userId, auth.machineId);
  if (now === null || now.state === "deleted") return problem(401, "machine_deleted");
  if (now.state === "suspended") return problem(401, "machine_suspended");
  return problem(409, "token_conflict", now.server_nonce === undefined ? {} : { [DPOP_NONCE_HEADER]: now.server_nonce });
}

// 拒んだ要求の記録（持ち主のものと分かる拒みだけ）。書けなくても応答は変えない
async function recordRejected(deps: MachineEndpointDeps, log: Logger, principal: { userId: Id<"usr">; machineId: Id<"mch"> }, requestId: string, operation: string, reason: string): Promise<void> {
  try {
    const entry = machineAuditEntry(deps, { userId: principal.userId, machineId: principal.machineId, requestId, operation, status: 401, reasons: [reason], outcome: "rejected" });
    await writeAtomically(deps.db, [auditItem(entry, operationByName(operation) ?? null, deps.clock)], log);
  } catch (error) {
    log.warn("拒んだ要求の記録を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}
