import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageMonitor, type StorageMonitorDeps } from "../src/storage.ts";

// NOTE: 現状固定（#3083）。createStorageMonitor を分ける前の出力を期待値にした。根拠は仕様でなく、分ける前の実装である

const GB = 1_000_000_000;
const MIN = 60_000;
const T0 = Date.parse("2026-12-21T00:00:00.000Z");
const at = (ms: number): string => new Date(ms).toISOString();

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-storage-monitor-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ENGINE = { OperatingSystem: "Ubuntu", DockerRootDir: "/var/lib/docker" };

/** 作り物の PC。freeGb が null の間は、どのパスも測れない。cacheGb が null の間は `docker system df` が失敗する */
const pcOf = (over: Partial<StorageMonitorDeps> = {}) => {
  const pc = { now: T0, freeGb: 100 as number | null, cacheGb: 10 as number | null, info: ENGINE, logs: [] as unknown[][] };
  const monitor = createStorageMonitor({
    dir: root,
    io: { platform: "linux", home: "/home/u", env: {}, exec: async () => ({ code: 1, output: "" }) },
    docker: async (args) => {
      if (args[0] === "info") return { code: 0, stdout: JSON.stringify(pc.info), stderr: "" };
      if (args[0] === "system" && pc.cacheGb !== null) return { code: 0, stdout: JSON.stringify({ Type: "Build Cache", Size: `${pc.cacheGb}GB` }), stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
    now: () => pc.now,
    logger: { info: (msg, fields) => void pc.logs.push(["info", msg, fields]), warn: (msg, fields) => void pc.logs.push(["warn", msg, fields]) },
    procVersion: async () => "Linux version 6.8.0-generic",
    statfs: async () => {
      if (pc.freeGb === null) throw new Error("denied");
      return { bavail: (pc.freeGb * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 };
    },
    ...over,
  });
  return { pc, monitor };
};
const historyText = async (): Promise<string> => await readFile(join(root, "storage", "storage-2026-12-21.jsonl"), "utf8");

describe("計測の 1 回の出力", () => {
  it("推移の記録は、空き・内訳・段階の順に書き、サーバーに届かない間の印を付ける。段階の変わり目は、平常なら info、ほかは warn で残す", async () => {
    const { pc, monitor } = pcOf({ offline: () => true });
    await monitor.tick();
    pc.now = T0 + 5 * MIN;
    pc.freeGb = 10;
    pc.cacheGb = null; // 内訳を読めなければ、内訳の行を書かない
    await monitor.tick();
    expect(await historyText()).toBe(
      [
        `{"type":"sample","at":"${at(T0)}","offline":true,"kind":"docker_engine_linux","free_bytes":${100 * GB},"total_bytes":${460 * GB},"stage":"normal"}`,
        `{"type":"breakdown","at":"${at(T0)}","items":[{"name":"docker:Build Cache","bytes":${10 * GB}},{"name":"outside","bytes":${350 * GB}}]}`,
        `{"type":"stage","at":"${at(T0)}","from":"normal","to":"normal","reasons":[],"free_bytes":${100 * GB}}`,
        `{"type":"sample","at":"${at(T0 + 5 * MIN)}","offline":true,"kind":"docker_engine_linux","free_bytes":${10 * GB},"total_bytes":${460 * GB},"stage":"stop"}`,
        `{"type":"stage","at":"${at(T0 + 5 * MIN)}","from":"normal","to":"stop","reasons":["free"],"free_bytes":${10 * GB}}`,
        "",
      ].join("\n"),
    );
    expect(pc.logs).toEqual([
      ["info", "storage_stage_changed", { from: "normal", to: "normal", reasons: "", free_bytes: 100 * GB, kind: "docker_engine_linux" }],
      ["warn", "storage_stage_changed", { from: "normal", to: "stop", reasons: "free", free_bytes: 10 * GB, kind: "docker_engine_linux" }],
    ]);
  });

  it("内訳のどれかが 1 時間に 5 GB 増えたら、空きが多くても注意に入る", async () => {
    const { pc, monitor } = pcOf();
    await monitor.tick();
    pc.now = T0 + 60 * MIN;
    pc.cacheGb = 15;
    await monitor.tick();
    expect(monitor.stage()).toBe("attention");
    expect(monitor.report()?.reasons).toEqual(["growth"]);
  });

  it("書けない間のログは 1 回だけで、書けるようになったら 1 回残す", async () => {
    await writeFile(join(root, "storage"), "");
    const { pc, monitor } = pcOf();
    await monitor.tick();
    pc.now = T0 + 5 * MIN;
    await monitor.tick();
    await rm(join(root, "storage"));
    await monitor.note({ type: "asleep", at: at(pc.now), from: at(T0) });
    expect(pc.logs.filter(([, msg]) => String(msg).startsWith("storage_history"))).toEqual([
      ["warn", "storage_history_write_failed", { reason: "EEXIST" }],
      ["info", "storage_history_written", undefined],
    ]);
    expect((await historyText()).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(["sample", "breakdown", "stage", "sample", "asleep"]);
  });
});

describe("測る場所の印", () => {
  it("推定で測ったときと、Windows のドライブを測れないときは、記録とハートビートに印を付ける", async () => {
    const mac = pcOf({ io: { platform: "darwin", home: root, env: {}, exec: async () => ({ code: 1, output: "" }) } });
    await mac.monitor.tick();
    expect(mac.monitor.report()).toMatchObject({ kind: "other", estimated: true });
    const wsl = pcOf({ procVersion: async () => "Linux version 5.15 microsoft-standard-WSL2" });
    await wsl.monitor.tick();
    expect(wsl.monitor.report()).toMatchObject({ kind: "docker_engine_wsl", windows_drive_unreadable: true });
    const samples = (await historyText()).split("\n").filter((line) => line.includes('"sample"')).map((line) => JSON.parse(line) as unknown);
    expect(samples).toMatchObject([{ kind: "other", estimated: true }, { kind: "docker_engine_wsl", windows_drive_unreadable: true }]);
  });

  it("WSL2 の Windows のドライブは、測り直しても 1 度だけ読む", async () => {
    const commands: string[] = [];
    const exec = async (command: string) => (commands.push(command), { code: 0, output: "C:\\Users\\u\\AppData\\Local\r\n" });
    const { pc, monitor } = pcOf({ io: { platform: "linux", home: "/home/u", env: {}, exec }, procVersion: async () => "microsoft" });
    pc.info = { ...ENGINE, OperatingSystem: "Docker Desktop" };
    await monitor.tick();
    await monitor.measureNow();
    expect(commands).toEqual(["cmd.exe", "powershell.exe"]);
    expect(monitor.report()).toMatchObject({ kind: "docker_desktop_wsl" });
  });

  it("対応していない OS では、測らず何も書かない", async () => {
    const { pc, monitor } = pcOf({ io: { platform: "win32", home: root, env: {}, exec: async () => ({ code: 1, output: "" }) } });
    expect(await monitor.measureNow()).toBeNull();
    expect([monitor.stage(), monitor.report(), monitor.causes(), pc.logs]).toEqual([null, null, { items: [], remaining: 0 }, []]);
  });
});

describe("時刻を待たない測り直し", () => {
  it("5 分を待たずに測った値を返し、測れなければ null を返して、測れなかった場所の種類をログに残す", async () => {
    const { pc, monitor } = pcOf();
    await monitor.tick();
    pc.freeGb = 90;
    expect(await monitor.measureNow()).toMatchObject({ target: { kind: "docker_engine_linux" }, freeBytes: 90 * GB, totalBytes: 460 * GB, atMs: T0 });
    pc.freeGb = null;
    expect(await monitor.measureNow()).toBeNull();
    expect(pc.logs.at(-1)).toEqual(["warn", "storage_unmeasured", { kind: "docker_engine_linux", last_measured_at: at(T0), step: "space" }]);
    // 測れなくても、最後に測った値は残る
    expect(monitor.hostDisk()).toMatchObject({ free_bytes: 90 * GB });
  });

  it("前の回が動いていれば、終わるのを待ってから測り、その間の tick は何もしない", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let count = 0;
    const { pc, monitor } = pcOf({
      statfs: async () => {
        count += 1;
        await held;
        return { bavail: (count * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 };
      },
    });
    const first = monitor.tick();
    const second = monitor.measureNow();
    pc.now = T0 + 5 * MIN;
    await monitor.tick();
    release();
    await first;
    expect(await second).toMatchObject({ freeBytes: 2 * GB });
    expect(count).toBe(2);
  });
});
