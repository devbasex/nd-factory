import { AGENT_CONNECTION_HEADER } from "@nd-factory/contracts/app-mark";
import type { Capacity } from "@nd-factory/contracts/capacity";
import { operationByRoute } from "@nd-factory/contracts/operations";
import { bodyFaultOf, replayFingerprintOf } from "@nd-factory/contracts/request-body";
import { DELEGATION_TOKEN_PREFIX, MISSION_TOKEN_PREFIX } from "@nd-factory/contracts/tokens";
import type { AuditChannel } from "../audit.ts";
import type { CallEndpoint, DispatchResult, HttpEvent, HttpResponse, OperationCall, Problem, RequestFault } from "./types.ts";

// HTTP の要求を共通の呼び出しへ読み、振り分けの結果を HTTP の応答へ書く（docs/nd-factory/detail/contracts.md の「呼び出しの規約」）

export function problem(status: number, reason: string | null, capacity?: Capacity): Problem {
  return { kind: "problem", status, reason, ...(capacity === undefined ? {} : { capacity }) };
}

// 本文の検査（bodyFaultOf）と冪等の鍵のアイテムの指紋（replayFingerprintOf。キーの順によらない JSON の SHA-256）は、
// ダミーの送り手と同じ規則で照らすよう contracts に置く
export { bodyFaultOf, replayFingerprintOf };

// 受け口は受けた HTTP の経路の頭で決まる（/v1/machine/…、ほかは利用者向け）
function endpointOfPath(path: string): CallEndpoint {
  const head = path.split("/")[2];
  return head === "machine" ? head : "user";
}

function header(event: HttpEvent, name: string): string | null {
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === name && value !== undefined) return value;
  }
  return null;
}

function bearerOf(event: HttpEvent): string | null {
  const value = header(event, "authorization");
  const matched = value === null ? null : /^Bearer\s+(\S+)$/i.exec(value);
  return matched?.[1] ?? null;
}

// 入口は token の種類と受けた HTTP の経路だけで決める（頭書きで変えられない）。主体は dispatch の認証で決まる
function channelOf(endpoint: CallEndpoint, token: string | null): AuditChannel {
  if (endpoint === "user") return token !== null && [DELEGATION_TOKEN_PREFIX, MISSION_TOKEN_PREFIX].some((prefix) => token.startsWith(prefix)) ? "api" : "screen";
  return endpoint;
}

type BodyRead = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

// 本文の文字列を得る。本文が無いときは undefined、Base64 と示されたときだけ UTF-8 へ戻す
export function decodeHttpBody(event: Pick<HttpEvent, "body" | "isBase64Encoded">): string | undefined {
  if (event.body === undefined) return undefined;
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

function readBody(event: HttpEvent): BodyRead {
  const text = decodeHttpBody(event);
  if (text === undefined) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

// HTTP の経路は形の正本の操作の表だけで引く。表に無い経路（404）・経路の頭の受け口と操作の受け口の食い違い（405）・方法と本文の誤りは
// 呼び出しの fault に入れ、dispatch が要約の記録の行とともに返す（404・405 は認証の前、400 は認証の後）。表に無い経路の操作の名前は空にする。
// remainingMs は起点が渡す関数の残り時間の読み手（context.getRemainingTimeInMillis）
// 戻り値の型は詳細設計の形（OperationCall | Problem）のまま。要求全体の誤りも記録の行を残すため、今はいつも呼び出しを返す
export function readHttpCall(event: HttpEvent, remainingMs: () => number): OperationCall | Problem {
  const op = operationByRoute(event.rawPath);
  const endpoint = endpointOfPath(event.rawPath);
  const token = bearerOf(event);
  const base = { endpoint, channel: channelOf(endpoint, token), operation: op?.name ?? "", token, agentConnection: header(event, AGENT_CONNECTION_HEADER), requestId: event.requestContext.requestId, remainingMs };
  const withFault = (fault: RequestFault): OperationCall => ({ ...base, items: [], fault });

  if (op === undefined) return withFault({ status: 404, reason: null });
  if (op.endpoint !== endpoint) return withFault({ status: 405, reason: null });
  if (event.requestContext.http.method.toUpperCase() !== "POST") return withFault({ status: 405, reason: null });
  const body = readBody(event);
  if (!body.ok) return withFault({ status: 400, reason: "body_not_json" });
  const fault = bodyFaultOf(body.value, op);
  if (fault !== null) return withFault({ status: 400, ...fault });
  return { ...base, items: body.value as unknown[] };
}

const BASE_HEADERS = { "cache-control": "no-store" } as const;

function problemResponse({ status, reason, url, capacity }: Omit<Problem, "kind">): HttpResponse {
  // 値の無い url と capacity は、JSON にするときに落ちる
  const body = { type: "about:blank", status, ...(reason === null ? {} : { reason }), url, capacity };
  return { statusCode: status, headers: { ...BASE_HEADERS, "content-type": "application/problem+json" }, body: JSON.stringify(body) };
}

// 要求全体の誤りで返す状態（4xx と 503）。ほかの状態は返さない
function isProblemStatus(status: unknown): status is number {
  return typeof status === "number" && Number.isInteger(status) && ((status >= 400 && status < 500) || status === 503);
}

// 要素の結果は 200 と配列、要求全体の誤りは problem。どの応答も no-store。想定しない形でも 500 を返さず 503 にする
export function writeHttpResponse(result: DispatchResult): HttpResponse {
  try {
    if (result?.kind === "items" && Array.isArray(result.items)) {
      return { statusCode: 200, headers: { ...BASE_HEADERS, "content-type": "application/json" }, body: JSON.stringify(result.items) };
    }
    if (result?.kind === "problem" && isProblemStatus(result.status)) return problemResponse({ ...result, reason: typeof result.reason === "string" ? result.reason : null });
  } catch {
    // JSON にできない結果。下の 503 にする
  }
  return problemResponse({ status: 503, reason: "unavailable" });
}
