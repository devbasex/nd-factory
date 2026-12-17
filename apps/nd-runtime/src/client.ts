import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { machineProblem, RUNTIME_FEATURES, RUNTIME_FEATURES_HEADER, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import { machineToken } from "@nd-factory/contracts/tokens";
import { createClock } from "@nd-factory/core/clock";
import { createDpopProof, type DpopSigner } from "@nd-factory/core/dpop";
import { verifyResponse } from "@nd-factory/core/response-signature";
import { newIdempotencyKey, newTokenSecret } from "@nd-factory/core/ids";
import type { JWK } from "jose";
import { isErrno, readState, updateState, writeFileAtomic, writeState, type RuntimeState } from "./state.ts";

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

export type MachineRoute = "heartbeats/create" | "local_messages/create" | "local_inputs/list" | "local_input_results/create" | "approvals/create" | "approval_answers/list" | "approval_answer_results/create" | "session_instructions/list" | "session_reports/create" | "session_secrets/list" | "cloud_tokens/list" | "auth_logins/list" | "auth_reports/create" | "runtime_updates/create" | "ndf_setting_reports/create" | "ndf_settings/list" | "ndf_setting_results/create";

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

export type SendResult =
  | { kind: "ok"; status: number; body: unknown }
  /** 426: nd ランタイムの更新が要る。終了コード 4 */
  | { kind: "outdated"; outdated: string }
  /** 429: `retryAfterSeconds` の後に送り直す */
  | { kind: "limited"; limited: "request_limit" | "storage_limit"; retryAfterSeconds: number }
  /** 止める。終了コード 3（登録し直しが要る）か 1（手元で直せる） */
  | { kind: "stopped"; exitCode: 1 | 3; status: number; reason: string }
  /** つながらない・5xx・409 など。状態を進めず、同じ token で送り直せる */
  | { kind: "retry"; reason: string }
  /** そのほかの拒み（400 など）。送り直さない */
  | { kind: "rejected"; status: number; reason: string };

/** サーバーの値から、リクエストの間隔（秒）を決める。2 秒より短い値と読めない値は 2 秒 */
export function normalizeInterval(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_INTERVAL_SECONDS ? value : MIN_INTERVAL_SECONDS;
}

// 時計・乱数は横断の部品から取る（決定 91）
const systemClock = createClock();

export async function sendSigned(route: MachineRoute, body: unknown, ctx: ClientContext): Promise<SendResult> {
  // 署名つきの要求は転送に従わず、状態ごとに結果を分けて返す（401・426・429 の本文を読む）。横断の部品の `callHttp` は https だけで 429・5xx を自動で繰り返すので通さない
  // eslint-disable-next-line no-restricted-globals -- nd ランタイムの署名つきの要求は自分で再送の方針を持つ
  const doFetch = ctx.fetch ?? fetch;
  const now = ctx.nowMs ?? systemClock.epochMs;
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const bytes = new TextEncoder().encode(JSON.stringify(body));

  let nonceOverride: string | undefined;
  let nonceRetries = 0;
  let proofRetries = 0;
  for (;;) {
    const state = await readState(ctx.dir);
    if (state?.api === undefined || state.token === undefined || state.key_jwk === undefined) {
      return { kind: "stopped", exitCode: 1, status: 0, reason: "not_registered" };
    }
    const url = `${state.api}/v1/machine/${route}`;
    const sentAt = now();
    const signed = await signedHeaders(ctx, state, { method: "POST", url, body: bytes, sentAt, ...(nonceOverride === undefined ? {} : { nonce: nonceOverride }) });

    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { ...signed, "content-type": "application/json" },
        body: bytes as Uint8Array<ArrayBuffer>,
      });
    } catch {
      return { kind: "retry", reason: "network" };
    }
    const status = response.status;
    const received = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const json = parseJson(received);

    const trust = state.response_trust ?? null;
    const verdict = await verifyResponse({ url, requestNonce: signed[REQUEST_NONCE_HEADER] ?? "", status, body: received, header: (name) => response.headers.get(name) }, trust, now());
    if (verdict.ok) {
      if (verdict.trust !== trust) await updateState(ctx.dir, (current) => ({ ...current, response_trust: verdict.trust }));
    } else if (trust !== null || verdict.reason !== "unsigned") {
      // 手元の時計がずれていると、正しい応答も時刻の検査を通らない。利用者が直せるので、時計のずれとして止める
      if (verdict.reason === "clock" && status === 401 && isClockSkew(json)) return { kind: "stopped", exitCode: 1, status, reason: "clock_skew" };
      // 5xx と 429 は、API の手前（API Gateway）が署名なしで返すことがあるので、報告しない
      if (status >= 500 || status === 429) return { kind: "retry", reason: String(status) };
      if (verdict.reason !== "previous_key") await updateState(ctx.dir, (current) => ({ ...current, response_unverified: true }));
      return { kind: "retry", reason: "response_unverified" };
    }

    if (status >= 200 && status < 300) {
      await commitSuccess(ctx.dir, state, response, json);
      return { kind: "ok", status, body: json };
    }
    if (status === 426) {
      const parsed = machineProblem.safeParse(json);
      const minVersion =
        parsed.success && parsed.data.status === 426 ? parsed.data.min_version : (response.headers.get(MIN_VERSION_HEADER) ?? "unknown");
      await writeFileAtomic(
        join(ctx.dir, OUTDATED_FILE),
        JSON.stringify({ min_version: minVersion, received_at: new Date(now()).toISOString(), version: ctx.version }) + "\n",
        0o600,
      );
      return { kind: "outdated", outdated: minVersion };
    }
    if (status === 429) {
      const parsed = machineProblem.safeParse(json);
      const limited = parsed.success && parsed.data.status === 429 ? parsed.data.reason : "request_limit";
      return { kind: "limited", limited, retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")) };
    }
    if (status === 401) {
      const reason = reasonOf(json);
      if (reason === "use_dpop_nonce") {
        const next = response.headers.get(SERVER_NONCE_HEADER);
        nonceRetries += 1;
        if (next === null || nonceRetries >= NONCE_RETRY_LIMIT) return { kind: "retry", reason: "use_dpop_nonce" };
        nonceOverride = next;
        await sleep(Math.max(REQUEST_SPACING_MS - (now() - sentAt), 0));
        continue;
      }
      if (reason === "machine_suspended" || reason === "machine_deleted" || reason === "unauthorized") {
        const machineState = reason === "machine_suspended" ? "suspended" : reason === "machine_deleted" ? "deleted" : state.machine_state;
        await updateState(ctx.dir, (current) => ({ ...current, ...(machineState === undefined ? {} : { machine_state: machineState }) }));
        await writeFileAtomic(join(ctx.dir, REREGISTER_FLAG_FILE), `${new Date(now()).toISOString()}\n`, 0o600);
        return { kind: "stopped", exitCode: 3, status, reason };
      }
      if (reason === "dpop_invalid" && isClockSkew(json)) {
        return { kind: "stopped", exitCode: 1, status, reason: "clock_skew" };
      }
      // dpop_invalid（ほか）・dpop_replayed: 新しい jti で作り直す。同じ 401 が続けば止める
      proofRetries += 1;
      if (proofRetries >= PROOF_RETRY_LIMIT) {
        await writeFileAtomic(join(ctx.dir, REREGISTER_FLAG_FILE), `${new Date(now()).toISOString()}\n`, 0o600);
        return { kind: "stopped", exitCode: 3, status, reason };
      }
      await sleep(Math.max(REQUEST_SPACING_MS - (now() - sentAt), 0));
      continue;
    }
    if (status === 409 || status >= 500) return { kind: "retry", reason: String(status) };
    return { kind: "rejected", status, reason: reasonOf(json) };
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
async function commitSuccess(dir: string, before: RuntimeState, response: Response, json: unknown): Promise<void> {
  // 送っている間に別のコマンドが書いた値を落とさないよう、書く直前に読み直す
  const current = (await readState(dir)) ?? before;
  const next: RuntimeState = { ...current, machine_state: "online" };
  const nonce = response.headers.get(SERVER_NONCE_HEADER);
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
  try {
    return (await readFile(join(dir, SEND_AT_FILE), "utf8"))
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map(Number)
      .filter((value) => Number.isFinite(value));
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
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

function reasonOf(json: unknown): string {
  if (typeof json === "object" && json !== null) {
    const reason = (json as Record<string, unknown>)["reason"];
    if (typeof reason === "string") return reason;
  }
  return "unknown";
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
