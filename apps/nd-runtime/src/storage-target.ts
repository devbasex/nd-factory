import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { storageTargetKind } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { readTextOrNull, writeSmall } from "./state.ts";

// PC 本体のストレージの見張り（storage.ts）が測る場所を決める。
// Docker のデータを置いた PC 本体のファイルシステムを、OS・`docker info`・Docker Desktop の仮想マシンの引数から選ぶ

/** 使っている `Docker.raw` を探す `ps` を待つ上限 */
const PS_TIMEOUT_MS = 10_000;

/** 測る場所の種類（disk-space.md の「測るファイルシステム」の表の行） */
export type TargetKind = z.infer<typeof storageTargetKind>;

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

/** PC の OS。darwin・linux・wsl（WSL2 の中の Linux）。ほかは null */
export async function pcOsOf(platform: NodeJS.Platform, procVersion?: () => Promise<string>): Promise<"darwin" | "linux" | "wsl" | null> {
  if (platform === "darwin") return "darwin";
  if (platform !== "linux") return null;
  const version = await (procVersion ?? (async () => await readFile("/proc/version", "utf8")))().catch(() => "");
  return /microsoft/i.test(version) ? "wsl" : "linux";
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

type TargetIo = Pick<Io, "platform" | "home" | "env" | "exec">;
type WslDrives = { readonly docker: string | null; readonly distro: string | null };

/** Windows のパス（`C:\Users\...`）から、WSL2 で見えるドライブ（`/mnt/c`） */
const driveOf = (path: string): string | null => {
  const letter = /([A-Za-z]):\\/.exec(path)?.[1];
  return letter === undefined ? null : `/mnt/${letter.toLowerCase()}`;
};
const execText = async (io: TargetIo, command: string, args: readonly string[]): Promise<string | null> => {
  try {
    const result = await io.exec(command, args);
    return result.code === 0 ? result.output : null;
  } catch {
    return null;
  }
};
const readWslDrives = async (io: TargetIo): Promise<WslDrives> => {
  const local = await execText(io, "cmd.exe", ["/c", "echo %LOCALAPPDATA%"]);
  const distroName = io.env["WSL_DISTRO_NAME"];
  const listing = await execText(io, "powershell.exe", [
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

/** 動いている Docker Desktop の仮想マシンの引数にある `Docker.raw`。読めなければ null */
const runningDockerDisk = async (ps: CommandRunner): Promise<string | null> => {
  // `-a` を付けないので、自分の利用者のプロセスだけが出る。`-x` は端末を持たないもの、`-ww` は長い引数を切らないため
  const listed = await ps(["-xww", "-o", "args="], { timeoutMs: PS_TIMEOUT_MS }).catch(() => null);
  return listed === null || listed.code !== 0 ? null : dockerDiskOf(listed.stdout);
};

/**
 * macOS の Docker Desktop が使っている `Docker.raw`。動いている仮想マシンの引数から読み、無ければ前に読めた場所にする。どちらも無ければ null。
 * Docker Desktop の設定のファイルは開かない（開くと、macOS がほかのアプリのデータへの許可を利用者に求める。#1965）。
 * 引数の一覧にはほかのプロセスの秘密が入りうるので、一覧も `ps` の失敗の中身も、ログとエラーに出さない
 */
function createMacDockerDisk(ps: CommandRunner, file: string): () => Promise<string | null> {
  /** 前に `ps` で読めた `Docker.raw`。まだファイルを読んでいなければ undefined */
  let knownDockerDisk: string | null | undefined;
  /** ファイルに書けている値。満杯などで書けなければ、次に測るときに書き直す */
  let savedDockerDisk: string | null = null;
  return async () => {
    if (knownDockerDisk === undefined) {
      const saved = await readTextOrNull(file).catch(() => null);
      savedDockerDisk = saved !== null && isDockerRaw(saved) ? saved : null;
      knownDockerDisk = savedDockerDisk;
    }
    const inUse = await runningDockerDisk(ps);
    if (inUse !== null) {
      knownDockerDisk = inUse;
      if (inUse !== savedDockerDisk && (await writeSmall(file, inUse))) savedDockerDisk = inUse;
    }
    return knownDockerDisk;
  };
}

export type TargetResolverDeps = {
  io: TargetIo;
  /** PC の Docker を打つ実行器 */
  docker: CommandRunner;
  /** WSL2 かを見るファイルの中身（既定は /proc/version を読む） */
  procVersion?: () => Promise<string>;
  /** 自分の利用者のプロセスの引数を読む `ps`（既定は macOS の `/bin/ps`） */
  ps?: CommandRunner;
};

/** `docker info` に答えさせて、測る場所を決めるのに使う欄を読む。Docker が応えなければ null */
const askDocker = async (docker: CommandRunner, timeoutMs: number) => {
  const info = await docker(["info", "--format", "{{json .}}"], { timeoutMs }).catch(() => null);
  return info !== null && info.code === 0 ? parseInfo(info.stdout) : null;
};

/** `docker info` の答えと、OS ごとの置き場から、測る場所を決める。答えが空なら OS の既定の置き場になる */
async function decideTarget(
  os: TargetFacts["os"],
  home: string,
  info: NonNullable<ReturnType<typeof parseInfo>>,
  read: { readonly macDockerDisk: () => Promise<string | null>; readonly wslDrives: () => Promise<WslDrives> },
): Promise<StorageTarget> {
  const operatingSystem = typeof info.OperatingSystem === "string" ? info.OperatingSystem : "";
  const dockerRootDir = typeof info.DockerRootDir === "string" && info.DockerRootDir !== "" ? info.DockerRootDir : "/var/lib/docker";
  const drives = os === "wsl" ? await read.wslDrives() : null;
  return targetOf({
    os,
    home,
    operatingSystem,
    dockerRootDir,
    macDockerDisk: os === "darwin" && isDockerDesktop(operatingSystem) ? await read.macDockerDisk() : null,
    windowsDockerDrive: drives?.docker ?? null,
    distroDrive: drives?.distro ?? null,
  });
}

// launchd から起きると言語の設定が無く、`ps` が ASCII でない文字を別の表し方に替えるので、UTF-8 を渡す
const psOf = (deps: Pick<TargetResolverDeps, "ps">): CommandRunner => deps.ps ?? createCommandRunner("/bin/ps", { LC_ALL: "en_US.UTF-8" });

/** 測る場所を決める関数を作る。dockerDiskFile は、前に `ps` で読めた `Docker.raw` のパスを覚えるファイル。対応していない OS か、Docker が 1 度も応えていなければ null */
export function createTargetResolver(deps: TargetResolverDeps, dockerDiskFile: string): () => Promise<StorageTarget | null> {
  const macDockerDisk = createMacDockerDisk(psOf(deps), dockerDiskFile);
  /** WSL2 の Windows のドライブは変わらないので、1 度だけ読む */
  let drives: Promise<WslDrives> | null = null;
  const wslDrives = (): Promise<WslDrives> => (drives ??= readWslDrives(deps.io));
  let lastTarget: StorageTarget | null = null;

  return async () => {
    const os = await pcOsOf(deps.io.platform, deps.procVersion);
    if (os === null) return null;
    const info = await askDocker(deps.docker, 30_000);
    // Docker が応えないときは、前に決めた場所を測り続ける
    if (info !== null) lastTarget = await decideTarget(os, deps.io.home, info, { macDockerDisk, wslDrives });
    return lastTarget;
  };
}

/** 測る場所を 1 度だけ決める（`setup` の確認）。PC に何も書かず、Docker が dockerTimeoutMs までに応えなければ、OS の既定の置き場にする */
export async function peekTarget(deps: Pick<TargetResolverDeps, "io" | "docker" | "ps">, os: TargetFacts["os"], dockerTimeoutMs: number): Promise<StorageTarget> {
  const info = await askDocker(deps.docker, dockerTimeoutMs);
  return await decideTarget(os, deps.io.home, info ?? {}, { macDockerDisk: async () => await runningDockerDisk(psOf(deps)), wslDrives: async () => await readWslDrives(deps.io) });
}
