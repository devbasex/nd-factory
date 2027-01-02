import type * as ChildProcess from "node:child_process";
import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@nd-factory/core/log";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import type { SessionPlace } from "../src/session-approvals.ts";
import { parseDockerSize } from "../src/docker-size.ts";
import { createStorageMonitor, deliverHostDisk, floorsOf, forecastMs, nextStage, type StageMemory, type StorageMonitorDeps } from "../src/storage.ts";
import { targetOf } from "../src/storage-target.ts";

/** nd ランタイムが打ったコマンドと、開いたファイル。どのコマンドも起こさずに失敗させる */
const touched = vi.hoisted(() => ({ commands: [] as string[][], files: [] as string[] }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: (command: string, args: string[]) => {
    touched.commands.push([command, ...args]);
    throw new Error("spawn");
  },
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  const recorded = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => (touched.files.push(String(args[0])), run(...args));
  return { ...fs, readFile: recorded(fs.readFile as (...args: unknown[]) => unknown), open: recorded(fs.open as (...args: unknown[]) => unknown) };
});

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

const facts = { home: "/home/u", dockerRootDir: "/var/lib/docker", macDockerDisk: null, windowsDockerDrive: null, distroDrive: null };

describe("測るファイルシステム", () => {
  it("macOS の Docker Desktop は、使っている Docker.raw の置き場（分からなければ既定）を測り、仮想ディスクの使用量も見る", () => {
    expect(targetOf({ ...facts, os: "darwin", operatingSystem: "Docker Desktop", macDockerDisk: "/Volumes/ext/docker/Docker.raw" })).toMatchObject({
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
    const names = (await readdir(join(root, "storage"))).filter((name) => name.endsWith(".jsonl")).sort();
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
    // nd-factory の外は、PC 本体の使用量（460 − 100 GB）から PC の Docker の合計を引いた残り
    expect(rows[1]).toMatchObject({ items: [{ name: "docker:Images", bytes: 12 * GB }, { name: "docker:Build Cache", bytes: 15_460_000_000 }, { name: "outside", bytes: 360 * GB - 27_460_000_000 }] });
    expect(rows.at(-1)).toMatchObject({ from: "normal", to: "attention", reasons: ["free"], free_bytes: 55 * GB });
    expect(monitor.stage()).toBe("attention");
  });

  it("増えた原因は、1 時間に増えた内訳の多いものから出し、片付けの判断は同じ推移の記録に追記で残す（#1764）", async () => {
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor } = monitorOf(fake);
    await monitor.tick();
    // 1 時間前の内訳が無い間は、今の量の多いもの（nd-factory の外も内訳の 1 つ）
    expect(monitor.causes()).toEqual({ items: [
      { name: "outside", bytes: 360 * GB - 27_460_000_000 },
      { name: "docker:Build Cache", bytes: 15_460_000_000 },
      { name: "docker:Images", bytes: 12 * GB },
    ], remaining: 0 });
    fake.now = T0 + 60 * MIN;
    fake.df = [JSON.stringify({ Type: "Images", Size: "13GB" }), JSON.stringify({ Type: "Build Cache", Size: "21.46GB" })].join("\n");
    await monitor.tick();
    expect(monitor.causes()).toEqual({ items: [
      { name: "docker:Build Cache", bytes: 6 * GB },
      { name: "docker:Images", bytes: 1 * GB },
    ], remaining: 0 });
    const line = { type: "decision", at: new Date(fake.now).toISOString(), by: "session", session_id: "ses_x", kind: "worktree", name: "/work/a/.worktrees/run/1", bytes: GB, operation: "kept", outcome: "recorded", reason: "作業中", causes: monitor.causes().items } as const;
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

  describe("macOS の Docker Desktop の Docker.raw の置き場（#1965）", () => {
    const macDesktop = JSON.stringify({ OperatingSystem: "Docker Desktop", DockerRootDir: "/var/lib/docker" });
    const VM = "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization";
    const SECRET = "tok-dummy-value";
    const defaultData = () => join(root, "Library/Containers/com.docker.docker/Data/vms/0/data");
    const movedData = () => join(root, "moved/DockerDesktop");
    const spacedData = () => join(root, "My Disk - 2/Docker Data");
    const vmLine = (data: string) => `${VM} --kernel /k/vmlinuz --disk ${data}/Docker.raw --networkType gvisor`;
    /** `mine` は自分の利用者の、`others` はほかの利用者のプロセス。本物の ps と同じく、`-a` か `-A`・`-e` を付けたときだけ others も出す */
    const macOf = async (over: { mine?: string[]; others?: string[]; ps?: CommandRunner; info?: string; platform?: NodeJS.Platform; disks?: string[] } = {}) => {
      const free = new Map([[defaultData(), 90 * GB], [movedData(), 70 * GB], [spacedData(), 60 * GB], [root, 50 * GB], ["/var/lib/docker", 40 * GB]]);
      for (const data of over.disks ?? [defaultData(), movedData(), spacedData()]) {
        await mkdir(data, { recursive: true });
        await writeFile(join(data, "Docker.raw"), Buffer.alloc(8192, 1));
      }
      const fake: Fake = { now: T0, free, info: over.info ?? macDesktop, df };
      const processes = { mine: over.mine ?? [] };
      const calls: (readonly string[])[] = [];
      const logs: string[] = [];
      const log = (msg: string, fields?: unknown) => void logs.push(JSON.stringify([msg, fields]));
      const make = () =>
        monitorOf(fake, {
          io: { platform: over.platform ?? "darwin", home: root, env: {}, exec: async () => ({ code: 1, output: "" }) },
          logger: { info: log, warn: log },
          ps: async (args, opts) => {
            calls.push(args);
            if (over.ps !== undefined) return await over.ps(args, opts);
            const all = args.some((arg) => /^-[a-z]*[aAe]/.test(arg));
            return { code: 0, stdout: [...(all ? (over.others ?? []) : []), ...processes.mine, ""].join("\n"), stderr: "" };
          },
        }).monitor;
      const samples = async () => (await history()).filter((r) => r["type"] === "sample");
      return { make, fake, processes, calls, logs, samples };
    };
    const missingLogs = (logs: readonly string[]) => logs.filter((line) => line.includes("storage_docker_disk_missing"));

    it.each([
      ["既定の場所", defaultData, 90],
      ["移した場所", movedData, 70],
      ["空白を含むパス", spacedData, 60],
    ])("仮想マシンの引数 --disk が%sなら、そのディスクの空きと Docker.raw の大きさを測る", async (_name, data, freeGb) => {
      const m = await macOf({ mine: ["/usr/libexec/other --disk /x/Docker.raw", vmLine(data())] });
      await m.make().tick();
      const [sample] = await m.samples();
      expect(sample).toMatchObject({ kind: "docker_desktop_mac", free_bytes: freeGb * GB });
      expect(sample?.["vdisk_bytes"]).toBeGreaterThan(0);
      expect(missingLogs(m.logs)).toEqual([]);
    });

    it("--disk が行の終わりにあっても、= でつないであっても読む", async () => {
      for (const option of [`--disk ${movedData()}/Docker.raw`, `--disk=${movedData()}/Docker.raw`]) {
        const m = await macOf({ mine: [`${VM} --cpus 4 ${option}`] });
        await m.make().tick();
        expect((await m.samples()).at(-1)).toMatchObject({ free_bytes: 70 * GB });
      }
    });

    it("プロセスか引数が無ければ、起き直した後も、前に読めた場所を測る", async () => {
      const m = await macOf({ mine: [vmLine(movedData())] });
      await m.make().tick();
      for (const [i, mine] of [[], [`${VM} --kernel /k/vmlinuz`]].entries()) {
        m.processes.mine = mine;
        m.fake.now = T0 + (i + 1) * 5 * MIN;
        await m.make().tick();
      }
      expect((await m.samples()).map((r) => r["free_bytes"])).toEqual([70 * GB, 70 * GB, 70 * GB]);
    });

    it("前に読めた場所も無ければ、既定の場所を測る", async () => {
      const m = await macOf({ mine: ["/usr/libexec/other --disk /x/Docker.raw"] });
      await m.make().tick();
      expect((await m.samples())[0]).toMatchObject({ free_bytes: 90 * GB, vdisk_bytes: expect.any(Number) });
      expect(missingLogs(m.logs)).toEqual([]);
    });

    it("測った場所に Docker.raw が無ければ、違うディスクかもしれないと 1 回だけログに残し、測り続ける", async () => {
      const m = await macOf({ disks: [] });
      const monitor = m.make();
      await monitor.tick();
      m.fake.now = T0 + 5 * MIN;
      await monitor.tick();
      expect((await m.samples()).map((r) => r["free_bytes"])).toEqual([90 * GB, 90 * GB]);
      expect(missingLogs(m.logs)).toHaveLength(1);
    });

    it("ほかの利用者の Docker Desktop のプロセスを拾わない", async () => {
      const m = await macOf({ others: [vmLine(movedData())] });
      await m.make().tick();
      expect((await m.samples())[0]).toMatchObject({ free_bytes: 90 * GB });
    });

    it("ps の出力は、読めても失敗しても、ログにも状態のディレクトリのファイルにも残さない", async () => {
      const listing = `/usr/bin/tool --token ${SECRET}\n${vmLine(movedData())} --password ${SECRET}\n`;
      const replies: CommandRunner[] = [
        async () => ({ code: 0, stdout: listing, stderr: SECRET }),
        async () => ({ code: 1, stdout: listing, stderr: SECRET }),
        async () => {
          throw new Error(listing);
        },
      ];
      for (const ps of replies) {
        const m = await macOf({ ps });
        await m.make().tick();
        expect(m.calls).toHaveLength(1);
        expect(m.logs.length).toBeGreaterThan(0);
        expect(m.logs.join("\n")).not.toContain(SECRET);
      }
      for (const name of await readdir(join(root, "storage"))) expect(await readFile(join(root, "storage", name), "utf8")).not.toContain(SECRET);
    });

    it("Docker Desktop の設定のファイルを開かず、cat も打たない", async () => {
      const container = join(root, "Library/Group Containers/group.com.docker");
      await mkdir(container, { recursive: true });
      for (const [file, key] of [["settings-store.json", "DataFolder"], ["settings.json", "dataFolder"]] as const) await writeFile(join(container, file), JSON.stringify({ [key]: movedData() }));
      const m = await macOf();
      touched.commands.length = 0;
      touched.files.length = 0;
      // ps を差し替えず、既定のコマンドのまま動かす
      await monitorOf(m.fake, { io: { platform: "darwin", home: root, env: {}, exec: async () => ({ code: 1, output: "" }) } }).monitor.tick();
      expect(touched.commands).toEqual([["/bin/ps", "-xww", "-o", "args="]]);
      expect(touched.files.length).toBeGreaterThan(0);
      expect(touched.files.filter((path) => path.includes("group.com.docker"))).toEqual([]);
      expect((await m.samples())[0]).toMatchObject({ free_bytes: 90 * GB });
    });

    it("macOS でない PC と、Docker Desktop を使わない Mac では、プロセスを調べない", async () => {
      for (const over of [{ platform: "linux" as const, info: linuxEngine }, { platform: "linux" as const }, { info: JSON.stringify({ OperatingSystem: "OrbStack" }) }]) {
        const m = await macOf(over);
        await m.make().tick();
        expect(m.calls).toEqual([]);
      }
    });
  });

  it("15 分を過ぎても測り終えられなければ、測れていないとして 1 回だけログに出し、測れたら戻す（#1902）", async () => {
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const fake: Fake = { now: T0, free: new Map(), info: linuxEngine, df };
    const { monitor, warns } = monitorOf(fake, {
      statfs: async () => {
        await blocked;
        return { bavail: (100 * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 };
      },
    });
    const first = monitor.tick();
    fake.now = T0 + 15 * MIN;
    await monitor.tick();
    expect(monitor.unmeasured()).toBe(false);
    expect(warns).toEqual([]);
    fake.now = T0 + 16 * MIN;
    await monitor.tick();
    await monitor.tick();
    expect(monitor.unmeasured()).toBe(true);
    expect(warns).toEqual(["storage_unmeasured"]);
    release();
    await first;
    expect(monitor.unmeasured()).toBe(false);
  });

  it("測れない間は最後に測れた時刻と止まっている段階を、測れたら途切れた長さをログに残す。誤りの文とパスは書かない（#2894）", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger({ request_id: "test", fn: "nd-runtime", endpoint: "run" }, (line) => void lines.push(JSON.parse(line) as Record<string, unknown>));
    const rows = (name: string) => lines.filter((line) => line["msg"] === name).map(({ time: _time, level: _level, msg: _msg, request_id: _id, fn: _fn, endpoint: _endpoint, ...fields }) => fields);
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    let hold: Promise<void> | null = null;
    let release = (): void => undefined;
    let reached = (): void => undefined;
    const { monitor } = monitorOf(fake, {
      logger: log,
      statfs: async () => {
        reached();
        await hold;
        return { bavail: (100 * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 };
      },
      // 計測の途中で、パスと認証の値の入った文の失敗を起こす
      offline: () => {
        if (fake.now === T0 + 5 * MIN) throw Object.assign(new Error("open /home/u/.secret token=abc123"), { code: "EACCES" });
        return false;
      },
    });
    await monitor.tick();
    expect(rows("storage_unmeasured")).toEqual([]);

    fake.now = T0 + 5 * MIN;
    await monitor.tick();
    const last_measured_at = new Date(T0).toISOString();
    expect(rows("storage_unmeasured")).toEqual([{ reason: "EACCES", last_measured_at, step: "vdisk" }]);

    hold = new Promise<void>((resolve) => (release = resolve));
    fake.now = T0 + 10 * MIN;
    const atSpace = new Promise<void>((resolve) => (reached = resolve));
    const stuck = monitor.tick();
    await atSpace;
    fake.now = T0 + 21 * MIN;
    await monitor.tick();
    expect(rows("storage_unmeasured").slice(1)).toEqual([{ reason: "timeout", last_measured_at, step: "space" }]);
    expect(rows("storage_measured")).toEqual([]);

    fake.now = T0 + 25 * MIN;
    release();
    await stuck;
    expect(rows("storage_measured")).toEqual([{ gap_ms: 25 * MIN }]);
    expect(JSON.stringify(lines)).not.toMatch(/secret|abc123|\/home|\/var/);
  });

  it("起きてから 1 度も測れていなければ、最後に測れた時刻は null で、途切れた長さは測り始めてからにする（#2894）", async () => {
    const lines: [string, unknown][] = [];
    const log = (name: string, fields?: unknown): void => void lines.push([name, fields]);
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: null, df };
    const { monitor } = monitorOf(fake, { logger: { info: log, warn: log } });
    await monitor.tick();
    fake.now = T0 + 16 * MIN;
    await monitor.tick();
    expect(lines).toEqual([["storage_unmeasured", { reason: "timeout", last_measured_at: null, step: "target" }]]);
    fake.info = linuxEngine;
    fake.now = T0 + 21 * MIN;
    await monitor.tick();
    expect(lines.filter(([name]) => name === "storage_measured")).toEqual([["storage_measured", { gap_ms: 21 * MIN }]]);
  });

  it("PC のスリープなどで計測の間が空いただけでは、測れていないとしない", async () => {
    const fake: Fake = { now: T0, free: new Map([["/var/lib/docker", 100 * GB]]), info: linuxEngine, df };
    const { monitor, warns } = monitorOf(fake);
    await monitor.tick();
    fake.now = T0 + 8 * HOUR;
    expect(monitor.unmeasured()).toBe(false);
    await monitor.tick();
    expect(warns).toEqual([]);
  });
});

describe("内訳・ハートビート・NDF への受け渡し", () => {
  const SES_A = "ses_0190a5d0-0000-7000-8000-00000000000a";
  const SES_B = "ses_0190a5d0-0000-7000-8000-00000000000b";
  const label = (session: string, role: string) => `dev.nd-factory.machine=mch_x,dev.nd-factory.session=${session},dev.nd-factory.role=${role}`;
  // A は動いていて、B は止まっている。ラベルの無いボリュームとイメージは nd-factory の外の Docker のもの
  const verbose = JSON.stringify({
    Images: [
      { ID: `sha256:${"a".repeat(64)}`, Repository: "nd-session", UniqueSize: "6GB", Size: "8GB" },
      { ID: `sha256:${"b".repeat(64)}`, Repository: "postgres", UniqueSize: "1GB", Size: "1GB" },
    ],
    Containers: [
      { Names: `nd-${SES_A}`, Labels: label(SES_A, "session"), State: "running", Size: "4GB (virtual 12GB)" },
      { Names: `nd-${SES_A}-docker`, Labels: label(SES_A, "docker"), State: "running", Size: "10MB (virtual 1GB)" },
      { Names: `nd-${SES_B}`, Labels: label(SES_B, "session"), State: "exited", Size: "3GB (virtual 11GB)" },
      { Names: "other", Labels: "", State: "running", Size: "1GB" },
    ],
    Volumes: [
      { Name: `nd-${SES_A}-work`, Labels: label(SES_A, "volume"), Size: "20GB" },
      { Name: `nd-${SES_A}-docker`, Labels: label(SES_A, "volume"), Size: "30GB" },
      { Name: `nd-${SES_B}-work`, Labels: label(SES_B, "volume"), Size: "5GB" },
      { Name: "pgdata", Labels: "", Size: "2GB" },
    ],
    BuildCache: [],
  });
  const plain = [JSON.stringify({ Type: "Images", Size: "9GB" }), JSON.stringify({ Type: "Containers", Size: "8GB" }), JSON.stringify({ Type: "Local Volumes", Size: "57GB" }), JSON.stringify({ Type: "Build Cache", Size: "2GB" })].join("\n");
  const calls: string[][] = [];
  const docker: CommandRunner = async (args) => {
    calls.push([...args]);
    const text = args.join(" ");
    if (args[0] === "info") return { code: 0, stdout: JSON.stringify({ OperatingSystem: "Docker Desktop", DockerRootDir: "/var/lib/docker" }), stderr: "" };
    if (text.startsWith("system df --verbose")) return { code: 0, stdout: verbose, stderr: "" };
    if (text.startsWith("system df")) return { code: 0, stdout: plain, stderr: "" };
    // `--no-trunc` が無ければ、Docker は 12 文字の短い ID を返す
    if (text.startsWith("image ls")) return { code: 0, stdout: args.includes("--no-trunc") ? `sha256:${"a".repeat(64)}\n` : `${"a".repeat(12)}\n`, stderr: "" };
    // 読めないファイルがあっても、読めた分の合計を出す
    if (text === `exec nd-${SES_A} du -skx /tmp`) return { code: 1, stdout: "3906250\t/tmp\n", stderr: "du: cannot read" };
    if (text.startsWith(`exec nd-${SES_A}-docker docker`)) return { code: 0, stdout: [JSON.stringify({ Type: "Images", Size: "3GB" }), JSON.stringify({ Type: "Build Cache", Size: "15.46GB" })].join("\n"), stderr: "" };
    return { code: 1, stdout: "", stderr: "no" };
  };
  let now = T0;
  const monitorOf = () =>
    createStorageMonitor({
      dir: root,
      io: { platform: "linux", home: "/home/u", env: {}, exec: async () => ({ code: 1, output: "" }) },
      docker,
      now: () => now,
      logger: { info: () => undefined, warn: () => undefined },
      procVersion: async () => "Linux version 6.8.0-generic",
      // Linux の Docker Desktop。仮想ディスクのファイルは無いので、nd-factory の外は PC の Docker の合計を引いて出す
      statfs: async () => ({ bavail: (55 * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 }),
    });

  beforeEach(() => {
    calls.length = 0;
    now = T0;
  });

  it("nd-factory のラベルの有無・セッションごとの作業場所・/tmp・ビルドキャッシュ・nd-factory の外を内訳に残し、止まっているセッションは起こさない", async () => {
    const monitor = monitorOf();
    expect(monitor.sessionBytes(SES_A)).toBeNull();
    await monitor.tick();
    // 作業場所・サイドカーのデータ・書き込みの層の和。層に入っている /tmp と、サイドカーのデータに入っているビルドキャッシュは足さない
    expect([SES_A, SES_B, "ses_x"].map(monitor.sessionBytes)).toEqual([54 * GB, 8 * GB, null]);
    // サイドカーのデータの無いセッションは 0、測った後に作られたセッションは「まだ測っていない」
    const measured_at = new Date(T0).toISOString();
    expect([SES_A, SES_B, "ses_x"].map(monitor.containerSizes)).toEqual([{ work_bytes: 20 * GB, docker_bytes: 30 * GB, layer_bytes: 4 * GB, measured_at }, { work_bytes: 5 * GB, docker_bytes: 0, layer_bytes: 3 * GB, measured_at }, undefined]);
    const rows = (await readFile(join(root, "storage", "storage-2026-12-21.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; items?: { name: string; bytes: number }[] });
    const items = Object.fromEntries((rows.find((r) => r.type === "breakdown")?.items ?? []).map((item) => [item.name, item.bytes]));
    expect(items).toEqual({
      "docker:Images": 9 * GB,
      "docker:Containers": 8 * GB,
      "docker:Local Volumes": 57 * GB,
      "docker:Build Cache": 2 * GB,
      "nd:images": 6 * GB,
      "nd:volumes": 55 * GB,
      "nd:containers": 7_010_000_000,
      [`session:${SES_A}:work`]: 20 * GB,
      [`session:${SES_A}:docker`]: 30 * GB,
      [`session:${SES_A}:layer`]: 4 * GB,
      [`session:${SES_B}:work`]: 5 * GB,
      [`session:${SES_B}:layer`]: 3 * GB,
      [`session:${SES_A}:tmp`]: 3906250 * 1024,
      [`session:${SES_A}:build_cache`]: 15_460_000_000,
      outside: 405 * GB - 76 * GB,
    });
    expect(calls.some((c) => c.join(" ").includes(`nd-${SES_B}`))).toBe(false);
  });

  it("ハートビートには、段階・空き・見込み・内訳の上位と PC の Docker のビルドキャッシュを載せ、まだ測っていなければ載せない", async () => {
    const monitor = monitorOf();
    expect(monitor.report()).toBeNull();
    await monitor.tick();
    expect(monitor.report()).toEqual({
      stage: "attention",
      reasons: ["free"],
      kind: "docker_desktop_linux",
      free_bytes: 55 * GB,
      total_bytes: 460 * GB,
      forecast_seconds: null,
      top: [
        { name: "outside", bytes: 329 * GB },
        { name: "docker:Local Volumes", bytes: 57 * GB },
        { name: "nd:volumes", bytes: 55 * GB },
        { name: `session:${SES_A}:docker`, bytes: 30 * GB },
        // 大きい順では 5 件に入らなくても、PC の Docker のビルドキャッシュの量はいつも載せる（#2042）
        { name: "docker:Build Cache", bytes: 2 * GB },
      ],
      // 推移の記録の内訳は 15 件で、上位の 5 件のほかを残りと数える（#3688）
      top_remaining: 10,
      measured_at: new Date(T0).toISOString(),
    });
    expect(monitor.causes()).toMatchObject({ items: [{ name: "outside" }, { name: "docker:Local Volumes" }, { name: "nd:volumes" }], remaining: 12 });
  });

  it("NDF へ渡す PC 本体の空きは、測ってから 15 分の間だけ出す", async () => {
    const monitor = monitorOf();
    expect(monitor.hostDisk()).toBeNull();
    await monitor.tick();
    expect(monitor.hostDisk()).toEqual({ free_bytes: 55 * GB, measured_at: new Date(T0).toISOString(), kind: "docker_desktop_linux" });
    now = T0 + 16 * MIN;
    expect(monitor.hostDisk()).toBeNull();
  });

  it("動いているセッションの自分の分の共有ディレクトリへ、NDF が読む形（free_bytes）で書き、古くなったら消す", async () => {
    const files = new Map<string, string>();
    const placeOf = (id: string, broken = false): SessionPlace => ({
      container_id: id as SessionPlace["container_id"],
      run: (command) => async (args, opts) => {
        if (broken) return { code: 1, stdout: "", stderr: "" };
        if (command === "sh") files.set(args[3] ?? "", opts?.input ?? "");
        if (command === "rm") files.delete(args[1] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const disk = { free_bytes: 55 * GB, measured_at: new Date(T0).toISOString(), kind: "docker_engine_linux" as const };
    expect(await deliverHostDisk([placeOf(SES_A), placeOf(SES_B, true)], disk)).toBe(1);
    const path = `/nd-relay/${SES_A}/host-disk.json`;
    expect(JSON.parse(files.get(path) ?? "null")).toMatchObject({ free_bytes: 55 * GB });
    expect(await deliverHostDisk([placeOf(SES_A)], null)).toBe(0);
    expect(files.has(path)).toBe(false);
  });
});

describe("ローカル検証環境の内訳", () => {
  const ENV = "dev.nd-factory.local-env";
  const at = (time: string): string => `2026-12-20 ${time} +0000 UTC`;
  const volume = (env: string, kind: string, Size: string) => ({ Name: `${env}-${kind}`, Labels: `${ENV}.kind=${kind},${ENV}=${env}`, Size });
  const cache = (ID: string, time: string, over: object = {}) => ({ ID, Size: "100MB", Shared: "false", CreatedAt: at(time), LastUsedAt: at(time), ...over });
  // shop は組み立てたイメージを使って動いていて、blog は止まってボリュームだけが残っている
  const withEnvs = {
    Images: [
      { ID: "sha256:built", UniqueSize: "1GB", SharedSize: "350MB" },
      { ID: "sha256:postgres", UniqueSize: "700MB", SharedSize: "0B" },
      { ID: "sha256:unused", UniqueSize: "900MB", SharedSize: "0B" },
    ],
    Containers: [{ Names: "nd-env_shop_web", Labels: `${ENV}=shop`, State: "running", Size: "50MB (virtual 1GB)" }],
    Volumes: [volume("shop", "data", "2GB"), volume("shop", "cache", "300MB"), volume("shop", "code", "80MB"), volume("blog", "data", "6GB"), { Name: "pgdata", Labels: "", Size: "2GB" }],
    // 後ろの 2 つは、イメージと中身を共有する記録と、利用者の組み立てと重なった記録
    BuildCache: [cache("own", "01:00:05"), cache("shared", "01:00:06", { Shared: "true" }), cache("overlapped", "02:00:05")],
  };
  const builds = [
    { StartedAt: "2026-12-20T01:00:00Z", CompletedAt: "2026-12-20T01:00:10Z", Labels: [{ Name: ENV, Value: "shop" }] },
    { StartedAt: "2026-12-20T02:00:00Z", CompletedAt: "2026-12-20T02:00:10Z", Labels: [{ Name: ENV, Value: "shop" }] },
    { StartedAt: "2026-12-20T02:00:00Z", CompletedAt: "2026-12-20T02:00:10Z", Labels: null },
  ];
  const out = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  /** `docker` の偽物で 1 時間おきに `times` 回測り、最後の内訳の検証環境の行とほかの行、打ったコマンド、警告のログを返す。fails で始まるコマンドは失敗する。`before` は、測る前に何回目か（0 から）を渡して呼ぶ */
  const measured = async (df: object, fails = "never", times = 1, before: (round: number) => Promise<void> = async () => undefined) => {
    let now = T0;
    const calls: string[] = [];
    const warned: unknown[] = [];
    const docker: CommandRunner = async (args) => {
      const text = args.join(" ");
      calls.push(text);
      if (text.startsWith(fails)) return { code: 1, stdout: "", stderr: "no" };
      if (args[0] === "info") return out(JSON.stringify({ OperatingSystem: "Docker Desktop", DockerRootDir: "/var/lib/docker" }));
      if (text.startsWith("system df --verbose")) return out(JSON.stringify(df));
      if (text.startsWith("system df")) return out(JSON.stringify({ Type: "Images", Size: "9GB" }));
      if (text.startsWith("image ls") && text.includes(`label=${ENV}`)) return out(df === withEnvs ? "sha256:built\n" : "");
      if (text.startsWith("image inspect")) return out("sha256:built shop\n");
      if (text.startsWith("buildx history ls")) return out("0\n1\n2\n");
      if (text.startsWith("buildx history inspect")) return out(JSON.stringify(builds[Number(args.at(-1))]));
      return out("");
    };
    const monitor = createStorageMonitor({
      dir: root,
      io: { platform: "linux", home: "/home/u", env: {}, exec: async () => ({ code: 1, output: "" }) },
      docker,
      now: () => now,
      logger: { info: () => undefined, warn: (event, fields) => void warned.push([event, fields]) },
      procVersion: async () => "Linux version 6.8.0-generic",
      statfs: async () => ({ bavail: (400 * GB) / 4096, bsize: 4096, blocks: (460 * GB) / 4096 }),
    });
    for (let round = 0; round < times; round += 1) {
      now = T0 + round * HOUR;
      await before(round);
      await monitor.tick();
    }
    const rows = (await readFile(join(root, "storage", "storage-2026-12-21.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; items?: { name: string; bytes: number }[] });
    const items = rows.findLast((row) => row.type === "breakdown")?.items ?? [];
    const rowsOf = (isEnv: boolean) => Object.fromEntries(items.filter(({ name }) => name.startsWith("local_env:") === isEnv).map(({ name, bytes }) => [name, bytes]));
    return { envs: rowsOf(true), others: rowsOf(false), top: monitor.report()?.top.map(({ name }) => name), calls, warned };
  };

  it("検証環境ごとに、データと作り直せるもの（イメージ・ビルドキャッシュ・コードの写し・caches・書き込みの層）を分けて残し、上位に載せる", async () => {
    const { envs, top, warned } = await measured(withEnvs);
    expect(envs).toEqual({
      "local_env:shop:data": 2 * GB,
      "local_env:shop:rebuildable": 1000e6 + 100e6 + 300e6 + 80e6 + 50e6,
      "local_env:blog:data": 6 * GB,
    });
    expect(top).toContain("local_env:blog:data");
    expect(warned).toEqual([]);
  });

  it.each([
    ["組み立ての履歴", "buildx history", 1430e6],
    ["イメージ", "image", 430e6],
  ])("%sを読めなくても、読めた分は残し、読めないことをログに残す", async (_, fails, rebuildable) => {
    const { envs, warned } = await measured(withEnvs, fails);
    expect(envs).toMatchObject({ "local_env:shop:data": 2 * GB, "local_env:shop:rebuildable": rebuildable });
    expect(warned).toEqual([["storage_local_env_unreadable", { reason: "docker_failed" }]]);
  });

  it("検証環境が 1 つも無ければ行を出さず、組み立ての履歴も読まない", async () => {
    const { envs, calls, warned } = await measured({ ...withEnvs, Containers: [], Volumes: [{ Name: "pgdata", Labels: "", Size: "2GB" }] });
    expect(envs).toEqual({});
    expect(warned).toEqual([]);
    expect(calls.filter((call) => call.startsWith("buildx"))).toEqual([]);
  });

  describe("取ってきたイメージ（#3948）", () => {
    const LEDGER = "local-env-storage.json";
    const RECORDS = "local-envs.json";
    const web = { dockerfile: "Dockerfile", port: 3000 };
    const db = { image: "postgres:17" };
    const record = (name: string, services: object) => ({
      name,
      project_id: "prj_0190a0b0-0000-7000-8000-000000000001",
      phase: "stopped",
      reason: null,
      definition: { version: 1, open: "web", services },
      started_at: 0,
      used_at: 0,
      gate_started_at: null,
      code_at: null,
      memory_mb: null,
    });
    const image = (ref: string, id: string) => ({ ref, id: `sha256:${id}`, added_at: 0 });
    const write = async (file: string, content: unknown): Promise<void> => await writeFile(join(root, file), typeof content === "string" ? content : JSON.stringify(content));
    const withoutPulled = { "local_env:shop:data": 2 * GB, "local_env:shop:rebuildable": 1530e6, "local_env:blog:data": 6 * GB };

    it("ほかと共有しない分を、使う検証環境のすべての作り直せるものに足し、ほかの行は変えない。組み立てたイメージは 1 回だけ、使う検証環境の無いイメージはどこにも数えない", async () => {
      const before = await measured(withEnvs);
      expect(before.envs).toEqual(withoutPulled);
      await rm(join(root, "storage"), { recursive: true });

      await write(LEDGER, { images: [image("postgres:17", "postgres"), image("nd-local-env/shop:web", "built"), image("node:22", "unused")], build_cache: {} });
      await write(RECORDS, [record("shop", { web, db }), record("blog", { web: { image: "node:24", port: 3000 }, db })]);
      const { envs, others, warned } = await measured(withEnvs);
      expect(envs).toEqual({ ...withoutPulled, "local_env:shop:rebuildable": 1530e6 + 700e6, "local_env:blog:rebuildable": 700e6 });
      expect(others).toEqual(before.others);
      expect(others).toMatchObject({ "docker:Images": 9 * GB, outside: expect.any(Number) as number });
      expect(warned).toEqual([]);
    });

    it.each([
      ["台帳", LEDGER, RECORDS],
      ["覚え書き", RECORDS, LEDGER],
    ])("%sのファイルがあるのに読めなければ、内訳は今までどおり出し、読めるようになるまで 1 回だけログに残す", async (_, broken, intact) => {
      const good: Record<string, unknown> = { [LEDGER]: { images: [image("postgres:17", "postgres")], build_cache: {} }, [RECORDS]: [record("shop", { web, db })] };
      await write(intact, good[intact]);
      const warning = ["storage_local_env_unreadable", { reason: "error" }];
      const twice = await measured(withEnvs, "never", 2, async () => await write(broken, "{"));
      expect(twice.envs).toEqual(withoutPulled);
      expect(twice.others).toMatchObject({ "docker:Images": 9 * GB });
      expect(twice.warned).toEqual([warning]);
      await rm(join(root, "storage"), { recursive: true });

      // 2 回目だけ読めると、3 回目に読めなくなったときにもう 1 回残す
      const again = await measured(withEnvs, "never", 3, async (round) => await write(broken, round === 1 ? good[broken] : "{"));
      expect(again.warned).toEqual([warning, warning]);
    });

    it("台帳のファイルが無いだけなら、内訳は今までどおり出し、ログに残さない", async () => {
      await write(RECORDS, [record("shop", { web, db })]);
      const { envs, warned } = await measured(withEnvs);
      expect(envs).toEqual(withoutPulled);
      expect(warned).toEqual([]);
    });
  });
});
