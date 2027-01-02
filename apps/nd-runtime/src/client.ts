import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { machineProblem, RUNTIME_FEATURES, RUNTIME_FEATURES_HEADER, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import { REASON_CODE } from "@nd-factory/contracts/reasons";
import { machineToken } from "@nd-factory/contracts/tokens";
import { createClock } from "@nd-factory/core/clock";
import { createDpopProof, type DpopSigner } from "@nd-factory/core/dpop";
import { verifyResponse } from "@nd-factory/core/response-signature";
import { newIdempotencyKey, newTokenSecret } from "@nd-factory/core/ids";
import type { JWK } from "jose";
import { type NetworkFailure, networkFailureOf } from "./network-failure.ts";
import { readTextOrNull, readState, updateState, writeFileAtomic, writeState, sleep, type RuntimeState } from "./state.ts";

// 手元のマシンの要求を 1 本送る。DPoP の proof とヘッダ `ND-Runtime-Version` を付け、応答の値を状態へ書く。
// token・proof・サーバーの nonce は、ログにも戻り値の理由にも出さない

export const REQUEST_NONCE_HEADER = "ND-Request-Nonce";
const SERVER_NONCE_HEADER = "DPoP-Nonce";
const MIN_VERSION_HEADER = "ND-Runtime-Min-Version";

/** 状態ディレクトリのファイル名 */
export const SEND_AT_FILE = "send-at";
export const OUTDATED_FILE = "outdated.json";
/** 終了コード 3 で終わる前に書く「登録し直しが要る」印（launchd に起こし直させない）。`register` が登録を終えたら消す */
export const REREGISTER_FLAG_FILE = "reregister-required";

const RETRY_AFTER_DEFAULT_SECONDS = 60;
const RETRY_AFTER_MAX_SECONDS = 86_400;
/** リクエストの間隔の下限（秒）。2 秒より短い値と読めない値は 2 秒として扱う */
const MIN_INTERVAL_SECONDS = 2;
const REQUEST_SPACING_MS = 2_000;
/** 直近に送った本数を数える窓（ミリ秒） */
export const SEND_WINDOW_MS = 600_000;
const NONCE_RETRY_LIMIT = 3;
const PROOF_RETRY_LIMIT = 3;
/**
 * 1 回の送信の、応答の本文を読み終えるまでの上限（ミリ秒）。1 本ずつ送るので、返らない 1 本を待つ間は全部が止まる。
 * API の関数の時間の上限に回線の遅さの分を足し、マシンが切れているとみなす 180 秒より十分短くする
 */
const EXCHANGE_TIMEOUT_MS = 3 * API_FUNCTION_TIMING.functionTimeoutSeconds * 1000;

export type MachineRoute = "heartbeats/create" | "local_messages/create" | "local_inputs/list" | "local_input_results/create" | "approvals/create" | "approval_answers/list" | "approval_answer_results/create" | "approval_triages/create" | "session_instructions/list" | "session_reports/create" | "session_secrets/list" | "cloud_tokens/list" | "mission_tokens/create" | "connector_proofs/create" | "session_handoffs/create" | "session_handoffs/get" | "acceptance_tests/create" | "consultation_diffs/create" | "auth_logins/list" | "auth_reports/create" | "cloud_setups/list" | "cloud_setup_reports/create" | "runtime_updates/create" | "ndf_setting_reports/create" | "ndf_settings/list" | "ndf_setting_results/create" | "secret_checks/list" | "secret_checks/update" | "secret_scans/list" | "secret_scans/update" | "secret_transfers/list" | "secret_transfers/deliver" | "secret_transfer_plans/create" | "setting_plans/create" | "run_talk_messages/create" | "session_messages/create" | "session_messages/get" | "browser_connections/create" | "browser_connections/get" | "feature_usage/get" | "settings_backups/get" | "settings_backups/update" | "receiving_keys/create" | "receiving_keys/list" | "session_carries/create" | "session_carries/complete" | "session_carries/claim" | "session_carries/get" | "session_carries/settle" | "detach_changes/update" | "registrations/delete";

export type ClientContext = {
  /** 状態ディレクトリ */
  dir: string;
  /** 自分の版（ヘッダ `ND-Runtime-Version` の値） */
  version: string;
  signer: DpopSigner;
  fetch?: typeof fetch;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * 受けた応答のうち、ログに残してよいもの。`reason` は API が返した理由の名前（名前の形でない値は null。本文は残さない）、
 * `signed` は API の署名があったか（API の手前が返した応答には無い）
 */
type ResponseNote = { readonly status: number; readonly reason: string | null; readonly signed: boolean };

export type SendResult =
  | { kind: "ok"; status: number; body: unknown }
  /** 426: nd ランタイムの更新が要る。終了コード 4 */
  | { kind: "outdated"; outdated: string }
  /** 429: `retryAfterSeconds` の後に送り直す */
  | { kind: "limited"; limited: "request_limit" | "storage_limit"; retryAfterSeconds: number }
  /** 止める。終了コード 3（登録し直しが要る）か 1（手元で直せる） */
  | { kind: "stopped"; exitCode: 1 | 3; status: number; reason: string }
  /** つながらない・5xx・409 など。状態を進めず、同じ token で送り直せる。`response` は、応答を受けたときだけ、`network` は、つながらないとき（`reason` が `network`）だけ持つ */
  | { kind: "retry"; reason: string; response?: ResponseNote; network?: NetworkFailure }
  /** そのほかの拒み（400 など）。送り直さない */
  | { kind: "rejected"; status: number; reason: string; response?: ResponseNote };

export type Rejected = Extract<SendResult, { kind: "rejected" }>;
/**
 * 要求ごと断られた（`rejected`）ときの処理。結果を返す前に 1 回呼ぶ。止まる・待つ・送り直すは、返した結果から呼び手が決める。
 * 渡さない呼び出しは型の検査で落ちる。決まりは docs/nd-factory/refusal-rules.md の「断られた要求の扱い」にある。
 * 直し方: 同じものをもう送らないようにするなど、その呼び出しだけの後始末を渡す。何もしなくてよければ `() => undefined` を渡し、その理由を呼び出しのそばのコメントに書く
 */
export type OnRejected = (failed: Rejected) => void;

/** サーバーの値から、リクエストの間隔（秒）を決める。2 秒より短い値と読めない値は 2 秒 */
export function normalizeInterval(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_INTERVAL_SECONDS ? value : MIN_INTERVAL_SECONDS;
}

// 時計・乱数は横断の部品から取る（決定 91）
const systemClock = createClock();

/** 受けた応答。本文は JSON でなければ null */
type Received = { readonly url: string; readonly requestNonce: string; readonly status: number; readonly bytes: Uint8Array<ArrayBuffer>; readonly json: unknown; readonly headers: Headers };
/** 送る間の、送り直した回数と、サーバーが最後に渡した nonce */
type Retries = { nonce: number; proof: number; given: { nonce?: string } };

/** 1 回送り、応答を読み切る。つながらないか、途中で切れるか、時間の上限を過ぎれば、その別を返す */
async function exchange(doFetch: typeof fetch, url: string, signed: Readonly<Record<string, string>>, body: Uint8Array<ArrayBuffer>): Promise<Received | NetworkFailure> {
  try {
    const response = await doFetch(url, { method: "POST", redirect: "manual", headers: { ...signed, "content-type": "application/json" }, body, signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { url, requestNonce: signed[REQUEST_NONCE_HEADER] ?? "", status: response.status, bytes, json: parseJson(bytes), headers: response.headers };
  } catch (error) {
    return networkFailureOf(error);
  }
}

/** 理由の名前の長さの上限。長い値は名前とみなさない */
const REASON_MAX = 64;

function noteOf({ status, json }: Received, signed: boolean): ResponseNote {
  const reason = reasonOf(json);
  return { status, reason: reason !== null && reason.length <= REASON_MAX && REASON_CODE.test(reason) ? reason : null, signed };
}

/** 応答の署名を確かめ、信じる配布キーを進める。受けられなければ、その扱いを `refused` に返す。`signed` は、API の署名があったか */
async function verified(ctx: ClientContext, state: RuntimeState, got: Received, nowMs: number): Promise<{ refused: SendResult | null; signed: boolean }> {
  const { status } = got;
  const trust = state.response_trust ?? null;
  const verdict = await verifyResponse({ url: got.url, requestNonce: got.requestNonce, status, body: got.bytes, header: (name) => got.headers.get(name) }, trust, nowMs);
  if (verdict.ok) {
    if (verdict.trust !== trust) await updateState(ctx.dir, (current) => ({ ...current, response_trust: verdict.trust }));
    return { refused: null, signed: true };
  }
  // 時計のずれと前の配布キーは、署名そのものは API のもの
  const signed = verdict.reason === "clock" || verdict.reason === "previous_key";
  if (trust === null && verdict.reason === "unsigned") return { refused: null, signed };
  // 手元の時計がずれていると、正しい応答も時刻の検査を通らない。利用者が直せるので、時計のずれとして止める
  if (verdict.reason === "clock" && status === 401 && isClockSkew(got.json)) return { refused: { kind: "stopped", exitCode: 1, status, reason: "clock_skew" }, signed };
  // 5xx と 429 は、API の手前（API Gateway）が署名なしで返すことがあるので、報告しない
  if (status >= 500 || status === 429) return { refused: { kind: "retry", reason: String(status) }, signed };
  if (verdict.reason !== "previous_key") await updateState(ctx.dir, (current) => ({ ...current, response_unverified: true }));
  return { refused: { kind: "retry", reason: "response_unverified" }, signed };
}

/** 426。求められた最小の版を残す */
async function outdated(ctx: ClientContext, got: Received, nowMs: number): Promise<SendResult> {
  const parsed = machineProblem.safeParse(got.json);
  const minVersion = parsed.success && parsed.data.status === 426 ? parsed.data.min_version : (got.headers.get(MIN_VERSION_HEADER) ?? "unknown");
  await writeFileAtomic(
    join(ctx.dir, OUTDATED_FILE),
    JSON.stringify({ min_version: minVersion, received_at: new Date(nowMs).toISOString(), version: ctx.version }) + "\n",
    0o600,
  );
  return { kind: "outdated", outdated: minVersion };
}

/** 401 のほかの応答の扱い */
async function settled(ctx: ClientContext, state: RuntimeState, got: Received, nowMs: number): Promise<SendResult> {
  const { status } = got;
  if (status >= 200 && status < 300) {
    await commitSuccess(ctx.dir, state, got);
    return { kind: "ok", status, body: got.json };
  }
  if (status === 426) return await outdated(ctx, got, nowMs);
  if (status === 429) {
    const parsed = machineProblem.safeParse(got.json);
    const limited = parsed.success && parsed.data.status === 429 ? parsed.data.reason : "request_limit";
    return { kind: "limited", limited, retryAfterSeconds: parseRetryAfter(got.headers.get("retry-after")) };
  }
  return status === 409 || status >= 500 ? { kind: "retry", reason: String(status) } : { kind: "rejected", status, reason: reasonOf(got.json) ?? "unknown" };
}

/** 登録し直しが要る 401 の理由と、状態に残すマシンの状態（null は送る前の値のまま） */
const REREGISTER_REASONS: ReadonlyMap<string, "suspended" | "deleted" | null> = new Map([
  ["machine_suspended", "suspended"],
  ["machine_deleted", "deleted"],
  ["unauthorized", null],
]);

/** 401。止めるなら結果を、proof を作り直して送り直すなら null を返す */
async function unauthorized(ctx: ClientContext, state: RuntimeState, got: Received, retries: Retries, nowMs: number): Promise<SendResult | null> {
  const { status } = got;
  const reason = reasonOf(got.json) ?? "unknown";
  if (reason === "use_dpop_nonce") {
    const nonce = got.headers.get(SERVER_NONCE_HEADER);
    retries.nonce += 1;
    if (nonce === null || retries.nonce >= NONCE_RETRY_LIMIT) return { kind: "retry", reason };
    retries.given = { nonce };
    return null;
  }
  const reregister = async (): Promise<SendResult> => {
    await writeFileAtomic(join(ctx.dir, REREGISTER_FLAG_FILE), `${new Date(nowMs).toISOString()}\n`, 0o600);
    return { kind: "stopped", exitCode: 3, status, reason };
  };
  const reported = REREGISTER_REASONS.get(reason);
  if (reported !== undefined) {
    const machineState = reported ?? state.machine_state;
    await updateState(ctx.dir, (current) => ({ ...current, ...(machineState === undefined ? {} : { machine_state: machineState }) }));
    return await reregister();
  }
  if (reason === "dpop_invalid" && isClockSkew(got.json)) return { kind: "stopped", exitCode: 1, status, reason: "clock_skew" };
  // dpop_invalid（ほか）・dpop_replayed: 新しい jti で作り直す。同じ 401 が続けば止める
  retries.proof += 1;
  return retries.proof >= PROOF_RETRY_LIMIT ? await reregister() : null;
}

/** 署名つきの要求を 1 つ送り、結果を分けて返す。`onRejected` は、要求ごと断られたときの、呼び手の処理で、省けない（決まりは docs/nd-factory/refusal-rules.md の「断られた要求の扱い」、直し方は `OnRejected` の説明） */
export async function sendSigned(route: MachineRoute, body: unknown, ctx: ClientContext, onRejected: OnRejected): Promise<SendResult> {
  // 署名つきの要求は転送に従わず、状態ごとに結果を分けて返す（401・426・429 の本文を読む）。横断の部品の `callHttp` は https だけで 429・5xx を自動で繰り返すので通さない
  // eslint-disable-next-line no-restricted-globals -- nd ランタイムの署名つきの要求は自分で再送の方針を持つ
  const doFetch = ctx.fetch ?? fetch;
  const now = ctx.nowMs ?? systemClock.epochMs;
  const pause = ctx.sleep ?? sleep;
  const bytes = new TextEncoder().encode(JSON.stringify(body));

  const retries: Retries = { nonce: 0, proof: 0, given: {} };
  for (;;) {
    const state = await readState(ctx.dir);
    if (state?.api === undefined || state.token === undefined || state.key_jwk === undefined) {
      return { kind: "stopped", exitCode: 1, status: 0, reason: "not_registered" };
    }
    const url = `${state.api}/v1/machine/${route}`;
    const sentAt = now();
    const signed = await signedHeaders(ctx, state, { method: "POST", url, body: bytes, sentAt, ...retries.given });

    const got = await exchange(doFetch, url, signed, bytes);
    if (typeof got === "string") return { kind: "retry", reason: "network", network: got };

    const { refused, signed: isSigned } = await verified(ctx, state, got, now());
    const result = refused ?? (got.status === 401 ? await unauthorized(ctx, state, got, retries, now()) : await settled(ctx, state, got, now()));
    if (result?.kind === "rejected") {
      const failed = { ...result, response: noteOf(got, isSigned) };
      onRejected(failed);
      return failed;
    }
    if (result !== null) return result.kind === "retry" ? { ...result, response: noteOf(got, isSigned) } : result;
    await pause(Math.max(REQUEST_SPACING_MS - (now() - sentAt), 0));
  }
}

/**
 * 要求のヘッダ（Bearer の token・DPoP の proof・要求の nonce・`ND-Runtime-Version`）を作る。送る時刻を先にファイルへ書く
 * （再起動の後も直近 600 秒の本数を引き継ぐため）。HTTP の要求と WebSocket の `$connect`（`GET`・本文は空）が使う
 */
export async function signedHeaders(
  ctx: ClientContext,
  state: RuntimeState,
  args: { method: "GET" | "POST"; url: string; body: Uint8Array; sentAt: number; nonce?: string },
): Promise<Record<string, string>> {
  if (state.token === undefined || state.key_jwk === undefined) throw new Error("登録を終えていません");
  const requestNonce = randomNonce();
  await recordSend(ctx.dir, args.sentAt);
  const proof = await createDpopProof(
    {
      jwk: state.key_jwk as JWK,
      htm: args.method,
      htu: args.url,
      iat: Math.floor(args.sentAt / 1000),
      jti: newIdempotencyKey(systemClock),
      accessToken: state.token,
      body: args.body,
      requestNonce,
      nonce: args.nonce ?? state.server_nonce,
    },
    ctx.signer,
  );
  return {
    authorization: `Bearer ${state.token}`,
    dpop: proof,
    [REQUEST_NONCE_HEADER]: requestNonce,
    [RUNTIME_VERSION_HEADER]: ctx.version,
    [RUNTIME_FEATURES_HEADER]: RUNTIME_FEATURES.join(","),
  };
}

/** 応答の nonce・token・間隔・WebSocket の URL を状態へ書く。2xx の後だけ呼ぶ */
async function commitSuccess(dir: string, before: RuntimeState, { headers, json }: Received): Promise<void> {
  // 送っている間に別のコマンドが書いた値を落とさないよう、書く直前に読み直す
  const current = (await readState(dir)) ?? before;
  const next: RuntimeState = { ...current, machine_state: "online" };
  const nonce = headers.get(SERVER_NONCE_HEADER);
  if (nonce !== null && nonce !== "") next.server_nonce = nonce;
  const record = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  // 差し替えた token は応答の本文の `token` に載る（契約の heartbeatResponse.token）。形の違う値は取り込まない
  const token = record["token"];
  if (typeof token === "string" && machineToken.safeParse(token).success) next.token = token;
  next.request_interval_seconds = normalizeInterval(record["request_interval_seconds"]);
  if (typeof record["socket_url"] === "string" && record["socket_url"] !== "") next.socket_url = record["socket_url"];
  await writeState(dir, next);
}

/**
 * 直近に送った時刻の並び（`send-at`。1 行 1 時刻、古い順）。ファイルが無いときは null。
 * 空のファイルは「まだ送っていない」（`register` が登録のコマンドで作る）。読めないほど壊れた行は捨てる
 */
export async function readSendTimes(dir: string): Promise<number[] | null> {
  const text = await readTextOrNull(join(dir, SEND_AT_FILE));
  if (text === null) return null;
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(Number)
    .filter((value) => Number.isFinite(value));
}

/** `outdated.json` の `min_version`（版の食い違いの印。`run` の起動と `status` が読む）。無ければ null、読めなければ null */
export async function readOutdated(dir: string): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, OUTDATED_FILE), "utf8"));
    const min = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["min_version"] : undefined;
    return typeof min === "string" ? min : null;
  } catch {
    return null;
  }
}

/** 送った時刻を直近 600 秒の分だけ残して追記する（`send-at`）。WebSocket の `$connect` もこの列に入れる */
async function recordSend(dir: string, atMs: number): Promise<void> {
  const kept = ((await readSendTimes(dir)) ?? []).filter((value) => value > atMs - SEND_WINDOW_MS);
  kept.push(atMs);
  await writeFileAtomic(join(dir, SEND_AT_FILE), kept.join("\n") + "\n", 0o600);
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
}

function reasonOf(json: unknown): string | null {
  if (typeof json === "object" && json !== null) {
    const reason = (json as Record<string, unknown>)["reason"];
    if (typeof reason === "string") return reason;
  }
  return null;
}

function isClockSkew(json: unknown): boolean {
  if (typeof json !== "object" || json === null) return false;
  const record = json as Record<string, unknown>;
  return record["detail"] === "clock_skew" || record["code"] === "clock_skew";
}

/** `Retry-After`（秒）。読めなければ 60 秒、86,400 秒を上限にする */
function parseRetryAfter(header: string | null): number {
  const seconds = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : RETRY_AFTER_DEFAULT_SECONDS;
  return Math.min(seconds, RETRY_AFTER_MAX_SECONDS);
}

/** 要求の nonce（ヘッダ `ND-Request-Nonce` と proof の `rqn`）。毎回新しい 43 字の base64url */
function randomNonce(): string {
  return newTokenSecret();
}
