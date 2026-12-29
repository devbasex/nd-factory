import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PC_DIAGNOSIS_START } from "@nd-factory/contracts/pc-diagnosis";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledNodePath, type NodeDist } from "../src/bundled-node.ts";
import { RUNTIME_FILE } from "../src/install.ts";
import type { ExecResult } from "../src/io.ts";
import type { NodeEnv } from "../src/node-switch.ts";
import type { RunDeps } from "../src/run.ts";
import { EXIT_RESTART, UPDATE_FILE, watchUpdate } from "../src/runtime-update.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 登録済みの PC が、同梱の Node.js へ移る（#1718。docs/nd-factory/runtime-split.md の「1 段目: 同梱の Node.js へ移る」）。
// 登録し直さず・端末キーと token を変えずに移り、起き直した常駐が応答を受けなければ、見張りが前の形へ戻す。
// tar と作り物の Node.js は本物を打ち、常駐サービスの操作（systemctl）だけを記録する

const RUNTIME_VERSION = "0.4.0";
const PC_NODE = "/opt/homebrew/bin/node";
const MIRROR = "https://nodes.example.com/dist";
const OLD_UNIT = "[Service]\nExecStart=/opt/homebrew/bin/node nd-runtime.mjs run\n";

let h: Harness;
let services: string[];
let archives: Map<string, Buffer>;
/** `run` のプロセスの /proc/<pid>/cgroup の中身（起動した systemd の単位） */
let cgroup: string;
const INSTALLED_CGROUP = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/nd-runtime.service\n";
const OWN_CGROUP = "0::/system.slice/acme-nd.service\n";

/** 公式の配布物と同じ形の作り物。中の `node` は `--version` に `v<版>`、`<配布物> --version` に nd ランタイムの版を返す */
async function fakeNodeArchive(version: string): Promise<{ url: string; sha256: string }> {
  const name = `node-v${version}-linux-x64`;
  const bin = join(h.root, "src", name, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "node"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${version}; exit 0; fi\nif [ "$2" = "--version" ]; then echo ${RUNTIME_VERSION}; exit 0; fi\nexit 1\n`);
  await chmod(join(bin, "node"), 0o755);
  const path = join(h.root, `${name}.tar.gz`);
  expect(spawnSync("tar", ["-czf", path, "-C", join(h.root, "src"), name]).status).toBe(0);
  const content = await readFile(path);
  const url = `${MIRROR}/v${version}/${name}.tar.gz`;
  archives.set(url, content);
  return { url, sha256: createHash("sha256").update(content).digest("hex") };
}

const distOf = (version: string, sha256: string): NodeDist => ({ version, sha256: { "darwin-arm64": sha256, "darwin-x64": sha256, "linux-x64": sha256, "linux-arm64": sha256 }, image: "" });
const unitPath = (): string => join(h.fake.home, ".config", "systemd", "user", "nd-runtime.service");
const marker = async (): Promise<unknown> => JSON.parse(await readFile(join(h.dir, UPDATE_FILE), "utf8").catch(() => "null"));

// 状態ディレクトリに実行するもの（Node.js）を置くので、実行できないメモリの上の置き場（/dev/shm は noexec）でなく、ふつうの一時ディレクトリを使う
const memoryDir = process.env.ND_TEST_MEMORY_DIR;
beforeEach(async () => {
  process.env.ND_TEST_MEMORY_DIR = tmpdir();
  h = await createHarness();
  if (memoryDir === undefined) delete process.env.ND_TEST_MEMORY_DIR;
  else process.env.ND_TEST_MEMORY_DIR = memoryDir;
  services = [];
  cgroup = INSTALLED_CGROUP;
  archives = new Map();
  await writeFile(join(h.dir, RUNTIME_FILE), "// nd-runtime\n");
  await mkdir(dirname(unitPath()), { recursive: true });
  await writeFile(unitPath(), OLD_UNIT);
  const io = h.io.io;
  io.platform = "linux";
  io.scriptPath = join(h.dir, RUNTIME_FILE);
  io.nodePath = PC_NODE;
  io.execPath = PC_NODE;
  io.env = { ...io.env, ND_NODE_MIRROR: MIRROR, XDG_STATE_HOME: dirname(h.dir) };
  // 常駐サービスの操作だけを記録し、tar と作り物の Node.js は本物を打つ
  io.exec = (command, args): Promise<ExecResult> => {
    // テストを動かす環境の単位と端末を読まない
    if (command === "cat") return Promise.resolve({ code: 0, output: cgroup });
    if (command === "ps") return Promise.resolve({ code: 0, output: "?\n" });
    if (command === "systemctl" || command === "launchctl") {
      // 状態の問い合わせ（is-enabled・is-active・print）は操作でないので記録しない
      if (!/is-enabled|is-active|print|show/.test(args.join(" "))) services.push([command, ...args].join(" "));
      return Promise.resolve({ code: 0, output: "" });
    }
    return new Promise((resolve, reject) => {
      execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, output: `${stdout}${stderr}` });
        if (typeof error.code === "number") return resolve({ code: error.code, output: `${stdout}${stderr}` });
        reject(error);
      });
    });
  };
});
afterEach(async () => {
  await h.cleanup();
});

/** 時計を進めながら、`run` が自分で終わるのを待つ */
async function finish(): Promise<number> {
  const ended: { code?: number } = {};
  const done = h.finished().then((code) => void (ended.code = code));
  while (ended.code === undefined) {
    await Promise.race([h.settle(), done]);
    const next = h.clock.nextAt();
    if (ended.code === undefined && next !== null) h.clock.advanceTo(Math.max(next, h.clock.now() + 1));
  }
  return ended.code;
}

function start(node: NodeEnv, watched: [string, string, readonly string[]][], over: Partial<RunDeps> = {}): void {
  h.start({
    version: RUNTIME_VERSION,
    node,
    fetch: async (input, init) => {
      const archive = archives.get(String(input));
      return archive === undefined ? await fetch(input, init) : new Response(archive);
    },
    updateWatch: (nodePath, script, args) => watched.push([nodePath, script, args]),
    ...over,
  });
}

describe("PC の Node.js で動く常駐が、同梱の Node.js へ移る", () => {
  it("同梱の Node.js を置いて常駐サービスの設定を書き替え、見張りに読み直させて終了コード 5 で終わる。端末キーと token は変えない。移った常駐が応答を受けたら印と写しを消す", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    const stateBefore = await readFile(join(h.dir, "state.json"), "utf8");
    const keyBefore = await readFile(join(h.dir, "device-key.jwk"), "utf8");
    const watched: [string, string, readonly string[]][] = [];
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.1.0" }, watched);
    expect(await finish()).toBe(EXIT_RESTART);

    const bundled = bundledNodePath(h.dir);
    expect(await readlink(join(h.dir, "node", "current"))).toBe("24.0.0");
    const unit = await readFile(unitPath(), "utf8");
    expect(unit).toContain(`ExecStart="${bundled}" "${join(h.dir, RUNTIME_FILE)}" run`);
    expect(unit).not.toContain("/opt/homebrew");
    expect(await readFile(join(h.dir, "service.previous"), "utf8")).toBe(OLD_UNIT);
    expect(await readFile(join(h.dir, "bin", "nd-runtime"), "utf8")).toContain(bundled);
    // 見張りは、今動いている PC の Node.js で起こし、書き替えた設定を読み直させる
    expect(watched).toEqual([[PC_NODE, join(h.dir, RUNTIME_FILE), ["--reload"]]]);
    expect(await marker()).toEqual({
      state: "restarting",
      from: RUNTIME_VERSION,
      to: RUNTIME_VERSION,
      pid: process.pid,
      node: { path: bundled, version: "24.0.0", previous: null, service: { path: unitPath(), backup: join(h.dir, "service.previous") } },
    });
    // 常駐の中からは、常駐サービスを操作しない（読み直しは見張りが行う）。セッションのコンテナも止めない
    expect(services).toEqual([]);
    expect(h.docker.calls.map((call) => call.args.join(" ")).filter((line) => /^(stop|rm|kill)\b/.test(line))).toEqual([]);
    // 登録し直さない
    const identity = (text: string) => {
      const { token, machine_id, key_jwk, key_storage } = JSON.parse(text) as Record<string, unknown>;
      return { token, machine_id, key_jwk, key_storage };
    };
    expect(identity(await readFile(join(h.dir, "state.json"), "utf8"))).toEqual(identity(stateBefore));
    expect(await readFile(join(h.dir, "device-key.jwk"), "utf8")).toBe(keyBefore);

    // 同梱の Node.js で起き直した常駐。PC の Node.js はもう使わない（消されていても動く）
    h.io.io.nodePath = bundled;
    h.io.io.execPath = join(h.dir, "node", "24.0.0", "bin", "node");
    const before = h.server.heartbeats.length;
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.0.0" }, watched);
    await h.runUntil(() => h.server.heartbeats.length > before);
    await h.settle();
    expect(await marker()).toBeNull();
    expect(await readFile(join(h.dir, "service.previous"), "utf8").catch(() => null)).toBeNull();
    expect(watched).toHaveLength(1);
  });

  it("前の形のまま起こし直された常駐は、応答を受けても印を消さない（見張りが戻せるように残す）", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    const restarting = { state: "restarting", from: RUNTIME_VERSION, to: RUNTIME_VERSION, node: { path: bundledNodePath(h.dir), version: "24.0.0", previous: null, service: { path: unitPath(), backup: join(h.dir, "service.previous") } } };
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify(restarting));
    const before = h.server.heartbeats.length;
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.1.0" }, []);
    await h.runUntil(() => h.server.heartbeats.length > before);
    await h.settle();
    expect(await marker()).toEqual(restarting);
  });

  it("取得した Node.js の SHA-256 が合わなければ移らず、PC の Node.js のまま動き続ける。同じ版では移り直さない", async () => {
    await fakeNodeArchive("24.0.0");
    const watched: [string, string, readonly string[]][] = [];
    start({ dist: distOf("24.0.0", "0".repeat(64)), arch: "x64", version: "24.1.0" }, watched);
    await h.runUntil(() => h.server.paths.some((path) => path.endsWith("/runtime_updates/create")));
    await h.settle();
    expect(await h.stop()).toBe(0);
    expect(watched).toEqual([]);
    expect(await readFile(unitPath(), "utf8")).toBe(OLD_UNIT);
    expect(await marker()).toBeNull();
    expect(await readFile(join(h.dir, "node-switch-failed"), "utf8")).toBe("24.0.0\ndigest_mismatch\n");

    // 起き直しても移り直さず、ハートビートが理由を知らせ続ける
    const before = h.server.heartbeats.length;
    start({ dist: distOf("24.0.0", "0".repeat(64)), arch: "x64", version: "24.1.0" }, watched);
    await h.runUntil(() => h.server.heartbeats.length > before);
    expect(h.server.heartbeats.at(-1)).toMatchObject({ node_switch_problem: "digest_mismatch" });
    expect(watched).toEqual([]);
  });

  it("更新で起き直した直後にも、次の更新の確認（1 時間ごと）を待たずに移る（#2114）", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    // 前の版の常駐が、新しい版へ入れ替えて残した印
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.3.0", to: RUNTIME_VERSION, pid: process.pid }));
    const startedAt = h.clock.now();
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "25.2.1" }, []);
    expect(await finish()).toBe(EXIT_RESTART);
    expect(h.clock.now() - startedAt).toBeLessThan(5 * 60_000);
    expect(await readFile(unitPath(), "utf8")).toContain(bundledNodePath(h.dir));
    expect(await marker()).toMatchObject({ state: "restarting", node: { version: "24.0.0" } });
  });

  it("理由の無い前の形の失敗の記録が残る PC は、更新の後に 1 回だけやり直す（#2114）", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    await writeFile(join(h.dir, "node-switch-failed"), "24.0.0\n");
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "25.2.1" }, []);
    expect(await finish()).toBe(EXIT_RESTART);
    expect(await readFile(unitPath(), "utf8")).toContain(bundledNodePath(h.dir));
  });

  it("Node.js を取得できなければ、移らずに動き続け、ハートビートで理由を知らせる（#2114）", async () => {
    start({ dist: distOf("24.0.0", "0".repeat(64)), arch: "x64", version: "25.2.1" }, [], {
      fetch: async (input, init) => (String(input).startsWith(MIRROR) ? new Response(null, { status: 503 }) : await fetch(input, init)),
    });
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "fetch_failed");
    expect(await readFile(unitPath(), "utf8")).toBe(OLD_UNIT);
  });
});

describe("起動の設定を自分で管理している PC（#2202）", () => {
  const PATH = () => bundledNodePath(h.dir);

  it("設定を書き替えず、動く同梱の Node.js を置いて替える先を知らせる。設定を替えて起動し直すと、同梱の Node.js で動き、理由が消える", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    cgroup = OWN_CGROUP;
    const watched: [string, string, readonly string[]][] = [];
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "25.2.1" }, watched);
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "service_missing");
    expect(h.server.heartbeats.at(-1)).toMatchObject({ own_service: { node_path: PATH() } });
    // 知らせたパスの Node.js は起動できる
    expect(spawnSync(PATH(), ["--version"], { encoding: "utf8" }).stdout).toBe("v24.0.0\n");
    // `install` の設定が残っていても、書き替えて 2 つ目の常駐を起こさない
    expect(await readFile(unitPath(), "utf8")).toBe(OLD_UNIT);
    expect([watched, services, await marker()]).toEqual([[], [], null]);
    expect(await h.stop()).toBe(0);

    h.io.io.nodePath = PATH();
    const before = h.server.heartbeats.length;
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.0.0" }, watched);
    await h.runUntil(() => h.server.heartbeats.length > before);
    expect(h.server.heartbeats.at(-1)?.node_switch_problem).toBeUndefined();
    expect(h.server.heartbeats.at(-1)?.own_service).toEqual({ node_path: null });
  });

  const launcher = () => join(h.dir, "bin", "nd-runtime");
  /** 入口から打った結果。作り物の Node.js は `--version` しか返さないので、本物の Node.js で今のソースを動かす形に替えてから打つ */
  const launch = async (command: string) => {
    await writeFile(PATH(), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
    await writeFile(join(h.dir, RUNTIME_FILE), `import { main } from ${JSON.stringify(new URL("../src/main.ts", import.meta.url).href)};\nprocess.exitCode = await main(process.argv.slice(2), process.env);\n`);
    return spawnSync(launcher(), [command], { encoding: "utf8", env: { ...process.env, HOME: h.fake.home, XDG_STATE_HOME: dirname(h.dir) } });
  };

  it("同梱の Node.js を置いた後に入口 bin/nd-runtime があり、diagnose を打つと診断が出る。自分で作った設定は書き替えない（#3420）", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    cgroup = OWN_CGROUP;
    const ownUnit = join(h.fake.home, "acme-nd.service");
    await writeFile(ownUnit, OLD_UNIT);
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "25.2.1" }, []);
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "service_missing");
    expect(await h.stop()).toBe(0);
    const shown = await launch("diagnose");
    expect(shown.stdout).toContain(PC_DIAGNOSIS_START);
    expect([await readFile(ownUnit, "utf8"), await readFile(unitPath(), "utf8")]).toEqual([OLD_UNIT, OLD_UNIT]);
  });

  it("同梱の Node.js へ移り終えて入口だけが無い PC では、起動したときに入口を置く。置けなくても動き続ける（#3420）", async () => {
    cgroup = OWN_CGROUP;
    await mkdir(join(h.dir, "node", "24.0.0", "bin"), { recursive: true });
    await writeFile(join(h.dir, "node", "24.0.0", "bin", "node"), "");
    await symlink("24.0.0", join(h.dir, "node", "current"));
    h.io.io.nodePath = PATH();
    const node = { dist: distOf("24.0.0", "0".repeat(64)), arch: "x64", version: "24.0.0" };
    // `bin` がファイルで塞がれていて置けない
    await writeFile(join(h.dir, "bin"), "");
    start(node, []);
    await h.runUntil(() => h.server.heartbeats.length > 0);
    expect(await h.stop()).toBe(0);

    await rm(join(h.dir, "bin"));
    const before = h.server.heartbeats.length;
    start(node, []);
    await h.runUntil(() => h.server.heartbeats.length > before);
    expect(await readFile(launcher(), "utf8")).toContain(PATH());
    expect((await stat(launcher())).mode & 0o777).toBe(0o700);
    expect(await readFile(unitPath(), "utf8")).toBe(OLD_UNIT);
  });

  it("同梱の Node.js を置けなければ、パスを載せずに理由だけを知らせる", async () => {
    await fakeNodeArchive("24.0.0");
    cgroup = OWN_CGROUP;
    start({ dist: distOf("24.0.0", "0".repeat(64)), arch: "x64", version: "25.2.1" }, []);
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "digest_mismatch");
    expect(h.server.heartbeats.at(-1)?.own_service).toEqual({ node_path: null });
  });

  it("端末で直に起動した nd ランタイムは、自分で管理しているとみなさず、今の理由だけを知らせる", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    cgroup = "0::/user.slice/user-1000.slice/session-3.scope\n";
    await rm(unitPath());
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "25.2.1" }, []);
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "service_missing");
    expect(h.server.heartbeats.at(-1)?.own_service).toBeUndefined();
  });
});

describe("見張りが前の形へ戻す", () => {
  it("5 分たっても移った常駐が印を消さなければ、常駐サービスの設定を写しから戻して読み直させ、同じ版では移り直さない", async () => {
    const { sha256 } = await fakeNodeArchive("24.0.0");
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.1.0" }, []);
    expect(await finish()).toBe(EXIT_RESTART);
    let waited = 0;
    expect(await watchUpdate(h.dir, h.io.io, async (ms) => void (waited += ms), true)).toBe(0);
    expect(waited).toBe(305_000);
    // 先に書き替えた設定を読み直させ、戻した後にもう一度読み直させる
    expect(services).toEqual(["systemctl --user daemon-reload", "systemctl --user restart nd-runtime.service", "systemctl --user daemon-reload", "systemctl --user restart nd-runtime.service"]);
    expect(await readFile(unitPath(), "utf8")).toBe(OLD_UNIT);
    expect(await marker()).toMatchObject({ state: "rolled_back" });

    // 戻された PC の Node.js の常駐は、戻したことを知らせ、同じ版で移り直さない
    const watched: [string, string, readonly string[]][] = [];
    start({ dist: distOf("24.0.0", sha256), arch: "x64", version: "24.1.0" }, watched);
    await h.runUntil(() => h.server.updateReports.length > 0);
    await h.settle();
    await h.runUntil(() => h.server.heartbeats.at(-1)?.node_switch_problem === "rolled_back");
    expect(h.server.updateReports).toEqual([{ phase: "failed", version: RUNTIME_VERSION, problem: "rolled_back", from: RUNTIME_VERSION }]);
    expect(await h.stop()).toBe(0);
    expect(watched).toEqual([]);
  });
});

describe("同梱の Node.js の版を替える", () => {
  it("束ねた版と違う同梱の Node.js で動いていれば、新しい版を置いて current だけを替え、常駐サービスの設定は書き替えない。戻すときは前の版へ戻す", async () => {
    const first = await fakeNodeArchive("24.0.0");
    const second = await fakeNodeArchive("24.1.0");
    // 1 つ前の版で同梱の Node.js へ移ってある
    start({ dist: distOf("24.0.0", first.sha256), arch: "x64", version: "24.1.0" }, []);
    expect(await finish()).toBe(EXIT_RESTART);
    await writeFile(join(h.dir, UPDATE_FILE), "");
    const unit = await readFile(unitPath(), "utf8");
    h.io.io.nodePath = bundledNodePath(h.dir);
    h.io.io.execPath = join(h.dir, "node", "24.0.0", "bin", "node");

    const watched: [string, string, readonly string[]][] = [];
    start({ dist: distOf("24.1.0", second.sha256), arch: "x64", version: "24.0.0" }, watched);
    expect(await finish()).toBe(EXIT_RESTART);
    expect(await readlink(join(h.dir, "node", "current"))).toBe("24.1.0");
    expect(await readFile(unitPath(), "utf8")).toBe(unit);
    expect(watched).toEqual([[join(h.dir, "node", "24.0.0", "bin", "node"), join(h.dir, RUNTIME_FILE), []]]);
    expect(await marker()).toMatchObject({ node: { version: "24.1.0", previous: "24.0.0" } });
    expect(await watchUpdate(h.dir, h.io.io, async () => undefined)).toBe(0);
    expect(await readlink(join(h.dir, "node", "current"))).toBe("24.0.0");
  });
});
