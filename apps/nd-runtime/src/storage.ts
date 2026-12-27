import { appendFile, mkdir, readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { machineStorage, type MachineStorage, STORAGE_STAGES, STORAGE_TOP_MAX, type StorageLogLine, type storageReason, type StorageStage, type storageTargetKind } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { writeRelayFile } from "./approval-triages.ts";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import type { LogWriter } from "./logs.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { hostDiskFile, SESSION_LABEL, sessionNames } from "./session-containers.ts";
import { SESSION_IMAGE_LABEL } from "./session-image.ts";
import { readTextOrNull, writeSmall } from "./state.ts";
import type { Cause, StorageDecisionLine } from "./storage-asks.ts";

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
const RECOVER_MARGIN_BYTES = 5 * GB;
const RECOVER_HOLD_MS = 15 * MINUTE_MS;
/** 推移の記録を残す日数 */
const HISTORY_KEEP_MS = 30 * 24 * HOUR_MS;
const HISTORY_DIR = "storage";
/** Docker のサイドカーの中の Docker のソケット（session-manager/sidecar.ts の dockerd の --host） */
const SIDECAR_SOCKET = "unix:///work/.nd/run/docker.sock";
const HISTORY_NAME = /^storage-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** 段階の下限。大きいディスクは決まった量、256 GB 未満のディスクはディスクの大きさの比で下げる */
const FLOORS = {
  large: { attention: 60 * GB, throttle: 40 * GB, stop: 20 * GB },
  small: { attention: 0.24, throttle: 0.16, stop: 0.08 },
} as const;
const SMALL_DISK_BYTES = 256 * GB;

/** NDF へ渡す PC 本体の空きを、測った時刻からこれだけの間だけ渡す。古くなったら消し、NDF はコンテナから見える空きだけで確かめる */
const HOST_DISK_FRESH_MS = 15 * MINUTE_MS;

/** 測り始めてからこれだけ測り終えられなければ、測れていないとログとフロントに出す */
const UNMEASURED_AFTER_MS = 15 * MINUTE_MS;
/** 使っている `Docker.raw` を探す `ps` を待つ上限 */
const PS_TIMEOUT_MS = 10_000;
/** 前に `ps` で読めた `Docker.raw` のパスを覚えるファイル */
const DOCKER_DISK_FILE = "docker-disk";

/** ストレージの段階の並び（後ろほど悪い） */
const rank = (stage: StorageStage): number => STORAGE_STAGES.indexOf(stage);

/** 注意に入った理由。空きが下限を下回った・停止の下限まで 24 時間以内の見込み・内訳のどれかが急に増えた */
type StageReason = z.infer<typeof storageReason>;

/** 測る場所の種類（disk-space.md の「測るファイルシステム」の表の行） */
type TargetKind = z.infer<typeof storageTargetKind>;

export type StorageTarget = {
  readonly kind: TargetKind;
  /** 測るパス。2 つあれば少ない方を空きとする */
  readonly paths: readonly string[];
  /** 仮想ディスクのファイル。実際の使用量を記録する */
  readonly vdisk: string | null;
  /** 推定（Docker のデータの置き場が分からず、利用者のホームを測る） */
  readonly estimated: boolean;
  /** WSL2 で Windows のドライブを測れない */
  readonly windowsDriveUnreadable: boolean;
};

/** 測る場所を決める材料。どれも nd ランタイムが PC の上で読める */
export type TargetFacts = {
  readonly os: "darwin" | "linux" | "wsl";
  readonly home: string;
  /** `docker info` の `OperatingSystem` と `DockerRootDir`。Docker が応えなければ null */
  readonly operatingSystem: string;
  readonly dockerRootDir: string;
  /** macOS の Docker Desktop が使っている `Docker.raw` のパス。分からなければ null */
  readonly macDockerDisk: string | null;
  /** WSL2 から見た、Docker Desktop の仮想ディスクを置いた Windows のドライブ（`/mnt/c` など）。読めなければ null */
  readonly windowsDockerDrive: string | null;
  /** WSL2 から見た、このディストリビューションの `ext4.vhdx` を置いた Windows のドライブ。読めなければ null */
  readonly distroDrive: string | null;
};

const DOCKER_RAW = "Docker.raw";
const MAC_DEFAULT_DATA = "Library/Containers/com.docker.docker/Data/vms/0/data";
const LINUX_DESKTOP_DATA = ".docker/desktop/vms/0/data";

const isDockerDesktop = (operatingSystem: string): boolean => /docker desktop/i.test(operatingSystem);

/** Docker のデータを置いた PC 本体のファイルシステムを決める（disk-space.md の「測るファイルシステム」） */
export function targetOf(facts: TargetFacts): StorageTarget {
  const desktop = isDockerDesktop(facts.operatingSystem);
  const base = { vdisk: null, estimated: false, windowsDriveUnreadable: false };
  if (facts.os === "darwin") {
    if (!desktop) return { ...base, kind: "other", paths: [facts.home], estimated: true };
    const disk = facts.macDockerDisk ?? join(facts.home, MAC_DEFAULT_DATA, DOCKER_RAW);
    return { ...base, kind: "docker_desktop_mac", paths: [dirname(disk)], vdisk: disk };
  }
  if (facts.os === "wsl") {
    // WSL2 は仮想ディスクなので、中から見た空きでなく Windows のドライブを主にする。読めなければ中の値だけで動き、理由を残す
    if (desktop) {
      return facts.windowsDockerDrive === null
        ? { ...base, kind: "docker_desktop_wsl", paths: [facts.home], windowsDriveUnreadable: true }
        : { ...base, kind: "docker_desktop_wsl", paths: [facts.windowsDockerDrive] };
    }
    return facts.distroDrive === null
      ? { ...base, kind: "docker_engine_wsl", paths: [facts.dockerRootDir], windowsDriveUnreadable: true }
      : { ...base, kind: "docker_engine_wsl", paths: [facts.dockerRootDir, facts.distroDrive] };
  }
  if (desktop) {
    const data = join(facts.home, LINUX_DESKTOP_DATA);
    return { ...base, kind: "docker_desktop_linux", paths: [data], vdisk: join(data, DOCKER_RAW) };
  }
  return { ...base, kind: "docker_engine_linux", paths: [facts.dockerRootDir] };
}

type Floors = { readonly attention: number; readonly throttle: number; readonly stop: number };

/** ディスクの大きさから段階の下限を決める */
export function floorsOf(totalBytes: number): Floors {
  if (totalBytes >= SMALL_DISK_BYTES) return FLOORS.large;
  const { attention, throttle, stop } = FLOORS.small;
  return { attention: totalBytes * attention, throttle: totalBytes * throttle, stop: totalBytes * stop };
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

/** `docker system df` の大きさ（`15.46GB`・`0B`・`1.2kB`。Docker は 1000 の桁で書く） */
export function parseDockerSize(text: string): number | null {
  const m = /^([\d.]+)\s*([kMGTP]?)B$/.exec(text.trim());
  if (m === null) return null;
  const power = { "": 0, k: 1, M: 2, G: 3, T: 4, P: 5 }[m[2] as "" | "k" | "M" | "G" | "T" | "P"];
  return Math.round(Number(m[1]) * 1000 ** power);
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
 * サイドカーのデータのボリューム・コンテナの書き込みの層を読む。ndImages は nd-factory のラベルがあるイメージの ID。読めなければ null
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

/** 推移の記録から、指定の時刻より後の空きの値を読む（起こし直した後も見込みを続けるため） */
async function readSamples(dir: string, sinceMs: number, nowMs: number): Promise<Sample[]> {
  const dates = [...new Set([dateOf(sinceMs), dateOf(nowMs)])];
  const samples: Sample[] = [];
  for (const date of dates) {
    const text = await readFile(historyFile(dir, date), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const row = JSON.parse(line) as { type?: unknown; at?: unknown; free_bytes?: unknown };
        const atMs = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
        if (row.type === "sample" && typeof row.free_bytes === "number" && atMs >= sinceMs) samples.push({ atMs, freeBytes: row.free_bytes });
      } catch {
        // 満杯で途中まで書けた行は読まない
      }
    }
  }
  return samples.sort((a, b) => a.atMs - b.atMs);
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

/** `docker info --format '{{json .}}'` の、測る場所を決めるのに使う欄。読めなければ null */
function parseInfo(stdout: string): { OperatingSystem?: unknown; DockerRootDir?: unknown } | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

/** Docker Desktop の仮想マシンのプロセス（`com.docker.virtualization`）の行。実行ファイルのパスで始まる */
const DOCKER_VM = /^(?:\/.*\/)?com\.docker\.virtualization(?:\s|$)/;
const isDockerRaw = (path: string): boolean => path.startsWith("/") && path.endsWith(`/${DOCKER_RAW}`);
/**
 * プロセスの引数の一覧（1 行 1 件）から、Docker Desktop の仮想マシンの `--disk` にある `Docker.raw` のパスだけを取り出す。無ければ null。
 * パスには空白が入りうるので、次の ` --` か行の終わりまでを値とする
 */
function dockerDiskOf(listing: string): string | null {
  for (const line of listing.split("\n")) {
    const [command = "", ...options] = line.split(" --");
    if (!DOCKER_VM.test(command)) continue;
    const disk = options.filter((option) => /^disk[ =]/.test(option)).map((option) => option.slice("disk ".length).trim()).find(isDockerRaw);
    if (disk !== undefined) return disk;
  }
  return null;
}

type StatFs = (path: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;

export type StorageMonitorDeps = {
  /** nd ランタイムの状態のディレクトリ。推移の記録は `storage/` に置く */
  dir: string;
  io: Pick<Io, "platform" | "home" | "env" | "exec">;
  /** PC の Docker を打つ実行器 */
  docker: CommandRunner;
  now: () => number;
  /** 段階の変わり目は info（平常でない段階へは warn）、測れない・書けないは warn で残す */
  logger: Pick<LogWriter, "info" | "warn">;
  /** テストは差し替える（既定は `fs.statfs`） */
  statfs?: StatFs;
  /** WSL2 かを見るファイルの中身（既定は /proc/version を読む） */
  procVersion?: () => Promise<string>;
  /** サーバーに届かない間か。真の間に測った値は、つながり直した後に送る（既定は偽） */
  offline?: () => boolean;
  /** 自分の利用者のプロセスの引数を読む `ps`（既定は macOS の `/bin/ps`） */
  ps?: CommandRunner;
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
  /** 増えた原因。内訳のうち 1 時間に増えた量の多いもの 3 つ。1 時間前の内訳が無ければ、今の量の多いもの 3 つ */
  causes(): readonly Cause[];
  /** 最後の内訳（1 時間ごと）での、セッションを削除すると空く大きさ（作業場所・サイドカーのデータ・コンテナの書き込みの層）。まだ測っていなければ null */
  sessionBytes(sessionId: string): number | null;
  /** ハートビートに載せる、最後に測った値と段階。まだ測っていなければ null */
  report(): MachineStorage | null;
  /** NDF へ渡す PC 本体の空き。まだ測っていないか、最後に測ってから 15 分を過ぎたら null */
  hostDisk(): HostDisk | null;
  /** 出来事（片付け・OS の通知・スリープ）を推移の記録に書く。満杯で書けなければ、書けるまでメモリに持つ */
  note(line: Extract<HistoryLine, { type: "cleaned" | "os_notice" | "asleep" }>): Promise<void>;
  /** 測り始めてから 15 分を過ぎても、測って記録し終えられていない */
  unmeasured(): boolean;
};

/** 計測の段階。target は測る場所を決める（`docker info` など）、space は空きを読む、samples は推移の記録を読み直す、vdisk は仮想ディスクのファイルを読む、breakdown は内訳を読む、record は推移の記録に書く */
type MeasureStep = "target" | "space" | "samples" | "vdisk" | "breakdown" | "record";

/** 空きを 5 分ごとに測り、推移の記録に残し、段階を決める */
export function createStorageMonitor(deps: StorageMonitorDeps): StorageMonitor {
  const fsStat: StatFs = deps.statfs ?? (async (path) => await statfs(path));
  let running: Promise<void> | null = null;
  let reading: StorageReading | null = null;
  let lastSampleAtMs: number | null = null;
  let lastBreakdownAtMs: number | null = null;
  let lastTarget: StorageTarget | null = null;
  let samples: Sample[] | null = null;
  let breakdowns: { atMs: number; items: readonly BreakdownItem[] }[] = [];
  let memory: StageMemory = { stage: "normal", reasons: [], betterSinceMs: null };
  let measured = false;
  /** 最後に測った値。ハートビートと NDF へ渡す */
  let latest: { atMs: number; target: StorageTarget; free: number; total: number; vdisk: number | null; forecast: number | null } | null = null;
  /** 書けなかった行。満杯で書けない間はメモリに持ち、書けたときにまとめて書く */
  let pending: HistoryLine[] = [];
  let writeFailed = false;
  let lastPruneDate: string | null = null;
  /** まだ測り終えていない計測を始めた時刻。測り終えたら null（失敗をくり返す間は、最初の回の時刻のまま） */
  let attemptingSinceMs: number | null = null;
  /** 最後に測り終えた時刻。起きてからまだなら null */
  let lastMeasuredAtMs: number | null = null;
  /** 計測の、今いる段階。終わらない・失敗したときは、止まった段階が残る */
  let step: MeasureStep = "target";
  let unmeasuredLogged = false;
  // launchd から起きると言語の設定が無く、`ps` が ASCII でない文字を別の表し方に替えるので、UTF-8 を渡す
  const ps = deps.ps ?? createCommandRunner("/bin/ps", { LC_ALL: "en_US.UTF-8" });
  /** 前に `ps` で読めた `Docker.raw`。まだファイルを読んでいなければ undefined */
  let knownDockerDisk: string | null | undefined;
  /** ファイルに書けている値。満杯などで書けなければ、次に測るときに書き直す */
  let savedDockerDisk: string | null = null;
  let dockerDiskMissing = false;
  /** WSL2 の Windows のドライブは変わらないので、1 度だけ読む */
  let wslDrives: Promise<{ docker: string | null; distro: string | null }> | null = null;

  const osOf = async (): Promise<TargetFacts["os"] | null> => await pcOsOf(deps.io.platform, deps.procVersion);

  /** Windows のパス（`C:\Users\...`）から、WSL2 で見えるドライブ（`/mnt/c`） */
  const driveOf = (path: string): string | null => {
    const letter = /([A-Za-z]):\\/.exec(path)?.[1];
    return letter === undefined ? null : `/mnt/${letter.toLowerCase()}`;
  };
  const execText = async (command: string, args: readonly string[]): Promise<string | null> => {
    try {
      const result = await deps.io.exec(command, args);
      return result.code === 0 ? result.output : null;
    } catch {
      return null;
    }
  };
  const readWslDrives = async (): Promise<{ docker: string | null; distro: string | null }> => {
    const local = await execText("cmd.exe", ["/c", "echo %LOCALAPPDATA%"]);
    const distroName = deps.io.env["WSL_DISTRO_NAME"];
    const listing = await execText("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss | ForEach-Object { $p = Get-ItemProperty $_.PSPath; \"$($p.DistributionName)`t$($p.BasePath)\" }",
    ]);
    const base = (listing ?? "")
      .split(/\r?\n/)
      .map((line) => line.split("\t"))
      .find(([name]) => name !== undefined && name === distroName)?.[1];
    return { docker: local === null ? null : driveOf(local), distro: base === undefined ? null : driveOf(base) };
  };

  /**
   * macOS の Docker Desktop が使っている `Docker.raw`。動いている仮想マシンの引数から読み、無ければ前に読めた場所にする。どちらも無ければ null。
   * Docker Desktop の設定のファイルは開かない（開くと、macOS がほかのアプリのデータへの許可を利用者に求める。#1965）。
   * 引数の一覧にはほかのプロセスの秘密が入りうるので、一覧も `ps` の失敗の中身も、ログとエラーに出さない
   */
  const readMacDockerDisk = async (): Promise<string | null> => {
    const file = join(historyDir(deps.dir), DOCKER_DISK_FILE);
    if (knownDockerDisk === undefined) {
      const saved = await readTextOrNull(file).catch(() => null);
      savedDockerDisk = saved !== null && isDockerRaw(saved) ? saved : null;
      knownDockerDisk = savedDockerDisk;
    }
    // `-a` を付けないので、自分の利用者のプロセスだけが出る。`-x` は端末を持たないもの、`-ww` は長い引数を切らないため
    const listed = await ps(["-xww", "-o", "args="], { timeoutMs: PS_TIMEOUT_MS }).catch(() => null);
    const inUse = listed === null || listed.code !== 0 ? null : dockerDiskOf(listed.stdout);
    if (inUse !== null) {
      knownDockerDisk = inUse;
      if (inUse !== savedDockerDisk && (await writeSmall(file, inUse))) savedDockerDisk = inUse;
    }
    return knownDockerDisk;
  };

  const resolveTarget = async (): Promise<StorageTarget | null> => {
    const os = await osOf();
    if (os === null) return null;
    const info = await deps.docker(["info", "--format", "{{json .}}"], { timeoutMs: 30_000 }).catch(() => null);
    const parsed = info !== null && info.code === 0 ? parseInfo(info.stdout) : null;
    // Docker が応えないときは、前に決めた場所を測り続ける
    if (parsed === null) return lastTarget;
    const operatingSystem = typeof parsed.OperatingSystem === "string" ? parsed.OperatingSystem : "";
    const dockerRootDir = typeof parsed.DockerRootDir === "string" && parsed.DockerRootDir !== "" ? parsed.DockerRootDir : "/var/lib/docker";
    if (os === "wsl") wslDrives ??= readWslDrives();
    const drives = os === "wsl" ? await wslDrives : { docker: null, distro: null };
    return targetOf({
      os,
      home: deps.io.home,
      operatingSystem,
      dockerRootDir,
      macDockerDisk: os === "darwin" && isDockerDesktop(operatingSystem) ? await readMacDockerDisk() : null,
      windowsDockerDrive: drives?.docker ?? null,
      distroDrive: drives?.distro ?? null,
    });
  };

  /** 1 つのパスの空きと大きさ。読めなければ親を測る（Linux の `/var/lib/docker` は利用者が読めない） */
  const measurePath = async (path: string): Promise<{ free: number; total: number } | null> => {
    for (let current = path; ; current = dirname(current)) {
      try {
        const s = await fsStat(current);
        return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
      } catch {
        if (dirname(current) === current) return null;
      }
    }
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
  const dockerText = async (args: readonly string[], timeoutMs: number): Promise<string | null> => {
    const result = await deps.docker(args, { timeoutMs }).catch(() => null);
    return result === null || result.code !== 0 ? null : result.stdout;
  };

  /** 動いているセッション 1 つの `/tmp`（コンテナの書き込みの層の中）と、Docker のサイドカーのビルドキャッシュ */
  const runningItems = async (sessionId: string): Promise<BreakdownItem[]> => {
    const names = sessionNames(sessionId, "");
    const items: BreakdownItem[] = [];
    // 読めないファイルがあると du は 0 でない終了コードで終わるが、読めた分の合計は出す。別のファイルシステム（シークレットの tmpfs）は数えない
    const du = await deps.docker(["exec", names.container, "du", "-skx", "/tmp"], { timeoutMs: 60_000 }).catch(() => null);
    const tmp = du === null ? null : duBytes(du.stdout);
    if (tmp !== null) items.push({ name: `session:${sessionId}:tmp`, bytes: tmp });
    const inner = await dockerText(["exec", names.sidecar, "docker", "--host", SIDECAR_SOCKET, "system", "df", "--format", "{{json .}}"], 60_000);
    const cache = inner === null ? undefined : dfItems(inner, "").find((item) => item.name === "Build Cache");
    if (cache !== undefined) items.push({ name: `session:${sessionId}:build_cache`, bytes: cache.bytes });
    return items;
  };

  /**
   * 内訳。PC の Docker の種類ごとの大きさ・nd-factory のラベルがあるもの・セッションごとの作業場所・`/tmp`・ビルドキャッシュ・nd-factory の外。
   * nd-factory の外は、PC 本体の使用量から、仮想ディスクのファイルの使用量（無ければ PC の Docker の合計）を引いた残り。
   * 細かい内訳（`docker system df -v`）を読めなくても、種類ごとの大きさと nd-factory の外は残す
   */
  const readBreakdown = async (usedBytes: number, vdisk: number | null): Promise<BreakdownItem[] | null> => {
    const plain = await dockerText(["system", "df", "--format", "{{json .}}"], 120_000);
    if (plain === null) return null;
    const items = dfItems(plain, "docker:");
    const ndImages = new Set((await dockerText(["image", "ls", "--all", "--filter", `label=${SESSION_IMAGE_LABEL}`, "--format", "{{.ID}}"], 60_000))?.split("\n").filter((id) => id !== "") ?? []);
    const verboseText = await dockerText(["system", "df", "--verbose", "--format", "{{json .}}"], 120_000);
    const verbose = verboseText === null ? null : parseVerboseDf(verboseText, ndImages);
    if (verbose !== null) {
      items.push(...verbose.items);
      for (const session of verbose.running) items.push(...(await runningItems(session)));
    }
    const docker = items.filter((item) => item.name.startsWith("docker:")).reduce((sum, item) => sum + item.bytes, 0);
    items.push({ name: "outside", bytes: Math.max(0, usedBytes - (vdisk ?? docker)) });
    return items;
  };

  /** 内訳のどれかが、1 時間より前の内訳から増えた量の最大 */
  const growthOf = (nowMs: number): number => {
    const latest = breakdowns.at(-1);
    const base = [...breakdowns].reverse().find((b) => b.atMs <= nowMs - HOUR_MS);
    if (latest === undefined || base === undefined) return 0;
    return Math.max(0, ...latest.items.map((item) => item.bytes - (base.items.find((b) => b.name === item.name)?.bytes ?? 0)));
  };

  const write = async (lines: readonly HistoryLine[], nowMs: number): Promise<void> => {
    pending.push(...lines);
    try {
      await mkdir(historyDir(deps.dir), { recursive: true });
      const byDate = new Map<string, string[]>();
      for (const line of pending) {
        const date = dateOf(Date.parse(line.at));
        byDate.set(date, [...(byDate.get(date) ?? []), JSON.stringify(line)]);
      }
      for (const [date, rows] of byDate) await appendFile(historyFile(deps.dir, date), `${rows.join("\n")}\n`);
      pending = [];
      if (writeFailed) deps.logger.info("storage_history_written");
      writeFailed = false;
      if (lastPruneDate !== dateOf(nowMs)) {
        lastPruneDate = dateOf(nowMs);
        await pruneHistory(deps.dir, nowMs);
      }
    } catch (error) {
      if (!writeFailed) deps.logger.warn("storage_history_write_failed", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
      writeFailed = true;
    }
  };

  /** 測れないことをログに書く。最後に測れた時刻と、止まっている段階を添える */
  const logUnmeasured = (fields: { kind?: string; reason?: string }): void =>
    deps.logger.warn("storage_unmeasured", { ...fields, last_measured_at: lastMeasuredAtMs === null ? null : new Date(lastMeasuredAtMs).toISOString(), step });

  const measure = async (nowMs: number): Promise<void> => {
    step = "target";
    const target = await resolveTarget();
    if (target === null) return;
    lastTarget = target;
    step = "space";
    const values = (await Promise.all(target.paths.map(measurePath))).filter((v) => v !== null);
    const smallest = values.reduce<{ free: number; total: number } | null>((min, v) => (min === null || v.free < min.free ? v : min), null);
    if (smallest === null) {
      logUnmeasured({ kind: target.kind });
      return;
    }
    reading = { target, freeBytes: smallest.free, totalBytes: smallest.total, atMs: nowMs };
    step = "samples";
    samples ??= await readSamples(deps.dir, nowMs - FORECAST_WINDOW_MS, nowMs);
    const previous = samples.at(-1);
    samples = [...samples.filter((s) => s.atMs >= nowMs - FORECAST_WINDOW_MS), { atMs: nowMs, freeBytes: smallest.free }];
    const at = new Date(nowMs).toISOString();
    step = "vdisk";
    const vdisk = await vdiskBytes(target.vdisk);
    // 測った場所に `Docker.raw` が無ければ、違うディスクを測っているかもしれない
    const missing = target.kind === "docker_desktop_mac" && vdisk === null;
    if (missing && !dockerDiskMissing) deps.logger.warn("storage_docker_disk_missing");
    dockerDiskMissing = missing;
    const lines: HistoryLine[] = [];
    const sample = {
        type: "sample" as const,
        at,
        ...(deps.offline?.() === true ? { offline: true as const } : {}),
        kind: target.kind,
        free_bytes: smallest.free,
        total_bytes: smallest.total,
        ...(target.estimated ? { estimated: true as const } : {}),
        ...(target.windowsDriveUnreadable ? { windows_drive_unreadable: true as const } : {}),
        ...(vdisk === null ? {} : { vdisk_bytes: vdisk }),
      };
    const dropped = previous !== undefined && previous.freeBytes - smallest.free >= BREAKDOWN_DROP_BYTES;
    if (lastBreakdownAtMs === null || nowMs - lastBreakdownAtMs >= BREAKDOWN_EVERY_MS || dropped) {
      lastBreakdownAtMs = nowMs;
      step = "breakdown";
      const items = await readBreakdown(smallest.total - smallest.free, vdisk);
      if (items !== null) {
        breakdowns = [...breakdowns.filter((b) => b.atMs >= nowMs - 2 * HOUR_MS), { atMs: nowMs, items }];
        lines.push({ type: "breakdown", at, items });
      }
    }
    const forecast = forecastMs(samples, nowMs, floorsOf(smallest.total).stop);
    const next = nextStage(memory, { freeBytes: smallest.free, totalBytes: smallest.total, forecastMs: forecast, growthBytes: growthOf(nowMs) }, nowMs);
    if (next.stage !== memory.stage || !measured) {
      lines.push({ type: "stage", at, from: memory.stage, to: next.stage, reasons: next.reasons, free_bytes: smallest.free });
      deps.logger[next.stage === "normal" ? "info" : "warn"]("storage_stage_changed", { from: memory.stage, to: next.stage, reasons: next.reasons.join(","), free_bytes: smallest.free, kind: target.kind });
    }
    lines.unshift({ ...sample, stage: next.stage });
    memory = next;
    measured = true;
    latest = { atMs: nowMs, target, free: smallest.free, total: smallest.total, vdisk, forecast };
    step = "record";
    await write(lines, nowMs);
    const doneAtMs = deps.now();
    // 起きてから 1 度も測れていなければ、測り始めてからの長さにする
    if (unmeasuredLogged) deps.logger.info("storage_measured", { gap_ms: doneAtMs - (lastMeasuredAtMs ?? attemptingSinceMs ?? nowMs) });
    lastMeasuredAtMs = doneAtMs;
    attemptingSinceMs = null;
    unmeasuredLogged = false;
  };

  const unmeasured = (): boolean => attemptingSinceMs !== null && deps.now() - attemptingSinceMs > UNMEASURED_AFTER_MS;

  const measureOnce = async (nowMs: number): Promise<void> => {
    lastSampleAtMs = nowMs;
    attemptingSinceMs ??= nowMs;
    try {
      await measure(nowMs);
    } catch (error) {
      logUnmeasured({ reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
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
      if (!unmeasuredLogged && unmeasured()) {
        unmeasuredLogged = true;
        logUnmeasured({ reason: "timeout" });
      }
      if (running !== null || (lastSampleAtMs !== null && nowMs - lastSampleAtMs < SAMPLE_EVERY_MS)) return;
      await start(nowMs);
    },
    measureNow: async () => {
      if (running !== null) await running;
      const before = reading;
      await start(deps.now());
      return reading === before ? null : reading;
    },
    stage: () => (measured ? memory.stage : null),
    record: async (line) => await write([line], deps.now()),
    causes: () => {
      const latest = breakdowns.at(-1);
      if (latest === undefined) return [];
      const base = [...breakdowns].reverse().find((b) => b.atMs <= latest.atMs - HOUR_MS);
      const grown = latest.items.map((item) => ({ name: item.name, bytes: base === undefined ? item.bytes : item.bytes - (base.items.find((b) => b.name === item.name)?.bytes ?? 0) }));
      return grown
        .filter((c) => c.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 3);
    },
    sessionBytes: (sessionId) => {
      // /tmp は書き込みの層に、ビルドキャッシュはサイドカーのデータに入っているので、足さない
      const names = ["work", "docker", "layer"].map((part) => `session:${sessionId}:${part}`);
      const found = (breakdowns.at(-1)?.items ?? []).filter((item) => names.includes(item.name));
      return found.length === 0 ? null : found.reduce((sum, item) => sum + item.bytes, 0);
    },
    report: () => {
      if (latest === null) return null;
      const sorted = [...(breakdowns.at(-1)?.items ?? [])].sort((a, b) => b.bytes - a.bytes);
      // PC の Docker のビルドキャッシュは自動で消し切れない（利用者の分に触れない）ので、上位に入らなくても、最後の 1 件として量を見せる
      const cache = sorted.slice(STORAGE_TOP_MAX).filter((item) => item.name === "docker:Build Cache");
      const top = [...sorted.slice(0, STORAGE_TOP_MAX - cache.length), ...cache];
      const parsed = machineStorage.safeParse({
        stage: memory.stage,
        reasons: memory.reasons,
        kind: latest.target.kind,
        ...(latest.target.estimated ? { estimated: true } : {}),
        ...(latest.target.windowsDriveUnreadable ? { windows_drive_unreadable: true } : {}),
        free_bytes: latest.free,
        total_bytes: latest.total,
        ...(latest.vdisk === null ? {} : { vdisk_bytes: latest.vdisk }),
        forecast_seconds: latest.forecast === null ? null : Math.ceil(latest.forecast / 1000),
        top,
        measured_at: new Date(latest.atMs).toISOString(),
      });
      return parsed.success ? parsed.data : null;
    },
    note: async (line) => await write([line], deps.now()),
    hostDisk: () => (latest === null || deps.now() - latest.atMs > HOST_DISK_FRESH_MS ? null : { free_bytes: latest.free, measured_at: new Date(latest.atMs).toISOString(), kind: latest.target.kind }),
    unmeasured,
  };
}

/** PC の OS。darwin・linux・wsl（WSL2 の中の Linux）。ほかは null */
export async function pcOsOf(platform: NodeJS.Platform, procVersion?: () => Promise<string>): Promise<"darwin" | "linux" | "wsl" | null> {
  if (platform === "darwin") return "darwin";
  if (platform !== "linux") return null;
  const version = await (procVersion ?? (async () => await readFile("/proc/version", "utf8")))().catch(() => "");
  return /microsoft/i.test(version) ? "wsl" : "linux";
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
