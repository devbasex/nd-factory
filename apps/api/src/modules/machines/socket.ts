import { RUNTIME_MIN_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import { authenticateMachine, keptMachineAudit, recordRefusal, type MachineEndpointDeps } from "./machine-auth.ts";
import { judgeRequestRate } from "./limits.ts";
import { buildConnectionPut, commitMachineRequest } from "./rows.ts";
import { checkRuntimeVersion } from "./version.ts";

// WebSocket の $connect の照合。エンドポイント machine と同じ判定（htm は GET、htu は WebSocket の URL、本文は空）で、
// token の差し替えとサーバーの nonce の前進はしない（応答で新しい値を返せないため）。jti だけを記す書き込みと、接続の行の上書きを 1 回で行う

// 接続は操作の表に無いが、nd ランタイムがひとりでにつなぎ直す定期の通信なので、同じ印で記録を書くかを決める
const CONNECT_MARKS = { access: "write", periodic: true } as const;

export type SocketConnectInput = {
  readonly token: string;
  readonly proof: string | null;
  readonly requestNonce: string | null;
  // WebSocket API の URL（proof の htu）
  readonly url: string;
  readonly connectionId: string;
  readonly runtimeVersion: string | undefined;
  readonly requestId: string;
};

export type SocketConnectResult = {
  readonly status: 200 | 400 | 401 | 409 | 426 | 429 | 503;
  // 426 のとき、最小の版のヘッダ
  readonly headers?: Readonly<Record<string, string>>;
};

export async function socketConnect(input: SocketConnectInput, deps: MachineEndpointDeps): Promise<SocketConnectResult> {
  const log = deps.logFor({ request_id: input.requestId, fn: "machine-socket-fn", endpoint: "machine" });
  const version = checkRuntimeVersion(input.runtimeVersion, deps.limits.minRuntimeVersion);
  if (!version.ok) {
    log.warn("nd ランタイムの版が古い（接続）", { min_version: version.minVersion });
    return { status: 426, headers: { [RUNTIME_MIN_VERSION_HEADER]: version.minVersion } };
  }
  const auth = await authenticateMachine({ token: input.token, proof: input.proof, method: "GET", url: input.url, body: new Uint8Array(), requestNonce: input.requestNonce, requestId: input.requestId, operation: null, log }, deps);
  if (!auth.ok) {
    log.warn("接続を拒んだ", { row: auth.row, reason: auth.reason });
    return { status: 401 };
  }
  // 照合を通った後に断った接続は、どの理由でも持ち主の操作の記録に残す
  const refuse = async (status: 400 | 409 | 429, reason: string, headers?: SocketConnectResult["headers"]): Promise<SocketConnectResult> => {
    await recordRefusal(deps, auth, { requestId: input.requestId, operation: null, status, reasons: [reason] }, log);
    return headers === undefined ? { status } : { status, headers };
  };
  const nowMs = deps.clock.epochMs();
  const rate = judgeRequestRate(auth.row, nowMs, deps.limits.maxRequestsPerMinute);
  if (!rate.ok) {
    log.warn("要求の数が上限に達した（接続）", { machine_id: auth.machineId, reason: "request_limit" });
    return refuse(429, "request_limit", { "retry-after": String(rate.retryAfterSeconds) });
  }
  const audit = keptMachineAudit(deps, { userId: auth.userId, machineId: auth.machineId, requestId: input.requestId, operation: null, status: 200, reasons: [], outcome: "ok" }, CONNECT_MARKS);
  const outcome = await commitMachineRequest(
    deps.db,
    auth.row,
    auth.accept,
    { nowMs, expectState: "online", set: { ...rate.patch }, rotation: "keep", advanceNonce: false },
    [buildConnectionPut({ userId: auth.userId, machineId: auth.machineId, connectionId: input.connectionId, nowMs }), ...audit],
    log,
  );
  if (outcome === "conflict") return refuse(409, "token_conflict");
  if (outcome === "invalid") return refuse(400, "body_invalid");
  log.info("接続を受けた", { machine_id: auth.machineId });
  return { status: 200 };
}
