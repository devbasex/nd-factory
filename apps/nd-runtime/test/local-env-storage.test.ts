import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheToDrop } from "../src/local-env/cleanup.ts";
import { createLocalEnvs, type LocalEnvGiven } from "../src/local-env/envs.ts";
import { fakeEnvDocker } from "./fixtures/env-docker.ts";
import { ok } from "./fixtures/fake-docker.ts";
import { fakeTailscale } from "./fixtures/fake-tailscale.ts";

// ローカル検証環境のストレージの決まり（#2906。docs/nd-factory/local-environment.md の「ストレージ」）。Docker・時計・空きは偽物を使う

const DAY = 24 * 60 * 60_000;
const GB = 1_000_000_000;
const SHOP = "prj_0190a0b0-0000-7000-8000-000000000001";
const BLOG = "prj_0190a0b0-0000-7000-8000-000000000002";
const BUILT = "nd-local-env/shop:web";

const definition = (db = "postgres:17", web: object = { image: "node:24" }) => ({
  version: 1,
  open: "web",
  services: { web: { ...web, port: 3000, code: "/app", caches: { modules: "/app/node_modules" }, needs: ["db"] }, db: { image: db, port: 5432, volumes: { data: "/var/lib/postgresql/data" } } },
});
const given = (project_id = SHOP, body: object = definition()): LocalEnvGiven => ({ project_id, definition: body, source: { volume: "work", mount: "/work", path: "/work/shop", image: "tools" } });

let dir: string;
let clock: number;
let fake: ReturnType<typeof fakeEnvDocker>;
let disk: { stage: StorageStage; freeBytes: number; totalBytes: number };
let isMeasured: boolean;
let builds: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-local-env-storage-"));
  clock = Date.parse("2026-12-27T03:10:00Z");
  fake = fakeEnvDocker(() => clock);
  disk = { stage: "normal", freeBytes: 500 * GB, totalBytes: 1000 * GB };
  isMeasured = true;
  builds = 0;
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

/** 組み立ては 1 回ごとに違うイメージを作り、ビルドキャッシュを 1 つ残す */
async function pipe() {
  builds += 1;
  fake.build(BUILT, `sha256:built-${builds}`);
  fake.state.builds.push({ env: "shop", from: clock, to: clock + 1000 });
  fake.state.cache.push({ id: `cache${builds}`, bytes: GB, createdAt: clock + 500, lastUsedAt: clock + 500 });
  return { from: ok(), to: ok() };
}
const boot = async () =>
  await createLocalEnvs({ dir, docker: fake.docker, tailscale: fakeTailscale().run, pipe, now: () => clock, sleep: async () => undefined, space: { stage: () => disk.stage, measure: async () => (isMeasured ? disk : null) }, freeHosts: async () => ["127.0.0.1"] });
/** PC に残るボリュームの種類 */
const kinds = (): string[] => [...fake.state.volumes.values()].map(({ kind }) => kind).sort();
const images = (): string[] => [...fake.state.images.keys()].sort();
const present = (ref: string): void => void fake.state.images.set(ref, { id: `sha256:own-${ref}`, unique: GB, shared: 0 });

describe("始める前の空きの確認", () => {
  /** 圧縮して 1 GB のイメージが 3 つと、写すコードが 1 GB。見込みは 3 × 5 + 1 + 1 = 17 GB で、停止の下限は 20 GB */
  const measured = (): void => {
    for (const ref of ["caddy:2", "node:24", "postgres:17"]) fake.state.registry.set(ref, [{ digest: `sha256:${ref}`, size: GB }]);
    fake.state.codeBytes = GB;
  };

  it("見込みを使った後に停止の下限を残せなければ始めず、足りない量を返す", async () => {
    measured();
    disk.freeBytes = 34 * GB;
    const envs = await boot();
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "storage_short", details: ["あと 3.0 GB"], shortageMb: 3000 });
    expect(images()).toEqual([]);
    expect(fake.containers.size).toBe(0);
    expect(await envs.status("shop")).toMatchObject({ state: "failed", storage_shortage_mb: 3000, refused: { code: "storage_short", capacity: { now: disk.totalBytes / GB - 17, limit: disk.totalBytes / GB - 20, unit: "GB", reduce: "remove" } } });
  });

  it("ちょうど足りれば始め、前の不足の量は消える", async () => {
    measured();
    disk.freeBytes = 36.9 * GB;
    const envs = await boot();
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, shortageMb: 100 });
    disk.freeBytes = 37 * GB;
    expect((await envs.start("shop", given())).ok).toBe(true);
    expect(await envs.status("shop")).not.toHaveProperty("storage_shortage_mb");
    expect(await envs.status("shop")).not.toHaveProperty("refused");
  });

  it("もう PC にあるイメージと、ほかのイメージと同じ層は、見込みに足さない", async () => {
    measured();
    present("caddy:2");
    fake.state.registry.set("postgres:17", fake.state.registry.get("node:24")!);
    disk.freeBytes = 27 * GB;
    expect((await (await boot()).start("shop", given())).ok).toBe(true);
  });

  it("大きさを読めないイメージは 5 GB とみる", async () => {
    for (const ref of ["caddy:2", "node:24"]) present(ref);
    disk.freeBytes = 25 * GB;
    expect(await (await boot()).start("shop", given())).toMatchObject({ code: "storage_short", shortageMb: 1000 });
  });

  it("足りなくても、動いているものは動き続ける", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    const running = fake.alive();
    disk.freeBytes = 20 * GB;
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "storage_short" });
    expect(fake.alive()).toEqual(running);
    expect(await envs.status("shop")).toMatchObject({ state: "running" });
  });

  it("段階が「停止」の間は、空きが戻っていても始めず、段階が戻るのを待たせる。始めてもすぐ止まるためである", async () => {
    disk.stage = "stop";
    const envs = await boot();
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "storage_recovering" });
    expect((await envs.status("shop")).state).toBe("stopped");
  });

  it("写すコードが 2 GB を超えれば始めず、今の値・上限・減らし方を返す", async () => {
    fake.state.codeBytes = 2 * 1024 ** 3 + 1;
    const envs = await boot();
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "code_too_large", capacity: { now: 2049, limit: 2048, unit: "MB", reduce: "shrink" } });
    expect(await envs.status("shop")).toMatchObject({ state: "failed", refused: { code: "code_too_large" } });
  });

  it("空きを測れなければ、足りないとはみなさずに始める", async () => {
    isMeasured = false;
    expect((await (await boot()).start("shop", given())).ok).toBe(true);
  });
});

describe("使っている量", () => {
  it("データと作り直せるものを分け、元からあったイメージと、ほかの検証環境の分は数えない", async () => {
    present("node:24");
    const envs = await boot();
    await envs.start("shop", given());
    await envs.start("blog", given(BLOG));
    for (const volume of fake.state.volumes.values()) volume.bytes = volume.env === "blog" ? 7 * GB : { data: 2 * GB, cache: 3 * GB, code: 4 * GB }[volume.kind]!;
    await envs.measureNew();
    // 取ったイメージ 2 つで 200 MB、コードと caches で 7 GB、3 つのコンテナの書き込みの層で 3 MB
    expect(await envs.status("shop")).toMatchObject({ storage_mb: { data: 2000, rebuildable: 7203 } });
  });
});

describe("作り直せるものの片付け", () => {
  it("止まって 7 日で、取ったイメージと caches を消し、コードの写しとデータは残す", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.stop("shop", "user");
    clock += 7 * DAY - 1;
    await envs.clean(false);
    expect(kinds()).toEqual(["cache", "code", "data"]);
    expect(images()).toEqual(["caddy:2", "node:24", "postgres:17"]);
    clock += 1;
    expect(await envs.clean(false)).toEqual({ removed: 4, failed: 0 });
    expect(kinds()).toEqual(["code", "data"]);
    expect(images()).toEqual([]);
    expect((await envs.start("shop", null)).ok).toBe(true);
  });

  it("止まって 30 日でコードの写しも消し、データは残す。写し直すまでは動かさない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.stop("shop", "user");
    clock += 400 * DAY;
    await envs.clean(true);
    expect(kinds()).toEqual(["data"]);
    expect(await envs.status("shop")).toMatchObject({ code_at: null });
    expect(await envs.start("shop", null)).toMatchObject({ ok: false, code: "code_missing" });
    expect((await envs.start("shop", given())).ok).toBe(true);
  });

  it("段階が「注意」以上なら、止まっている検証環境の分だけを、期限を待たずに消す。コードの写しは待つ", async () => {
    const envs = await boot();
    await envs.start("shop", given(SHOP, definition("postgres:17")));
    await envs.start("blog", given(BLOG, definition("mysql:8.4")));
    await envs.stop("shop", "user");
    await envs.clean(true);
    expect([...fake.state.volumes].map(([name]) => name).sort()).toEqual(["nd-env_blog_db_data_data", "nd-env_blog_web_cache_modules", "nd-env_blog_web_code", "nd-env_shop_db_data_data", "nd-env_shop_web_code"]);
    // 動いている blog と共に使うイメージは残る
    expect(images()).toEqual(["caddy:2", "mysql:8.4", "node:24"]);
  });

  it("元からあったイメージは、期限を過ぎても、段階が悪くても、起こし直しても消さない", async () => {
    present("node:24");
    present("postgres:17");
    const envs = await boot();
    await envs.start("shop", given());
    await envs.start("shop", given(SHOP, definition("mysql:8.4")));
    await envs.stop("shop", "user");
    clock += 400 * DAY;
    await envs.clean(true);
    expect(images()).toEqual(["node:24", "postgres:17"]);
  });

  it("Docker が答えないだけのときは、イメージが無いとみなさない", async () => {
    present("caddy:2");
    fake.state.isImageUnread = true;
    const envs = await boot();
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "docker_failed" });
    fake.state.isImageUnread = false;
    clock += 400 * DAY;
    await envs.clean(true);
    expect(images()).toEqual(["caddy:2"]);
  });

  it("取った後に利用者が新しい版へ替えたイメージは消さない", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.stop("shop", "user");
    present("node:24");
    await envs.clean(true);
    expect(images()).toEqual(["node:24"]);
  });

  it("新しい版で起きたら、使わなくなった版をすぐ消す。取ったことは、nd ランタイムを起こし直しても忘れない", async () => {
    await (await boot()).start("shop", given());
    const envs = await boot();
    await envs.start("shop", given(SHOP, definition("postgres:18")));
    expect(images()).toEqual(["caddy:2", "node:24", "postgres:18"]);
  });

  it("組み立て直したら前の版をすぐ消し、今の版は、コードの写しと同じく止まって 30 日で消す", async () => {
    const envs = await boot();
    const app = given(SHOP, definition("postgres:17", { dockerfile: "Dockerfile" }));
    await envs.start("shop", app);
    await envs.start("shop", app);
    expect([...fake.state.images.values()].map(({ id }) => id)).not.toContain("sha256:built-1");
    await envs.stop("shop", "user");
    clock += 8 * DAY;
    await envs.clean(true);
    expect(images()).toEqual([BUILT]);
    clock += 22 * DAY;
    await envs.clean(false);
    expect(images()).toEqual([]);
  });

  it("caches とコンテナの書き込みの層が 5 GB を超えていたら、次に起こすときに空にする", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    const cache = fake.state.volumes.get("nd-env_shop_web_cache_modules")!;
    const data = fake.state.volumes.get("nd-env_shop_db_data_data")!;
    cache.bytes = 4 * GB;
    data.bytes = 9 * GB;
    await envs.clean(false);
    await envs.start("shop", given());
    expect(fake.state.volumes.get("nd-env_shop_web_cache_modules")!.bytes).toBe(4 * GB);
    cache.bytes = 5 * GB;
    await envs.clean(false);
    await envs.start("shop", given());
    expect(fake.state.volumes.get("nd-env_shop_web_cache_modules")!.bytes).toBe(0);
    expect(fake.state.volumes.get("nd-env_shop_db_data_data")!.bytes).toBe(9 * GB);
    // 空にした後は、測り直すまで 0 と数え、もう一度は空にしない
    fake.state.volumes.get("nd-env_shop_web_cache_modules")!.bytes = GB;
    await envs.start("shop", given());
    expect(fake.state.volumes.get("nd-env_shop_web_cache_modules")!.bytes).toBe(GB);
  });

  it("イメージの合計が 10 GB を超える環境定義は立てず、そのために取ったサービスのイメージを残さない", async () => {
    const envs = await boot();
    present("node:24");
    fake.state.images.set("node:24", { id: "sha256:own", unique: 10 * GB, shared: 0 });
    expect(await envs.start("shop", given())).toMatchObject({ ok: false, code: "images_too_large", capacity: { limit: 10, unit: "GB", reduce: "shrink" } });
    const { refused } = await envs.status("shop");
    expect(refused?.capacity.now).toBeGreaterThan(10);
    // 受付のイメージは、どの検証環境も使うので、理由を出している間は残る
    expect(images()).toEqual(["caddy:2", "node:24"]);
    // 共有する層は 1 回だけ数える
    fake.state.images.set("node:24", { id: "sha256:own", unique: GB, shared: 8 * GB });
    fake.state.images.set("postgres:17", { id: "sha256:own2", unique: GB / 2, shared: 8 * GB });
    expect((await envs.start("shop", given())).ok).toBe(true);
  });

  it("1 つの検証環境の片付けに失敗しても、ほかを片付け、失敗を数える", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    await envs.start("blog", given(BLOG));
    await envs.stop("shop", "user");
    await envs.stop("blog", "user");
    const broken = await createLocalEnvs({ dir, docker: async (args, opts) => (args[1] === "rm" && args.some((arg) => arg.includes("shop")) ? { code: 1, stdout: "", stderr: "volume is in use" } : await fake.docker(args, opts)), tailscale: fakeTailscale().run, pipe, now: () => clock, sleep: async () => undefined, space: { stage: () => "attention", measure: async () => disk } });
    expect(await broken.clean(true)).toMatchObject({ failed: 1 });
    expect([...fake.state.volumes.values()].filter(({ kind }) => kind === "cache").map(({ env }) => env)).toEqual(["shop"]);
  });
});

describe("ビルドキャッシュ", () => {
  const app = () => given(SHOP, definition("postgres:17", { dockerfile: "Dockerfile" }));

  it("7 日使わなければ消し、利用者の組み立ての分は残す。履歴が消えた後も見分ける", async () => {
    const envs = await boot();
    await envs.start("shop", app());
    fake.state.builds.push({ from: clock + 5000, to: clock + 6000 });
    fake.state.cache.push({ id: "users", bytes: GB, createdAt: clock + 5500, lastUsedAt: clock + 5500 });
    await envs.clean(false);
    fake.state.builds = [];
    clock += 8 * DAY;
    await envs.clean(false);
    expect(fake.state.cache.map(({ id }) => id)).toEqual(["users"]);
  });

  it("段階が「注意」以上なら、すぐ消す", async () => {
    const envs = await boot();
    await envs.start("shop", app());
    await envs.clean(true);
    expect(fake.state.cache).toEqual([]);
  });

  it("5 GB を超えたら、使っていないものから、土台より先に後のものを消す", () => {
    const at = (id: string, createdAt: number, lastUsedAt: number, parents: string[] = []) => ({ id, parents, bytes: 2 * GB, createdAt, lastUsedAt });
    // base は使った時刻が古いが、新しく使った top の土台なので残す
    const records = [at("base", 1, 1), at("old", 2, 2, ["base"]), at("older", 3, 1, ["base"]), at("top", 4, 9, ["base"])];
    expect(cacheToDrop(records, () => false)).toEqual(["older", "old"]);
    expect(cacheToDrop(records.slice(0, 2), () => false)).toEqual([]);
  });
});

describe("段階が「停止」に入ったとき", () => {
  it("storage の理由で止め、データと caches とコードの写しは残す", async () => {
    const envs = await boot();
    await envs.start("shop", given());
    disk.stage = "throttle";
    expect(await envs.check(() => [{ active: true }])).toEqual([]);
    disk.stage = "stop";
    expect(await envs.check(() => [{ active: true }])).toEqual([{ name: "shop", project_id: SHOP, reason: "storage" }]);
    expect(await envs.status("shop")).toMatchObject({ state: "stopped", reason: "storage" });
    expect(fake.alive()).toEqual([]);
    expect(kinds()).toEqual(["cache", "code", "data"]);
  });
});
