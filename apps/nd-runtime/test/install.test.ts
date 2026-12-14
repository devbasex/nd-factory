import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecResult, Io } from "../src/io.ts";
import {
  installCommand,
  installPlan,
  uninstallCommand,
  type InstallPaths,
  type InstallStep,
} from "../src/install.ts";
import { main } from "../src/main.ts";
import { readState, writeState } from "../src/state.ts";
import { homebrewNode } from "./support.ts";

const basePaths = (over: Partial<InstallPaths> = {}): InstallPaths => ({
  home: "/home/u",
  uid: 1000,
  nodePath: "/usr/bin/node",
  toolDirs: [],
  terminalDirs: [],
  claudeConfigDir: null,
  stateDir: "/home/u/.local/state/nd-runtime",
  relayDir: "/home/u/.local/state/nd-runtime/relay",
  bundlePath: "/tmp/dl/nd-runtime.mjs",
  bundleSha256: "aa",
  xdgStateHome: null,
  configChanged: false,
  current: {
    stateDirReady: false,
    relayDirReady: false,
    copySha256: null,
    serviceFile: null,
    serviceLoaded: false,
    serviceRunning: false,
    outdatedPresent: false,
    applyPending: false,
  },
  ...over,
});

const ids = (steps: readonly InstallStep[]) => steps.map((s) => s.id);
const find = (steps: readonly InstallStep[], id: string) => steps.find((s) => s.id === id);
const execLine = (s: InstallStep | undefined) => (s?.kind === "exec" ? [s.command, ...s.args].join(" ") : "");

describe("installPlan", () => {
  it("Linux: 0700 の状態ディレクトリと共有ディレクトリ・写し・systemd の --user のサービス・起こすコマンドを並べる", () => {
    const steps = installPlan("linux", basePaths());
    expect(ids(steps)).toEqual([
      "mkdir-state",
      "mkdir-relay",
      "copy-runtime",
      "write-service",
      "daemon-reload",
      "enable-service",
    ]);
    expect(find(steps, "mkdir-state")).toMatchObject({ kind: "mkdir", path: "/home/u/.local/state/nd-runtime", mode: 0o700 });
    expect(find(steps, "mkdir-relay")).toMatchObject({ kind: "mkdir", path: "/home/u/.local/state/nd-runtime/relay", mode: 0o700 });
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

  it("Linux: XDG_STATE_HOME を使って入れたときは、サービスにも同じ値を渡す", () => {
    const service = find(
      installPlan("linux", basePaths({ xdgStateHome: "/xdg/state", stateDir: "/xdg/state/nd-runtime", relayDir: "/xdg/state/nd-runtime/relay" })),
      "write-service",
    );
    if (service?.kind !== "write") throw new Error("write-service が無い");
    expect(service.content).toContain('Environment="XDG_STATE_HOME=/xdg/state"');
  });

  it("Linux: 空白や % を含むパスは systemd の書き方で逃がす", () => {
    const service = find(
      installPlan("linux", basePaths({ nodePath: "/opt/my node/bin/node", stateDir: "/home/u/100%/nd-runtime", relayDir: "/home/u/100%/nd-runtime/relay" })),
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
      relayDir: "/Users/u/Library/Application Support/nd-runtime/relay",
    });
    const steps = installPlan("darwin", paths);
    expect(ids(steps)).toEqual(["mkdir-state", "mkdir-relay", "copy-runtime", "write-service", "bootstrap-service"]);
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
      installPlan("darwin", basePaths({ home: "/Users/u", uid: 501, nodePath: "/opt/a&b/node", stateDir: "/s/<x>", relayDir: "/s/<x>/relay" })),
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
      current: { stateDirReady: true, relayDirReady: true, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, outdatedPresent: false, applyPending: false },
    });
    expect(installPlan("linux", done)).toEqual([]);
  });

  it("一部が済んでいれば、残りのステップだけを並べる", () => {
    const steps = installPlan("linux", basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirReady: true } }));
    expect(ids(steps)).toEqual(["copy-runtime", "write-service", "daemon-reload", "enable-service"]);
  });

  it("Linux: 写しの SHA-256 が違えば、置き換えと起こし直しのステップを並べる", () => {
    const first = installPlan("linux", basePaths());
    const service = find(first, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const steps = installPlan(
      "linux",
      basePaths({
        current: { stateDirReady: true, relayDirReady: true, copySha256: "old", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, outdatedPresent: false, applyPending: false },
      }),
    );
    expect(ids(steps)).toEqual(["copy-runtime", "restart-service"]);
    expect(execLine(find(steps, "restart-service"))).toBe("systemctl --user restart nd-runtime.service");
  });

  it("写しを置き換え、更新の印（outdated.json）があれば消すステップが写しの後に入る", () => {
    const steps = installPlan(
      "linux",
      basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirReady: true, copySha256: "old", outdatedPresent: true } }),
    );
    const order = ids(steps);
    expect(order.indexOf("remove-outdated")).toBe(order.indexOf("copy-runtime") + 1);
    expect(find(steps, "remove-outdated")).toMatchObject({ kind: "remove", path: "/home/u/.local/state/nd-runtime/outdated.json" });
  });

  it("写しが同じなら outdated.json があっても消さない", () => {
    const steps = installPlan(
      "linux",
      basePaths({ current: { ...basePaths().current, stateDirReady: true, relayDirReady: true, copySha256: "aa", outdatedPresent: true } }),
    );
    expect(ids(steps)).not.toContain("remove-outdated");
  });

  it("macOS: 読み込み済みで写しだけ違えば kickstart -k で起こし直し、plist も違えば bootout の後に bootstrap する", () => {
    const paths = basePaths({
      home: "/Users/u",
      uid: 501,
      stateDir: "/Users/u/Library/Application Support/nd-runtime",
      relayDir: "/Users/u/Library/Application Support/nd-runtime/relay",
    });
    const plist = find(installPlan("darwin", paths), "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    const loaded = { stateDirReady: true, relayDirReady: true, copySha256: "old", serviceFile: plist.content, serviceLoaded: true, serviceRunning: true, outdatedPresent: false, applyPending: false };
    const restart = installPlan("darwin", { ...paths, current: loaded });
    expect(ids(restart)).toEqual(["copy-runtime", "kickstart-service"]);
    expect(execLine(find(restart, "kickstart-service"))).toBe("launchctl kickstart -k gui/501/nd-factory.nd-runtime");
    const replace = installPlan("darwin", { ...paths, current: { ...loaded, serviceFile: "<old/>" } });
    expect(ids(replace)).toEqual(["copy-runtime", "write-service", "bootout-service", "wait-unloaded", "bootstrap-service"]);
  });

  it("設定のディレクトリを足した回は、読み込み済みのサービスを起こし直す", () => {
    const first = installPlan("linux", basePaths());
    const service = find(first, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const steps = installPlan(
      "linux",
      basePaths({
        configChanged: true,
        current: { stateDirReady: true, relayDirReady: true, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, outdatedPresent: false, applyPending: false },
      }),
    );
    expect(ids(steps)).toEqual(["restart-service"]);
  });

  it("読み込み済みでも動いていなければ、起こすステップを並べる（登録し直しや更新の後に止まったまま）", () => {
    const linux = installPlan("linux", basePaths());
    const service = find(linux, "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const current = { stateDirReady: true, relayDirReady: true, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: false, outdatedPresent: false, applyPending: false };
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
    const current = { stateDirReady: true, relayDirReady: true, copySha256: "aa", serviceFile: service.content, serviceLoaded: true, serviceRunning: true, outdatedPresent: false, applyPending: true };
    expect(ids(installPlan("linux", basePaths({ current })))).toEqual(["daemon-reload", "restart-service"]);
    const paths = basePaths({ home: "/Users/u", uid: 501 });
    const plist = find(installPlan("darwin", paths), "write-service");
    if (plist?.kind !== "write") throw new Error("write-service が無い");
    expect(ids(installPlan("darwin", { ...paths, current: { ...current, serviceFile: plist.content } }))).toEqual(["bootout-service", "wait-unloaded", "bootstrap-service"]);
  });

  it("Linux: 無効にしたまま動いているサービスは、有効にした後で起こし直す", () => {
    const service = find(installPlan("linux", basePaths()), "write-service");
    if (service?.kind !== "write") throw new Error("write-service が無い");
    const current = { stateDirReady: true, relayDirReady: true, copySha256: "old", serviceFile: service.content, serviceLoaded: false, serviceRunning: true, outdatedPresent: false, applyPending: false };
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
/** tmux だけがあるディレクトリ。無いと install は始まらない */
let tmuxBin: string;
const BUNDLE_V1 = "// nd-runtime v1\n";

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-install-")));
  bundleFile = join(home, "download", "nd-runtime.mjs");
  await mkdir(join(home, "download"), { recursive: true });
  await writeFile(bundleFile, BUNDLE_V1);
  tmuxBin = await toolDir("tmux-bin", "tmux");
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
    env: over.env ?? { PATH: tmuxBin },
    home,
    uid: 1000,
    execPath: "/usr/bin/node",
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
const registered = { extra_config_dirs: [] as string[], machine_id: "m1", token: "tok" };

describe("installCommand", () => {
  it("登録を終えていなければ、先に register を打つよう出して終了コード 1。何も作らない", async () => {
    const f = fakeIo();
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("register");
    expect(f.calls).toEqual([]);
    await expect(stat(stateDirOf())).rejects.toThrow();
  });

  it("token の無い state.json（init だけ済み）も登録済みと扱わない", async () => {
    await writeState(stateDirOf(), { extra_config_dirs: [], public_key: "k" } as never);
    const f = fakeIo();
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(1);
    expect(f.calls).toEqual([]);
  });

  it("確認を受けなければ何もせず終了コード 1", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo({ answers: ["n"] });
    expect(await installCommand({ yes: false, configDirs: [] }, f.io)).toBe(1);
    expect(real(f.calls)).toEqual([]);
    await expect(stat(join(stateDirOf(), "nd-runtime.mjs"))).rejects.toThrow();
  });

  it("確認で y を受けると進む", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo({ answers: ["y"] });
    expect(await installCommand({ yes: false, configDirs: [] }, f.io)).toBe(0);
    expect(f.calls).toContain("systemctl --user enable --now nd-runtime.service");
  });

  it("Linux: ステップを順に行い、0700 のディレクトリ・写し・サービスの設定ができ、hook を入れる行を出す", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
    expect((await stat(stateDirOf())).mode & 0o777).toBe(0o700);
    expect((await stat(join(stateDirOf(), "relay"))).mode & 0o777).toBe(0o700);
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe(BUNDLE_V1);
    const unit = await readFile(join(home, ".config/systemd/user/nd-runtime.service"), "utf8");
    expect(unit).toContain("RestartPreventExitStatus=3 4");
    expect(real(f.calls)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now nd-runtime.service",
    ]);
    expect(f.out.join("\n")).toContain(`node ${join(stateDirOf(), "nd-runtime.mjs")} hook-install`);
    expect(f.calls.join("\n")).not.toContain("sudo");
  });

  it("2 回目は完了済みのステップを飛ばし、何も実行しない", async () => {
    await writeState(stateDirOf(), registered);
    const first = fakeIo();
    await installCommand({ yes: true, configDirs: [] }, first.io);
    const second = fakeIo();
    second.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [] }, second.io)).toBe(0);
    expect(real(second.calls)).toEqual([]);
    expect(second.out.join("\n")).toContain("すでに");
  });

  it("配布物が替わると写しを置き換えて outdated.json を消し、サービスを起こし直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    await writeFile(join(stateDirOf(), "outdated.json"), JSON.stringify({ min_version: "9.9.9" }));
    await writeFile(bundleFile, "// nd-runtime v2\n");
    const f = fakeIo();
    f.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe("// nd-runtime v2\n");
    await expect(stat(join(stateDirOf(), "outdated.json"))).rejects.toThrow();
    expect(real(f.calls)).toEqual(["systemctl --user restart nd-runtime.service"]);
  });

  it("写しを同じ中身のまま置いていれば outdated.json を消さない", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    await writeFile(join(stateDirOf(), "outdated.json"), "{}");
    const f = fakeIo();
    f.enabled.value = true;
    await installCommand({ yes: true, configDirs: [] }, f.io);
    await stat(join(stateDirOf(), "outdated.json"));
  });

  it("--config-dir を 2 つ受けると extra_config_dirs に実パスで 2 つ入り、同じ指定の 2 回目で重ならない", async () => {
    await writeState(stateDirOf(), registered);
    const a = join(home, "cfg-a");
    const b = join(home, "cfg-b");
    await mkdir(a);
    await mkdir(b);
    const link = join(home, "cfg-link");
    await symlink(b, link);
    const f = fakeIo();
    expect(await installCommand({ yes: true, configDirs: [a, link] }, f.io)).toBe(0);
    expect((await readState(stateDirOf()))?.extra_config_dirs).toEqual([a, b]);
    const g = fakeIo();
    g.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [a, b] }, g.io)).toBe(0);
    expect((await readState(stateDirOf()))?.extra_config_dirs).toEqual([a, b]);
    expect((await readState(stateDirOf()))?.machine_id).toBe("m1");
    expect(real(g.calls)).toEqual([]);
  });

  it("--session-titles off は state.json に残り、指定の無い回では変わらず、on で戻る", async () => {
    await writeState(stateDirOf(), registered);
    const titles = async (sessionTitles?: boolean) => {
      const f = fakeIo();
      f.enabled.value = true;
      expect(await installCommand({ yes: true, configDirs: [], ...(sessionTitles === undefined ? {} : { sessionTitles }) }, f.io)).toBe(0);
      return (await readState(stateDirOf()))?.session_titles;
    };
    expect(await titles()).toBeUndefined();
    expect(await titles(false)).toBe(false);
    expect(await titles()).toBe(false);
    expect(await titles(true)).toBe(true);
  });

  it("--run-repo は run_repos に実パスで入り、同じ指定の 2 回目で重ならず、無いパスは終了コード 2", async () => {
    await writeState(stateDirOf(), registered);
    const repo = join(home, "acme-app");
    await mkdir(repo);
    for (let i = 0; i < 2; i += 1) {
      expect(await main(["install", "--yes", "--run-repo", repo], {}, { io: fakeIo().io, uid: 1000 })).toBe(0);
      expect(await readState(stateDirOf())).toMatchObject({ extra_config_dirs: [], run_repos: [repo] });
    }
    expect(await installCommand({ yes: true, configDirs: [], runRepos: [join(home, "none")] }, fakeIo().io)).toBe(2);
  });

  it("--config-dir を足した回は、読み込み済みのサービスを起こし直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    const a = join(home, "cfg-a");
    await mkdir(a);
    const f = fakeIo();
    f.enabled.value = true;
    await installCommand({ yes: true, configDirs: [a] }, f.io);
    expect(real(f.calls)).toEqual(["systemctl --user restart nd-runtime.service"]);
  });

  it("無いパスや、ディレクトリでないパスの --config-dir は終了コード 2 で、state.json も何も変えない", async () => {
    await writeState(stateDirOf(), registered);
    const before = await readFile(join(stateDirOf(), "state.json"), "utf8");
    const file = join(home, "a-file");
    await writeFile(file, "x");
    for (const bad of [join(home, "none"), file]) {
      const f = fakeIo();
      expect(await installCommand({ yes: true, configDirs: [bad] }, f.io)).toBe(2);
      expect(f.err.join("\n")).toContain("設定のディレクトリが見つかりません");
      expect(f.calls).toEqual([]);
    }
    expect(await readFile(join(stateDirOf(), "state.json"), "utf8")).toBe(before);
    await expect(stat(join(stateDirOf(), "nd-runtime.mjs"))).rejects.toThrow();
  });

  it("手順の途中で失敗したら、失敗した手順とコマンドの出力を出して終了コード 1 で止まり、済んだステップは残る", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    f.failOn.value = "enable --now";
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("systemctl --user enable --now nd-runtime.service");
    expect(f.err.join("\n")).toContain("boom");
    expect(await readFile(join(stateDirOf(), "nd-runtime.mjs"), "utf8")).toBe(BUNDLE_V1);
    // 直してもう一度打てば、済んだステップは飛ばして残りだけを行う
    const again = fakeIo();
    expect(await installCommand({ yes: true, configDirs: [] }, again.io)).toBe(0);
    expect(real(again.calls)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now nd-runtime.service"]);
  });

  it("写しを置き換えた後で起こし直しに失敗しても、もう一度打てば起こし直しをやり直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    await writeFile(bundleFile, "// nd-runtime v2\n");
    const failed = fakeIo();
    failed.enabled.value = true;
    failed.failOn.value = "restart";
    expect(await installCommand({ yes: true, configDirs: [] }, failed.io)).toBe(1);
    const again = fakeIo();
    again.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [] }, again.io)).toBe(0);
    expect(real(again.calls)).toEqual(["systemctl --user daemon-reload", "systemctl --user restart nd-runtime.service"]);
    // 反映を終えた後は、やり直さない
    const third = fakeIo();
    third.enabled.value = true;
    await installCommand({ yes: true, configDirs: [] }, third.io);
    expect(real(third.calls)).toEqual([]);
  });

  it("--config-dir を保存した後で起こし直しに失敗しても、もう一度打てば起こし直しをやり直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    const a = join(home, "cfg-a");
    await mkdir(a);
    const failed = fakeIo();
    failed.enabled.value = true;
    failed.failOn.value = "restart";
    expect(await installCommand({ yes: true, configDirs: [a] }, failed.io)).toBe(1);
    const again = fakeIo();
    again.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [a] }, again.io)).toBe(0);
    expect(real(again.calls)).toContain("systemctl --user restart nd-runtime.service");
  });

  it("macOS: LaunchAgent の plist を書いて launchctl bootstrap を打つ", async () => {
    const dir = join(home, "Library/Application Support/nd-runtime");
    await writeState(dir, registered);
    const f = fakeIo({ platform: "darwin" });
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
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
      return { f, waits, install: () => installCommand({ yes: true, configDirs: [] }, f.io, { sleep }) };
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
      expect(f.err.join("\n")).toContain("30 秒待っても、サービスが外れませんでした");
      expect(f.err.join("\n")).toContain("もう一度打ってください");
    });

    it("初めての設置では待たない", async () => {
      const { f, waits, install } = await slowLaunchctl(Infinity, false);
      expect(await install()).toBe(0);
      expect(waits).toEqual([]);
      expect(commands(f)).toEqual(["bootstrap"]);
    });
  });

  describe.each([
    { platform: "darwin", state: "Library/Application Support/nd-runtime", service: "Library/LaunchAgents/nd-factory.nd-runtime.plist" },
    { platform: "linux", state: ".local/state/nd-runtime", service: ".config/systemd/user/nd-runtime.service" },
  ] as const)("$platform の Node.js と道具の場所", ({ platform, state, service }) => {
    const install = async (path: string[], execPath: string): Promise<{ content: string; out: string }> => {
      await writeState(join(home, state), registered);
      const f = fakeIo({ platform, env: { PATH: [...path, tmuxBin].join(":") } });
      f.io.execPath = execPath;
      expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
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
      expect(out).toContain("install と hook-install を打ち直してください");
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
          ? `<key>PATH</key>\n    <string>${home}/docker &amp; bin:${tmuxBin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`
          : `Environment="PATH=${bin}:${tmuxBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`,
      );
    });

    it("版の入らない ndf の場所を足す。版の入る場所しか無ければ、打ち直しが要ることを出す", async () => {
      const versioned = join(home, "plugins", "ndf", "12.2.2", "bin");
      const linked = join(home, "linked");
      const stable = join(home, "stable");
      for (const dir of [versioned, linked, stable]) await mkdir(dir, { recursive: true });
      for (const dir of [versioned, stable]) await writeFile(join(dir, "ndf"), "", { mode: 0o755 });
      await symlink(join(versioned, "ndf"), join(linked, "ndf"));

      const found = await install([versioned, linked, stable], "/usr/bin/node");
      expect(found.content).toContain(`${stable}:`);
      expect(found.content).not.toContain(versioned);
      expect(found.out).not.toContain("ndf の場所は");

      const fallback = await install([versioned, linked], "/usr/bin/node");
      expect(fallback.content).toContain(`${versioned}:`);
      expect(fallback.out).toContain("ndf か Node.js を更新したら install を打ち直してください");
    });

    it("8 つの道具と --tool の場所を PATH に入れ、見つからない名前を出す。--tool は次の install でも残る", async () => {
      const dirs = [];
      for (const name of ["docker", "ndf", "claude", "git", "gh", "uv", "pnpm"]) dirs.push(await toolDir(`tools/${name}`, name));
      const node = await toolDir("tools/node", "node");
      const pathLine = (content: string) => content.split("\n").find((line) => line.includes(platform === "darwin" ? "/usr/bin:/bin" : "PATH="))!;
      const run = async (path: string[], tools: string[]) => {
        const f = fakeIo({ platform, env: { PATH: path.join(":") } });
        f.io.execPath = join(node, "node");
        expect(await installCommand({ yes: true, configDirs: [], tools }, f.io)).toBe(0);
        return { path: pathLine(await readFile(join(home, service), "utf8")), out: f.out.join("\n") };
      };
      await writeState(join(home, state), registered);
      const all = [...dirs, node, tmuxBin];
      const first = await run(all, ["pnpm", "bundle"]);
      for (const dir of all) expect(first.path).toContain(dir);
      expect(first.out).toContain("PATH に見つからない道具: bundle。");
      expect((await readState(join(home, state)))?.tools).toEqual(["pnpm", "bundle"]);

      const second = await run([node, tmuxBin, dirs[6]!], []);
      expect(second.path).toContain(dirs[6]);
      expect(second.path).not.toContain(dirs[0]);
      expect(second.out).toContain("PATH に見つからない道具: docker, ndf, claude, git, gh, uv, bundle。");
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
      const f = fakeIo({ platform, env: { PATH: tmuxBin, ...env } });
      expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
      const content = await readFile(join(home, service), "utf8");
      if (expected === null) expect(content).not.toContain("CLAUDE_CONFIG_DIR");
      else {
        expect(content).toContain(
          platform === "darwin" ? `<key>CLAUDE_CONFIG_DIR</key>\n    <string>${expected}</string>` : `Environment="CLAUDE_CONFIG_DIR=${expected}"`,
        );
      }
    });

    it("tmux が無ければ入れ方を出して止まる。更新でも、写し・設定・state.json とサービスに触れない", async () => {
      const fresh = fakeIo({ platform, env: { PATH: home } });
      expect(await installCommand({ yes: true, configDirs: [] }, fresh.io)).toBe(1);
      expect(fresh.err.join("\n")).toContain(platform === "darwin" ? "brew install tmux" : "apt install tmux");
      await expect(stat(join(home, state))).rejects.toThrow();

      await install([], "/usr/bin/node");
      const files = [join(home, state, "nd-runtime.mjs"), join(home, state, "state.json"), join(home, service)];
      const contents = () => Promise.all(files.map((file) => readFile(file, "utf8")));
      const before = await contents();
      await writeFile(bundleFile, "// nd-runtime v2\n");
      const update = fakeIo({ platform, env: { PATH: home } });
      update.enabled.value = true;
      expect(await installCommand({ yes: true, configDirs: [home] }, update.io)).toBe(1);
      expect(update.calls).toEqual([]);
      expect(await contents()).toEqual(before);
      await expect(stat(join(home, state, "apply-pending"))).rejects.toThrow();
    });
  });

  it("Linux: KillMode=process の無い前の設定も、次の install で書き換えて起こし直す", async () => {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
    const path = join(home, ".config/systemd/user/nd-runtime.service");
    const current = await readFile(path, "utf8");
    expect(current).toContain("\nKillMode=process\n");
    await writeFile(path, current.replace("KillMode=process\n", ""));
    const f = fakeIo();
    f.enabled.value = true;
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(0);
    expect(await readFile(path, "utf8")).toBe(current);
    expect(real(f.calls)).toEqual(["systemctl --user daemon-reload", "systemctl --user restart nd-runtime.service"]);
  });

  it("確認を待つ間に動いているサービスが差し替えた token を、古い値で書き戻さない", async () => {
    await writeState(stateDirOf(), registered);
    const f = fakeIo();
    f.io.ask = async () => {
      await writeState(stateDirOf(), { ...registered, token: "rotated" });
      return "y";
    };
    expect(await installCommand({ yes: false, configDirs: [home] }, f.io)).toBe(0);
    expect(await readState(stateDirOf())).toMatchObject({ token: "rotated", extra_config_dirs: [home] });
  });

  describe("--lane-repo", () => {
    /** 本物の git のように答える。`gitDir` は記録の場所、`origin` は origin の URL（無ければ null） */
    const withGit = (repos: Record<string, { gitDir?: string; origin: string | null }>): Fake => {
      const f = fakeIo();
      const exec = f.io.exec;
      f.io.exec = async (command, args) => {
        if (command !== "git") return await exec(command, args);
        const path = args[1]!;
        const repo = repos[path];
        if (repo === undefined) return { code: 128, output: "fatal: not a git repository" };
        if (args[2] === "rev-parse") return { code: 0, output: `${repo.gitDir ?? join(path, ".git")}\n` };
        return repo.origin === null ? { code: 2, output: "error: No such remote 'origin'" } : { code: 0, output: `${repo.origin}\n` };
      };
      return f;
    };
    const lanes = async () => (await readState(stateDirOf()))?.lane_repos ?? [];

    it("クローンの根で origin が GitHub なら、確かめを出してから許す。もう一度渡すと場所と同時の数を替える", async () => {
      await writeState(stateDirOf(), registered);
      const web = await toolDir("acme-web");
      const api = await toolDir("acme-api");
      const moved = await toolDir("moved");
      const origins = { [web]: { origin: "git@github.com:acme/web.git" }, [api]: { origin: "https://github.com/acme/api" }, [moved]: { origin: "https://github.com/Acme/Web.git" } };
      const install = async (...args: string[]): Promise<Fake> => {
        const f = withGit(origins);
        f.enabled.value = true;
        expect(await main(["install", "--yes", ...args], {}, { io: f.io, uid: 1000 })).toBe(0);
        return f;
      };
      const out = (await install("--lane-repo", web, "--lane-repo", api, "--concurrency", "2")).out.join("\n");
      expect(out).toContain(`画面から開発を流すことを許す: acme/web（${web}、同時の数 2）`);
      expect(out).toContain("自分の OS ユーザーの権限で動きます");
      expect(await lanes()).toEqual([{ path: web, repo: "acme/web", concurrency: 2 }, { path: api, repo: "acme/api", concurrency: 2 }]);

      expect(real((await install("--lane-repo", web)).calls.filter((c) => !c.startsWith("git")))).toEqual([]);
      await install("--lane-repo", moved);
      expect(await lanes()).toEqual([{ path: api, repo: "acme/api", concurrency: 2 }, { path: moved, repo: "Acme/Web", concurrency: 2 }]);
    });

    it("確認を断れば許さない", async () => {
      await writeState(stateDirOf(), registered);
      const web = await toolDir("acme-web");
      const f = withGit({ [web]: { origin: "https://github.com/acme/web" } });
      f.answers.push("n");
      expect(await installCommand({ yes: false, configDirs: [], laneRepos: [web] }, f.io)).toBe(1);
      expect(await lanes()).toEqual([]);
    });

    it("クローンの根でないか、origin が GitHub でなければ、理由を出して何も足さない。origin の URL は出さない", async () => {
      await writeState(stateDirOf(), registered);
      const good = await toolDir("good");
      const bad = await toolDir("bad");
      const github = "https://github.com/acme/web";
      const cases = [
        [{ origin: github, gitDir: join(good, ".git", "worktrees", "bad") }, "クローンの根ではありません"],
        [{ origin: github, gitDir: join(home, ".git") }, "クローンの根ではありません"],
        [undefined, "クローンの根ではありません"],
        [{ origin: null }, "origin が GitHub のリポジトリではありません"],
        [{ origin: "https://user:sekret@git.example.com/acme/web.git" }, "origin が GitHub のリポジトリではありません"],
        [{ origin: "https://github.com.example.com/acme/web.git" }, "origin が GitHub のリポジトリではありません"],
        [{ origin: "git@github.com:acme.git" }, "origin が GitHub のリポジトリではありません"],
      ] as const;
      for (const [repo, reason] of cases) {
        const f = withGit({ [good]: { origin: github }, ...(repo === undefined ? {} : { [bad]: repo }) });
        expect(await installCommand({ yes: true, configDirs: [], laneRepos: [good, bad] }, f.io)).toBe(2);
        expect(f.err.join("\n")).toContain(reason);
        expect(f.err.join("\n")).not.toContain("sekret");
        expect(real(f.calls.filter((c) => !c.startsWith("git")))).toEqual([]);
      }
      expect(await installCommand({ yes: true, configDirs: [], laneRepos: [join(home, "none")] }, withGit({}).io)).toBe(2);
      expect(await lanes()).toEqual([]);
    });

    it("--concurrency は 1〜16 で、--lane-repo と一緒にだけ受ける。--tool はパスを受けない", async () => {
      await writeState(stateDirOf(), registered);
      for (const args of [["--concurrency", "2"], ["--lane-repo", home, "--concurrency", "0"], ["--lane-repo", home, "--concurrency", "17"], ["--lane-repo", home, "--concurrency", "x"], ["--tool", "/opt/acme/pnpm"], ["--session-titles", "no"]]) {
        expect(await main(["install", "--yes", ...args], {}, { io: withGit({ [home]: { origin: "https://github.com/acme/web" } }).io, uid: 1000 })).toBe(2);
      }
      expect(await lanes()).toEqual([]);
    });
  });

  it("対応しない OS は終了コード 1 で、何も作らない", async () => {
    const f = fakeIo({ platform: "win32" });
    expect(await installCommand({ yes: true, configDirs: [] }, f.io)).toBe(1);
    expect(f.err.join("\n")).toContain("win32");
  });
});

describe("uninstallCommand", () => {
  async function installed(): Promise<void> {
    await writeState(stateDirOf(), registered);
    await installCommand({ yes: true, configDirs: [] }, fakeIo().io);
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

  it("流している課題の番号を、確認の前に出す。読めなければ、確かめられなかったことを出して進む", async () => {
    await installed();
    await writeState(stateDirOf(), { ...registered, lane_repos: [{ path: home, repo: "acme/web", concurrency: null }] });
    const item = (issue: number, result: string) => ({ kind: "issue", name: `#${issue}`, result, mode: null, step: "build", reason: null, pr: null, usd: 0, started_at: "2026-12-13T14:49:15+00:00", updated_at: "2026-12-13T14:49:26+00:00" });
    const stdout = JSON.stringify({ tool: "run", status: "ok", items: [item(12, "running"), item(13, "done"), item(14, "running")], metrics: { status_version: 1, issues: 3 } });
    const asked = fakeIo({ answers: [""] });
    asked.enabled.value = true;
    expect(await uninstallCommand({ yes: false, purge: false }, asked.io, { ndf: async () => ({ code: 0, stdout, stderr: "" }) })).toBe(1);
    expect(asked.out.join("\n")).toContain(`流している課題があります: ${home} の #12, #14。`);
    const f = fakeIo();
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: true, purge: false }, f.io, { ndf: async () => ({ code: 2, stdout: "", stderr: "" }) })).toBe(0);
    expect(f.out.join("\n")).toContain("確かめられませんでした");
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
    await installCommand({ yes: true, configDirs: [] }, fakeIo({ platform: "darwin" }).io);
    const f = fakeIo({ platform: "darwin" });
    f.enabled.value = true;
    expect(await uninstallCommand({ yes: true, purge: false }, f.io)).toBe(0);
    expect(f.calls).toContain("launchctl bootout gui/1000/nd-factory.nd-runtime");
    await expect(stat(join(home, "Library/LaunchAgents/nd-factory.nd-runtime.plist"))).rejects.toThrow();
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

  it("install を振り分け、--yes と --config-dir を受ける", async () => {
    await writeState(stateDirOf(), registered);
    const a = join(home, "cfg-a");
    await mkdir(a);
    const f = fakeIo();
    expect(await main(["install", "--yes", "--config-dir", a], {}, { io: f.io, uid: 1000 })).toBe(0);
    expect((await readState(stateDirOf()))?.extra_config_dirs).toEqual([a]);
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
