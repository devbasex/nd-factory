import { appendFile, mkdir, readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SMALL_DISK_GB, STOP_FLOOR_GB } from "@nd-factory/contracts/pc-requirements";
import type { Capacity } from "@nd-factory/contracts/capacity";
import { machineStorage, type MachineStorage, STORAGE_STAGES, STORAGE_TOP_MAX, type StorageLogLine, type storageReason, type StorageStage } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { writeRelayFile } from "./approval-triages.ts";
import type { CommandRunner } from "./command.ts";
import { parseDockerSize } from "./docker-size.ts";
import { localEnvBytes } from "./local-env/breakdown.ts";
import type { LogWriter } from "./logs.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { hostDiskFile, SESSION_LABEL, sessionNames } from "./session-containers.ts";
import { SESSION_IMAGE_LABEL } from "./session-image.ts";
import type { CauseList, StorageDecisionLine } from "./storage-asks.ts";
import { createTargetResolver, type StorageTarget, type TargetKind, type TargetResolverDeps } from "./storage-target.ts";

// PC 本体のストレージの見張り（#1715。設計は docs/nd-factory/disk-space.md）。
// Docker のデータを置いた PC 本体のファイルシステムの空きを 5 分ごとに測り、推移の記録（JSON Lines）に残し、
// 停止の下限までの見込みとストレージの段階を決める。コンテナから見える空きと、仮想ディスクの中から見た空きは使わない。
// AI は使わず、サーバーに届かなくても続ける。記録には量・名前・時刻だけを残し、ファイルの中身と秘密の値は残さない

const GB = 1_000_000_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** 空きを測る間隔 */
const SAMPLE_EVERY_MS = 5 * MINUTE_MS;
/** 内訳を測る間隔と、5 分の間にこれだけ減ったら内訳を測り直す量 */
const BREAKDOWN_EVERY_MS = HOUR_MS;
const BREAKDOWN_DROP_BYTES = 2 * GB;
/** 内訳のどれかが 1 時間にこれだけ増えたら注意 */
const GROWTH_ATTENTION_BYTES = 5 * GB;
/** 見込み時間に使う直近の長さ。これに満たない間は出さない（1 回のビルドのような一時の増減で騒がない） */
const FORECAST_WINDOW_MS = 2 * HOUR_MS;
/** 停止の下限までこれより短い見込みなら注意 */
const FORECAST_ATTENTION_MS = 24 * HOUR_MS;
/** 段階が良くなる向きに移るのは、下限よりこれだけ多い空きが HOLD の間続いたときだけ */
export const RECOVER_MARGIN_BYTES = 5 * GB;
const RECOVER_HOLD_MS = 15 * MINUTE_MS;
/** 推移の記録を残す日数 */
const HISTORY_KEEP_MS = 30 * 24 * HOUR_MS;
const HISTORY_DIR = "storage";
/** Docker のサイドカーの中の Docker のソケット（session-manager/sidecar.ts の dockerd の --host） */
const SIDECAR_SOCKET = "unix:///work/.nd/run/docker.sock";
const HISTORY_NAME = /^storage-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** 段階の下限。大きいディスクは決まった量、256 GB 未満のディスクはディスクの大きさの比で下げる */
const FLOORS = {
  large: { attention: 60 * GB, throttle: 40 * GB, stop: STOP_FLOOR_GB * GB },
  small: { attention: 0.24, throttle: 0.16, stop: 0.08 },
} as const;
const SMALL_DISK_BYTES = SMALL_DISK_GB * GB;

/** NDF へ渡す PC 本体の空きを、測った時刻からこれだけの間だけ渡す。古くなったら消し、NDF はコンテナから見える空きだけで確かめる */
const HOST_DISK_FRESH_MS = 15 * MINUTE_MS;

/** 測り始めてからこれだけ測り終えられなければ、測れていないとログとフロントに出す */
const UNMEASURED_AFTER_MS = 15 * MINUTE_MS;
/** 前に `ps` で読めた `Docker.raw` のパスを覚えるファイル */
const DOCKER_DISK_FILE = "docker-disk";

/** ストレージの段階の並び（後ろほど悪い） */
const rank = (stage: StorageStage): number => STORAGE_STAGES.indexOf(stage);

/** 注意に入った理由。空きが下限を下回った・停止の下限まで 24 時間以内の見込み・内訳のどれかが急に増えた */
type StageReason = z.infer<typeof storageReason>;

type Floors = { readonly attention: number; readonly throttle: number; readonly stop: number };

/** ディスクの大きさから段階の下限を決める */
export function floorsOf(totalBytes: number): Floors {
  if (totalBytes >= SMALL_DISK_BYTES) return FLOORS.large;
  const { attention, throttle, stop } = FLOORS.small;
  return { attention: totalBytes * attention, throttle: totalBytes * throttle, stop: totalBytes * stop };
}

/**
 * 空きが足りないときの、今の値・上限・減らし方。`keepBytes` は残しておく空き、`neededBytes` はこれから使う見込みの量。
 * 今の値は使っている量で、切り上げと切り捨てで、上限を超えて見えるようにする
 */
export function storageCapacity({ freeBytes, totalBytes }: { readonly freeBytes: number; readonly totalBytes: number }, keepBytes: number, neededBytes = 0): Capacity {
  const now = Math.ceil(((totalBytes - freeBytes + neededBytes) / GB) * 10) / 10;
  const limit = Math.floor((Math.max(0, totalBytes - keepBytes) / GB) * 10) / 10;
  return { now, limit, unit: "GB", reduce: "remove" };
}

type Sample = { readonly atMs: number; readonly freeBytes: number };

/**
 * 直近 2 時間の空きに最小二乗で直線を当て、停止の下限に届くまでの時間（ミリ秒）を出す。
 * 減っていない・2 時間に満たないときは null。すでに下回っていれば 0
 */
export function forecastMs(samples: readonly Sample[], nowMs: number, stopBytes: number): number | null {
  const window = samples.filter((s) => s.atMs >= nowMs - FORECAST_WINDOW_MS && s.atMs <= nowMs);
  const first = window[0];
  const last = window.at(-1);
  if (first === undefined || last === undefined || last.atMs - first.atMs < FORECAST_WINDOW_MS - SAMPLE_EVERY_MS) return null;
  if (last.freeBytes <= stopBytes) return 0;
  const n = window.length;
  const meanT = window.reduce((sum, s) => sum + (s.atMs - first.atMs), 0) / n;
  const meanF = window.reduce((sum, s) => sum + s.freeBytes, 0) / n;
  let cov = 0;
  let varT = 0;
  for (const s of window) {
    const t = s.atMs - first.atMs - meanT;
    cov += t * (s.freeBytes - meanF);
    varT += t * t;
  }
  const slope = varT === 0 ? 0 : cov / varT;
  if (slope >= 0) return null;
  return (last.freeBytes - stopBytes) / -slope;
}

type StageInput = { readonly freeBytes: number; readonly totalBytes: number; readonly forecastMs: number | null; readonly growthBytes: number };

/** 今の値だけで決まる段階と、注意に入った理由 */
function rawStage(input: StageInput, freeBytes: number): { stage: StorageStage; reasons: StageReason[] } {
  const floors = floorsOf(input.totalBytes);
  if (freeBytes < floors.stop) return { stage: "stop", reasons: ["free"] };
  if (freeBytes < floors.throttle) return { stage: "throttle", reasons: ["free"] };
  const reasons: StageReason[] = [];
  if (freeBytes < floors.attention) reasons.push("free");
  if (input.forecastMs !== null && input.forecastMs <= FORECAST_ATTENTION_MS) reasons.push("forecast");
  if (input.growthBytes >= GROWTH_ATTENTION_BYTES) reasons.push("growth");
  return { stage: reasons.length > 0 ? "attention" : "normal", reasons };
}

export type StageMemory = { readonly stage: StorageStage; readonly reasons: readonly StageReason[]; readonly betterSinceMs: number | null };

/**
 * 次の段階。悪くなる向きにはすぐ移り、良くなる向きには、下限より 5 GB 多い空きが 15 分続いたときだけ移る。
 * 境目の前後で行き来して、上限の上げ下げと知らせを繰り返さないためである
 */
export function nextStage(prev: StageMemory, input: StageInput, nowMs: number): StageMemory {
  const raw = rawStage(input, input.freeBytes);
  if (rank(raw.stage) >= rank(prev.stage)) return { ...raw, betterSinceMs: null };
  const relaxed = rawStage(input, input.freeBytes - RECOVER_MARGIN_BYTES);
  if (rank(relaxed.stage) >= rank(prev.stage)) return { ...prev, betterSinceMs: null };
  const since = prev.betterSinceMs ?? nowMs;
  return nowMs - since >= RECOVER_HOLD_MS ? { ...relaxed, betterSinceMs: null } : { ...prev, betterSinceMs: since };
}

type BreakdownItem = { readonly name: string; readonly bytes: number };

/** `docker system df -v` の大きさ。コンテナは `2B (virtual 1GB)` の頭の書き込みの層だけを読む */
const sizeOf = (value: unknown): number | null => (typeof value === "string" ? parseDockerSize(value.split(" (")[0] ?? "") : null);
/** `docker system df -v` のラベル（`k=v,k=v`）から、セッションの ID */
const sessionOfLabels = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const found = value.split(",").find((pair) => pair.startsWith(`${SESSION_LABEL}=`));
  return found === undefined ? null : found.slice(SESSION_LABEL.length + 1);
};

/** 同じ名前の量を足して、内訳の並びにする */
const sumItems = (pairs: readonly (readonly [string, number])[]): BreakdownItem[] => {
  const sums = new Map<string, number>();
  for (const [name, bytes] of pairs) sums.set(name, (sums.get(name) ?? 0) + bytes);
  return [...sums].map(([name, bytes]) => ({ name, bytes }));
};

/** 動いているセッション。`/tmp` とサイドカーのビルドキャッシュは、動いているものだけを読む（止まっているセッションは起こさない） */
type VerboseBreakdown = { readonly items: BreakdownItem[]; readonly running: readonly string[] };

/**
 * `docker system df -v --format '{{json .}}'` の 1 つの JSON から、nd-factory のラベルがあるものの量と、セッションごとの作業場所（`/work` のボリューム）・
 * サイドカーのデータのボリューム・コンテナの書き込みの層を読む。ndImages は nd-factory のラベルがあるイメージの、`sha256:` から始まる長い ID。読めなければ null
 */
function parseVerboseDf(stdout: string, ndImages: ReadonlySet<string>): VerboseBreakdown | null {
  let parsed: { Images?: unknown; Containers?: unknown; Volumes?: unknown };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.Volumes) || !Array.isArray(parsed.Containers)) return null;
  const rows = (list: unknown): Record<string, unknown>[] => (Array.isArray(list) ? list.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null) : []);
  const pairs: (readonly [string, number])[] = [];
  const running: string[] = [];
  // イメージは層を共有するので、ほかと共有しない分（UniqueSize）だけを足す
  for (const image of rows(parsed.Images)) {
    const bytes = sizeOf(image["UniqueSize"]);
    if (bytes !== null && typeof image["ID"] === "string" && ndImages.has(image["ID"])) pairs.push(["nd:images", bytes]);
  }
  for (const volume of rows(parsed.Volumes)) {
    const bytes = sizeOf(volume["Size"]);
    const session = sessionOfLabels(volume["Labels"]);
    if (bytes === null || session === null) continue;
    pairs.push(["nd:volumes", bytes]);
    const names = sessionNames(session, "");
    if (volume["Name"] === names.work) pairs.push([`session:${session}:work`, bytes]);
    if (volume["Name"] === names.images) pairs.push([`session:${session}:docker`, bytes]);
  }
  for (const container of rows(parsed.Containers)) {
    const bytes = sizeOf(container["Size"]);
    const session = sessionOfLabels(container["Labels"]);
    if (bytes === null || session === null) continue;
    pairs.push(["nd:containers", bytes]);
    if (container["Names"] !== sessionNames(session, "").container) continue;
    pairs.push([`session:${session}:layer`, bytes]);
    if (container["State"] === "running") running.push(session);
  }
  return { items: sumItems(pairs), running };
}

/** `du -sk` の出力の最後の行の頭の数（KiB）をバイトにする。読めなければ null */
const duBytes = (stdout: string): number | null => {
  const kib = /^(\d+)\s/.exec(stdout.trim().split("\n").at(-1) ?? "")?.[1];
  return kib === undefined ? null : Number(kib) * 1024;
};

/** 推移の記録の 1 行。量・名前・時刻だけを持つ。stage は測った後の段階、offline はサーバーに届かない間に測った値（つながり直した後に送る）。
 * 出来事（片付け・OS の通知・スリープ）は、ハートビートで送る行の形（storageLogLine）のまま書く */
type HistoryLine =
  | {
      readonly type: "sample";
      readonly at: string;
      readonly stage: StorageStage;
      readonly offline?: true;
      readonly kind: TargetKind;
      readonly free_bytes: number;
      readonly total_bytes: number;
      readonly estimated?: true;
      readonly windows_drive_unreadable?: true;
      readonly vdisk_bytes?: number;
    }
  | { readonly type: "breakdown"; readonly at: string; readonly items: readonly BreakdownItem[] }
  | { readonly type: "stage"; readonly at: string; readonly from: StorageStage; readonly to: StorageStage; readonly reasons: readonly StageReason[]; readonly free_bytes: number }
  | Extract<StorageLogLine, { type: "cleaned" | "os_notice" | "asleep" }>
  | StorageDecisionLine;

export const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const historyDir = (dir: string): string => join(dir, HISTORY_DIR);
export const historyFile = (dir: string, date: string): string => join(historyDir(dir), `storage-${date}.jsonl`);

type HistoryRow = { readonly type?: unknown; readonly at?: unknown; readonly free_bytes?: unknown };

/** 推移の記録から、指定の時刻より後の行を読む。読むのは初めと終わりの日のファイルなので、遡れるのは 24 時間までである */
async function readHistory(dir: string, sinceMs: number, nowMs: number): Promise<{ atMs: number; row: HistoryRow }[]> {
  const dates = [...new Set([dateOf(sinceMs), dateOf(nowMs)])];
  const rows: { atMs: number; row: HistoryRow }[] = [];
  for (const date of dates) {
    const text = await readFile(historyFile(dir, date), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const row = JSON.parse(line) as HistoryRow;
        const atMs = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
        if (atMs >= sinceMs) rows.push({ atMs, row });
      } catch {
        // 満杯で途中まで書けた行は読まない
      }
    }
  }
  return rows.sort((a, b) => a.atMs - b.atMs);
}

/** 推移の記録から、指定の時刻より後の空きの値を読む（起こし直した後も見込みを続けるため） */
async function readSamples(dir: string, sinceMs: number, nowMs: number): Promise<Sample[]> {
  return (await readHistory(dir, sinceMs, nowMs)).flatMap(({ atMs, row }) => (row.type === "sample" && typeof row.free_bytes === "number" ? [{ atMs, freeBytes: row.free_bytes }] : []));
}

/** 30 日を過ぎた日のファイルを消す */
async function pruneHistory(dir: string, nowMs: number): Promise<void> {
  const names = await readdir(historyDir(dir)).catch(() => [] as string[]);
  const oldest = dateOf(nowMs - HISTORY_KEEP_MS);
  for (const name of names) {
    const date = HISTORY_NAME.exec(name)?.[1];
    if (date !== undefined && date < oldest) await rm(join(historyDir(dir), name), { force: true });
  }
}

export type StatFs = (path: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;

export type StorageMonitorDeps = TargetResolverDeps & {
  /** nd ランタイムの状態のディレクトリ。推移の記録は `storage/` に置く */
  dir: string;
  now: () => number;
  /** 段階の変わり目は info（平常でない段階へは warn）、測れない・書けないは warn で残す */
  logger: Pick<LogWriter, "info" | "warn">;
  /** テストは差し替える（既定は `fs.statfs`） */
  statfs?: StatFs;
  /** サーバーに届かない間か。真の間に測った値は、つながり直した後に送る（既定は偽） */
  offline?: () => boolean;
};

/** 最後に測った値 */
export type StorageReading = { readonly target: StorageTarget; readonly freeBytes: number; readonly totalBytes: number; readonly atMs: number };

export type StorageMonitor = {
  /** 測る時刻が来ていれば、測って記録し、段階を決め直す。前の回が終わっていなければ何もしない */
  tick(): Promise<void>;
  /** 時刻を待たずに測り直す（片付けた後・予備タンクを作る前）。前の回が動いていれば、それが終わるのを待つ。測れなければ null */
  measureNow(): Promise<StorageReading | null>;
  /** 今の段階。まだ測っていなければ null */
  stage(): StorageStage | null;
  /** 片付けの判断（消したもの・残したものと理由）を推移の記録に足す（storage-asks.ts） */
  record(line: StorageDecisionLine): Promise<void>;
  /** 推移の記録のうち、指定の時刻（24 時間前まで）より後の片付けの判断の行。形は読む側が確かめる */
  decisions(sinceMs: number): Promise<readonly unknown[]>;
  /** 増えた原因。内訳のうち 1 時間に増えた量の多いもの 3 つ。1 時間前の内訳が無ければ、今の量の多いもの 3 つ */
  causes(): CauseList;
  /** 最後の内訳（1 時間ごと）での、セッションを削除すると空く大きさ（作業場所・サイドカーのデータ・コンテナの書き込みの層）。まだ測っていなければ null */
  sessionBytes(sessionId: string): number | null;
  /** 最後の内訳での、セッションのコンテナの大きさ。測れなかったら null、まだ測っていなければ undefined */
  containerSizes(sessionId: string): ContainerSizes | null | undefined;
  /** ハートビートに載せる、最後に測った値と段階。まだ測っていなければ null */
  report(): MachineStorage | null;
  /** NDF へ渡す PC 本体の空き。まだ測っていないか、最後に測ってから 15 分を過ぎたら null */
  hostDisk(): HostDisk | null;
  /** 出来事（片付け・OS の通知・スリープ）を推移の記録に書く。満杯で書けなければ、書けるまでメモリに持つ */
  note(line: Extract<HistoryLine, { type: "cleaned" | "os_notice" | "asleep" }>): Promise<void>;
  /** 測り始めてから 15 分を過ぎても、測って記録し終えられていない */
  unmeasured(): boolean;
};

type Space = { readonly free: number; readonly total: number };

/** 1 つのパスの空きと大きさ。読めなければ親を測る（Linux の `/var/lib/docker` は利用者が読めない） */
const measurePath = async (fsStat: StatFs, path: string): Promise<Space | null> => {
  for (let current = path; ; current = dirname(current)) {
    try {
      const s = await fsStat(current);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      if (dirname(current) === current) return null;
    }
  }
};

/** 測るパスのうち、空きの少ない方。どれも読めなければ null */
export const smallestSpace = async (fsStat: StatFs, paths: readonly string[]): Promise<Space | null> => {
  const values = (await Promise.all(paths.map((path) => measurePath(fsStat, path)))).filter((v) => v !== null);
  return values.reduce<Space | null>((min, v) => (min === null || v.free < min.free ? v : min), null);
};

const vdiskBytes = async (path: string | null): Promise<number | null> => {
  if (path === null) return null;
  const s = await stat(path).catch(() => null);
  return s === null ? null : s.blocks * 512;
};

/** `docker system df` の種類ごとの大きさ（1 行 1 件の JSON）。prefix を名前の頭に付ける */
const dfItems = (stdout: string, prefix: string): BreakdownItem[] => {
  const items: BreakdownItem[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as { Type?: unknown; Size?: unknown };
      const bytes = sizeOf(row.Size);
      if (typeof row.Type === "string" && bytes !== null) items.push({ name: `${prefix}${row.Type}`, bytes });
    } catch {
      // 形の違う行は数えない
    }
  }
  return items;
};

/** 打って、終了コードが 0 なら標準出力。打てない・0 でなければ null */
const dockerText = async (docker: CommandRunner, args: readonly string[], timeoutMs: number): Promise<string | null> => {
  const result = await docker(args, { timeoutMs }).catch(() => null);
  return result === null || result.code !== 0 ? null : result.stdout;
};

/** 動いているセッション 1 つの `/tmp`（コンテナの書き込みの層の中）と、Docker のサイドカーのビルドキャッシュ */
const runningItems = async (docker: CommandRunner, sessionId: string): Promise<BreakdownItem[]> => {
  const names = sessionNames(sessionId, "");
  const items: BreakdownItem[] = [];
  // 読めないファイルがあると du は 0 でない終了コードで終わるが、読めた分の合計は出す。別のファイルシステム（シークレットの tmpfs）は数えない
  const du = await docker(["exec", names.container, "du", "-skx", "/tmp"], { timeoutMs: 60_000 }).catch(() => null);
  const tmp = du === null ? null : duBytes(du.stdout);
  if (tmp !== null) items.push({ name: `session:${sessionId}:tmp`, bytes: tmp });
  const inner = await dockerText(docker, ["exec", names.sidecar, "docker", "--host", SIDECAR_SOCKET, "system", "df", "--format", "{{json .}}"], 60_000);
  const cache = inner === null ? undefined : dfItems(inner, "").find((item) => item.name === "Build Cache");
  if (cache !== undefined) items.push({ name: `session:${sessionId}:build_cache`, bytes: cache.bytes });
  return items;
};

/**
 * 内訳。PC の Docker の種類ごとの大きさ・nd-factory のラベルがあるもの・セッションごとの作業場所・`/tmp`・ビルドキャッシュ・ローカル検証環境ごとのデータと作り直せるもの・nd-factory の外。
 * nd-factory の外は、PC 本体の使用量から、仮想ディスクのファイルの使用量（無ければ PC の Docker の合計）を引いた残り。
 * 細かい内訳（`docker system df -v`）を読めなくても、種類ごとの大きさと nd-factory の外は残す。検証環境の読めなかった所は `noteLocalEnvs` に渡す
 */
const readBreakdown = async ({ docker, dir }: Pick<StorageMonitorDeps, "docker" | "dir">, usedBytes: number, vdisk: number | null, noteLocalEnvs: (unreadable: readonly unknown[]) => void): Promise<BreakdownItem[] | null> => {
  const plain = await dockerText(docker, ["system", "df", "--format", "{{json .}}"], 120_000);
  if (plain === null) return null;
  const items = dfItems(plain, "docker:");
  const ndImages = new Set((await dockerText(docker, ["image", "ls", "--all", "--no-trunc", "--filter", `label=${SESSION_IMAGE_LABEL}`, "--format", "{{.ID}}"], 60_000))?.split("\n").filter((id) => id !== "") ?? []);
  const verboseText = await dockerText(docker, ["system", "df", "--verbose", "--format", "{{json .}}"], 120_000);
  const verbose = verboseText === null ? null : parseVerboseDf(verboseText, ndImages);
  if (verboseText !== null && verbose !== null) {
    const localEnvs = await localEnvBytes(docker, verboseText, dir);
    noteLocalEnvs(localEnvs.unreadable);
    items.push(...verbose.items, ...sumItems(localEnvs.items));
    for (const session of verbose.running) items.push(...(await runningItems(docker, session)));
  }
  const dockerBytes = items.filter((item) => item.name.startsWith("docker:")).reduce((sum, item) => sum + item.bytes, 0);
  items.push({ name: "outside", bytes: Math.max(0, usedBytes - (vdisk ?? dockerBytes)) });
  return items;
};

type Breakdown = { readonly atMs: number; readonly items: readonly BreakdownItem[] };

/** セッションのコンテナの大きさ。作業場所・サイドカーのデータ・コンテナの書き込みの層と、測った時刻 */
export type ContainerSizes = { readonly work_bytes: number; readonly docker_bytes: number; readonly layer_bytes: number; readonly measured_at: string };

/** 増えた原因に挙げる数の上限 */
const CAUSES_MAX = 3;

/** 内訳を測り、直近の分を持って、増えた量とセッションごとの量を答える */
function createBreakdowns({ docker, dir, logger }: Pick<StorageMonitorDeps, "docker" | "dir" | "logger">) {
  let breakdowns: Breakdown[] = [];
  let lastReadAtMs: number | null = null;
  let hasFailed = false;
  let localEnvsUnreadable = false;
  /** 検証環境の量に読めない所があれば、読めなくなったときに 1 回だけログに残す。内訳の行が無い・少ないのを、検証環境が無いと読ませない */
  const noteLocalEnvs = (unreadable: readonly unknown[]): void => {
    if (unreadable.length > 0 && !localEnvsUnreadable) logger.warn("storage_local_env_unreadable", { reason: [...new Set(unreadable.map(errorCode))].join(",") });
    localEnvsUnreadable = unreadable.length > 0;
  };
  const latestItems = (): readonly BreakdownItem[] => breakdowns.at(-1)?.items ?? [];
  /** その時刻までに測った、いちばん新しい内訳 */
  const baseAt = (atMs: number): Breakdown | undefined => [...breakdowns].reverse().find((b) => b.atMs <= atMs);
  /** 最後の内訳の、base から増えた量 */
  const grownSince = (base: Breakdown): BreakdownItem[] =>
    latestItems().map((item) => ({ name: item.name, bytes: item.bytes - (base.items.find((b) => b.name === item.name)?.bytes ?? 0) }));

  return {
    latestItems,
    /** 前に測ってから 1 時間たったか、空きが急に減ったか */
    due: (nowMs: number, droppedBytes: number): boolean => lastReadAtMs === null || nowMs - lastReadAtMs >= BREAKDOWN_EVERY_MS || droppedBytes >= BREAKDOWN_DROP_BYTES,
    /** 内訳を測る。読めなければ null で、次に測るのは 1 時間後か、空きが急に減ったとき */
    read: async (nowMs: number, usedBytes: number, vdisk: number | null): Promise<readonly BreakdownItem[] | null> => {
      lastReadAtMs = nowMs;
      const items = await readBreakdown({ docker, dir }, usedBytes, vdisk, noteLocalEnvs);
      hasFailed = items === null;
      if (items !== null) breakdowns = [...breakdowns.filter((b) => b.atMs >= nowMs - 2 * HOUR_MS), { atMs: nowMs, items }];
      return items;
    },
    /** 内訳のどれかが、1 時間より前の内訳から増えた量の最大 */
    growthBytes: (nowMs: number): number => {
      const base = baseAt(nowMs - HOUR_MS);
      return base === undefined ? 0 : Math.max(0, ...grownSince(base).map((item) => item.bytes));
    },
    causes: (): CauseList => {
      const latest = breakdowns.at(-1);
      if (latest === undefined) return { items: [], remaining: 0 };
      const base = baseAt(latest.atMs - HOUR_MS);
      const sorted = (base === undefined ? [...latest.items] : grownSince(base))
        .filter((c) => c.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes);
      const items = sorted.slice(0, CAUSES_MAX);
      return { items, remaining: sorted.length - items.length };
    },
    containerSizes: (sessionId: string): ContainerSizes | null | undefined => {
      const latest = breakdowns.at(-1);
      if (latest === undefined) return hasFailed ? null : undefined;
      const [work, docker, layer] = ["work", "docker", "layer"].map((part) => latest.items.find((item) => item.name === `session:${sessionId}:${part}`)?.bytes);
      if (work === undefined && docker === undefined && layer === undefined) {
        // nd-factory のもの（nd:）が 1 つも無いのは、細かい内訳を読めなかったとき。あれば、測った後に作られたセッションである
        return latest.items.some((item) => item.name.startsWith("nd:")) ? undefined : null;
      }
      if (work === undefined || layer === undefined) return null;
      // サイドカーを起こしたことの無いセッションには、データのボリュームが無い
      return { work_bytes: work, docker_bytes: docker ?? 0, layer_bytes: layer, measured_at: new Date(latest.atMs).toISOString() };
    },
    sessionBytes: (sessionId: string): number | null => {
      // /tmp は書き込みの層に、ビルドキャッシュはサイドカーのデータに入っているので、足さない
      const names = ["work", "docker", "layer"].map((part) => `session:${sessionId}:${part}`);
      const found = latestItems().filter((item) => names.includes(item.name));
      return found.length === 0 ? null : found.reduce((sum, item) => sum + item.bytes, 0);
    },
  };
}

const errorCode = (error: unknown): string => (error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error");

/** 推移の記録に書く関数を作る。書けなかった行は、満杯で書けない間はメモリに持ち、書けたときにまとめて書く */
function createHistoryWriter(dir: string, logger: StorageMonitorDeps["logger"]): (lines: readonly HistoryLine[], nowMs: number) => Promise<void> {
  let pending: HistoryLine[] = [];
  let writeFailed = false;
  let lastPruneDate: string | null = null;

  return async (lines, nowMs) => {
    pending.push(...lines);
    try {
      await mkdir(historyDir(dir), { recursive: true });
      const byDate = new Map<string, string[]>();
      for (const line of pending) {
        const date = dateOf(Date.parse(line.at));
        byDate.set(date, [...(byDate.get(date) ?? []), JSON.stringify(line)]);
      }
      for (const [date, rows] of byDate) await appendFile(historyFile(dir, date), `${rows.join("\n")}\n`);
      pending = [];
      if (writeFailed) logger.info("storage_history_written");
      writeFailed = false;
      if (lastPruneDate !== dateOf(nowMs)) {
        lastPruneDate = dateOf(nowMs);
        await pruneHistory(dir, nowMs);
      }
    } catch (error) {
      if (!writeFailed) logger.warn("storage_history_write_failed", { reason: errorCode(error) });
      writeFailed = true;
    }
  };
}

/** 計測の段階。target は測る場所を決める（`docker info` など）、space は空きを読む、samples は推移の記録を読み直す、vdisk は仮想ディスクのファイルを読む、breakdown は内訳を読む、record は推移の記録に書く */
type MeasureStep = "target" | "space" | "samples" | "vdisk" | "breakdown" | "record";

/** 計測が終わらない・失敗したことを見張り、測れない間と、測れるようになったことをログに残す */
function createMeasureWatch(deps: Pick<StorageMonitorDeps, "now" | "logger">) {
  /** まだ測り終えていない計測を始めた時刻。測り終えたら null（失敗をくり返す間は、最初の回の時刻のまま） */
  let attemptingSinceMs: number | null = null;
  /** 最後に測り終えた時刻。起きてからまだなら null */
  let lastMeasuredAtMs: number | null = null;
  /** 計測の、今いる段階。終わらない・失敗したときは、止まった段階が残る */
  let step: MeasureStep = "target";
  let unmeasuredLogged = false;

  /** 測れないことをログに書く。最後に測れた時刻と、止まっている段階を添える */
  const logUnmeasured = (fields: { kind?: string; reason?: string }): void =>
    deps.logger.warn("storage_unmeasured", { ...fields, last_measured_at: lastMeasuredAtMs === null ? null : new Date(lastMeasuredAtMs).toISOString(), step });
  const unmeasured = (): boolean => attemptingSinceMs !== null && deps.now() - attemptingSinceMs > UNMEASURED_AFTER_MS;

  return {
    logUnmeasured,
    unmeasured,
    begin: (nowMs: number): void => {
      attemptingSinceMs ??= nowMs;
    },
    enter: (next: MeasureStep): void => {
      step = next;
    },
    /** 15 分を過ぎても測り終えられていなければ、1 回だけログに書く */
    check: (): void => {
      if (unmeasuredLogged || !unmeasured()) return;
      unmeasuredLogged = true;
      logUnmeasured({ reason: "timeout" });
    },
    done: (nowMs: number): void => {
      const doneAtMs = deps.now();
      // 起きてから 1 度も測れていなければ、測り始めてからの長さにする
      if (unmeasuredLogged) deps.logger.info("storage_measured", { gap_ms: doneAtMs - (lastMeasuredAtMs ?? attemptingSinceMs ?? nowMs) });
      lastMeasuredAtMs = doneAtMs;
      attemptingSinceMs = null;
      unmeasuredLogged = false;
    },
  };
}

/** 最後に測り終えた値。ハートビートと NDF へ渡す */
type Latest = { readonly reading: StorageReading; readonly vdisk: number | null; readonly forecast: number | null };

/** 測る場所の印。推移の記録とハートビートの両方に付ける */
const targetMarks = (target: StorageTarget): { estimated?: true; windows_drive_unreadable?: true } => ({
  ...(target.estimated ? { estimated: true } : {}),
  ...(target.windowsDriveUnreadable ? { windows_drive_unreadable: true } : {}),
});

/** ハートビートに載せる形にする */
function machineReport({ reading, vdisk, forecast }: Latest, memory: StageMemory, items: readonly BreakdownItem[]): MachineStorage | null {
  const sorted = [...items].sort((a, b) => b.bytes - a.bytes);
  // PC の Docker のビルドキャッシュは自動で消し切れない（利用者の分に触れない）ので、上位に入らなくても、最後の 1 件として量を見せる
  const cache = sorted.slice(STORAGE_TOP_MAX).filter((item) => item.name === "docker:Build Cache");
  const top = [...sorted.slice(0, STORAGE_TOP_MAX - cache.length), ...cache];
  const parsed = machineStorage.safeParse({
    stage: memory.stage,
    reasons: memory.reasons,
    kind: reading.target.kind,
    ...targetMarks(reading.target),
    free_bytes: reading.freeBytes,
    total_bytes: reading.totalBytes,
    ...(vdisk === null ? {} : { vdisk_bytes: vdisk }),
    forecast_seconds: forecast === null ? null : Math.ceil(forecast / 1000),
    top,
    top_remaining: sorted.length - top.length,
    measured_at: new Date(reading.atMs).toISOString(),
  });
  return parsed.success ? parsed.data : null;
}

/** 測って推移の記録に残し、段階を決め直す部分。いつ測るかは createStorageMonitor が決める */
function createMeasurer(deps: StorageMonitorDeps, watch: ReturnType<typeof createMeasureWatch>) {
  const fsStat: StatFs = deps.statfs ?? (async (path) => await statfs(path));
  const resolveTarget = createTargetResolver(deps, join(historyDir(deps.dir), DOCKER_DISK_FILE));
  const breakdowns = createBreakdowns(deps);
  const write = createHistoryWriter(deps.dir, deps.logger);
  let reading: StorageReading | null = null;
  let samples: Sample[] | null = null;
  let memory: StageMemory = { stage: "normal", reasons: [], betterSinceMs: null };
  let latest: Latest | null = null;
  let dockerDiskMissing = false;

  /** 直近 2 時間の空きに今の値を足す。前の値から減った量も返す（前の値が無ければ 0） */
  const addSample = async (nowMs: number, freeBytes: number): Promise<{ recent: readonly Sample[]; droppedBytes: number }> => {
    samples ??= await readSamples(deps.dir, nowMs - FORECAST_WINDOW_MS, nowMs);
    const previous = samples.at(-1);
    samples = [...samples.filter((s) => s.atMs >= nowMs - FORECAST_WINDOW_MS), { atMs: nowMs, freeBytes }];
    return { recent: samples, droppedBytes: previous === undefined ? 0 : previous.freeBytes - freeBytes };
  };

  /** 測った場所に `Docker.raw` が無ければ、違うディスクを測っているかもしれないので、無くなったときに 1 回だけログに残す */
  const noteDockerDisk = (target: StorageTarget, vdisk: number | null): void => {
    const missing = target.kind === "docker_desktop_mac" && vdisk === null;
    if (missing && !dockerDiskMissing) deps.logger.warn("storage_docker_disk_missing");
    dockerDiskMissing = missing;
  };

  /** 段階を決め直す。変わり目か初めての計測なら、ログに残して推移の記録の行を返す */
  const updateStage = ({ target, freeBytes, totalBytes, atMs }: StorageReading, forecast: number | null): HistoryLine[] => {
    const from = memory.stage;
    memory = nextStage(memory, { freeBytes, totalBytes, forecastMs: forecast, growthBytes: breakdowns.growthBytes(atMs) }, atMs);
    const { stage: to, reasons } = memory;
    if (to === from && latest !== null) return [];
    deps.logger[to === "normal" ? "info" : "warn"]("storage_stage_changed", { from, to, reasons: reasons.join(","), free_bytes: freeBytes, kind: target.kind });
    return [{ type: "stage", at: new Date(atMs).toISOString(), from, to, reasons, free_bytes: freeBytes }];
  };

  const measure = async (nowMs: number): Promise<void> => {
    watch.enter("target");
    const target = await resolveTarget();
    if (target === null) return;
    watch.enter("space");
    const space = await smallestSpace(fsStat, target.paths);
    if (space === null) {
      watch.logUnmeasured({ kind: target.kind });
      return;
    }
    const current: StorageReading = { target, freeBytes: space.free, totalBytes: space.total, atMs: nowMs };
    reading = current;
    watch.enter("samples");
    const { recent, droppedBytes } = await addSample(nowMs, space.free);
    watch.enter("vdisk");
    const vdisk = await vdiskBytes(target.vdisk);
    noteDockerDisk(target, vdisk);
    const at = new Date(nowMs).toISOString();
    const sample = {
      type: "sample" as const,
      at,
      ...(deps.offline?.() === true ? { offline: true as const } : {}),
      kind: target.kind,
      free_bytes: space.free,
      total_bytes: space.total,
      ...targetMarks(target),
      ...(vdisk === null ? {} : { vdisk_bytes: vdisk }),
    };
    const lines: HistoryLine[] = [];
    if (breakdowns.due(nowMs, droppedBytes)) {
      watch.enter("breakdown");
      const items = await breakdowns.read(nowMs, space.total - space.free, vdisk);
      if (items !== null) lines.push({ type: "breakdown", at, items });
    }
    const forecast = forecastMs(recent, nowMs, floorsOf(space.total).stop);
    lines.push(...updateStage(current, forecast));
    latest = { reading: current, vdisk, forecast };
    watch.enter("record");
    await write([{ ...sample, stage: memory.stage }, ...lines], nowMs);
    watch.done(nowMs);
  };

  return { measure, write, breakdowns, reading: () => reading, latest: () => latest, memory: () => memory };
}

/** 空きを 5 分ごとに測り、推移の記録に残し、段階を決める */
export function createStorageMonitor(deps: StorageMonitorDeps): StorageMonitor {
  const watch = createMeasureWatch(deps);
  const { measure, write, breakdowns, reading, latest, memory } = createMeasurer(deps, watch);
  let running: Promise<void> | null = null;
  let lastSampleAtMs: number | null = null;

  const measureOnce = async (nowMs: number): Promise<void> => {
    lastSampleAtMs = nowMs;
    watch.begin(nowMs);
    try {
      await measure(nowMs);
    } catch (error) {
      watch.logUnmeasured({ reason: errorCode(error) });
    }
  };
  const start = (nowMs: number): Promise<void> => {
    const current = measureOnce(nowMs).finally(() => {
      running = null;
    });
    running = current;
    return current;
  };

  return {
    tick: async () => {
      const nowMs = deps.now();
      watch.check();
      if (running !== null || (lastSampleAtMs !== null && nowMs - lastSampleAtMs < SAMPLE_EVERY_MS)) return;
      await start(nowMs);
    },
    measureNow: async () => {
      if (running !== null) await running;
      const before = reading();
      await start(deps.now());
      const after = reading();
      return after === before ? null : after;
    },
    stage: () => (latest() === null ? null : memory().stage),
    record: async (line) => await write([line], deps.now()),
    decisions: async (sinceMs) => (await readHistory(deps.dir, sinceMs, deps.now())).flatMap(({ row }) => (row.type === "decision" ? [row] : [])),
    causes: breakdowns.causes,
    sessionBytes: breakdowns.sessionBytes,
    containerSizes: breakdowns.containerSizes,
    report: () => {
      const last = latest();
      return last === null ? null : machineReport(last, memory(), breakdowns.latestItems());
    },
    note: async (line) => await write([line], deps.now()),
    hostDisk: () => {
      const last = latest()?.reading;
      return last === undefined || deps.now() - last.atMs > HOST_DISK_FRESH_MS ? null : { free_bytes: last.freeBytes, measured_at: new Date(last.atMs).toISOString(), kind: last.target.kind };
    },
    unmeasured: watch.unmeasured,
  };
}

/** NDF へ渡す PC 本体の空き（devbasex/ai-plugins#6751 の `NDF_HOST_DISK_FILE` のファイルの中身）。PC のパスと名前は入れない */
export type HostDisk = { readonly free_bytes: number; readonly measured_at: string; readonly kind: TargetKind };

/**
 * 動いているセッションのコンテナの、自分の分の共有ディレクトリへ、PC 本体の空きを書く。古くなって渡せない（null）ときは消し、NDF はコンテナから見える空きだけで確かめる。
 * 書けなかったコンテナの数を返す
 */
export async function deliverHostDisk(places: readonly SessionPlace[], disk: HostDisk | null): Promise<number> {
  let failed = 0;
  for (const place of places) {
    const path = hostDiskFile(place.container_id);
    const done =
      disk === null ? (await place.run("rm")(["-f", path], { timeoutMs: 30_000 }).catch(() => null))?.code === 0 : await writeRelayFile(place, path, JSON.stringify(disk));
    if (!done) failed += 1;
  }
  return failed;
}
