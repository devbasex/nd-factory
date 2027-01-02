import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { localEnvStatus } from "@nd-factory/contracts/rows/local/local-envs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvs, type LocalEnvGiven } from "../src/local-env/envs.ts";
import type { ProjectSession } from "../src/local-env/lifetime.ts";
import { fakeEnvDocker } from "./fixtures/env-docker.ts";
import { ok } from "./fixtures/fake-docker.ts";
import { fakeTailscale, TAILNET_HOST, webServe } from "./fixtures/fake-tailscale.ts";

// 検証環境に張る Tailscale の `serve`（#4152。docs/nd-factory/local-environment-routes.md の「Tailscale の決まり」）。
// Docker・Tailscale・時計は偽物を使う。受付が名前とオリジンを断ることは local-env.integration.test.ts が本物の Caddy で確かめる

const HOUR = 60 * 60_000;
const SHOP = "prj_0190a0b0-0000-7000-8000-000000000001";
const PORT = 18_081;
const URL = `https://${TAILNET_HOST}:${PORT}`;
const GATE = "nd-env_shop";
const given: LocalEnvGiven = { project_id: SHOP, definition: { version: 1, open: "web", services: { web: { image: "node:24", port: 3000 } } }, source: { volume: "work", mount: "/work", path: "/work/shop", image: "tools" } };
const active = (): readonly ProjectSession[] => [{ active: true }];

let dir: string;
let clock: number;
let stage: StorageStage;
let docker: ReturnType<typeof fakeEnvDocker>;
let tailscale: ReturnType<typeof fakeTailscale>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-local-env-serve-"));
  clock = Date.parse("2027-01-02T01:00:00Z");
  stage = "normal";
  docker = fakeEnvDocker(() => clock);
  tailscale = fakeTailscale();
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

const boot = async () =>
  await createLocalEnvs({ dir, docker: docker.docker, tailscale: tailscale.run, pipe: async () => ({ from: ok(), to: ok() }), now: () => clock, sleep: async () => undefined, space: { stage: () => stage, measure: async () => ({ freeBytes: 500e9, totalBytes: 1000e9 }) }, freeHosts: async () => ["127.0.0.1"] });
/** 検証環境を起こし、頼まれて `serve` を張ったところ */
const served = async () => {
  const envs = await boot();
  await envs.start("shop", given);
  expect(await envs.serve("shop")).toBeNull();
  return envs;
};
const urlOf = async (envs: Awaited<ReturnType<typeof boot>>) => (await envs.status("shop")).urls.tailnet;
const servedPorts = (): string[] => Object.keys(tailscale.state.config.TCP ?? {});
/** 受付の設定が、`ts.net` の名前を受けるか */
const isGateOpen = (): boolean => docker.containers.get(GATE)?.settings?.includes(TAILNET_HOST) ?? false;
const changes = (): string[] => tailscale.state.calls.filter((call) => !call.includes("status"));

describe("頼まれて serve を張る", () => {
  it("起こしただけでは Tailscale に触れず、頼むと受付のポートに張って URL を返す", async () => {
    const envs = await boot();
    await envs.start("shop", given);
    expect(await urlOf(envs)).toBeNull();
    expect(tailscale.state.calls).toEqual([]);
    expect(await envs.serve("shop")).toBeNull();
    expect(changes()).toEqual([`serve --bg --https=${PORT} http://127.0.0.1:${PORT}`]);
    const status = await envs.status("shop");
    expect(localEnvStatus.parse(status)).toMatchObject({ state: "running", urls: { local: `http://shop.localhost:${PORT}`, tailnet: URL } });
  });

  it("受付は、張れた後にだけ ts.net の名前を受け、合言葉は替わらない", async () => {
    const envs = await boot();
    const started = await envs.start("shop", given);
    const opened: boolean[] = [isGateOpen()];
    tailscale.state.onServe = () => void opened.push(isGateOpen());
    await envs.serve("shop");
    expect([...opened, isGateOpen()]).toEqual([false, false, true]);
    expect(docker.containers.get(GATE)?.settings).toContain((started as { gateKey: string }).gateKey);
    await envs.stop("shop", "user");
    await envs.start("shop", null);
    expect(isGateOpen()).toBe(false);
  });

  it("もう張ってあれば、張り直さない", async () => {
    const envs = await served();
    expect(await envs.serve("shop")).toBeNull();
    expect(changes()).toHaveLength(1);
  });

  it("動いていなければ張らない", async () => {
    const envs = await served();
    await envs.stop("shop", "user");
    expect(await envs.serve("shop")).toBe("failed");
    expect(servedPorts()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["not_installed", () => void (tailscale.state.isInstalled = false)],
    ["not_logged_in", () => void (tailscale.state.backend = "NeedsLogin")],
  ])("%s なら、張らずに理由を返し、後で張れれば理由を消す", async (reason, lose) => {
    const envs = await boot();
    await envs.start("shop", given);
    lose();
    expect(await envs.serve("shop")).toBe(reason);
    expect(localEnvStatus.parse(await envs.status("shop"))).toMatchObject({ state: "running", urls: { tailnet: null }, tailnet_unavailable: reason });
    expect(changes()).toEqual([]);
    Object.assign(tailscale.state, { isInstalled: true, backend: "Running" });
    await envs.serve("shop");
    expect(await envs.status("shop")).not.toHaveProperty("tailnet_unavailable");
    expect(await urlOf(envs)).toBe(URL);
  });

  it("張れずに終わると、URL を出さず、受付は ts.net の名前を受けない", async () => {
    tailscale.state.isServable = false;
    const envs = await boot();
    await envs.start("shop", given);
    expect(await envs.serve("shop")).toBe("failed");
    expect(await envs.status("shop")).toMatchObject({ state: "running", urls: { tailnet: null } });
    expect(isGateOpen()).toBe(false);
  });

  it("張った後に受付が起きなければ、serve を外す", async () => {
    const { docker: run } = docker;
    let isServed = false;
    tailscale.state.onServe = () => void (isServed = true);
    docker.docker = async (args, opts) => (isServed && args[0] === "run" ? { code: 1, stdout: "", stderr: "port is already allocated" } : await run(args, opts));
    const envs = await boot();
    await envs.start("shop", given);
    await expect(envs.serve("shop")).rejects.toMatchObject({ code: "start_failed" });
    expect(servedPorts()).toEqual([]);
    expect(await envs.status("shop")).toMatchObject({ state: "failed", urls: { tailnet: null } });
  });
});

describe("張った serve を外す", () => {
  type Envs = Awaited<ReturnType<typeof boot>>;
  it.each<[string, (envs: Envs) => Promise<unknown>]>([
    ["止める", async (envs) => await envs.stop("shop", "user")],
    [
      "使わずに 1 時間たつ",
      async (envs) => {
        await envs.check(active);
        for (let passed = 0; passed < HOUR; passed += 4 * 60_000) {
          clock += 4 * 60_000;
          await envs.check(active);
        }
      },
    ],
    ["最後のセッションが止まる", async (envs) => await envs.check(() => [{ active: false, endedAtMs: clock + 1 }])],
    ["ストレージが足りなくなる", async (envs) => ((stage = "stop"), await envs.check(active))],
    ["PC が再起動し、nd ランタイムが起き直す", async () => (docker.reboot(), await (await boot()).check(active))],
  ])("%s と外れ、URL が null に戻る", async (_when, end) => {
    const envs = await served();
    expect(servedPorts()).toEqual([String(PORT)]);
    await end(envs);
    expect(servedPorts()).toEqual([]);
    expect(await (await boot()).status("shop")).toMatchObject({ state: "stopped", urls: { tailnet: null } });
    expect(tailscale.state.calls.join("\n")).not.toContain("funnel");
  });

  it("消すと外れる", async () => {
    const envs = await served();
    await envs.remove("shop");
    expect(servedPorts()).toEqual([]);
    expect(envs.list()).toEqual([]);
  });

  it("起こし直しでは張ったままにし、起き直せなければ外す", async () => {
    const envs = await served();
    await envs.start("shop", given);
    expect(await urlOf(envs)).toBe(URL);
    expect(isGateOpen()).toBe(true);
    docker.state.broken = true;
    await envs.start("shop", given);
    expect(servedPorts()).toEqual([]);
    expect(await urlOf(envs)).toBeNull();
  });

  it("nd ランタイムだけが起き直しても、張ったままで URL を返す", async () => {
    await served();
    const again = await boot();
    await again.check(active);
    expect(await urlOf(again)).toBe(URL);
    expect(changes()).toHaveLength(1);
  });

  it("Tailscale が答えずに外せなければ、URL は null に戻し、次に様子を見るときに外す", async () => {
    const envs = await served();
    tailscale.state.isAnswering = false;
    await envs.stop("shop", "user");
    expect(await urlOf(envs)).toBeNull();
    expect(servedPorts()).toEqual([String(PORT)]);
    tailscale.state.isAnswering = true;
    await (await boot()).check(active);
    expect(servedPorts()).toEqual([]);
  });

  it("外せないまま消すと、覚え書きを残して断り、もう一度消せる", async () => {
    const envs = await served();
    tailscale.state.isAnswering = false;
    await expect(envs.remove("shop")).rejects.toMatchObject({ code: "serve_left" });
    tailscale.state.isAnswering = true;
    await envs.remove("shop");
    expect(servedPorts()).toEqual([]);
    expect(envs.list()).toEqual([]);
  });

  it("Tailscale を PC から消した後でも、検証環境を消せる", async () => {
    const envs = await served();
    tailscale.state.isInstalled = false;
    await envs.remove("shop");
    expect(envs.list()).toEqual([]);
  });
});

describe("本人がほかの用で張った serve", () => {
  it("別の番号のものは、張るときも外すときも残る", async () => {
    const own = webServe(443, "http://127.0.0.1:5000");
    tailscale.state.config = own;
    const envs = await served();
    expect(tailscale.state.config.Web).toMatchObject(own.Web);
    await envs.stop("shop", "user");
    expect(tailscale.state.config).toEqual(own);
  });

  it.each([
    ["serve", () => webServe(PORT, "http://127.0.0.1:5000")],
    ["同じ中身の serve", () => webServe(PORT, `http://127.0.0.1:${PORT}`)],
    ["端末で打ったままの serve", () => ({ Foreground: { session: webServe(PORT, "http://127.0.0.1:5000") } })],
    ["funnel の許し", () => ({ AllowFunnel: { [`${TAILNET_HOST}:${PORT}`]: true } })],
  ])("同じ番号に %s があれば、上書きせず、止めるときも外さない", async (_what, config) => {
    tailscale.state.config = config();
    const envs = await boot();
    await envs.start("shop", given);
    expect(await envs.serve("shop")).toBe("port_in_use");
    expect(await urlOf(envs)).toBeNull();
    await envs.stop("shop", "user");
    expect(tailscale.state.config).toEqual(config());
    expect(changes()).toEqual([]);
  });

  it("張った後に本人が中身を替えたものは、外さない", async () => {
    const envs = await served();
    const own = webServe(PORT, "http://127.0.0.1:5000");
    tailscale.state.config = own;
    await envs.stop("shop", "user");
    expect(tailscale.state.config).toEqual(own);
  });
});
