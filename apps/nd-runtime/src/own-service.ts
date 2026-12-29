import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { bundledNodePath, hasBundledNode } from "./bundled-node.ts";
import type { Io } from "./io.ts";
import { lockOwner, readTextOrNull, writeFileAtomic } from "./state.ts";

// 利用者が自分で管理している起動の設定（`install` の作っていない LaunchDaemon・systemd の単位など）から起動されたかを見分ける（#2202。
// docs/nd-factory/detail/runtime-update.md の「起動の設定を自分で管理している PC」）。
// 見分けられないときと、端末で直に起動したときは null にし、`install` の常駐サービスと同じに扱う

export const SERVICE_NAME = "nd-runtime.service";
export const LAUNCHD_LABEL = "nd-factory.nd-runtime";

/** `install` が書く、常駐サービスの設定のファイル */
export function serviceFilePath(io: Pick<Io, "platform" | "home">): string {
  return io.platform === "darwin" ? join(io.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) : join(io.home, ".config", "systemd", "user", SERVICE_NAME);
}

/** 自分で管理している起動の設定。`file` は設定のファイルで、分からなければ null */
export const ownService = z.object({ name: z.string(), file: z.string().nullable() });
export type OwnService = z.infer<typeof ownService>;

/** 起動したときに見分けた設定の控え。常駐を止めている間に打った `install` が、残っている設定のファイルに気付くのに使う */
const OWN_SERVICE_FILE = "own-service.json";

/** 打った結果の出力。失敗したか、コマンドが無ければ null */
async function outputOf(io: Io, command: string, args: readonly string[]): Promise<string | null> {
  const result = await io.exec(command, args).catch(() => null);
  return result?.code === 0 ? result.output : null;
}

/** 端末から起動したプロセスか。サービスのプロセスは、制御する端末を持たない（`?` か `??`） */
async function hasTerminal(io: Io, pid: number): Promise<boolean> {
  return /[^\s?]/.test((await outputOf(io, "ps", ["-o", "tty=", "-p", String(pid)])) ?? "");
}

const isInstalledFile = async (io: Io, file: string): Promise<boolean> => {
  const [actual, installed] = await Promise.all([file, serviceFilePath(io)].map((path) => realpath(path).catch(() => path)));
  return actual === installed;
};

/** プロセス `pid` を起こした、自分で管理している起動の設定。`install` の常駐サービスか、端末からの起動か、見分けられなければ null */
export async function ownServiceOf(io: Io, pid: number): Promise<OwnService | null> {
  const found = io.platform === "darwin" ? await launchdServiceOf(io, pid) : await systemdServiceOf(io, pid);
  return found === null || (await hasTerminal(io, pid)) ? null : found;
}

async function systemdServiceOf(io: Io, pid: number): Promise<OwnService | null> {
  const cgroup = (await outputOf(io, "cat", [`/proc/${pid}/cgroup`])) ?? "";
  // 端末から起動したものは session-<番号>.scope などに入る
  const path = /^(?:0:|\d+:name=systemd):(.*\.service)$/m.exec(cgroup)?.[1];
  if (path === undefined) return null;
  const name = basename(path);
  const user = path.includes("/user@");
  const shown = await outputOf(io, "systemctl", [...(user ? ["--user"] : []), "show", "--property=FragmentPath", name]);
  const file = /^FragmentPath=(.+)$/m.exec(shown ?? "")?.[1] ?? null;
  // 設定のファイルが分からないときは、名前と持ち主だけで `install` のものとみなす
  const installed = user && name === SERVICE_NAME && (file === null || (await isInstalledFile(io, file)));
  return installed ? null : { name, file };
}

/** launchd がジョブのプロセスに渡すラベル。端末のアプリの中では `0` か `application.` で始まる値になる */
async function launchdLabelOf(io: Io, pid: number): Promise<string | null> {
  const label = pid === process.pid ? io.env.XPC_SERVICE_NAME : /(?:^|\s)XPC_SERVICE_NAME=(\S+)/.exec((await outputOf(io, "ps", ["eww", "-o", "command=", "-p", String(pid)])) ?? "")?.[1];
  return label === undefined || label === "" || label === "0" || label.startsWith("application.") ? null : label;
}

async function launchdServiceOf(io: Io, pid: number): Promise<OwnService | null> {
  const name = await launchdLabelOf(io, pid);
  if (name === null) return null;
  const read = async (domain: string): Promise<{ file: string | null; ours: boolean } | null> => {
    const printed = await outputOf(io, "launchctl", ["print", `${domain}/${name}`]);
    if (printed === null) return null;
    return { file: /^\s*path = (\/.+)$/m.exec(printed)?.[1] ?? null, ours: new RegExp(`^\\s*pid = ${pid}$`, "m").test(printed) };
  };
  const agent = await read(`gui/${io.uid}`);
  const daemon = await read("system");
  // 同じラベルの LaunchAgent と LaunchDaemon があり得るので、このプロセスを動かしている方を選ぶ
  const job = agent?.ours === true ? agent : (daemon ?? agent);
  if (name !== LAUNCHD_LABEL) return { name, file: job?.file ?? null };
  // `install` の LaunchAgent と同じラベルのときは、違う設定だと確かめられたときだけ、自分で管理しているとみなす
  if (job === null || (job === agent && (job.file === null || (await isInstalledFile(io, job.file))))) return null;
  return { name, file: job.file };
}

/** 起動したときに 1 回だけ見分け、控えを残す */
export async function detectOwnService(io: Io, dir: string): Promise<OwnService | null> {
  const own = await ownServiceOf(io, process.pid);
  if (own !== null) await writeFileAtomic(join(dir, OWN_SERVICE_FILE), `${JSON.stringify(own)}\n`, 0o600);
  return own;
}

/** 動いている常駐か、残っている設定のファイルから、自分で管理している起動の設定を探す */
async function findOwnService(io: Io, dir: string): Promise<OwnService | null> {
  const pid = await lockOwner(dir);
  const running = pid === null ? null : await ownServiceOf(io, pid);
  if (running !== null) return running;
  const recorded = await readRecord(dir);
  return recorded?.file != null && (await fileExists(recorded.file)) ? recorded : null;
}

async function readRecord(dir: string): Promise<OwnService | null> {
  try {
    return ownService.parse(JSON.parse((await readTextOrNull(join(dir, OWN_SERVICE_FILE))) ?? "null"));
  } catch {
    return null;
  }
}

const fileExists = async (path: string): Promise<boolean> => await realpath(path).then(() => true, () => false);

/** `install` と `setup` が、何かを変える前に確かめる。自分で管理している起動の設定があれば、常駐が 2 つになるので、理由と次にすることを出して true */
export async function refusesForOwnService(io: Io, dir: string, command: "install" | "setup"): Promise<boolean> {
  const own = await findOwnService(io, dir);
  if (own === null) return false;
  io.err(`このPC では、起動の設定を自分で管理しています（${own.file ?? own.name}）。${command} を続けると常駐が 2 つになるので、止めました。何も変更していません`);
  io.err(
    (await hasBundledNode(dir))
      ? `今の設定を使い続けるなら、設定の Node.js のパスを、同梱の Node.js（${bundledNodePath(dir)}）に替えて起動し直してください`
      : "今の設定を使い続けるなら、することはありません。同梱の Node.js に替えられるようになると、フロントに案内が出ます",
  );
  io.err(`${command} で作る常駐サービスに替えるなら、自分で作った設定を止めてファイルを削除してから、もう一度実行してください（手順は docs/operations/nd-runtime-setup.md の 1.4）`);
  return true;
}

/** 自分で管理している起動の設定を起こし直すコマンド。macOS は、読み込まれていないときに打つものも返す */
function ownRestartCommands(io: Io, { name, file }: OwnService): { restart: string; load: string | null } {
  // 利用者の設定は管理者の権限なしで、システムの設定は sudo で操作する
  const user = /\/(?:systemd\/user|LaunchAgents)\//.test(file ?? "");
  const sudo = user ? "" : "sudo ";
  if (io.platform !== "darwin") return { restart: `${sudo}systemctl ${user ? "--user " : ""}restart ${name}`, load: null };
  const domain = user ? `gui/${io.uid}` : "system";
  return { restart: `${sudo}launchctl kickstart -k ${domain}/${name}`, load: file === null ? null : `${sudo}launchctl bootstrap ${domain} "${file}"` };
}

/** `restart` が、何かを打つ前に確かめる。自分で管理している起動の設定は、管理者の権限が要ることがあり代わりに起こし直せないので、起こし直し方を出して true（#3420） */
export async function refusesRestartForOwnService(io: Io, dir: string): Promise<boolean> {
  const own = await findOwnService(io, dir);
  if (own === null) return false;
  const { restart, load } = ownRestartCommands(io, own);
  io.err(`このPC では、起動の設定を自分で管理しています（${own.file ?? own.name}）。restart では再起動できないので、何も変更していません。次のコマンドを実行してください`);
  io.err(`  ${restart}`);
  if (load !== null) {
    io.err("「Could not find service」と出たら、代わりに次のコマンドを実行してください");
    io.err(`  ${load}`);
  }
  io.err("動いているセッションはいったん止まり、自動で再開します");
  return true;
}
