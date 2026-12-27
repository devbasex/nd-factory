import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecResult, Io } from "../src/io.ts";
import {
  APPLY_PENDING_FILE,
  disableService,
  enableService,
  installCommand,
  installPlan,
  restartServiceCommand,
  removeService,
  uninstallCommand,
  type InstallPaths,
  type InstallStep,
} from "../src/install.ts";
import { main } from "../src/main.ts";
import { readState, writeState } from "../src/state.ts";
import { RUNTIME_STATUS_FILE } from "../src/status.ts";
import { homebrewNode } from "./support.ts";

const basePaths = (over: Partial<InstallPaths> = {}): InstallPaths => ({
  home: "/home/u",
  uid: 1000,
  nodePath: "/usr/bin/node",
  bundledNode: false,
  toolDirs: [],
  terminalDirs: [],
  claudeConfigDir: null,
  xdgConfigHome: null,
  stateDir: "/home/u/.local/state/nd-runtime",
  hookedSettings: [],
  bundlePath: "/tmp/dl/nd-runtime.mjs",
  bundleSha256: "aa",
  xdgStateHome: null,
  current: {
    stateDirReady: false,
    relayDirPresent: false,
    copySha256: null,
    serviceFile: null,
    serviceLoaded: false,
    serviceRunning: false,
    launcherFile: null,
    outdatedPresent: false,
    applyPending: false,
  },
  ...over,
});

const ids = (steps: readonly InstallStep[]) => steps.map((s) => s.id);
const find = (steps: readonly InstallStep[], id: string) => steps.find((s) => s.id === id);
const execLine = (s: InstallStep | undefined) => (s?.kind === "exec" ? [s.command, ...s.args].join(" ") : "");

describe("installPlan", () => {
  it("Linux: 0700 の状態ディレクトリ・写し・systemd の --user のサービス・起こすコマンドを並べる", () => {
    const steps = installPlan("linux", basePaths());
    expect(ids(steps)).toEqual([
      "mkdir-state",
      "copy-runtime",
      "write-service",
      "daemon-reload",
      "enable-service",
    ]);
    expect(find(steps, "mkdir-state")).toMatchObject({ kind: "mkdir", path: "/home/u/.local/state/nd-runtime", mode: 0o700 });
    expect(find(steps, "copy-runtime")).toMatchObject({
      kind: "copy",
      from: "/tmp/dl/nd-runtime.mjs",
      to: "/home/u/.local/state/nd-runtime/nd-runtime.mjs",
    });
    const service = find(steps, "write-service");
    expect(service).toMatchObject({ kind: "write", path: "/home/u/.config/systemd/user/nd-runtime.service" });
    expect(execLine(find(steps, "daemon-reload"))).toBe("systemctl --user daemon-reload");
    expect(execLine(find(steps, "enable-service"))).toBe("systemctl --user enable --now nd-runtime.service");
  });

  it("Linux: サービスの設定は Node.js の絶対パスと写しの run を起こし、終了コード 3 と 4 で起こし直さない", () => {
    const service = find(installPlan("linux", basePaths()), "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    expect(service.content).toContain('ExecStart="/usr/bin/node" "/home/u/.local/state/nd-runtime/nd-runtime.mjs" run');
    expect(service.content).toContain("RestartPreventExitStatus=3 4");
    expect(service.content).toContain("WantedBy=default.target");
    expect(service.content).not.toContain("XDG_STATE_HOME");
  });

  it.each(["linux", "darwin"] as const)("%s: XDG_CONFIG_HOME を使って入れたときは、NDF の設定を同じ場所で読み書きするよう、サービスにも同じ値を渡す", (platform) => {
    const content = (over: Partial<InstallPaths>): string => JSON.stringify(installPlan(platform, basePaths(over)).find((s) => s.id === "write-service"));
    expect(content({ xdgConfigHome: "/xdg/config" })).toMatch(/XDG_CONFIG_HOME.*\/xdg\/config/);
    expect(content({})).not.toContain("XDG_CONFIG_HOME");
  });

  it("Linux: XDG_STATE_HOME を使って入れたときは、サービスにも同じ値を渡す", () => {
    const service = find(
      installPlan("linux", basePaths({ xdgStateHome: "/xdg/state", stateDir: "/xdg/state/nd-runtime" })),
      "write-service",
    );
    if (service?.kind !== "write") throw new Error("write-service が無い");
    expect(service.content).toContain('Environment="XDG_STATE_HOME=/xdg/state"');
  });

  it("Linux: 空白や % を含むパスは systemd の書き方で逃がす", () => {
    const service = find(
      installPlan("linux", basePaths({ nodePath: "/opt/my node/bin/node", stateDir: "/home/u/100%/nd-runtime" })),
      "write-service",
    );
    if (service?.kind !== "write") throw new Error("write-service が無い");
    expect(service.content).toContain('ExecStart="/opt/my node/bin/node" "/home/u/100%%/nd-runtime/nd-runtime.mjs" run');
  });

  it("macOS: 0700 のディレクトリ・写し・LaunchAgent の plist・launchctl bootstrap を並べる", () => {
    const paths = basePaths({
      home: "/Users/u",
      uid: 501,
      stateDir: "/Users/u/Library/Application Support/nd-runtime",
    });
    const steps = installPlan("darwin", paths);
    expect(ids(steps)).toEqual(["mkdir-state", "copy-runtime", "write-service", "enable-service", "bootstrap-service"]);
    const plist = find(steps, "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    expect(plist.path).toBe("/Users/u/Library/LaunchAgents/nd-factory.nd-runtime.plist");
    expect(plist.content).toContain("<string>/Users/u/Library/Application Support/nd-runtime/nd-runtime.mjs</string>");
    expect(plist.content).toContain("<string>run</string>");
    expect(plist.content).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(execLine(find(steps, "bootstrap-service"))).toBe(
      "launchctl bootstrap gui/501 /Users/u/Library/LaunchAgents/nd-factory.nd-runtime.plist",
    );
  });

  it("macOS: plist に入れるパスの XML の記号を逃がす", () => {
    const plist = find(
      installPlan("darwin", basePaths({ home: "/Users/u", uid: 501, nodePath: "/opt/a&b/node", stateDir: "/s/<x>" })),
      "write-service",
    );
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    expect(plist.content).toContain("<string>/opt/a&amp;b/node</string>");
    expect(plist.content).toContain("<string>/s/&lt;x&gt;/nd-runtime.mjs</string>");
  });

  describe.each([
    { platform: "linux", pick: /PATH=([^"]*)"/, rest: ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/sbin"] },
    { platform: "darwin", pick: /<key>PATH<\/key>\s*<string>([^<]*)</, rest: ["/usr/local/bin", "/usr/sbin", "/sbin"] },
  ] as const)("$platform のサービスの PATH の並び", ({ platform, pick, rest }) => {
    const brew = "/opt/homebrew/bin";
    const servicePath = (terminal: string[], toolDirs: string[], links: Record<string, string> = {}) => {
      const terminalDirs = terminal.map((dir) => ({ dir, real: links[dir] ?? dir }));
      const service = find(installPlan(platform, basePaths({ toolDirs, terminalDirs })), "write-service");
      if (service?.kind !== "write") throw new Error("write-service が無い");
      return pick.exec(service.content)?.[1]?.split(":");
    };

    it("端末で道具の場所が /usr/bin より前なら、サービスでも前にし、端末に無い OS の既定の場所は後ろに足す", () => {
      expect(servicePath([brew, "/usr/bin", "/bin"], [brew])).toEqual([brew, "/usr/bin", "/bin", ...rest]);
    });

    it("端末で /usr/bin が先なら、サービスでも先にする", () => {
      expect(servicePath(["/usr/bin", "/bin", brew], [brew])).toEqual(["/usr/bin", "/bin", brew, ...rest]);
    });

    it("道具の場所でも OS の既定の場所でもないディレクトリは入れない", () => {
      expect(servicePath(["/home/u/other", brew, "/usr/bin", "/bin"], [brew])).toEqual([brew, "/usr/bin", "/bin", ...rest]);
    });

    it("実パスで書く道具の場所は、端末の PATH のリンクの位置に並べ、端末の PATH に無い道具の場所は最後に足す", () => {
      const links = { "/run/fnm_multishells/1/bin": "/fnm/v22.1.0/bin" };
      expect(servicePath(["/run/fnm_multishells/1/bin", "/usr/bin", "/bin"], ["/fnm/v22.1.0/bin", "/opt/node/bin"], links))
        .toEqual(["/fnm/v22.1.0/bin", "/usr/bin", "/bin", ...rest, "/opt/node/bin"]);
    });
  });

  it.each(["linux", "darwin"] as const)("%s: sudo を含むステップを持たない", (platform) => {
    const steps = installPlan(platform, basePaths({ current: { ...basePaths().current, serviceLoaded: true, serviceRunning: true, copySha256: "bb", outdatedPresent: true } }));
    expect(JSON.stringify(steps)).not.toContain("sudo");
    for (const s of installPlan(platform, basePaths())) expect(JSON.stringify(s)).not.toContain("sudo");
  });

  it("完了済みのステップを飛ばす（すべて済んでいれば空）", () => {
    const first = installPlan("linux", basePaths());
    const service = find(first, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const done = basePaths({
      bundleSha256: "aa",
      current: { stateDirReady: true, relayDirPresent: false, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, launcherFile: null, outdatedPresent: false, applyPending: false },
    });
    expect(installPlan("linux", done)).toEqual([]);
  });

  it("一部が済んでいれば、残りのステップだけを並べる", () => {
    const steps = installPlan("linux", basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirPresent: false } }));
    expect(ids(steps)).toEqual(["copy-runtime", "write-service", "daemon-reload", "enable-service"]);
  });

  it("Linux: 写しの SHA-256 が違えば、置き換えと起こし直しのステップを並べる", () => {
    const first = installPlan("linux", basePaths());
    const service = find(first, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const steps = installPlan(
      "linux",
      basePaths({
        current: { stateDirReady: true, relayDirPresent: false, copySha256: "old", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, launcherFile: null, outdatedPresent: false, applyPending: false },
      }),
    );
    expect(ids(steps)).toEqual(["copy-runtime", "restart-service"]);
    expect(execLine(find(steps, "restart-service"))).toBe("systemctl --user restart nd-runtime.service");
  });

  it("写しを置き換え、更新の印（outdated.json）があれば消すステップが写しの後に入る", () => {
    const steps = installPlan(
      "linux",
      basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirPresent: false, copySha256: "old", outdatedPresent: true } }),
    );
    const order = ids(steps);
    expect(order.indexOf("remove-outdated")).toBe(order.indexOf("copy-runtime") + 1);
    expect(find(steps, "remove-outdated")).toMatchObject({ kind: "remove", path: "/home/u/.local/state/nd-runtime/outdated.json" });
  });

  it("写しが同じなら outdated.json があっても消さない", () => {
    const steps = installPlan(
      "linux",
      basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirPresent: false, copySha256: "aa", outdatedPresent: true } }),
    );
    expect(ids(steps)).not.toContain("remove-outdated");
  });

  it("macOS: 読み込み済みで写しだけ違えば kickstart -k で起こし直し、plist も違えば bootout の後に bootstrap する", () => {
    const paths = basePaths({
      home: "/Users/u",
      uid: 501,
      stateDir: "/Users/u/Library/Application Support/nd-runtime",
    });
    const plist = find(installPlan("darwin", paths), "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    const loaded = { stateDirReady: true, relayDirPresent: false, copySha256: "old", serviceFile: plist.content, serviceLoaded: true, serviceRunning: true, launcherFile: null, outdatedPresent: false, applyPending: false };
    const restart = installPlan("darwin", { ...paths, current: loaded });
    expect(ids(restart)).toEqual(["copy-runtime", "kickstart-service"]);
    expect(execLine(find(restart, "kickstart-service"))).toBe("launchctl kickstart -k gui/501/nd-factory.nd-runtime");
    const replace = installPlan("darwin", { ...paths, current: { ...loaded, serviceFile: "<old/>" } });
    expect(ids(replace)).toEqual(["copy-runtime", "write-service", "bootout-service", "wait-unloaded", "bootstrap-service"]);
  });

  it("読み込み済みでも動いていなければ、起こすステップを並べる（登録し直しや更新の後に止まったまま）", () => {
    const linux = installPlan("linux", basePaths());
    const service = find(linux, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const current = { stateDirReady: true, relayDirPresent: false, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: false, launcherFile: null, outdatedPresent: false, applyPending: false };
    expect(execLine(find(installPlan("linux", basePaths({ current })), "start-service"))).toBe("systemctl --user start nd-runtime.service");
    const paths = basePaths({ home: "/Users/u", uid: 501 });
    const plist = find(installPlan("darwin", paths), "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    const mac = installPlan("darwin", { ...paths, current: { ...current, serviceFile: plist.content } });
    expect(execLine(find(mac, "start-service"))).toBe("launchctl kickstart gui/501/nd-factory.nd-runtime");
  });

  it("前の回が反映を終えずに止まっていれば、ファイルが揃っていても読み直しと起こし直しをやり直す", () => {
    const service = find(installPlan("linux", basePaths()), "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const current = { stateDirReady: true, relayDirPresent: false, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, launcherFile: null, outdatedPresent: false, applyPending: true };
    expect(ids(installPlan("linux", basePaths({ current })))).toEqual(["daemon-reload", "restart-service"]);
    const paths = basePaths({ home: "/Users/u", uid: 501 });
    const plist = find(installPlan("darwin", paths), "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    expect(ids(installPlan("darwin", { ...paths, current: { ...current, serviceFile: plist.content } }))).toEqual(["bootout-service", "wait-unloaded", "bootstrap-service"]);
  });

  it("Linux: 無効にしたまま動いているサービスは、有効にした後で起こし直す", () => {
    const service = find(installPlan("linux", basePaths()), "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const current = { stateDirReady: true, relayDirPresent: false, copySha256: "old", serviceFile: service.content, serviceLoaded: false, serviceRunning: true, launcherFile: null, outdatedPresent: false, applyPending: false };
    expect(ids(installPlan("linux", basePaths({ current })))).toEqual(["copy-runtime", "enable-service", "restart-service"]);
  });

  it("対応しない OS で投げる", () => {
    expect(() => installPlan("win32", basePaths())).toThrow(/win32/);
  });
});

// ---- installCommand・uninstallCommand・main（偽の Io と一時のホーム） ----

type Fake = {
  io: Io;
  out: string[];
  err: string[];
  calls: string[];
  answers: string[];
  enabled: { value: boolean };
  /** is-active の結果。null なら enabled と同じ */
  active: { value: boolean | null };
  failOn: { value: string | null };
};

let home: string;
let bundleFile: string;
/** 打った時の PATH に入れる、道具が 1 つあるディレクトリ */
let toolBin: string;
const BUNDLE_V1 = "// nd-runtime v1\n";

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-install-")));
  bundleFile = join(home, "download", "nd-runtime.mjs");
  await mkdir(join(home, "download"), { recursive: true });
  await writeFile(bundleFile, BUNDLE_V1);
  toolBin = await toolDir("tool-bin", "claude");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** 実行できる `names` を置いた、一時のホームの下のディレクトリ */
async function toolDir(at: string, ...names: string[]): Promise<string> {
  const dir = join(home, at);
  await mkdir(dir, { recursive: true });
  for (const name of names) await writeFile(join(dir, name), "", { mode: 0o755 });
  return dir;
}

function fakeIo(over: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; answers?: string[] } = {}): Fake {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const answers = [...(over.answers ?? [])];
  const enabled = { value: false };
  const active = { value: null as boolean | null };
  const failOn = { value: null as string | null };
  const io: Io = {
    platform: over.platform ?? "linux",
    env: over.env ?? { PATH: toolBin },
    home,
    uid: 1000,
    execPath: "/usr/bin/node",
    nodePath: "/usr/bin/node",
    stdin: Readable.from([]),
    interactive: true,
    scriptPath: bundleFile,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    ask: async () => answers.shift() ?? "",
    exec: async (command, args): Promise<ExecResult> => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      if (failOn.value !== null && line.includes(failOn.value)) return { code: 5, output: "boom" };
      if (line.includes("is-enabled")) return { code: enabled.value ? 0 : 1, output: "" };
      if (line.includes("is-active")) return { code: (active.value ?? enabled.value) ? 0 : 1, output: "" };
      if (line.startsWith("launchctl print")) return { code: enabled.value ? 0 : 1, output: enabled.value ? "state = running" : "" };
      return { code: 0, output: "" };
    },
  };
  return { io, out, err, calls, answers, enabled, active, failOn };
}

// 状態の問い合わせ（is-enabled・is-active・launchctl print）を除いた、実際に行ったコマンド
const real = (calls: readonly string[]) => calls.filter((c) => !/is-enabled|is-active|launchctl print/.test(c));
const stateDirOf = () => join(home, ".local/state/nd-runtime");
const registered = { machine_id: "m1", token: "tok" };

describe("installCommand", () => {
  it("登録を終えていなければ、先に register を打つよう出して終了コード 1。何も作らない", async () => {
    const f = fakeIo();
    expect(await installCommand({ yes: true }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("register");
    expect(f.calls).toEqual([]);
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("token の無い state.json（init だけ済み）も登録済みと扱わない", async () => {
    await writeState(stateDirOf(), { public_key: "k" } as never);
    const f = fakeIo();
    expect(await installCommand({ yes: true }, f.io)).toBe(1);
    expect(f.calls).toEqual([]);
  });

  it("確認を受けなければ何もせず終了コード 1", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo({ answers: ["n"] });
    expect(await installCommand({ yes: false }, f.io)).toBe(1);
    expect(real(f.calls)).toEqual([]);
    await expect(stat(join(stateDirOf(), "nd-runtime.mjs"))).rejects.toThrow();
  });

  it("常駐から要求が届いたと確かめられなければ、インストールできたと言わずに終了コード 1（#1129）", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    const asked: number[] = [];
    const confirmReached = async (dir: string, sinceMs: number): Promise<boolean> => {
      expect(dir).toBe(stateDirOf());
      asked.push(sinceMs);
      f.io.err("署名: 端末キー（secure_enclave）で署名できないので、要求を送れません");
      return false;
    };
    expect(await installCommand({ yes: true }, f.io, { confirmReached, nowMs: () => 1_000 })).toBe(1);
    expect(asked).toEqual([1_000]);
    expect(f.calls).toContain("systemctl --user enable --now nd-runtime.service");
    expect(f.out.join("\n")).not.toContain("インストールしました");
    expect(f.err.join("\n")).toContain("常駐からの要求がサービスに届いていません");
  });

  it("常駐から要求が届いたと確かめられれば、インストールしたと出す。反映が無い回は確かめない（#1129）", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    let asked = 0;
    const confirmReached = async (): Promise<boolean> => (asked += 1) > 0;
    expect(await installCommand({ yes: true }, f.io, { confirmReached })).toBe(0);
    expect(f.out.join("\n")).toContain("nd ランタイムをインストールしました");
    expect(asked).toBe(1);
    const again = fakeIo();
    again.enabled.value = true;
    expect(await installCommand({ yes: true }, again.io, { confirmReached })).toBe(0);
    expect(asked).toBe(1);
  });

  it("確認で y を受けると進む", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo({ answers: ["y"] });
    expect(await installCommand({ yes: false }, f.io)).toBe(0);
    expect(f.calls).toContain("systemctl --user enable --now nd-runtime.service");
  });

  it("Linux: ステップを順に行い、0700 のディレクトリ・写し・サービスの設定ができる。hook には触れない", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    expect((await stat(stateDirOf())).mode & 0o777).toBe(0o700);
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe(BUNDLE_V1);
    const unit = await readFile(join(home, ".config/systemd/user/nd-runtime.service"), "utf8");
    expect(unit).toContain("RestartPreventExitStatus=3 4");
    expect(real(f.calls)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now nd-runtime.service",
    ]);
    expect(f.out.join("\n")).not.toContain("hook");
    expect(f.calls.join("\n")).not.toContain("sudo");
  });

  it("同梱の Node.js があれば、常駐はそれを指し、サービスの PATH に PC の Node.js の場所を書かず、同梱の Node.js で動く入口 bin/nd-runtime を置く（#1718）", async () => {
    await writeState(stateDirOf(), registered);
    const node = join(stateDirOf(), "node", "24.0.0", "bin");
    await mkdir(node, { recursive: true });
    await writeFile(join(node, "node"), "", { mode: 0o755 });
    await symlink("24.0.0", join(stateDirOf(), "node", "current"));
    const pcNode = await toolDir("pc-node-bin", "node");
    const f = fakeIo({ env: { PATH: [toolBin, pcNode].join(":") } });
    f.io.nodePath = join(pcNode, "node");
    f.io.execPath = join(pcNode, "node");
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    const unit = await readFile(join(home, ".config/systemd/user/nd-runtime.service"), "utf8");
    expect(unit).toContain(`ExecStart="${join(stateDirOf(), "node", "current", "bin", "node")}" "${join(stateDirOf(), "nd-runtime.mjs")}" run`);
    expect(unit).not.toContain(pcNode);
    const launcher = join(stateDirOf(), "bin", "nd-runtime");
    expect(await readFile(launcher, "utf8")).toContain(`exec '${join(stateDirOf(), "node", "current", "bin", "node")}' '${join(stateDirOf(), "nd-runtime.mjs")}' "$@"`);
    expect((await stat(launcher)).mode & 0o777).toBe(0o700);
  });

  it("2 回目は完了済みのステップを飛ばし、何も実行しない", async () => {
    await writeState(stateDirOf(), registered);
    const first = fakeIo();
    await installCommand({ yes: true }, first.io);
    const second = fakeIo();
    second.enabled.value = true;
    expect(await installCommand({ yes: true }, second.io)).toBe(0);
    expect(real(second.calls)).toEqual([]);
    expect(second.out.join("\n")).toContain("すでに");
  });

  it("配布物が替わると写しを置き換えて outdated.json を消し、サービスを起こし直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    await writeFile(join(stateDirOf(), "outdated.json"), JSON.stringify({ min_version: "9.9.9" }));
    await writeFile(bundleFile, "// nd-runtime v2\n");
    const f = fakeIo();
    f.enabled.value = true;
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe("// nd-runtime v2\n");
    await expect(stat(join(stateDirOf(), "outdated.json"))).rejects.toThrow();
    expect(real(f.calls)).toEqual(["systemctl --user restart nd-runtime.service"]);
  });

  it("写しを同じ中身のまま置いていれば outdated.json を消さない", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    await writeFile(join(stateDirOf(), "outdated.json"), "{}");
    const f = fakeIo();
    f.enabled.value = true;
    await installCommand({ yes: true }, f.io);
    await stat(join(stateDirOf(), "outdated.json"));
  });

  it("手順の途中で失敗したら、失敗した手順とコマンドの出力を出して終了コード 1 で止まり、済んだステップは残る", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    f.failOn.value = "enable --now";
    expect(await installCommand({ yes: true }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("systemctl --user enable --now nd-runtime.service");
    expect(f.err.join("\n")).toContain("boom");
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe(BUNDLE_V1);
    // 直してもう一度打てば、済んだステップは飛ばして残りだけを行う
    const again = fakeIo();
    expect(await installCommand({ yes: true }, again.io)).toBe(0);
    expect(real(again.calls)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now nd-runtime.service"]);
  });

  it("写しを置き換えた後で起こし直しに失敗しても、もう一度打てば起こし直しをやり直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    await writeFile(bundleFile, "// nd-runtime v2\n");
    const failed = fakeIo();
    failed.enabled.value = true;
    failed.failOn.value = "restart";
    expect(await installCommand({ yes: true }, failed.io)).toBe(1);
    const again = fakeIo();
    again.enabled.value = true;
    expect(await installCommand({ yes: true }, again.io)).toBe(0);
    expect(real(again.calls)).toEqual(["systemctl --user daemon-reload", "systemctl --user restart nd-runtime.service"]);
    // 反映を終えた後は、やり直さない
    const third = fakeIo();
    third.enabled.value = true;
    await installCommand({ yes: true }, third.io);
    expect(real(third.calls)).toEqual([]);
  });

  it("macOS: LaunchAgent の plist を書いて launchctl bootstrap を打つ", async () => {
    const dir = join(home, "Library/Application Support/nd-runtime");
    await writeState(dir, registered);
    const f = fakeIo({ platform: "darwin" });
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    const plist = await readFile(join(home, "Library/LaunchAgents/nd-factory.nd-runtime.plist"), "utf8");
    expect(plist).toContain("<string>run</string>");
    expect(f.calls).toContain(`launchctl bootstrap gui/1000 ${join(home, "Library/LaunchAgents/nd-factory.nd-runtime.plist")}`);
  });

  describe("macOS: bootout の後にサービスが外れるまで待つ", () => {
    // bootout の後、`polls` 回の待ちを挟むまで読み込まれたままに見え、その間の bootstrap は終了コード 5 で失敗する launchctl
    const slowLaunchctl = async (polls: number, loaded = true) => {
      await writeState(join(home, "Library/Application Support/nd-runtime"), registered);
      const f = fakeIo({ platform: "darwin" });
      f.enabled.value = loaded;
      const waits: number[] = [];
      const exec = f.io.exec;
      f.io.exec = async (command, args) => {
        const result = await exec(command, args);
        return args[0] === "bootstrap" && f.enabled.value ? { code: 5, output: "Bootstrap failed: 5: Input/output error" } : result;
      };
      const sleep = async (ms: number) => {
        waits.push(ms);
        if (waits.length === polls) f.enabled.value = false;
      };
      return { f, waits, install: () => installCommand({ yes: true }, f.io, { sleep }) };
    };
    const commands = (f: Fake) => real(f.calls).map((c) => c.split(" ")[1]);

    it("外れるまで時間がかかっても、install が 1 回で終わる", async () => {
      const { f, waits, install } = await slowLaunchctl(3);
      expect(await install()).toBe(0);
      expect(waits).toHaveLength(3);
      expect(commands(f)).toEqual(["bootout", "bootstrap"]);
    });

    it("外れないときは、上限の後に、もう一度打つ案内を出して止まる", async () => {
      const { f, waits, install } = await slowLaunchctl(Infinity);
      expect(await install()).toBe(1);
      expect(waits.reduce((a, b) => a + b, 0)).toBe(30_000);
      expect(commands(f)).toEqual(["bootout"]);
      expect(f.err.join("\n")).toContain("30 秒待っても、サービスがアンロードされませんでした");
      expect(f.err.join("\n")).toContain("もう一度実行してください");
    });

    it("初めての設置では待たない", async () => {
      const { f, waits, install } = await slowLaunchctl(Infinity, false);
      expect(await install()).toBe(0);
      expect(waits).toEqual([]);
      expect(commands(f)).toEqual(["enable", "bootstrap"]);
    });
  });

  describe.each([
    { platform: "darwin", state: "Library/Application Support/nd-runtime", service: "Library/LaunchAgents/nd-factory.nd-runtime.plist" },
    { platform: "linux", state: ".local/state/nd-runtime", service: ".config/systemd/user/nd-runtime.service" },
  ] as const)("$platform の Node.js と道具の場所", ({ platform, state, service }) => {
    const install = async (path: string[], execPath: string): Promise<{ content: string; out: string }> => {
      await writeState(join(home, state), registered);
      const f = fakeIo({ platform, env: { PATH: [...path, toolBin].join(":") } });
      f.io.execPath = execPath;
      expect(await installCommand({ yes: true }, f.io)).toBe(0);
      return { content: await readFile(join(home, service), "utf8"), out: f.out.join("\n") };
    };

    it("Homebrew の形では、サービスの設定に版数の入ったパスでなくリンクの側のパスを書く", async () => {
      const { cellarNode, bin, link } = await homebrewNode(home);
      const { content, out } = await install([join(cellarNode, ".."), bin], cellarNode);
      expect(content).toContain(link);
      expect(content).not.toContain("Cellar");
      expect(out).not.toContain("Node.js のパスは");
    });

    it("PATH の node が別の実体か、端末ごとのリンクなら、今のパスを書いて打ち直しが要ることを出す", async () => {
      const { cellarNode } = await homebrewNode(home);
      const other = join(home, "other");
      const fnm = join(home, "fnm_multishells", "1_2");
      await mkdir(other);
      await mkdir(fnm, { recursive: true });
      await writeFile(join(other, "node"), "");
      await symlink(cellarNode, join(fnm, "node"));
      const { content, out } = await install([other, fnm], cellarNode);
      expect(content).toContain(cellarNode);
      expect(out).toContain("install をもう一度実行してください");
    });

    it("サービスの設定の PATH に見つけた docker の場所を足し、実行できない docker の場所は足さない", async () => {
      const bin = join(home, "docker & bin");
      await mkdir(bin);
      await writeFile(join(bin, "docker"), "", { mode: 0o644 });
      expect((await install([bin], "/usr/bin/node")).content).not.toContain("docker");
      await chmod(join(bin, "docker"), 0o755);
      const { content } = await install([bin], "/usr/bin/node");
      expect(content).toContain(
        platform === "darwin"
          ? `<key>PATH</key>\n    <string>${home}/docker &amp; bin:${toolBin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`
          : `Environment="PATH=${bin}:${toolBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`,
      );
    });

    it("版の入らない docker の場所を足す。版の入る場所しか無ければ、打ち直しが要ることを出す", async () => {
      const versioned = await toolDir("node/22.1.0/bin", "docker");
      const stable = await toolDir("stable", "docker");

      const found = await install([versioned, stable], "/usr/bin/node");
      expect(found.content).toContain(stable);
      expect(found.content).not.toContain(versioned);
      expect(found.out).not.toContain("docker の場所は");

      const fallback = await install([versioned], "/usr/bin/node");
      expect(fallback.content).toContain(versioned);
      expect(fallback.out).toContain("docker か Node.js を更新したら install をもう一度実行してください");
    });

    it("見つからない道具の名前を出して進む。ndf など、使わない道具は探さない", async () => {
      const { content, out } = await install([await toolDir("other-tools", "ndf", "git")], "/usr/bin/node");
      expect(out).toContain("PATH に見つからないツール: docker。");
      expect(content).not.toContain("other-tools");
    });

    it.each<[string, Record<string, string>, string | null]>([
      ["どちらも無ければ書かない", {}, null],
      ["CLAUDE_CONFIG_DIR だけなら、その値", { CLAUDE_CONFIG_DIR: "/example/cfg" }, "/example/cfg"],
      ["CLAUDE_CONFIG_DIR が絶対パスでなければ書かない", { CLAUDE_CONFIG_DIR: "cfg" }, null],
      ["NDF の中継の端末では、共有の設定のディレクトリ", { CLAUDE_CONFIG_DIR: "/example/account", NDF_SHARED_CONFIG_DIR: "/example/shared" }, "/example/shared"],
      ["NDF_SHARED_CONFIG_DIR が空なら書かない", { CLAUDE_CONFIG_DIR: "/example/account", NDF_SHARED_CONFIG_DIR: "" }, null],
      ["NDF_SHARED_CONFIG_DIR が絶対パスでなければ書かない", { CLAUDE_CONFIG_DIR: "/example/account", NDF_SHARED_CONFIG_DIR: "shared" }, null],
    ])("サービスの CLAUDE_CONFIG_DIR: %s", async (_name, env, expected) => {
      await writeState(join(home, state), registered);
      const f = fakeIo({ platform, env: { PATH: toolBin, ...env } });
      expect(await installCommand({ yes: true }, f.io)).toBe(0);
      const content = await readFile(join(home, service), "utf8");
      if (expected === null) expect(content).not.toContain("CLAUDE_CONFIG_DIR");
      else {
        expect(content).toContain(
          platform === "darwin" ? `<key>CLAUDE_CONFIG_DIR</key>\n    <string>${expected}</string>` : `Environment="CLAUDE_CONFIG_DIR=${expected}"`,
        );
      }
    });
  });

  it("やめた --session-titles・--lane-repo・--concurrency・--config-dir・--run-repo・--tool は引数の誤りにする", async () => {
    await writeState(stateDirOf(), registered);
    for (const args of [["--session-titles", "off"], ["--lane-repo", home], ["--concurrency", "2"], ["--config-dir", home], ["--run-repo", home], ["--tool", "pnpm"]]) {
      const f = fakeIo();
      expect(await main(["install", "--yes", ...args], {}, { io: f.io, uid: 1000 })).toBe(2);
      expect(real(f.calls)).toEqual([]);
    }
  });

  // 現状固定（#1192 のリファクタリングの前に、打った時の環境の値からサービスへ渡す値を固定する）
  it.each<[string, Record<string, string>, string[], string[]]>([
    ["XDG_CONFIG_HOME が絶対パスなら渡す", { XDG_CONFIG_HOME: "/example/xdg-config" }, ['Environment="XDG_CONFIG_HOME=/example/xdg-config"'], []],
    ["XDG_CONFIG_HOME が絶対パスでなければ渡さない", { XDG_CONFIG_HOME: "cfg" }, [], ["XDG_CONFIG_HOME"]],
    ["XDG_STATE_HOME が相対なら渡さない", { XDG_STATE_HOME: "state" }, [], ["XDG_STATE_HOME"]],
  ])("Linux のサービスの環境: %s", async (_name, env, contains, lacks) => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo({ env: { PATH: toolBin, ...env } });
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    const unit = await readFile(join(home, ".config/systemd/user/nd-runtime.service"), "utf8");
    for (const text of contains) expect(unit).toContain(text);
    for (const text of lacks) expect(unit).not.toContain(text);
  });

  it("Linux: XDG_STATE_HOME が絶対パスなら、そこへ状態を置き、サービスにも渡す", async () => {
    const xdgState = join(home, "xdg-state");
    await writeState(join(xdgState, "nd-runtime"), registered);
    const f = fakeIo({ env: { PATH: toolBin, XDG_STATE_HOME: xdgState } });
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    const unit = await readFile(join(home, ".config/systemd/user/nd-runtime.service"), "utf8");
    expect(unit).toContain(`Environment="XDG_STATE_HOME=${xdgState}"`);
    expect(await readFile(join(xdgState, "nd-runtime", "nd-runtime.mjs"), "utf8")).toBe(BUNDLE_V1);
  });

  it.each([
    ["linux", true],
    ["darwin", false],
  ] as const)("%s: 終わりに loginctl enable-linger の案内を出すか: %s", async (platform, shown) => {
    await writeState(platform === "linux" ? stateDirOf() : join(home, "Library/Application Support/nd-runtime"), registered);
    const f = fakeIo({ platform });
    expect(await installCommand({ yes: true }, f.io)).toBe(0);
    expect(f.out.join("\n").includes("loginctl enable-linger")).toBe(shown);
  });

  it("対応しない OS は終了コード 1 で、何も作らない", async () => {
    const f = fakeIo({ platform: "win32" });
    expect(await installCommand({ yes: true }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("win32");
  });
});

describe("PC の Claude Code の設定（settings.json）", () => {
  type Hooks = Record<string, unknown[]>;
  /** 0.2 台の hook-install が足した形 */
  const hooksOf = (runtime: string): Hooks => {
    const command = `/usr/bin/node ${runtime} hook`;
    return { SessionStart: [{ hooks: [{ type: "command", command, timeout: 10 }] }, { hooks: [{ type: "command", command: `${command} wait`, timeout: 86_400, asyncRewake: true }] }], SessionEnd: [{ hooks: [{ type: "command", command, timeout: 10 }] }] };
  };
  const own = (): Hooks => hooksOf(join(stateDirOf(), "nd-runtime.mjs"));
  const mine = { hooks: [{ type: "command", command: "echo mine" }] };
  const settingsIn = async (dir: string, text: string): Promise<string> => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), text);
    return join(dir, "settings.json");
  };
  const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
  const run = (io: Io): Promise<number> => installCommand({ yes: true }, io);

  it("新しく入れても、settings.json は無ければ作られず、あれば同じバイト列のまま", async () => {
    await writeState(stateDirOf(), registered);
    expect(await run(fakeIo().io)).toBe(0);
    await expect(stat(join(home, ".claude"))).rejects.toThrow();
    const text = '{"model":"opus",  "hooks":{}}';
    const path = await settingsIn(join(home, ".claude"), text);
    await writeFile(bundleFile, "// nd-runtime v2\n");
    expect(await run(fakeIo().io)).toBe(0);
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it("更新すると、前の版が足した hook だけが外れ、ほかの hook と設定とコンテナ用の hook は残る。2 回目は何もしない", async () => {
    await writeState(stateDirOf(), registered);
    const container = hooksOf("/home/dev/.local/state/nd-runtime/nd-runtime.mjs");
    const path = await settingsIn(join(home, ".claude"), json({ model: "opus", hooks: { PreToolUse: [mine], SessionStart: [mine, ...container["SessionStart"]!, ...own()["SessionStart"]!], SessionEnd: own()["SessionEnd"] } }));
    const f = fakeIo();
    expect(await run(f.io)).toBe(0);
    expect(await readFile(path, "utf8")).toBe(json({ model: "opus", hooks: { PreToolUse: [mine], SessionStart: [mine, ...container["SessionStart"]!] } }));
    expect(f.out.join("\n")).toContain(`hook をアンインストールする（ほかの設定は変更しない）: ${path}`);
    const again = fakeIo();
    again.enabled.value = true;
    expect(await run(again.io)).toBe(0);
    expect(again.out.join("\n")).toContain("やることはありません");
  });

  it("アカウント・環境変数の指すディレクトリ・前の版の --config-dir の設定からも外す。リンクは残して指す先を書く", async () => {
    const extra = join(home, "extra");
    await writeState(stateDirOf(), { ...registered, extra_config_dirs: [extra] });
    const text = json({ model: "opus", hooks: own() });
    const shared = join(home, "shared");
    const target = await settingsIn(join(home, "dotfiles"), json({ hooks: own() }));
    const paths = [await settingsIn(join(home, ".claude", "ndf", "accounts", "main"), text), await settingsIn(shared, text), await settingsIn(join(shared, "ndf", "accounts", "sub"), text), await settingsIn(join(home, "current"), text), await settingsIn(extra, text)];
    await symlink(target, join(home, ".claude", "settings.json"));
    expect(await run(fakeIo({ env: { PATH: toolBin, NDF_SHARED_CONFIG_DIR: shared, CLAUDE_CONFIG_DIR: join(home, "current") } }).io)).toBe(0);
    for (const path of paths) expect(await readFile(path, "utf8")).toBe(json({ model: "opus" }));
    expect(await readFile(join(home, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    expect(await realpath(join(home, ".claude", "settings.json"))).toBe(target);
  });

  it("読めない settings.json は変えずにパスを知らせ、更新は続ける", async () => {
    await writeState(stateDirOf(), registered);
    const path = await settingsIn(join(home, ".claude"), "{壊れた");
    const f = fakeIo();
    expect(await run(f.io)).toBe(0);
    expect(await readFile(path, "utf8")).toBe("{壊れた");
    expect(f.err.join("\n")).toContain(path);
    expect(f.calls).toContain("systemctl --user enable --now nd-runtime.service");
  });

  it("確認で断ると、hook も外さない。前の版の共有ディレクトリは、サービスを起こし直した後に消す", async () => {
    await writeState(stateDirOf(), registered);
    const path = await settingsIn(join(home, ".claude"), json({ model: "opus", hooks: own() }));
    await mkdir(join(stateDirOf(), "relay", "sessions"), { recursive: true });
    const before = await readFile(path, "utf8");
    expect(await installCommand({ yes: false }, fakeIo({ answers: ["n"] }).io)).toBe(1);
    expect(await readFile(path, "utf8")).toBe(before);
    const failed = fakeIo();
    failed.failOn.value = "enable --now";
    expect(await run(failed.io)).toBe(1);
    await stat(join(stateDirOf(), "relay"));
    expect(await run(fakeIo().io)).toBe(0);
    await expect(stat(join(stateDirOf(), "relay"))).rejects.toThrow();
  });

  it("uninstall でも外す", async () => {
    await writeState(stateDirOf(), registered);
    const path = await settingsIn(join(home, ".claude"), json({ model: "opus", hooks: own() }));
    expect(await uninstallCommand({ yes: true, purge: false }, fakeIo().io)).toBe(0);
    expect(await readFile(path, "utf8")).toBe(json({ model: "opus" }));
  });
});

// 現状固定: 始められないときと、やめたときの文
describe("installCommand と uninstallCommand の、何もしないで終わるとき", () => {
  const COMMANDS = [
    ["install", (io: Io) => installCommand({ yes: false }, io)],
    ["uninstall", (io: Io) => uninstallCommand({ yes: false, purge: false }, io)],
  ] as const;

  it.each(COMMANDS)("%s: 対応していない OS なら、理由を出して終了コード 1", async (_name, run) => {
    const f = fakeIo();
    expect(await run({ ...f.io, platform: "win32" })).toBe(1);
    expect(f.err).toEqual(["対応していない OS です: win32"]);
    expect(real(f.calls)).toEqual([]);
  });

  it.each(COMMANDS)("%s: 確認を受けなければ、キャンセルしたと出す", async (name, run) => {
    await writeState(stateDirOf(), registered);
    if (name === "uninstall") await installCommand({ yes: true }, fakeIo().io);
    const f = fakeIo({ answers: ["n"] });
    expect(await run(f.io)).toBe(1);
    expect(f.out.at(-1)).toBe("キャンセルしました。何も変更していません");
    expect(real(f.calls)).toEqual([]);
  });
});

describe("uninstallCommand", () => {
  async function installed(): Promise<void> {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
  }

  it("サービスを止めて設定を消し、状態ディレクトリは残す", async () => {
    await installed();
    const f = fakeIo();
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: true, purge: false }, f.io)).toBe(0);
    expect(real(f.calls)).toEqual([
      "systemctl --user disable --now nd-runtime.service",
      "systemctl --user daemon-reload",
    ]);
    await expect(stat(join(home, ".config/systemd/user/nd-runtime.service"))).rejects.toThrow();
    expect((await readState(stateDirOf()))?.machine_id).toBe("m1");
  });

  it("切り離すときも同じに消し、状態ディレクトリは残す。止められなければ、設定を消さずに失敗で返す", async () => {
    await installed();
    const f = fakeIo();
    f.enabled.value = true;
    const service = join(home, ".config/systemd/user/nd-runtime.service");
    const refusing: Io = { ...f.io, exec: async (command, args) => (args.includes("disable") ? { code: 1, output: "refused" } : await f.io.exec(command, args)) };
    expect(await removeService(refusing, stateDirOf())).toBe(false);
    expect((await stat(service)).isFile()).toBe(true);
    expect(await removeService(f.io, stateDirOf())).toBe(true);
    await expect(stat(service)).rejects.toThrow();
    expect((await readState(stateDirOf()))?.machine_id).toBe("m1");
  });

  it("--purge は状態ディレクトリ（キーのファイル・状態・ログ）も消す", async () => {
    await installed();
    await writeFile(join(stateDirOf(), "device-key.pem"), "secret");
    const f = fakeIo();
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: true, purge: true }, f.io)).toBe(0);
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("自動起動を無効にしたまま動いているサービスも、設定を消す前に止める", async () => {
    await installed();
    const f = fakeIo();
    f.enabled.value = false;
    f.active.value = true;
    expect(await uninstallCommand({ yes: true, purge: true }, f.io)).toBe(0);
    const calls = real(f.calls);
    expect(calls[0]).toBe("systemctl --user stop nd-runtime.service");
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("入っていなければ、止めるコマンドを打たずに終了コード 0（何度打っても同じ）", async () => {
    const f = fakeIo();
    expect(await uninstallCommand({ yes: true, purge: false }, f.io)).toBe(0);
    expect(real(f.calls)).toEqual([]);
  });

  it("確認を受けなければ何もせず終了コード 1", async () => {
    await installed();
    const f = fakeIo({ answers: [""] });
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: false, purge: true }, f.io)).toBe(1);
    await stat(stateDirOf());
    await stat(join(home, ".config/systemd/user/nd-runtime.service"));
  });

  it("macOS: bootout して plist を消す", async () => {
    await writeState(join(home, "Library/Application Support/nd-runtime"), registered);
    await installCommand({ yes: true }, fakeIo({ platform: "darwin" }).io);
    const f = fakeIo({ platform: "darwin" });
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: true, purge: false }, f.io)).toBe(0);
    expect(f.calls).toContain("launchctl bootout gui/1000/nd-factory.nd-runtime");
    await expect(stat(join(home, "Library/LaunchAgents/nd-factory.nd-runtime.plist"))).rejects.toThrow();
  });
});

describe("常駐サービスを止める・戻す（quit と start。#1770）", () => {
  it("Linux: 止めて無効にし（PC の起動で起きない）、戻すと有効にして起こす。設定のファイルは残す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    const f = fakeIo();
    f.enabled.value = true;

    expect(await disableService(f.io)).toBe(true);
    expect(real(f.calls)).toEqual(["systemctl --user disable --now nd-runtime.service"]);
    await stat(join(home, ".config/systemd/user/nd-runtime.service"));

    const back = fakeIo();
    expect(await enableService(back.io)).toBe(true);
    expect(real(back.calls)).toEqual(["systemctl --user enable --now nd-runtime.service"]);
  });

  it("macOS: 無効にしてから外し（次のログインでも読み込まない）、戻すと有効にして読み込む", async () => {
    await writeState(join(home, "Library/Application Support/nd-runtime"), registered);
    await installCommand({ yes: true }, fakeIo({ platform: "darwin" }).io);
    const f = fakeIo({ platform: "darwin" });
    f.enabled.value = true;
    const sleep = async (): Promise<void> => {
      f.enabled.value = false;
    };

    expect(await disableService(f.io, sleep)).toBe(true);
    expect(real(f.calls)).toEqual(["launchctl disable gui/1000/nd-factory.nd-runtime", "launchctl bootout gui/1000/nd-factory.nd-runtime"]);

    const back = fakeIo({ platform: "darwin" });
    expect(await enableService(back.io)).toBe(true);
    expect(real(back.calls)).toEqual(["launchctl enable gui/1000/nd-factory.nd-runtime", `launchctl bootstrap gui/1000 ${join(home, "Library/LaunchAgents/nd-factory.nd-runtime.plist")}`]);
  });

  it("入っていなければ、止めるときは何も打たず、戻すときは install を案内して失敗で返す", async () => {
    const f = fakeIo();
    expect(await disableService(f.io)).toBe(true);
    expect(await enableService(f.io)).toBe(false);
    expect(real(f.calls)).toEqual([]);
    expect(f.err.join("\n")).toContain("install を実行してから");
  });

  it("止められなければ、理由を出して失敗で返す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    const f = fakeIo();
    f.failOn.value = "disable";
    expect(await disableService(f.io)).toBe(false);
    expect(f.err.join("\n")).toContain("手順に失敗しました");
  });

  it("uninstall は、外す間だけ入れ替えの印を置く（常駐は、止める合図をセッションを止める OS の終了とみない）", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true }, fakeIo().io);
    const f = fakeIo();
    f.enabled.value = true;
    const seen: boolean[] = [];
    const exec = f.io.exec;
    f.io.exec = async (command, args) => {
      if (args.includes("disable")) seen.push(await stat(join(stateDirOf(), APPLY_PENDING_FILE)).then(() => true, () => false));
      return await exec(command, args);
    };
    expect(await uninstallCommand({ yes: true, purge: false }, f.io)).toBe(0);
    expect(seen).toEqual([true]);
    await expect(stat(join(stateDirOf(), APPLY_PENDING_FILE))).rejects.toThrow();
  });
});

describe("常駐サービスだけを起こし直す（restart。#2101）", () => {
  const pending = async (dir: string): Promise<boolean> => await stat(join(dir, APPLY_PENDING_FILE)).then(() => true, () => false);

  it.each([
    ["linux", ".local/state/nd-runtime", "systemctl --user restart nd-runtime.service"],
    ["darwin", "Library/Application Support/nd-runtime", "launchctl kickstart -k gui/1000/nd-factory.nd-runtime"],
  ] as const)("%s: 起こし直す間だけ入れ替えの印を置き、失敗しても消す", async (platform, at, line) => {
    const dir = join(home, at);
    await mkdir(dir, { recursive: true });
    for (const failOn of [null, line]) {
      const f = fakeIo({ platform });
      f.enabled.value = true;
      f.failOn.value = failOn;
      const seen: boolean[] = [];
      const exec = f.io.exec;
      f.io.exec = async (command, args) => {
        if ([command, ...args].join(" ") === line) seen.push(await pending(dir));
        return await exec(command, args);
      };
      expect(await restartServiceCommand(f.io)).toBe(failOn === null ? 0 : 1);
      expect(real(f.calls)).toEqual([line]);
      expect(seen).toEqual([true]);
      expect(await pending(dir)).toBe(false);
    }
  });

  it("前の install がやり残した印は、次の install がやり直せるよう残す", async () => {
    await mkdir(stateDirOf(), { recursive: true });
    await writeFile(join(stateDirOf(), APPLY_PENDING_FILE), "");
    const f = fakeIo();
    f.enabled.value = true;
    expect(await restartServiceCommand(f.io)).toBe(0);
    expect(await pending(stateDirOf())).toBe(true);
  });

  it("常駐サービスが動いていなければ、何も打たず、start と install を案内して失敗で返す", async () => {
    const f = fakeIo();
    expect(await restartServiceCommand(f.io)).toBe(1);
    expect(real(f.calls)).toEqual([]);
    expect(f.err.join("\n")).toMatch(/start.*install/);
  });
});

describe("main", () => {
  it("--version で版を出して終了コード 0", async () => {
    const f = fakeIo();
    expect(await main(["--version"], {}, { io: f.io, uid: 1000 })).toBe(0);
    expect(f.out.join("\n")).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("root で動いていれば、自分の OS ユーザーで打つよう出して終了コード 2。何も実行しない", async () => {
    const f = fakeIo();
    expect(await main(["install", "--yes"], {}, { io: f.io, uid: 0 })).toBe(2);
    expect(f.err.join("\n")).toContain("自分の OS ユーザー");
    expect(f.calls).toEqual([]);
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("install を振り分け、--yes を受ける。反映の後は常駐から要求が届いたことを確かめる（#1129）", async () => {
    await writeState(stateDirOf(), registered);
    // 反映の後に常駐が受けた形の状態の写し（受けた時刻は、確かめ始める時刻より後）
    await writeFile(join(stateDirOf(), RUNTIME_STATUS_FILE), JSON.stringify({ started_at: "2999-01-01T00:00:00.000Z", last_ok_at: "2999-01-01T00:00:00.000Z" }));
    const f = fakeIo();
    expect(await main(["install", "--yes"], {}, { io: f.io, uid: 1000 })).toBe(0);
    expect(f.out.join("\n")).toContain("常駐サービスからの要求がサービスに届きました");
  });

  it("restart を振り分け、起こし直した常駐から要求が届いたことを確かめる", async () => {
    await writeState(stateDirOf(), registered);
    await writeFile(join(stateDirOf(), RUNTIME_STATUS_FILE), JSON.stringify({ started_at: "2999-01-01T00:00:00.000Z", last_ok_at: "2999-01-01T00:00:00.000Z" }));
    const f = fakeIo();
    f.enabled.value = true;
    expect(await main(["restart"], {}, { io: f.io, uid: 1000 })).toBe(0);
    expect(real(f.calls)).toEqual(["systemctl --user restart nd-runtime.service"]);
    expect(f.out.join("\n")).toContain("常駐サービスからの要求がサービスに届きました");
  });

  it("uninstall を振り分け、--purge を受ける", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    expect(await main(["uninstall", "--yes", "--purge"], {}, { io: f.io, uid: 1000 })).toBe(0);
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("サブコマンドが無い・知らない・知らない引数は終了コード 2", async () => {
    for (const argv of [[], ["bogus"], ["install", "--nope"], ["uninstall", "--config-dir", "/x"]]) {
      const f = fakeIo();
      expect(await main(argv, {}, { io: f.io, uid: 1000 })).toBe(2);
      expect(f.err.length).toBeGreaterThan(0);
    }
  });
});
