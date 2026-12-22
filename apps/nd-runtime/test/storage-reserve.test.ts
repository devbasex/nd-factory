import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReserve, type ReserveFs, reserveShortBytes } from "../src/storage-reserve.ts";

// 予備タンク（#1715。docs/nd-factory/disk-space.md の「予備タンク」）

const GB = 1_000_000_000;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-reserve-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("作ってよい空き", () => {
  it("460 GB のディスクは、作る前の空きが 30 GB（停止の下限 20 GB・余裕 5 GB・予備タンク 5 GB）以上で作り、足りなければ足りない量を返す", () => {
    expect(reserveShortBytes(30 * GB, 460 * GB)).toBe(0);
    expect(reserveShortBytes(27 * GB, 460 * GB)).toBe(3 * GB);
  });

  it("小さいディスクは、比で下げた停止の下限から決める", () => {
    // 128 GB の停止の下限は 8%（10.24 GB）
    expect(reserveShortBytes(20.24 * GB, 128 * GB)).toBe(0);
    expect(reserveShortBytes(20 * GB, 128 * GB)).toBeGreaterThan(0);
  });
});

describe("予備タンクのファイル", () => {
  it("状態のディレクトリに圧縮できない中身で書き、実際の使用量が大きさ以上あるので確かめられる。消すと確かめられない", async () => {
    const reserve = createReserve({ dir: root, sizeBytes: 1024 * 1024 });
    expect(await reserve.verified()).toBe(false);
    expect(await reserve.create(root)).toBe("created");
    expect(await reserve.verified()).toBe(true);
    const placed = (JSON.parse(await readFile(join(root, "storage", "reserve.json"), "utf8")) as { path: string }).path;
    expect((await stat(placed)).blocks * 512).toBeGreaterThanOrEqual(1024 * 1024);
    await reserve.release();
    expect(await reserve.verified()).toBe(false);
  });

  it("書いても実際の使用量が足りない（スパースファイルなど）ときは、作れたとせず消す", async () => {
    const removed: string[] = [];
    const fs: ReserveFs = {
      dev: async () => 1,
      usedBytes: async () => 0,
      fill: async () => undefined,
      remove: async (path) => {
        removed.push(path);
      },
      readText: async () => null,
      writeText: async () => undefined,
    };
    const reserve = createReserve({ dir: root, sizeBytes: 5 * GB, fs });
    expect(await reserve.create("/data")).toBe("unverified");
    expect(removed).toHaveLength(1);
  });

  it("測るファイルシステムと同じ所が状態のディレクトリでなければ、Docker のデータの置き場の隣に置き、どこにも置けなければ unplaceable", async () => {
    const written: string[] = [];
    // 利用者が書けないのは /var/lib/docker の中
    const fsOf = (devs: Record<string, number>): ReserveFs => ({
      dev: async (path) => devs[path] ?? null,
      usedBytes: async (path) => (written.includes(path) ? 5 * GB : null),
      fill: async (path) => {
        if (path.startsWith("/var/lib/docker/")) throw Object.assign(new Error("denied"), { code: "EACCES" });
        written.push(path);
      },
      remove: async () => undefined,
      readText: async () => null,
      writeText: async () => undefined,
    });
    const elsewhere = createReserve({ dir: "/state", sizeBytes: 5 * GB, fs: fsOf({ "/state": 1, "/state/storage": 1, "/docker/vms/0/data": 2, "/docker/vms/0": 2 }) });
    expect(await elsewhere.create("/docker/vms/0/data")).toBe("created");
    expect(written).toEqual(["/docker/vms/0/nd-reserve.bin"]);
    const nowhere = createReserve({ dir: "/state", sizeBytes: 5 * GB, fs: fsOf({ "/state": 1, "/state/storage": 1, "/var/lib/docker": 2 }) });
    expect(await nowhere.create("/var/lib/docker")).toBe("unplaceable");
  });
});
