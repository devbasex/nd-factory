import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClock } from "@nd-factory/core/clock";
import { signRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { afterEach, expect, it } from "vitest";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import { bundle } from "../scripts/bundle.ts";
import { SEND_AT_FILE } from "../src/client.ts";
import { createDeviceKey } from "../src/keystore.ts";
import { writeState } from "../src/state.ts";
import { type MachineServer, startMachineServer } from "./fixtures/machine-server.ts";
import { FAKE_NODE_DIST, MACHINE_ID, TOKEN } from "./support.ts";

// 束ねた実物の nd ランタイムを、常駐サービスの役のテストが起こし、偽の API から新しい版を受けて入れ替わるまでを通す（#700）。
// docker と本物の常駐サービスには触れない（PATH を空のディレクトリにする）

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (condition: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 40_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`時間切れ: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

it.skipIf(process.platform !== "linux")("束ねた実物が、求めた更新を受けて、作業スレッドが止まっていてもすぐに終わり、起こし直すと新しい版で会話を送り始める。見張りも終わる", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "nd-runtime-update-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "xdg", "nd-runtime");
  const script = join(dir, "nd-runtime.mjs");
  await mkdir(join(root, "bin"));
  await bundle({ outfile: script, nodeDist: FAKE_NODE_DIST });
  const old = await readFile(script, "utf8");
  const version = spawnSync(process.execPath, [script, "--version"], { encoding: "utf8" }).stdout.trim();
  const updated = old.replaceAll(`"${version}"`, '"9999.101.0"');

  const downloads = createServer((_req, res) => res.end(updated));
  await new Promise<void>((resolve) => downloads.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => void downloads.close());
  const api = await makeInstallation(createClock());
  const server: MachineServer = await startMachineServer();
  cleanups.push(() => server.close());
  server.signer = api.sign;
  server.runtimeUpdate = {
    wanted: "requested",
    release: {
      version: "9999.101.0",
      url: `http://127.0.0.1:${(downloads.address() as AddressInfo).port}/nd-runtime.mjs`,
      manifest: await signRuntimeManifest(api.distribution, { version: "9999.101.0", sha256: createHash("sha256").update(updated).digest("hex") }),
    },
  };
  const jwk = await createDeviceKey("file", dir);
  await writeState(dir, { extra_config_dirs: [], api: server.origin, token: TOKEN, machine_id: MACHINE_ID, machine_state: "online", key_storage: "file", key_jwk: jwk as Record<string, unknown>, server_nonce: "server-nonce-0001", response_trust: { key: api.key } });
  await writeFile(join(dir, SEND_AT_FILE), "", { mode: 0o600 });

  const env = { HOME: root, XDG_STATE_HOME: join(root, "xdg"), PATH: join(root, "bin") };
  // 書き手のいない FIFO を開いて、run の作業スレッドを 1 本止める（macOS の許可を待つ open() の代わり。#1902）
  const fifo = join(root, "blocked");
  expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
  const preload = join(root, "block-thread.mjs");
  await writeFile(preload, `import { readFile } from "node:fs";\nif (process.argv[2] === "run") readFile(${JSON.stringify(fifo)}, () => undefined);\n`);
  const start = (nodeArgs: readonly string[] = []) => {
    const child = spawn(process.execPath, [...nodeArgs, script, "run"], { env, stdio: "ignore" });
    const exited = new Promise<number | string | null>((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    return { child, exited };
  };
  const versions = (): unknown[] => server.http.requests.filter((r) => r.path.endsWith("/heartbeats/create")).map((r) => r.headers["nd-runtime-version"]);
  const watching = (): boolean => spawnSync("pgrep", ["-f", `${join(dir, "nd-runtime.previous.mjs")} update-watch`]).status === 0;

  // 常駐サービスは、シグナルで終わった常駐も起こし直す（launchd の SuccessfulExit・systemd の on-failure）
  expect(await start(["--import", preload]).exited).toBe("SIGKILL");
  expect(server.updateReports.map((r) => r.phase)).toEqual(["fetching", "verifying", "replacing", "restarting"]);
  expect(await readFile(script, "utf8")).toBe(updated);
  expect(watching()).toBe(true);

  server.runtimeUpdate = { release: null, wanted: null };
  const { child, exited } = start();
  await until(() => versions().includes("9999.101.0"), "新しい版のハートビート");
  await until(() => !watching(), "見張りの終わり");
  expect(await readFile(script, "utf8")).toBe(updated);
  child.kill("SIGTERM");
  expect(await exited).toBe(0);
});
