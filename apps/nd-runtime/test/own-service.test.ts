import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installCommand, restartServiceCommand } from "../src/install.ts";
import { detectOwnService, ownServiceOf, serviceFilePath } from "../src/own-service.ts";
import { stateDir, writeState } from "../src/state.ts";
import { fakeIo } from "./support.ts";

// 自分で管理している起動の設定を見分け、`install` を止める（#2202）。OS のコマンドの出力は、打った行ごとの表で返す

const LABEL = "nd-factory.nd-runtime";
const PID = process.pid;
let home: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-own-")));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** 表に無いコマンドは失敗する */
function ioOf(platform: "linux" | "darwin", outputs: Record<string, string>, env: NodeJS.ProcessEnv = {}) {
  const fake = fakeIo({ home, env });
  fake.io.platform = platform;
  fake.io.uid = 501;
  const calls: string[] = [];
  fake.io.exec = async (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const output = outputs[line];
    return output === undefined ? { code: 1, output: "" } : { code: 0, output };
  };
  return { ...fake, calls };
}
const TTY = `ps -o tty= -p ${PID}`;
const CGROUP = `cat /proc/${PID}/cgroup`;
const USER_SLICE = "/user.slice/user-501.slice/user@501.service/app.slice";

describe("Linux の systemd", () => {
  const linux = (cgroup: string, more: Record<string, string> = {}) => ownServiceOf(ioOf("linux", { [CGROUP]: cgroup, [TTY]: "?\n", ...more }).io, PID);
  const show = (user: boolean, unit: string) => `systemctl ${user ? "--user " : ""}show --property=FragmentPath ${unit}`;

  it("install の単位から起動されたら null", async () => {
    const file = serviceFilePath({ platform: "linux", home });
    expect(await linux(`0::${USER_SLICE}/nd-runtime.service\n`, { [show(true, "nd-runtime.service")]: `FragmentPath=${file}\n` })).toBeNull();
    // 設定のファイルを聞けなくても、install の単位を自分で管理しているとみなさない
    expect(await linux(`0::${USER_SLICE}/nd-runtime.service\n`)).toBeNull();
  });

  it.each([
    ["システムの単位", "0::/system.slice/acme-nd.service", false, "acme-nd.service", "/etc/systemd/system/acme-nd.service"],
    ["install と同じ名前のシステムの単位", "0::/system.slice/nd-runtime.service", false, "nd-runtime.service", "/etc/systemd/system/nd-runtime.service"],
    ["別の名前の利用者の単位", `0::${USER_SLICE}/acme-nd.service`, true, "acme-nd.service", "/home/acme/.config/systemd/user/acme-nd.service"],
    ["install と同じ名前で、別の場所の利用者の単位", `0::${USER_SLICE}/nd-runtime.service`, true, "nd-runtime.service", "/etc/systemd/user/nd-runtime.service"],
    ["cgroup v1", "12:cpu:/\n1:name=systemd:/system.slice/acme-nd.service", false, "acme-nd.service", "/etc/systemd/system/acme-nd.service"],
  ])("%s は、自分で管理している設定", async (_title, cgroup, user, name, file) => {
    expect(await linux(`${cgroup}\n`, { [show(user, name)]: `FragmentPath=${file}\n` })).toEqual({ name, file });
  });

  it("端末から起動したもの（scope の中か、制御する端末がある）と、systemd の無い環境は null", async () => {
    expect(await linux("0::/user.slice/user-501.slice/session-3.scope\n")).toBeNull();
    expect(await linux(`0::${USER_SLICE}/gnome-terminal-server.service\n`, { [TTY]: "pts/0\n" })).toBeNull();
    expect(await linux("0::/\n")).toBeNull();
    expect(await ownServiceOf(ioOf("linux", {}).io, PID)).toBeNull();
  });
});

describe("macOS の launchd", () => {
  const mac = (label: string | undefined, more: Record<string, string> = {}) => ownServiceOf(ioOf("darwin", { [TTY]: "??\n", ...more }, label === undefined ? {} : { XPC_SERVICE_NAME: label }).io, PID);
  const job = (file: string, pid = PID) => `job = {\n\tpath = ${file}\n\tstate = running\n\tpid = ${pid}\n}\n`;
  const daemonFile = `/Library/LaunchDaemons/${LABEL}.plist`;
  const agent = () => ({ [`launchctl print gui/501/${LABEL}`]: job(serviceFilePath({ platform: "darwin", home })) });

  it("install の LaunchAgent から起動されたら null。launchctl で確かめられないときも null", async () => {
    expect(await mac(LABEL, agent())).toBeNull();
    expect(await mac(LABEL)).toBeNull();
  });

  it("別のラベルの LaunchDaemon は、自分で管理している設定", async () => {
    const file = "/Library/LaunchDaemons/com.example.acme-nd.plist";
    expect(await mac("com.example.acme-nd", { "launchctl print system/com.example.acme-nd": job(file) })).toEqual({ name: "com.example.acme-nd", file });
  });

  it("install と同じラベルの LaunchDaemon も、install の LaunchAgent が並んでいても見分ける", async () => {
    const daemon = { [`launchctl print system/${LABEL}`]: job(daemonFile) };
    expect(await mac(LABEL, daemon)).toEqual({ name: LABEL, file: daemonFile });
    expect(await mac(LABEL, { ...daemon, [`launchctl print gui/501/${LABEL}`]: job(serviceFilePath({ platform: "darwin", home }), PID + 1) })).toEqual({ name: LABEL, file: daemonFile });
    // LaunchDaemon が並んでいても、このプロセスを動かしているのが install の LaunchAgent なら null
    expect(await mac(LABEL, { ...agent(), [`launchctl print system/${LABEL}`]: job(daemonFile, PID + 1) })).toBeNull();
  });

  it("端末で直に起動したものは null", async () => {
    for (const label of [undefined, "0", "application.com.apple.Terminal.1152921500311879700"]) expect(await mac(label)).toBeNull();
    expect(await mac("com.example.tmux", { [TTY]: "ttys001\n" })).toBeNull();
  });

  it("ほかのプロセスのラベルは、ps の環境変数から読む", async () => {
    const other = PID + 1;
    const outputs = { [`ps eww -o command= -p ${other}`]: "/usr/local/bin/node nd-runtime.mjs run HOME=/Users/acme XPC_SERVICE_NAME=com.example.acme-nd LANG=C\n" };
    expect(await ownServiceOf(ioOf("darwin", outputs).io, other)).toEqual({ name: "com.example.acme-nd", file: null });
  });
});

describe("install", () => {
  const FILE = () => join(home, "etc", "acme-nd.service");
  const own = () => ({ [CGROUP]: "0::/system.slice/acme-nd.service\n", [TTY]: "?\n", "systemctl show --property=FragmentPath acme-nd.service": `FragmentPath=${FILE()}\n` });
  const changes = (calls: readonly string[]) => calls.filter((line) => /enable|restart|daemon-reload|start/.test(line));
  let dir: string;

  beforeEach(async () => {
    dir = stateDir("linux", {}, home);
    await writeState(dir, { machine_id: "m1", token: "tok" });
    await mkdir(dirname(FILE()), { recursive: true });
    await writeFile(FILE(), "[Service]\n");
  });

  it("自分で管理している設定の常駐が動いていれば、控えの無い前の版でも、何も変えずに止まり、理由と次にすることを出す", async () => {
    await writeFile(join(dir, "lock"), String(PID));
    const f = ioOf("linux", own());
    expect(await installCommand({ yes: true }, f.io)).toBe(1);
    const shown = f.err.join("\n");
    expect(shown).toContain(FILE());
    expect(shown).toContain("常駐が 2 つになる");
    expect(shown).toContain("ファイルを削除してから、もう一度実行してください");
    expect(changes(f.calls)).toEqual([]);
    await expect(readFile(serviceFilePath(f.io))).rejects.toThrow();
  });

  it("常駐が止まっていても、控えの設定のファイルが残っていれば止まり、削除すれば進む", async () => {
    await detectOwnService(ioOf("linux", own()).io, dir);
    const stopped = ioOf("linux", {});
    expect(await installCommand({ yes: true }, stopped.io)).toBe(1);
    expect(stopped.err.join("\n")).toContain("常駐が 2 つになる");

    await rm(FILE());
    const removed = ioOf("linux", { "systemctl --user daemon-reload": "", "systemctl --user enable --now nd-runtime.service": "" });
    removed.io.scriptPath = join(home, "nd-runtime.mjs");
    await writeFile(removed.io.scriptPath, "// nd-runtime\n");
    expect(await installCommand({ yes: true }, removed.io)).toBe(0);
    expect(await readFile(serviceFilePath(removed.io), "utf8")).toContain("ExecStart=");
  });
});

describe("restart（#3420）", () => {
  const systemUnit = "/etc/systemd/system/acme-nd.service";
  const daemon = "/Library/LaunchDaemons/com.example.acme-nd.plist";
  const agent = () => join(home, "Library", "LaunchAgents", "com.example.acme-nd.plist");
  const job = (file: string) => `\tpath = ${file}\n\tpid = ${PID}\n`;
  const mac = { [TTY]: "??\n" };
  const label = { XPC_SERVICE_NAME: "com.example.acme-nd" };

  it.each([
    ["システムの単位", "linux", () => ({ [CGROUP]: "0::/system.slice/acme-nd.service\n", [TTY]: "?\n", "systemctl show --property=FragmentPath acme-nd.service": `FragmentPath=${systemUnit}\n` }), () => ["  sudo systemctl restart acme-nd.service"]],
    ["利用者の単位", "linux", () => ({ [CGROUP]: `0::${USER_SLICE}/acme-nd.service\n`, [TTY]: "?\n", "systemctl --user show --property=FragmentPath acme-nd.service": `FragmentPath=${home}/.config/systemd/user/acme-nd.service\n` }), () => ["  systemctl --user restart acme-nd.service"]],
    ["LaunchDaemon", "darwin", () => ({ ...mac, "launchctl print system/com.example.acme-nd": job(daemon) }), () => ["  sudo launchctl kickstart -k system/com.example.acme-nd", `  sudo launchctl bootstrap system "${daemon}"`]],
    ["LaunchAgent", "darwin", () => ({ ...mac, "launchctl print gui/501/com.example.acme-nd": job(agent()) }), () => ["  launchctl kickstart -k gui/501/com.example.acme-nd", `  launchctl bootstrap gui/501 "${agent()}"`]],
  ] as const)("%s: 何も打たず、起き直し方を出す。install と setup は案内しない", async (_, platform, outputs, commands) => {
    const f = ioOf(platform, outputs(), platform === "darwin" ? label : {});
    const dir = stateDir(platform, {}, home);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "lock"), String(PID));
    expect(await restartServiceCommand(f.io)).toBe(1);
    expect(f.err.filter((line) => line.startsWith("  "))).toEqual(commands());
    expect([...f.out, ...f.err].join("\n")).not.toMatch(/install|setup/);
    expect(f.calls.filter((line) => /restart|kickstart|bootstrap/.test(line))).toEqual([]);
  });

  it("常駐が止まっていても、控えの設定のファイルが残っていれば、起き直し方を出す", async () => {
    const file = join(home, "acme-nd.service");
    await writeFile(file, "[Service]\n");
    const dir = stateDir("linux", {}, home);
    await mkdir(dir, { recursive: true });
    await detectOwnService(ioOf("linux", { [CGROUP]: "0::/system.slice/acme-nd.service\n", [TTY]: "?\n", "systemctl show --property=FragmentPath acme-nd.service": `FragmentPath=${file}\n` }).io, dir);
    const stopped = ioOf("linux", {});
    expect(await restartServiceCommand(stopped.io)).toBe(1);
    expect(stopped.err).toContain("  sudo systemctl restart acme-nd.service");
    expect(stopped.err.join("\n")).not.toMatch(/install|setup/);
  });
});
