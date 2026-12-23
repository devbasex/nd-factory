import type { heartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import {
  type MachineRow,
  PURGE_PENDING,
  STORAGE_RECORD_TTL_SECONDS,
  STORAGE_SILENCE_CAUSES,
  type StorageLogLine,
  storageRecordCodec,
  type StorageRecordRow,
  type StorageSilence,
  type StorageSilenceCause,
  storageWatchCodec,
  storageWatchKey,
  type StorageNoticeKind,
} from "@nd-factory/contracts/rows/local";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { noticeCodec, STORAGE_NOTICE_TOP_MAX, type StorageNoticeFacts } from "@nd-factory/contracts/rows/notices";
import { acknowledgeStorageAlert, nextStorageAlert, storageAlertLevelOf } from "@nd-factory/contracts/storage-alerts";
import { createClock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import type { z } from "zod";
import { ownMachine } from "../local/inputs.ts";
import { machineWrite, readMachine } from "./rows.ts";

// 所有PC のストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」）。いつ知らせるかの決まりは contracts の storage-alerts.ts にあり、
// ここはマシンの行・見張りの行・記録の行・通知の行の書き込みに直す。送るのは、通知の行ができたことで起きる関数（notices/deliver.ts）

/** 最後のハートビートから、連絡が途絶えたと数えるまで。短い通信の切断を除く */
const SILENT_AFTER_MS = 15 * 60_000;
/** つながり直した途絶えの知らせを、フロントに出す長さ */
const SILENCE_VIEW_MS = 24 * 3_600_000;

type HeartbeatRequest = z.infer<typeof heartbeatRequest>;

const recordWrite = (machineId: string, source: StorageRecordRow["source"], lines: StorageRecordRow["lines"], nowMs: number): TransactItem =>
  putIfAbsent({
    table: "local",
    item: rowToCreate(storageRecordCodec, { machine_id: machineId, at: new Date(nowMs).toISOString(), source, lines, expire_at: expireAtSeconds(nowMs) + STORAGE_RECORD_TTL_SECONDS }),
    onConflict: "fail",
  });

function noticeWrite(row: Pick<MachineRow, "user_id" | "machine_id" | "name">, notice: StorageNoticeKind, storage: MachineRow["storage"], nowMs: number): TransactItem {
  const facts: StorageNoticeFacts = {
    notice,
    machine_name: row.name,
    free_bytes: storage?.free_bytes ?? null,
    forecast_seconds: storage?.forecast_seconds ?? null,
    top: storage?.top.slice(0, STORAGE_NOTICE_TOP_MAX) ?? [],
  };
  const item = rowToCreate(noticeCodec, { version: 1, notice_id: newId("ntc", createClock(() => nowMs)), user_id: row.user_id, kind: "storage", target_id: row.machine_id, storage: facts, occurred_at: new Date(nowMs).toISOString(), deliveries: {} });
  return putIfAbsent({ table: "notices", item, onConflict: "fail" });
}

/** 途絶えの間（始まりから、つながり直すまで）に測った行から、理由を決める。分からなければ unknown */
function causeIn(lines: readonly StorageLogLine[], sinceMs: number, endedMs: number): StorageSilenceCause {
  const inside = lines.filter((line) => Date.parse(line.at) > sinceMs && Date.parse(line.at) <= endedMs);
  if (inside.some((line) => (line.type === "sample" && line.stage === "stop") || (line.type === "stage" && line.to === "stop"))) return "storage";
  if (inside.some((line) => line.type === "asleep")) return "sleep";
  return inside.some((line) => line.type === "sample") ? "connection" : "unknown";
}

/** 途絶えの知らせを、届いた推移で直す。推移は何回かに分けて届くので、より確かな理由が分かるたびに直す。変わらなければ null */
function explained(silence: StorageSilence | null, lines: readonly StorageLogLine[], nowMs: number): StorageSilence | null {
  if (silence === null || (silence.ended_at !== null && lines.length === 0)) return null;
  const endedAt = silence.ended_at ?? new Date(nowMs).toISOString();
  const found = causeIn(lines, Date.parse(silence.since), Date.parse(endedAt));
  const cause = STORAGE_SILENCE_CAUSES.indexOf(found) > STORAGE_SILENCE_CAUSES.indexOf(silence.cause) ? found : silence.cause;
  return silence.ended_at !== null && cause === silence.cause ? null : { ...silence, ended_at: endedAt, cause };
}

/** マシンの行に重ねる列と、同じトランザクションに入れる書き込み */
type HeartbeatPart = { readonly set: Record<string, unknown>; readonly writes: TransactItem[] };

/** 届いた推移の記録と、それで直した途絶えの知らせ */
function silencePart(row: MachineRow, request: HeartbeatRequest, nowMs: number): HeartbeatPart {
  const lines = request.storage_log ?? [];
  const writes = lines.length > 0 ? [recordWrite(row.machine_id, "machine", lines, nowMs)] : [];
  const silence = explained(row.storage_silence ?? null, lines, nowMs);
  if (silence === null) return { set: {}, writes };
  writes.push(recordWrite(row.machine_id, "server", [{ type: "silence_explained", at: new Date(nowMs).toISOString(), since: silence.since, cause: silence.cause }], nowMs));
  if (silence.cause === "storage" && row.storage_silence?.cause !== "storage") writes.push(noticeWrite(row, "was_full", request.storage ?? row.storage, nowMs));
  return { set: { storage_silence: silence }, writes };
}

/** macOS の許可の待ち。待ち始めた 1 回だけ知らせる。載らない回は、まだ分からないので前の値を保つ（#1907） */
function blockedPart(row: MachineRow, request: HeartbeatRequest, nowMs: number): HeartbeatPart {
  const blocked = request.docker_settings_blocked;
  if (blocked === undefined || blocked === (row.docker_settings_blocked ?? false)) return { set: {}, writes: [] };
  return { set: { docker_settings_blocked: blocked }, writes: blocked ? [noticeWrite(row, "docker_settings_blocked", request.storage ?? row.storage, nowMs)] : [] };
}

/** 見張りの行を置くか消す */
const watchWrite = (row: MachineRow, watched: boolean): TransactItem =>
  watched
    ? putIfAbsent({ table: "local", item: rowToCreate(storageWatchCodec, { machine_id: row.machine_id, user_id: row.user_id, purge_pending: PURGE_PENDING }), onConflict: "fail" })
    : { table: "local", op: "delete", key: storageWatchKey(row), condition: cond.or(cond.exists("pk"), cond.notExists("pk")), onConflict: "fail" };

/** 段階の知らせと見張りの行。ストレージを知らせない回（前の版の nd ランタイムか、測れない回）では、段階が分からないので動かさない */
function levelPart(row: MachineRow, request: HeartbeatRequest, nowMs: number): HeartbeatPart {
  const set: Record<string, unknown> = {};
  const writes: TransactItem[] = [];
  const missing = request.reserve_missing === true;
  if (request.storage === undefined && !missing) return { set, writes };
  const storage = request.storage ?? row.storage;
  if (missing !== (row.reserve_missing ?? false)) set["reserve_missing"] = missing;
  const level = storageAlertLevelOf(storage?.stage ?? null, missing);
  const { alert, notify } = nextStorageAlert(row.storage_alert ?? null, level, nowMs);
  if (alert !== null || (row.storage_alert ?? null) !== null) set["storage_alert"] = alert;
  if (notify && level !== null) writes.push(noticeWrite(row, level, storage, nowMs));

  const watched = level !== null;
  if (watched !== (row.storage_watched ?? false)) {
    set["storage_watched"] = watched;
    writes.push(watchWrite(row, watched));
  }
  return { set, writes };
}

/** ハートビート 1 回の、マシンの行に重ねる列と、同じトランザクションに入れる書き込み */
export function storageHeartbeat(row: MachineRow, request: HeartbeatRequest, nowMs: number): HeartbeatPart {
  const reason = request.offline_reason ?? null;
  const parts = [silencePart(row, request, nowMs), blockedPart(row, request, nowMs), levelPart(row, request, nowMs)];
  return {
    set: Object.assign(reason === (row.offline_reason ?? null) ? {} : { offline_reason: reason }, ...parts.map((part) => part.set)) as Record<string, unknown>,
    writes: parts.flatMap((part) => part.writes),
  };
}

/** ハートビートの応答に載せる、確認された段階。確認していなければ null */
export function acknowledgedLevelOf(row: MachineRow, set: Readonly<Record<string, unknown>>): string | null {
  const alert = "storage_alert" in set ? (set["storage_alert"] as MachineRow["storage_alert"]) : row.storage_alert;
  return alert?.acknowledged_at == null ? null : alert.level;
}

/** machines.list に出す、つながり直した後の途絶えの知らせ。つながり直してから 1 日で出さなくする */
export function silenceViewOf(row: MachineRow, nowMs: number): Pick<StorageSilence, "since" | "ended_at" | "cause" | "acknowledged_at"> | null {
  const silence = row.storage_silence ?? null;
  if (silence === null || (silence.ended_at !== null && nowMs - Date.parse(silence.ended_at) >= SILENCE_VIEW_MS)) return null;
  return { since: silence.since, ended_at: silence.ended_at, cause: silence.cause, acknowledged_at: silence.acknowledged_at };
}

// 知らせを確認する操作。持ち主本人と、持ち主が範囲に自分のマシンを選んだ委任だけ（ownMachine）
export const storageAlertAcknowledgeHandler: Handler = async (raw, ctx) => {
  const machine = await ownMachine(ctx, (raw as { readonly machine_id: string }).machine_id);
  if (machine === null) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  const nowMs = ctx.clock.epochMs();
  const now = new Date(nowMs).toISOString();
  const alert = machine.storage_alert ?? null;
  const silence = silenceViewOf(machine, nowMs) === null ? null : (machine.storage_silence ?? null);
  const done = (acknowledged_at: string, writes: TransactItem[] = []) => ({ result: { ok: true, item: { machine_id: machine.machine_id, acknowledged_at } } as const, writes });
  const already = alert?.acknowledged_at ?? silence?.acknowledged_at ?? null;
  const openAlert = alert !== null && alert.acknowledged_at === null;
  const openSilence = silence !== null && silence.acknowledged_at === null;
  if (!openAlert && !openSilence) return already === null ? { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] } : done(already);
  return done(now, [
    ...machineWrite(machine, [
      ...(openAlert ? [{ kind: "set", path: "storage_alert", value: acknowledgeStorageAlert(alert, alert.level, nowMs) } as const] : []),
      ...(openSilence ? [{ kind: "set", path: "storage_silence", value: { ...silence, acknowledged_at: now } } as const] : []),
    ]),
    recordWrite(machine.machine_id, "owner", [{ type: "acknowledged", at: now, user_id: machine.user_id, via: ctx.principal.kind === "delegation" ? "delegation" : "human", level: openAlert ? alert.level : null, silence: openSilence }], nowMs),
  ]);
};

// 途絶えの知らせを出すマシンか。理由を知らせてきた・まだ 15 分たたない・同じ途絶えをもう知らせた分は出さない
function silentSince(row: MachineRow, nowMs: number): string | null {
  const last = row.last_heartbeat_at;
  if (row.state !== "online" || last === undefined || row.offline_reason != null) return null;
  if (storageAlertLevelOf(row.storage?.stage ?? null, row.reserve_missing ?? false) === null) return null;
  if (nowMs - Date.parse(last) < SILENT_AFTER_MS || row.storage_silence?.since === last) return null;
  return last;
}

type WatchDeps = { readonly db: Db; readonly clock: { readonly epochMs: () => number }; readonly log: Logger };

/** 定期ジョブの 1 回。索引から引いた見張りの行のマシンを強い整合で読み直し、連絡の途絶えたマシンの知らせを、途絶え 1 回に 1 つだけ作る */
export async function noticeSilentMachines(deps: WatchDeps, watched: readonly StoredRow[], outOfTime: () => boolean): Promise<void> {
  const nowMs = deps.clock.epochMs();
  let noticed = 0;
  let conflicted = 0;
  for (const mark of watched) {
    if (outOfTime()) break;
    const row = await readMachine(deps.db, String(mark["user_id"]) as Id<"usr">, String(mark["machine_id"]) as Id<"mch">);
    const since = row === null ? null : silentSince(row, nowMs);
    if (row === null || since === null) continue;
    const silence: StorageSilence = { since, notified_at: new Date(nowMs).toISOString(), ended_at: null, cause: "unknown", acknowledged_at: null };
    // 並んだハートビートに外れたら、つながっているので知らせない
    const outcome = await writeAtomically(deps.db, [...machineWrite(row, [{ kind: "set", path: "storage_silence", value: silence }]), noticeWrite(row, "silent", row.storage, nowMs)], deps.log);
    if (outcome.ok) noticed += 1;
    else conflicted += 1;
  }
  deps.log.info("連絡の途絶えたマシンのストレージの通知を作った", { watched: watched.length, noticed, conflicted });
}
