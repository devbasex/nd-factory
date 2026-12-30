import type { ResultOf } from "@nd-factory/contracts/operation";
import { ND_RUNTIME_MIN_VERSION, type Operation } from "@nd-factory/contracts/operations";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { LOCAL_LIMIT_DEFAULTS } from "@nd-factory/contracts/settings";
import { storedBytesIn30Days } from "../local/quota.ts";
import { supportsFeature } from "./features.ts";
import { detachView } from "./detach-rows.ts";
import { stopView } from "./machine-stops.ts";
import { makesCarries } from "./rows.ts";
import { type Releases, runtimeUpdateView } from "./runtime-updates.ts";
import { silenceViewOf } from "./storage-alerts.ts";
import { compareVersions } from "./version.ts";

// 手元のマシンの量の上限と、machines.list の 1 行の導き方。行を読み書きしない

export type LocalLimits = {
  // マシンごとの、30 日の窓の中に保存するチャンクの本文のバイト数
  readonly maxStoredBytes: number;
  // マシンごとの、1 分に受ける要求の数
  readonly maxRequestsPerMinute: number;
  // 利用者ごとの、登録を解除していないマシンの数
  readonly maxMachinesPerUser: number;
  readonly minRuntimeVersion: string;
};

const POSITIVE_INTEGER = /^[1-9]\d*$/;

function positive(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!POSITIVE_INTEGER.test(value) || !Number.isSafeInteger(Number(value))) throw new TypeError(`環境変数 ${name} が 1 以上の整数でない`);
  return Number(value);
}

// 環境変数の量の上限と最小の版を読む。無ければスキーマの正本の既定を使い、読めない値は起動で投げる。
// 最小の版は既定より下げられない（互換を外した古い nd ランタイムを受けてしまうため）
export function localLimitsOf(env: Readonly<Record<string, string | undefined>>): LocalLimits {
  const minRuntimeVersion = env["ND_RUNTIME_MIN_VERSION"] ?? ND_RUNTIME_MIN_VERSION;
  const against = compareVersions(minRuntimeVersion, ND_RUNTIME_MIN_VERSION);
  if (!/^\d+\.\d+\.\d+$/.test(minRuntimeVersion) || against === null || against < 0) {
    throw new TypeError(`環境変数 ND_RUNTIME_MIN_VERSION が <主>.<副>.<修正> の形でないか、既定の ${ND_RUNTIME_MIN_VERSION} より低い`);
  }
  return {
    maxStoredBytes: positive(env, "LOCAL_MAX_STORED_BYTES", LOCAL_LIMIT_DEFAULTS.maxStoredBytes),
    maxRequestsPerMinute: positive(env, "LOCAL_MAX_REQUESTS_PER_MINUTE", LOCAL_LIMIT_DEFAULTS.maxRequestsPerMinute),
    maxMachinesPerUser: positive(env, "LOCAL_MAX_MACHINES_PER_USER", LOCAL_LIMIT_DEFAULTS.maxMachinesPerUser),
    minRuntimeVersion,
  };
}

// 最後の要求の検証を通ったハートビートから、オンラインと数える長さ（machines.md の「設定の値」）
const ONLINE_WINDOW_MS = 600_000;

// 検証できない応答を受けたという報告を、フロントに出し続ける長さ
const REPORT_WINDOW_MS = 7 * 86_400_000;

// machines.list の 1 行の型は、契約の操作の定義から導く（手で写さない。MVV Value 13）
type MachinesListOp = Extract<Operation, { name: "machines.list" }>;
export type MachineListRow = Extract<ResultOf<MachinesListOp>, { ok: true }>["items"][number];

// 保存してある状態は pending・online・suspended で、オフラインは最後のハートビートの時刻から導く（保存する状態ではない）
export function stateOf(row: MachineRow, nowMs: number): MachineListRow["state"] {
  switch (row.state) {
    case "pending":
      return "pending";
    case "suspended":
      return "suspended";
    case "online":
      return row.last_heartbeat_at !== undefined && nowMs - Date.parse(row.last_heartbeat_at) <= ONLINE_WINDOW_MS ? "online" : "offline";
    case "deleted":
      throw new RangeError("登録を解除したマシンは一覧の行にしない");
  }
}

// 保存の量が上限以上なら storage_full、今の分（UTC の分の頭）の要求の数が上限に達していれば requests_limited
function quotaStateOf(row: MachineRow, stored: number, limits: LocalLimits, nowMs: number): MachineListRow["quota_state"] {
  if (stored >= limits.maxStoredBytes) return "storage_full";
  const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
  return row.rate_window_start === minuteStart && (row.rate_window_count ?? 0) >= limits.maxRequestsPerMinute ? "requests_limited" : "none";
}

// 最後のハートビートで受けた版が最小の版より古いか。版をまだ送っていなければ古いとしない。読めない版は古いとする
export function runtimeOutdated(row: MachineRow, minVersion: string): boolean {
  if (row.runtime_version === undefined) return false;
  const against = compareVersions(row.runtime_version, minVersion);
  return against === null || against < 0;
}

// ハートビートで受けた、マシンの今の様子の列のうち、まだ受けていなければ null にするもの
const REPORTED_OR_NULL = ["last_heartbeat_at", "key_storage", "collector_state", "runtime_version", "clock_skew_seconds", "enabled_team_ids", "containers", "free_memory_bytes", "storage", "offline_reason", "node_switch_problem", "own_service", "terminals", "container_concurrency", "machine_concurrency"] as const;

type OrNull<T, K extends keyof T> = { [P in K]-?: Exclude<T[P], undefined> | null };

function pickOrNull<T, K extends keyof T>(row: T, keys: readonly K[]): OrNull<T, K> {
  return Object.fromEntries(keys.map((key) => [key, row[key] ?? null])) as OrNull<T, K>;
}

// 検証できない応答の報告は、報告から REPORT_WINDOW_MS の間だけ見せる
function responseUnverifiedOf(row: MachineRow, nowMs: number): string | null {
  return row.response_unverified_at !== undefined && nowMs - Date.parse(row.response_unverified_at) <= REPORT_WINDOW_MS ? row.response_unverified_at : null;
}

// 置き場の一覧。取り除いた時刻が無ければ null
function placesOf(row: MachineRow): MachineListRow["places"] {
  return (row.places ?? []).map((p) => ({ container_id: p.container_id, container_name: p.container_name, state: p.state, last_seen_at: p.last_seen_at, removed_at: p.removed_at ?? null }));
}

// machines.list の 1 行。登録を解除していないマシンの行から導く。token・フィンガープリント・要約値は載せない。releases は配っている nd ランタイム
export function machineView(row: MachineRow, limits: LocalLimits, nowMs: number, releases: Releases = { release: null, pointedRelease: null }): MachineListRow {
  const stored = storedBytesIn30Days(row.stored_bytes_by_day, nowMs);
  const reported = pickOrNull(row, REPORTED_OR_NULL);
  return {
    machine_id: row.machine_id,
    name: row.name,
    state: stateOf(row, nowMs),
    last_heartbeat_at: reported.last_heartbeat_at,
    key_storage: reported.key_storage,
    collector_state: reported.collector_state,
    suspended_reason: row.state === "suspended" ? (row.suspend_reason ?? null) : null,
    runtime_version: reported.runtime_version,
    clock_skew_seconds: reported.clock_skew_seconds,
    paused: row.paused ?? false,
    runtime_outdated: runtimeOutdated(row, limits.minRuntimeVersion),
    min_runtime_version: limits.minRuntimeVersion,
    cloud_tokens: supportsFeature(row, "cloud_tokens"),
    handoff: supportsFeature(row, "handoff"),
    session_move: supportsFeature(row, "session_move"),
    secret_check: supportsFeature(row, "secret_check"),
    session_carry: makesCarries(row),
    quota_state: quotaStateOf(row, stored, limits, nowMs),
    stored_bytes_30d: stored,
    max_stored_bytes: limits.maxStoredBytes,
    places: placesOf(row),
    enabled_team_ids: reported.enabled_team_ids,
    containers: reported.containers,
    free_memory_bytes: reported.free_memory_bytes,
    storage: reported.storage,
    reserve_missing: row.reserve_missing ?? false,
    offline_reason: reported.offline_reason,
    storage_alert: row.storage_alert == null ? null : { level: row.storage_alert.level, acknowledged_at: row.storage_alert.acknowledged_at },
    storage_silence: silenceViewOf(row, nowMs),
    storage_unmeasured: row.storage_unmeasured ?? false,
    container_concurrency: reported.container_concurrency,
    machine_concurrency: reported.machine_concurrency,
    dev_container_input: row.dev_container_input ?? false,
    input_images: supportsFeature(row, "images"),
    input_cancel: supportsFeature(row, "message_cancel"),
    editor_rename: supportsFeature(row, "editor_rename"),
    pc_diagnosis: supportsFeature(row, "pc_diagnosis"),
    response_unverified_at: responseUnverifiedOf(row, nowMs),
    runtime_update: runtimeUpdateView(row, releases, nowMs),
    node_switch_problem: reported.node_switch_problem,
    own_service: reported.own_service,
    malformed_asks: (row.malformed_asks ?? []).map(({ told: _told, ...ask }) => ask),
    terminals: reported.terminals,
    stop: stopView(row),
    // 変更の一覧は別の行にあるので、machines.list が読んで重ねる
    detach: detachView(row, null),
  };
}

// 要求の数の窓に重ねる列
export type RatePatch = { readonly rate_window_start: number; readonly rate_window_count: number };

const MINUTE_MS = 60_000;

// UTC の分ごとの固定の窓で、マシンの行の要求の数を数える。同じ分で数が上限に達していれば拒み、次の分の頭までの秒（1〜60）を返す。
// 通すときは、同じ分なら数に 1 を足し、分が替わっていれば窓を今の分にして数を 1 にする列を返す。行を読み書きしない
export function judgeRequestRate(row: Pick<MachineRow, "rate_window_start" | "rate_window_count">, nowMs: number, limitPerMinute: number): { readonly ok: true; readonly patch: RatePatch } | { readonly ok: false; readonly retryAfterSeconds: number } {
  const start = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const count = row.rate_window_start === start ? (row.rate_window_count ?? 0) : 0;
  if (count >= limitPerMinute) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((start + MINUTE_MS - nowMs) / 1000)) };
  return { ok: true, patch: { rate_window_start: start, rate_window_count: count + 1 } };
}
