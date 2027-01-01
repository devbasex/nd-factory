import { readFile, statfs } from "node:fs/promises";
import { DOCKER_MIN_MAJOR, START_FREE_GB } from "@nd-factory/contracts/pc-requirements";
import type { MachineOs } from "@nd-factory/contracts/rows/local";
import { createDockerRunner } from "./collect.ts";
import type { CommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { isErrno } from "./state.ts";
import { smallestSpace, type StatFs } from "./storage.ts";
import { createReserve, startFreeBytes } from "./storage-reserve.ts";
import { peekTarget, type TargetFacts } from "./storage-target.ts";

// `setup` が登録を申し込む前に、PC の条件をまとめて調べる（issues/3954/design.md の「PC の条件の確認」）。
// 調べるだけで PC に何も書かず、結果はターミナルにだけ出す。エラーの全文・パス・Docker の接続先は出さない

const GB = 1_000_000_000;
/** 1 つの条件を調べる上限 */
const CHECK_TIMEOUT_MS = 10_000;
/** 測る場所を `docker info` に聞く上限。応えなくても、残りの時間で既定の置き場を測れるようにする */
const DOCKER_INFO_TIMEOUT_MS = 5_000;
const LINUX_DOCKER_GUIDE = "https://github.com/devbasex/nd-factory/blob/main/docs/operations/setup-manual.md";

/** 条件 1 つの結果。short は足りない、unknown は調べられなかった。next は、short なら直し方、unknown なら確かめ方 */
type SetupCheck = { readonly name: string } & (
  | { readonly result: "ok"; readonly text: string }
  | { readonly result: "short"; readonly text: string; readonly next: string; /** 直すまで登録できない理由。無ければ、知らせて続ける */ readonly blocks?: string }
  | { readonly result: "unknown"; readonly reason: string; readonly next: string }
);

export type SetupCheckDeps = {
  /** PC の Docker を打つ実行器。利用者の設定のまま打つ（専用の設定は、作るときに状態のディレクトリへ書く） */
  docker?: CommandRunner;
  /** macOS の `ps` */
  ps?: CommandRunner;
  statfs?: StatFs;
  /** 予備タンクがもうあるか */
  reserved?: () => Promise<boolean>;
  timeoutMs?: number;
};

/** 時間内に終わらないか、投げたら null */
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
  return await Promise.race([work.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** WSL1 か WSL2 か。WSL1 と決めるのは、2 つの文字がそろったときだけにする（WSL2 を取り違えて登録を止めないため） */
async function checkWsl(procVersion: string): Promise<SetupCheck> {
  const name = "WSL2";
  const version = await readFile(procVersion, "utf8").catch(() => "");
  if (/WSL2|microsoft-standard/.test(version)) return { name, result: "ok", text: "使っています" };
  if (version.includes("Microsoft@Microsoft.com") && version.includes("4.4.0")) {
    return {
      name,
      result: "short",
      text: "WSL1 で動いています。WSL1 では登録できません",
      next: "PowerShell で wsl -l -v を実行して名前を確かめ、wsl --set-version <名前> 2 を実行します",
      blocks: "WSL2 に切り替えるまで登録できません",
    };
  }
  return { name, result: "unknown", reason: "WSL のバージョンを読み取れないため", next: "PowerShell で wsl -l -v を実行し、VERSION が 2 かを確かめます" };
}

/** Docker を使えない理由 */
type DockerProblem = "missing" | "stopped" | "forbidden";
type DockerState = { readonly kind: "running"; readonly version: string } | { readonly kind: DockerProblem } | { readonly kind: "unknown"; readonly reason: string };

/** `docker version` の結果から、Docker の状態を読む。知っている失敗だけを「足りない」とし、ほかは調べられなかったとする */
async function dockerState(docker: CommandRunner, timeoutMs: number): Promise<DockerState> {
  try {
    const { code, stdout, stderr } = await docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs });
    const version = stdout.trim();
    if (code === 0) return version === "" ? { kind: "unknown", reason: "docker version の答えを読み取れないため" } : { kind: "running", version };
    const said = `${stdout}\n${stderr}`;
    // Docker Desktop の連携を切った WSL2 では、案内の文だけを出す `docker` がある
    if (/could not be found in this WSL/i.test(said)) return { kind: "missing" };
    if (/permission denied/i.test(said)) return { kind: "forbidden" };
    if (/cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|error during connect/i.test(said)) return { kind: "stopped" };
    return { kind: "unknown", reason: "docker version が失敗したため" };
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    return { kind: "unknown", reason: isErrno(error, "ETIMEDOUT") ? `docker version が ${timeoutMs / 1000} 秒以内に返らないため` : "docker version を実行できないため" };
  }
}

const OPEN_DESKTOP = "Docker Desktop を開き、左下に「Engine running」と出るまで待ちます";
const JOIN_GROUP = `今のユーザーを docker グループに入れ、ログインし直します（手順: ${LINUX_DOCKER_GUIDE}#linux-で-docker-を使えるようにする）`;
const UPDATE_DESKTOP = "Docker Desktop の設定の Software updates で更新します";

/** Docker を使えない理由ごとの、起動の行の文・直し方と、バージョンの行に書く理由 */
const DOCKER_PROBLEMS: Readonly<Record<DockerProblem, { readonly text: string; readonly reason: string; readonly fix: Readonly<Record<MachineOs, string>> }>> = {
  missing: {
    text: "docker コマンドが見つかりません",
    reason: "docker コマンドが無いため",
    fix: {
      macos: "Docker Desktop をインストールして起動します",
      wsl: "Windows に Docker Desktop をインストールし、設定の Resources → WSL integration でこのディストリビューションをオンにします",
      linux: "Docker Engine をインストールして起動します",
    },
  },
  stopped: { text: "動いていません", reason: "Docker が動いていないため", fix: { macos: OPEN_DESKTOP, wsl: OPEN_DESKTOP, linux: "sudo systemctl start docker を実行します" } },
  forbidden: { text: "今のユーザーで使う権限がありません", reason: "Docker を使う権限が無いため", fix: { macos: JOIN_GROUP, wsl: JOIN_GROUP, linux: JOIN_GROUP } },
};
const DOCKER_UPDATE: Readonly<Record<MachineOs, string>> = {
  macos: UPDATE_DESKTOP,
  wsl: UPDATE_DESKTOP,
  linux: `Docker Engine を更新します（手順: ${LINUX_DOCKER_GUIDE}#docker-を新しくする）`,
};

function dockerChecks(state: DockerState, os: MachineOs): SetupCheck[] {
  const running = "Docker の起動";
  const version = "Docker のバージョン";
  const versionUnknown = (reason: string): SetupCheck => ({
    name: version,
    result: "unknown",
    reason,
    next: `Docker を起動してから docker version を実行し、Server の Version が ${DOCKER_MIN_MAJOR} 以上かを確かめます`,
  });
  if (state.kind === "unknown") return [{ name: running, result: "unknown", reason: state.reason, next: "docker version を実行し、Server の行が出るかを確かめます" }, versionUnknown(state.reason)];
  if (state.kind !== "running") {
    const { text, reason, fix } = DOCKER_PROBLEMS[state.kind];
    return [{ name: running, result: "short", text, next: fix[os] }, versionUnknown(reason)];
  }
  const up: SetupCheck = { name: running, result: "ok", text: "動いています" };
  const major = /^(\d+)\./.exec(state.version)?.[1];
  if (major === undefined) return [up, versionUnknown("バージョンの形を読み取れないため")];
  const text = `${major}（${DOCKER_MIN_MAJOR} 以上が必要です）`;
  return [up, Number(major) >= DOCKER_MIN_MAJOR ? { name: version, result: "ok", text } : { name: version, result: "short", text, next: DOCKER_UPDATE[os] }];
}

const TARGET_OS: Readonly<Record<MachineOs, TargetFacts["os"]>> = { macos: "darwin", linux: "linux", wsl: "wsl" };

/** Docker のデータを置いたディスクの空き。最初のコンテナが起動できる量と比べる */
async function checkSpace(dir: string, io: Io, os: MachineOs, docker: CommandRunner, deps: SetupCheckDeps, timeoutMs: number): Promise<SetupCheck> {
  const name = "空き容量";
  const measured = await within(
    (async () => {
      const target = await peekTarget({ io, docker, ...(deps.ps === undefined ? {} : { ps: deps.ps }) }, TARGET_OS[os], DOCKER_INFO_TIMEOUT_MS);
      // WSL2 の中から見た空きは仮想ディスクのもので、Windows のドライブの空きではない
      if (target.windowsDriveUnreadable) return null;
      const space = await smallestSpace(deps.statfs ?? (async (path) => await statfs(path)), target.paths);
      return space === null ? null : { ...space, needed: startFreeBytes(space.total, await (deps.reserved ?? createReserve({ dir }).verified)()) };
    })(),
    timeoutMs,
  );
  if (measured === null) {
    return os === "wsl"
      ? { name, result: "unknown", reason: "Windows のドライブの空きを読めないため", next: `Windows のエクスプローラーで「PC」を開き、ドライブの空きが ${START_FREE_GB} GB 以上かを確かめます` }
      : { name, result: "unknown", reason: "ディスクの空きを読めないため", next: `df -h を実行し、Docker のデータを置いたディスクの空きが ${START_FREE_GB} GB 以上かを確かめます` };
  }
  const { free, needed } = measured;
  const enough = free >= needed;
  // 出す値どうしが結果と食い違わないよう、足りないときの空きだけを切り捨てる
  const text = `${enough ? Math.ceil(free / GB) : Math.floor(free / GB)} GB（${Math.ceil(needed / GB)} GB 以上が必要です）`;
  return enough ? { name, result: "ok", text } : { name, result: "short", text, next: `使わないファイルやアプリを削除して、あと ${Math.ceil((needed - free) / GB)} GB 空けます` };
}

/** 条件を並べて調べる。どれかが足りなくても、残りを調べる */
async function checkPc(dir: string, io: Io, os: MachineOs, procVersion: string, deps: SetupCheckDeps): Promise<SetupCheck[]> {
  const docker = deps.docker ?? createDockerRunner();
  const timeoutMs = deps.timeoutMs ?? CHECK_TIMEOUT_MS;
  const [wsl, state, space] = await Promise.all([os === "wsl" ? checkWsl(procVersion) : null, dockerState(docker, timeoutMs), checkSpace(dir, io, os, docker, deps, timeoutMs)]);
  return [...(wsl === null ? [] : [wsl]), ...dockerChecks(state, os), space];
}

const INDENT = " ".repeat(7);

function linesOf(check: SetupCheck): string[] {
  switch (check.result) {
    case "ok":
      return [`[OK]   ${check.name}: ${check.text}`];
    case "short":
      return [`[不足] ${check.name}: ${check.text}`, `${INDENT}直し方: ${check.next}`];
    case "unknown":
      return [`[不明] ${check.name}: 調べられませんでした（${check.reason}）`, `${INDENT}確かめ方: ${check.next}`];
  }
}

/** PC の条件を調べて、結果と直し方を全部出す。登録できない条件があれば、理由を出して true */
export async function blockedByPc(dir: string, io: Io, os: MachineOs, procVersion: string, deps: SetupCheckDeps = {}): Promise<boolean> {
  io.out("このPC の条件を調べています");
  const checks = await checkPc(dir, io, os, procVersion, deps);
  for (const line of checks.flatMap(linesOf)) io.out(line);
  const short = checks.filter((check) => check.result === "short");
  if (short.length === 0) return false;
  const count = `足りないものが ${short.length} つあります。`;
  const blocks = short.find((check) => check.blocks !== undefined)?.blocks;
  if (blocks === undefined) {
    io.out(`${count}登録はこのまま続けられます。最初のセッションを始める前に直してください`);
    return false;
  }
  io.err(`${count}${blocks}`);
  io.err("直してから、フロントのコマンドをもう一度実行してください。何も変更していません");
  return true;
}
