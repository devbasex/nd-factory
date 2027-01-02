import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { localEnvStatus } from "@nd-factory/contracts/rows/local/local-envs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvs, type LocalEnvGiven } from "../src/local-env/envs.ts";
import type { ProjectSession } from "../src/local-env/lifetime.ts";
import { fakeEnvDocker } from "./fixtures/env-docker.ts";
import { ok } from "./fixtures/fake-docker.ts";
import { fakeTailscale } from "./fixtures/fake-tailscale.ts";

// ローカル検証環境の寿命・数・メモリの決まり（#2904。docs/nd-factory/local-environment.md の「持ち主と寿命」「メモリ」）。
// Docker と時計は偽物を使う。受付の本物の記録は local-env.integration.test.ts が確かめる

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHOP = "prj_0190a0b0-0000-7000-8000-000000000001";
const BLOG = "prj_0190a0b0-0000-7000-8000-000000000002";
const WIKI = "prj_0190a0b0-0000-7000-8000-000000000003";

const definition = (memoryMb = 512) => ({
  version: 1,
  open: "web",
  services: { web: { image: "node:24", port: 3000, code: "/app", needs: ["db"], memory_mb: memoryMb }, db: { image: "postgres:17", port: 5432, volumes: { data: "/var/lib/postgresql/data" } } },
});
const given = (project_id = SHOP, over: Partial<LocalEnvGiven> = {}): LocalEnvGiven => ({ project_id, definition: definition(), source: { volume: "work", mount: "/work", path: "/work/shop", image: "tools" }, ...over });

let dir: string;
let clock: number;
/** PC の空きと段階 */
let disk: { stage: StorageStage; freeBytes: number; totalBytes: number };
let fake: ReturnType<typeof fakeEnvDocker>;
const now = () => clock;
/** 起こし直した nd ランタイムも、同じ状態ディレクトリで作る */
const boot = async () => await createLocalEnvs({ dir, docker: fake.docker, tailscale: fakeTailscale().run, pipe: async () => ({ from: ok(), to: ok() }), now, sleep: async () => undefined, space: { stage: () => disk.stage, measure: async () => disk }, freeHosts: async () => ["127.0.0.1"] });
const ACTIVE: readonly ProjectSession[] = [{ active: true }];
const none = (): readonly ProjectSession[] => [];
const ended = (endedAtMs: number): ProjectSession => ({ active: false, endedAtMs });

/** 4 分おきに判定しながら、時計を進める */
async function pass(envs: Awaited<ReturnType<typeof boot>>, ms: number, sessionsOf: () => readonly ProjectSession[] = () => ACTIVE) {
  const stopped = [];
  for (const end = clock + ms; clock < end; ) {
    clock = Math.min(end, clock + 4 * MINUTE);
    stopped.push(...(await envs.check(sessionsOf)));
  }
  return stopped;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-local-envs-"));
  clock = Date.parse("2026-12-27T03:10:00Z");
  fake = fakeEnvDocker(now);
  disk = { stage: "normal", freeBytes: 500e9, totalBytes: 1000e9 };
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

describe("起こす・止める・消す・状態を読む", () => {
  it("状態は nd-app status --json の形で、メモリは DB の分を分ける", async () => {
    const envs = await boot();
    expect((await envs.start("shop", given())).ok).toBe(true);
    const status = await envs.status("shop");
    expect(localEnvStatus.parse(status)).toEqual({
      name: "shop",
      state: "running",
      reason: null,
      memory_mb: { total: 572, db: 60 },
      storage_mb: null,
      urls: { local: "http://shop.localhost:18081", tailnet: null },
      code_at: "2026-12-27T03:10:00.000Z",
      last_used_at: "2026-12-27T03:10:00.000Z",
    });
  });

  it("止めるとデータと前のメモリの量は残り、止まったものをもう一度止めても理由は替わらない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    expect(await envs.stop("shop", "user")).toMatchObject({ state: "stopped", reason: "user", memory_mb: { total: 572, db: 60 } });
    expect(fake.containers.size).toBe(0);
    expect(fake.labeled.volume.has("nd-env_shop_db_data_data")).toBe(true);
    expect(await envs.stop("shop", "machine")).toMatchObject({ reason: "user" });
  });

  it("止めたものは、環境定義もコードも渡さずに起こせ、コードを写した時刻は前のまま", async () => {
    await (await boot()).start("shop", given());
    const envs = await boot();
    await envs.stop("shop", "user");
    clock += HOUR;
    expect((await envs.start("shop", null)).ok).toBe(true);
    expect(await envs.status("shop")).toMatchObject({ state: "running", code_at: "2026-12-27T03:10:00.000Z" });
  });

  it("消すと、その検証環境のデータだけが消え、覚え書きも残らない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.start("blog", given(BLOG));
    await envs.remove("shop");
    expect([...fake.labeled.volume.values(), ...fake.labeled.network.values(), ...[...fake.containers.values()].map(({ env }) => env)].filter((env) => env !== "blog")).toEqual([]);
    expect(envs.list()).toMatchObject([{ name: "blog", project_id: BLOG }]);
    expect(await envs.status("shop")).toMatchObject({ state: "stopped", reason: null });
    expect(await envs.start("shop", null)).toMatchObject({ ok: false, code: "definition" });
  });

  it("起こしている間は、状態だけを待たせずに返し、止める操作は起き終わってから行う", async () => {
    const envs = await boot();
    let release = (): void => undefined;
    fake.state.hold = new Promise((resolve) => (release = resolve));
    const started = envs.start("shop", given());
    expect(await envs.status("shop")).toMatchObject({ state: "preparing" });
    const stopped = envs.stop("shop", "user");
    release();
    expect((await started).ok).toBe(true);
    expect(await stopped).toMatchObject({ state: "stopped", reason: "user" });
    expect(fake.alive()).toEqual([]);
  });

  it("起きなければ failed になり、起こす途中で nd ランタイムが終わっていれば、残りを片付けて failed にする", async () => {
    const envs = await boot();
    fake.state.broken = true;
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "start_failed" });
    expect(await envs.status("shop")).toMatchObject({ state: "failed", reason: null });

    fake.state.broken = false;
    fake.state.hold = new Promise(() => undefined);
    const reached = new Promise<void>((resolve) => (fake.state.held = resolve));
    void envs.start("shop", given());
    await reached;
    fake.containers.set("nd-env_shop_db", { env: "shop", status: "running", exit: 0, restarts: 0, startedAt: "" });
    const again = await boot();
    await again.check(none);
    expect(fake.containers.size).toBe(0);
    expect(await again.status("shop")).toMatchObject({ state: "failed" });
  });

  it("新しい環境定義が検査に外れても、動いているものは動き続け、初めてなら覚えない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    expect(await envs.start("shop", given(SHOP, { definition: { version: 1 } }))).toMatchObject({ ok: false, code: "definition" });
    expect(await envs.status("shop")).toMatchObject({ state: "running" });
    expect(await envs.start("blog", given(BLOG, { definition: { version: 1 } }))).toMatchObject({ ok: false, code: "definition" });
    expect(envs.list()).toMatchObject([{ name: "shop", project_id: SHOP }]);
  });

  // 現状固定: 起こす操作の、断り方と失敗の後の覚え書き
  it("覚えの無いものをコード無しで起こすと、環境定義が無いと断る", async () => {
    expect(await (await boot()).start("shop", null)).toEqual({ ok: false, replaced: false, copied: false, code: "definition", details: [] });
  });

  it("止まっているものを検査に外れる環境定義で起こすと、忘れずに failed で残す", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.stop("shop", "user");
    expect(await envs.start("shop", given(SHOP, { definition: { version: 1 } }))).toMatchObject({ ok: false, code: "definition" });
    expect(await envs.status("shop")).toMatchObject({ state: "failed" });
    expect(envs.list()).toMatchObject([{ name: "shop", project_id: SHOP }]);
  });

  it("コードを写した後に起きなければ、写した時刻は新しくなる", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    clock += HOUR;
    fake.state.broken = true;
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, copied: true });
    expect(await envs.status("shop")).toMatchObject({ state: "failed", code_at: "2026-12-27T04:10:00.000Z" });
  });

  it("アプリだけが落ちたら failed で、再起動とは数えない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    Object.assign(fake.containers.get("nd-env_shop_web")!, { status: "exited", exit: 1, restarts: 5 });
    expect(await envs.check(() => ACTIVE)).toEqual([]);
    expect(await envs.status("shop")).toMatchObject({ state: "failed", reason: null });
  });

  it("合言葉を、覚え書きに残さない", async () => {
    const started = await (await boot()).start("shop", given());
    if (!started.ok) throw new Error(started.code);
    expect(await readFile(join(dir, "local-envs.json"), "utf8")).not.toContain(started.gateKey);
  });
});

describe("数とメモリの上限", () => {
  it("3 つ目は、動いている 2 つの名前を添えて断る。起こし直しと、1 つ止めた後は通す", async () => {
    const envs = await boot();
    // 同時に頼んでも、2 つまでしか起きない
    const results = await Promise.all([envs.start("shop", given()), envs.start("blog", given(BLOG)), envs.start("wiki", given(WIKI))]);
    expect(results.map((result) => (result.ok ? "ok" : result))).toEqual(["ok", "ok", { ok: false, code: "too_many", details: ["blog", "shop"], replaced: false, copied: false }]);
    expect((await envs.start("shop", given())).ok).toBe(true);
    await envs.stop("blog", "user");
    expect((await envs.start("wiki", given(WIKI))).ok).toBe(true);
  });

  it.each([
    { memoryGb: 16, web: 3584, passes: true },
    { memoryGb: 16, web: 3585, passes: false },
    // Docker のメモリが少なくても、2 GB までは通す
    { memoryGb: 4, web: 1536, passes: true },
    { memoryGb: 4, web: 1537, passes: false },
  ])("Docker のメモリが $memoryGb GB で、アプリ $web MB と DB 512 MB なら通すか: $passes", async ({ memoryGb, web, passes }) => {
    fake.state.memoryGb = memoryGb;
    const result = await (await boot()).start("shop", given(SHOP, { definition: definition(web) }));
    expect(result).toMatchObject(passes ? { ok: true } : { code: "memory_limit", capacity: { now: web + 512, limit: Math.max(2048, memoryGb * 256), unit: "MB", reduce: "shrink" } });
  });
});

describe("最後のセッション", () => {
  it.each<{ scene: string; sessions: (startedAt: number) => readonly ProjectSession[]; stops: boolean }>([
    { scene: "最後のセッションが止まる", sessions: (at) => [ended(at - HOUR), ended(at + 1)], stops: true },
    { scene: "ほかのセッションが動いている", sessions: (at) => [ended(at + 1), { active: true }], stops: false },
    { scene: "セッションが止まった後に「動かす」を押した", sessions: (at) => [ended(at - 1)], stops: false },
    { scene: "セッションが 1 つも無い", sessions: () => [], stops: false },
  ])("$scene: 止まるか $stops", async ({ sessions, stops }) => {
    const envs = await boot();
    const startedAt = clock;
    await envs.start("shop", given());
    clock += MINUTE;
    // nd ランタイムが止まっていた間のことも、起きたときに同じに判定する
    const again = await boot();
    expect(await again.check(() => sessions(startedAt))).toEqual(stops ? [{ name: "shop", project_id: SHOP, reason: "last_session" }] : []);
    expect(await again.status("shop")).toMatchObject(stops ? { state: "stopped", reason: "last_session" } : { state: "running", reason: null });
  });

  it("プロジェクトを絞れば、ほかのプロジェクトの検証環境には触れない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.start("blog", given(BLOG));
    clock += MINUTE;
    expect(await envs.check(() => [ended(clock)], BLOG)).toEqual([{ name: "blog", project_id: BLOG, reason: "last_session" }]);
    expect(await envs.status("shop")).toMatchObject({ state: "running" });
  });
});

describe("1 時間の判定", () => {
  it("セッションが動いていても、1 時間使わなければ止まり、データは残る", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    expect(await pass(envs, 59 * MINUTE)).toEqual([]);
    expect(await pass(envs, MINUTE)).toEqual([{ name: "shop", project_id: SHOP, reason: "idle" }]);
    expect(fake.labeled.volume.has("nd-env_shop_db_data_data")).toBe(true);
  });

  it("受付に届いた要求の時刻から数える。応答に長くかかった要求も、届いた時刻で数える", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    fake.state.requested(clock + 30 * MINUTE, 20 * MINUTE);
    expect(await pass(envs, 89 * MINUTE)).toEqual([]);
    expect(await pass(envs, MINUTE)).toMatchObject([{ reason: "idle" }]);
  });

  it("nd-app の操作から数え、nd ランタイムを起こし直しても忘れない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await pass(envs, 30 * MINUTE);
    await envs.used("shop");
    const again = await boot();
    expect(await pass(again, 59 * MINUTE)).toEqual([]);
    expect(await pass(again, MINUTE)).toMatchObject([{ reason: "idle" }]);
  });

  it("スリープから戻ったら、戻ったときから数え直す", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await pass(envs, 30 * MINUTE);
    clock += 8 * HOUR;
    expect(await envs.check(() => ACTIVE)).toEqual([]);
    expect(await pass(envs, 59 * MINUTE)).toEqual([]);
    expect(await pass(envs, MINUTE)).toMatchObject([{ reason: "idle" }]);
  });
});

describe("PC か Docker の再起動", () => {
  it("止まっていれば machine にし、自動では起こさない", async () => {
    await (await boot()).start("shop", given());
    fake.reboot();
    const envs = await boot();
    expect(await envs.check(none)).toEqual([{ name: "shop", project_id: SHOP, reason: "machine" }]);
    expect(await envs.status("shop")).toMatchObject({ state: "stopped", reason: "machine" });
    expect(fake.alive()).toEqual([]);
  });

  it("Docker が起こし直していても止める。受付が落ちて起こし直されただけなら続ける", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    const gate = fake.containers.get("nd-env_shop")!;
    Object.assign(gate, { restarts: 1, startedAt: "2026-12-27T03:20:00Z" });
    expect(await envs.check(() => ACTIVE)).toEqual([]);
    gate.restarts = 0;
    expect(await envs.check(() => ACTIVE)).toMatchObject([{ reason: "machine" }]);
    expect(fake.containers.size).toBe(0);
  });
});
