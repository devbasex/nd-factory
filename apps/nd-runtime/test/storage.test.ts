import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createStorageMonitor, floorsOf, forecastMs, nextStage, parseDockerSize, type StageMemory, type StorageMonitorDeps, targetOf } from "../src/storage.ts";

// PC 本体のストレージの見張り（#1715。docs/nd-factory/disk-space.md の「測るファイルシステム」「測る間隔と残すもの」「段階と動き」）

const GB = 1_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-21T00:00:00.000Z");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-storage-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const facts = { home: "/home/u", dockerRootDir: "/var/lib/docker", macDataFolder: null, windowsDockerDrive: null, distroDrive: null };

describe("測るファイルシステム", () => {
  it("macOS の Docker Desktop は、設定のデータの置き場（無ければ既定）を測り、仮想ディスクの使用量も見る", () => {
    expect(targetOf({ ...facts, os: "darwin", operatingSystem: "Docker Desktop", macDataFolder: "/Volumes/ext/docker" })).toMatchObject({
      kind: "docker_desktop_mac",
      paths: ["/Volumes/ext/docker"],
      vdisk: "/Volumes/ext/docker/Docker.raw",
    });
    expect(targetOf({ ...facts, os: "darwin", operatingSystem: "Docker Desktop" }).paths).toEqual(["/home/u/Library/Containers/com.docker.docker/Data/vms/0/data"]);
  });

  it("Linux の Docker Engine は DockerRootDir、Linux の Docker Desktop は仮想ディスクの置き場を測る", () => {
    expect(targetOf({ ...facts, os: "linux", operatingSystem: "Ubuntu 24.04 LTS", dockerRootDir: "/srv/docker" })).toMatchObject({ kind: "docker_engine_linux", paths: ["/srv/docker"] });
    expect(targetOf({ ...facts, os: "linux", operatingSystem: "Docker Desktop" })).toMatchObject({ kind: "docker_desktop_linux", paths: ["/home/u/.docker/desktop/vms/0/data"] });
  });

  it("WSL2 は中から見た空きでなく Windows のドライブを測り、測れなければ中の値だけで動いて理由を残す", () => {
    expect(targetOf({ ...facts, os: "wsl", operatingSystem: "Docker Desktop", windowsDockerDrive: "/mnt/d" })).toMatchObject({ kind: "docker_desktop_wsl", paths: ["/mnt/d"], windowsDriveUnreadable: false });
    expect(targetOf({ ...facts, os: "wsl", operatingSystem: "Docker Desktop" })).toMatchObject({ paths: ["/home/u"], windowsDriveUnreadable: true });
    // WSL2 の中の Docker Engine は、ext4.vhdx の中と、それを置いた Windows のドライブの 2 つを測る
    expect(targetOf({ ...facts, os: "wsl", operatingSystem: "Ubuntu", distroDrive: "/mnt/c" })).toMatchObject({ kind: "docker_engine_wsl", paths: ["/var/lib/docker", "/mnt/c"] });
    expect(targetOf({ ...facts, os: "wsl", operatingSystem: "Ubuntu" })).toMatchObject({ paths: ["/var/lib/docker"], windowsDriveUnreadable: true });
  });

  it("macOS で Docker Desktop でない（OrbStack など）ときは、ホームを推定として測る", () => {
    expect(targetOf({ ...facts, os: "darwin", operatingSystem: "OrbStack" })).toMatchObject({ kind: "other", paths: ["/home/u"], estimated: true });
  });
});

describe("段階", () => {
  const start: StageMemory = { stage: "normal", reasons: [], betterSinceMs: null };
  const input = (free: number, over: { total?: number; forecast?: number | null; growth?: number } = {}) => ({
    freeBytes: free * GB,
    totalBytes: (over.total ?? 460) * GB,
    forecastMs: over.forecast ?? null,
    growthBytes: (over.growth ?? 0) * GB,
  });

  it("空きが 60・40・20 GB を下回ると、注意・抑制・停止に入る", () => {
    expect(nextStage(start, input(61), T0).stage).toBe("normal");
    expect(nextStage(start, input(59), T0)).toMatchObject({ stage: "attention", reasons: ["free"] });
    expect(nextStage(start, input(39), T0).stage).toBe("throttle");
    expect(nextStage(start, input(19), T0).stage).toBe("stop");
  });

  it("空きが下限より多くても、停止の下限まで 24 時間以内の見込みか、内訳の急な増え方で注意に入る", () => {
    expect(nextStage(start, input(200, { forecast: 23 * HOUR }), T0)).toMatchObject({ stage: "attention", reasons: ["forecast"] });
    expect(nextStage(start, input(200, { forecast: 25 * HOUR }), T0).stage).toBe("normal");
    expect(nextStage(start, input(200, { growth: 5 }), T0)).toMatchObject({ stage: "attention", reasons: ["growth"] });
  });

  it("256 GB 未満のディスクは、大きさの 24%・16%・8% に下げる", () => {
    expect(floorsOf(128 * GB)).toEqual({ attention: 0.24 * 128 * GB, throttle: 0.16 * 128 * GB, stop: 0.08 * 128 * GB });
    expect(nextStage(start, input(40, { total: 128 }), T0).stage).toBe("normal");
  });

  it("悪くなる向きにはすぐ移り、良くなる向きには、下限より 5 GB 多い空きが 15 分続いてから移る", () => {
    const stopped = nextStage(start, input(19), T0);
    // 境目のすぐ上では戻らない
    expect(nextStage(stopped, input(21), T0 + HOUR).stage).toBe("stop");
    const waiting = nextStage(stopped, input(26), T0 + HOUR);
    expect(waiting.stage).toBe("stop");
    expect(nextStage(waiting, input(26), T0 + HOUR + 14 * MIN).stage).toBe("stop");
    expect(nextStage(waiting, input(26), T0 + HOUR + 15 * MIN).stage).toBe("throttle");
    // 待つ間に境目へ戻ったら、数え直す
    const back = nextStage(waiting, input(22), T0 + HOUR + 10 * MIN);
    expect(back.betterSinceMs).toBeNull();
  });
});

describe("停止の下限までの見込み時間", () => {
  const line = (fromGb: number, perHourGb: number, hours: number) =>
    Array.from({ length: hours * 12 + 1 }, (_, i) => ({ atMs: T0 + i * 5 * MIN, freeBytes: (fromGb - (perHourGb * i) / 12) * GB }));

  it("直近 2 時間の減る速さから、停止の下限に届くまでの時間を出す", () => {
    // 100 GB から 1 時間に 5 GB ずつ減る。2 時間後は 90 GB で、20 GB まで 14 時間
    const samples = line(100, 5, 2);
    expect(forecastMs(samples, T0 + 2 * HOUR, 20 * GB)).toBeCloseTo(14 * HOUR, -3);
  });

  it("2 時間に満たない・減っていないときは出さず、すでに下回っていれば 0", () => {
    expect(forecastMs(line(100, 5, 1), T0 + HOUR, 20 * GB)).toBeNull();
    expect(forecastMs(line(100, -5, 2), T0 + 2 * HOUR, 20 * GB)).toBeNull();
    expect(forecastMs(line(30, 6, 2), T0 + 2 * HOUR, 20 * GB)).toBe(0);
  });
});

it("docker system df の大きさを 1000 の桁で読む", () => {
  expect(parseDockerSize("15.46GB")).toBe(15_460_000_000);
  expect(parseDockerSize("0B")).toBe(0);
  expect(parseDockerSize("1.2kB")).toBe(1200);
  expect(parseDockerSize("n/a")).toBeNull();
});

describe("計測と推移の記録", () => {
  type Fake = { now: number; free: Map<string, number>; info: string | null; df: string };

  const monitorOf = (fake: Fake, over: Partial<StorageMonitorDeps> = {}) => {
    const docker: CommandRunner = async (args) => {
      if (args[0] === "info") return fake.info === null ? { code: 1, stdout: "", stderr: "down" } : { code: 0, stdout: fake.info, stderr: "" };
      if (args[0] === "system") return { code: 0, stdout: fake.df, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const warns: string[] = [];
    const monitor = createStorageMonitor({
      dir: root,
      io: { platform: "linux", home: "/home/u", env: {}, exec: async () => ({ code: 1, output: "" }) },
      docker,
      now: () => fake.now,
      logger: { info: () => undefined, warn: (msg) => void warns.push(msg) },
      procVersion: async () => "Linux version 6.8.0-generic",
      statfs: async (path) => {
        const free = fake.free.get(path);
        if (free === undefined) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return { bavail: free / 4096, bsize: 4096, blocks: (460 * GB) / 4096 };
      },
      ...over,
    });
    return { monitor, warns };
  };
  const linuxEngine = JSON.stringify({ OperatingSystem: "Ubuntu 24.04 LTS", DockerRootDir: "/var/lib/docker" });
  const df = [JSON.stringify({ Type: "Images", Size: "12GB" }), JSON.stringify({ Type: "Build Cache", Size: "15.46GB" })].join("\n");
  const history = async (): Promise<Record<string, unknown>[]> => {
    const names = (await readdir(join(root, "storage"))).sort();
    const rows: Record<string, unknown>[] = [];
    for (const name of names) for (const line of (await readFile(join(root, "storage", name), "utf8")).split("\n").filter(Boolean)) rows.push(JSON.parse(line) as Record<string, unknown>);
    return rows;
  };

  it("Docker のデータを置いた PC 本体のファイルシステムを測り、読めなければその親を測る。コンテナから見える空きは読まない", async () => {
    // 利用者は /var/lib/docker を読めないので、親の /var/lib の値になる。/ はコンテナから見える大きい空きの代わり
    const fake: Fake = { now: T0, free: new Map([["/var/lib", 82 * GB], ["/", 245 * GB]]), info: linuxEngine, df };
    const { monitor } = monitorOf(fake);
    await monitor.tick();
    const [sample] = await history();
    expect(sample).toMatchObject({ type: "sample", kind: "docker_engine_linux", free_bytes: 82 * GB, total_bytes: 460 * GB });
  });

  it("WSL2 の中の Docker Engine は、中と Windows のドライブのうち少ない方を空きにする", async () => {
    const fake: Fake = {
      now: T0,
      free: new Map([["/var/lib/docker", 900 * GB], ["/mnt/d", 30 * GB]]),
      info: JSON.stringify({ OperatingSystem: "Ubuntu", DockerRootDir: "/var/lib/docker" }),
      df,
    };
    const exec = async (command: string) =>
      command === "powershell.exe" ? { code: 0, output: "Ubuntu\t\\\\?\\D:\\wsl\\Ubuntu\r\nOther\tC:\\x\r\n" } : { code: 0, output: "C:\\Users\\u\\AppData\\Local\r\n" };
    const { monitor } = monitorOf(fake, { io: { platform: "linux", home: "/home/u", env: { WSL_DISTRO_NAME: "Ubuntu" }, exec }, procVersion: async () => "Linux version 5.15 microsoft-standard-WSL2" });
    await monitor.tick();
    expect((await history())[0]).toMatchObject({ kind: "docker_engine_wsl", free_bytes: 30 * GB });
  });

  it("5 分ごとに空きを、1 時間ごとと急に減ったときに内訳を、段階の変わり目とともに追記で残す", async () => {
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor } = monitorOf(fake);
    await monitor.tick();
    fake.now = T0 + 4 * MIN;
    await monitor.tick(); // 5 分に満たないので測らない
    fake.now = T0 + 5 * MIN;
    fake.free.set("/var/lib/docker", 97 * GB); // 5 分で 3 GB 減ったので内訳も測る
    await monitor.tick();
    fake.now = T0 + 10 * MIN;
    fake.free.set("/var/lib/docker", 96 * GB); // 1 GB しか減っていないので内訳は測らない
    await monitor.tick();
    fake.now = T0 + 15 * MIN;
    fake.free.set("/var/lib/docker", 55 * GB);
    await monitor.tick();
    const rows = await history();
    expect(rows.map((r) => r["type"])).toEqual(["sample", "breakdown", "stage", "sample", "breakdown", "sample", "sample", "breakdown", "stage"]);
    expect(rows[1]).toMatchObject({ items: [{ name: "docker:Images", bytes: 12 * GB }, { name: "docker:Build Cache", bytes: 15_460_000_000 }] });
    expect(rows.at(-1)).toMatchObject({ from: "normal", to: "attention", reasons: ["free"], free_bytes: 55 * GB });
    expect(monitor.stage()).toBe("attention");
  });

  it("増えた原因は、1 時間に増えた内訳の多いものから出し、片付けの判断は同じ推移の記録に追記で残す（#1764）", async () => {
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor } = monitorOf(fake);
    await monitor.tick();
    // 1 時間前の内訳が無い間は、今の量の多いもの
    expect(monitor.causes()).toEqual([
      { name: "docker:Build Cache", bytes: 15_460_000_000 },
      { name: "docker:Images", bytes: 12 * GB },
    ]);
    fake.now = T0 + 60 * MIN;
    fake.df = [JSON.stringify({ Type: "Images", Size: "13GB" }), JSON.stringify({ Type: "Build Cache", Size: "21.46GB" })].join("\n");
    await monitor.tick();
    expect(monitor.causes()).toEqual([
      { name: "docker:Build Cache", bytes: 6 * GB },
      { name: "docker:Images", bytes: 1 * GB },
    ]);
    const line = { type: "decision", at: new Date(fake.now).toISOString(), by: "session", session_id: "ses_x", kind: "worktree", name: "/work/a/.worktrees/run/1", bytes: GB, operation: "kept", outcome: "recorded", reason: "作業中", causes: monitor.causes() } as const;
    await monitor.record(line);
    expect((await history()).at(-1)).toEqual(line);
  });

  it("空きが減り続けていれば、固定の下限より多いうちに見込みで注意に入る。起こし直しても記録から続ける", async () => {
    const fake: Fake = { now: T0, free: new Map(), info: linuxEngine, df };
    let monitor = monitorOf(fake).monitor;
    // 200 GB から 1 時間に 8 GB ずつ減る。2 時間後は 184 GB で、20 GB まで約 20 時間
    for (let i = 0; i <= 24; i++) {
      if (i === 12) monitor = monitorOf(fake).monitor; // 途中で nd ランタイムを起こし直す
      fake.now = T0 + i * 5 * MIN;
      fake.free.set("/var/lib/docker", (200 - (8 * i) / 12) * GB);
      await monitor.tick();
    }
    expect(monitor.stage()).toBe("attention");
    expect((await history()).filter((r) => r["type"] === "stage").at(-1)).toMatchObject({ to: "attention", reasons: ["forecast"] });
  });

  it("満杯で書けない間はメモリに持ち、書けるようになったら直前の推移も書く", async () => {
    await writeFile(join(root, "storage"), "");
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor, warns } = monitorOf(fake);
    await monitor.tick();
    expect(warns).toContain("storage_history_write_failed");
    await rm(join(root, "storage"));
    fake.now = T0 + 5 * MIN;
    await monitor.tick();
    expect((await history()).filter((r) => r["type"] === "sample").map((r) => r["at"])).toEqual([new Date(T0).toISOString(), new Date(T0 + 5 * MIN).toISOString()]);
  });

  it("30 日を過ぎた日のファイルを消す", async () => {
    await mkdir(join(root, "storage"));
    await writeFile(join(root, "storage", "storage-2026-11-01.jsonl"), "");
    await writeFile(join(root, "storage", "storage-2026-12-01.jsonl"), "");
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    await monitorOf(fake).monitor.tick();
    expect((await readdir(join(root, "storage"))).sort()).toEqual(["storage-2026-12-01.jsonl", "storage-2026-12-21.jsonl"]);
  });

  it("Docker が応えなくなっても、前に決めた場所を測り続ける", async () => {
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor } = monitorOf(fake);
    await monitor.tick();
    fake.info = null;
    fake.now = T0 + 5 * MIN;
    fake.free.set("/var/lib/docker", 10 * GB);
    await monitor.tick();
    expect(monitor.stage()).toBe("stop");
  });
});
