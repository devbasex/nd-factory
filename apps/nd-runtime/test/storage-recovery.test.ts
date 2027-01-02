import { describe, expect, it } from "vitest";
import type { CommandRunner, StreamRunner } from "../src/command.ts";
import type { StorageTarget } from "../src/storage-target.ts";
import { createDockerHost, createReserveKeeper, createSessionResumes, guardDocker, guardStream, type ReserveKeeper, startLimitOf, startsContainer } from "../src/storage-recovery.ts";
import type { Reserve } from "../src/storage-reserve.ts";

// 予備タンクが無い間の判定と、満杯で Docker が止まったときの復旧（#1715。docs/nd-factory/disk-space.md の「予備タンクが無い間」「Docker が止まったときの復旧」）

const GB = 1_000_000_000;
const MIN = 60_000;
const TARGET: StorageTarget = { kind: "docker_desktop_mac", paths: ["/data"], vdisk: null, estimated: false, windowsDriveUnreadable: false };

type WorldOptions = {
  free: number;
  reserve?: boolean;
  desktop?: boolean | null;
  /** Docker を起こし直したら応えるようになるか */
  restartWorks?: boolean;
  /** 片付けで空く量 */
  cleanupFrees?: number;
  /** 作っても使用量で確かめられない（スパースファイルなど） */
  sparse?: boolean;
  userStopped?: boolean;
};

/** PC・Docker・予備タンクの偽物。起きたことを順に events に残す */
function world(options: WorldOptions) {
  let clock = Date.parse("2026-12-21T00:00:00.000Z");
  let free = options.free * GB;
  let present = options.reserve ?? false;
  let alive = true;
  const events: string[] = [];
  const allowedAt: Record<string, boolean> = {};
  let keeper: ReserveKeeper | null = null;
  const reserve: Reserve = {
    sizeBytes: 5 * GB,
    verified: async () => present,
    create: async () => {
      free -= 5 * GB;
      if (options.sparse === true) {
        free += 5 * GB;
        return "unverified";
      }
      present = true;
      events.push("reserve_created");
      return "created";
    },
    release: async () => {
      present = false;
      free += 5 * GB;
      events.push("reserve_released");
    },
  };
  keeper = createReserveKeeper({
    reserve,
    measure: async () => ({ target: TARGET, freeBytes: free, totalBytes: 460 * GB, atMs: clock }),
    dockerAlive: async () => alive,
    desktopRunning: async () => (options.desktop === undefined ? true : options.desktop),
    restartDocker: async () => {
      events.push("docker_restart");
      if (options.restartWorks !== false) alive = true;
      return true;
    },
    cleanup: async () => {
      allowedAt["cleanup"] = keeper?.allowed() ?? false;
      events.push("cleanup");
      free += (options.cleanupFrees ?? 0) * GB;
    },
    runningSessions: async () => ["ses_a", "ses_b"],
    resume: async (ids) => {
      allowedAt["resume"] = keeper?.allowed() ?? false;
      events.push(`resume:${ids.join(",")}`);
    },
    userStopped: async () => options.userStopped === true,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const k = keeper;
  return {
    keeper: k,
    events,
    allowedAt,
    /** 1 分進めて 1 回見張る */
    tick: async (): Promise<void> => {
      clock += MIN;
      await k.tick();
    },
    /** 満杯で Docker が止まる */
    fill: (freeGb: number): void => {
      free = freeGb * GB;
      alive = false;
    },
    setFree: (freeGb: number): void => {
      free = freeGb * GB;
    },
    /** 予備タンクのファイルが手で消された */
    dropReserve: (): void => {
      present = false;
    },
  };
}

describe("満杯で Docker が止まったときの復旧", () => {
  it("予備タンクを消して Docker を起こし、片付けてから予備タンクを作り直し、確かめてから止まる前に動いていたセッションを再開する", async () => {
    const w = world({ free: 100, reserve: true, cleanupFrees: 40 });
    await w.tick();
    expect(w.keeper.allowed()).toBe(true);
    w.fill(1);
    // 1 分の間をあけて 3 回続けて応えないまで、消さない
    await w.tick();
    await w.tick();
    expect(w.events).toEqual([]);
    await w.tick();
    expect(w.events).toEqual(["reserve_released", "docker_restart", "cleanup", "reserve_created", "resume:ses_a,ses_b"]);
    // 片付けの間は通常のコンテナを動かさず、再開するのは予備タンクを確かめた後
    expect(w.allowedAt).toEqual({ cleanup: false, resume: true });
    expect(w.keeper.hostState("ready")).toBe("ready");
  });

  it("決めた回数で Docker が起きなければ、止めて「起こせなかった」をフロントに出し、片付けも再開もしない", async () => {
    const w = world({ free: 100, reserve: true, restartWorks: false });
    await w.tick();
    w.fill(1);
    for (let i = 0; i < 3; i += 1) await w.tick();
    expect(w.events).toEqual(["reserve_released", "docker_restart", "docker_restart", "docker_restart"]);
    expect(w.keeper.hostState("docker_unavailable")).toBe("docker_not_restarted");
    expect(w.keeper.allowed()).toBe(false);
    // 予備タンクが無い知らせを出す（#1763）
    expect(w.keeper.reserveMissing()).toBe(true);
    // 止めた後は、起こし直しを繰り返さない
    await w.tick();
    expect(w.events.filter((e) => e === "docker_restart")).toHaveLength(3);
  });

  it("予備タンクを作り直しても使用量で確かめられなければ、セッションを再開せず、通常のコンテナも動かさない", async () => {
    const sparse = world({ free: 100, reserve: true, cleanupFrees: 40, sparse: true });
    await sparse.tick();
    sparse.fill(1);
    for (let i = 0; i < 3; i += 1) await sparse.tick();
    expect(sparse.events).toEqual(["reserve_released", "docker_restart", "cleanup"]);
    expect(sparse.keeper.allowed()).toBe(false);
    expect(sparse.keeper.hostState("ready")).toBe("storage_reserving");
  });

  it("利用者が Docker を終えた・空きがある・利用者が止めている間は、予備タンクを消さず Docker も起こさない", async () => {
    const cases: [WorldOptions, number][] = [
      [{ free: 100, reserve: true, desktop: false }, 1],
      [{ free: 100, reserve: true }, 50],
      [{ free: 100, reserve: true, userStopped: true }, 1],
    ];
    for (const [options, freeAfter] of cases) {
      const w = world(options);
      await w.tick();
      w.fill(freeAfter);
      for (let i = 0; i < 4; i += 1) await w.tick();
      expect(w.events).toEqual([]);
      expect(w.keeper.hostState("docker_unavailable")).toBe("docker_unavailable");
      // Docker が止まっていることは知らせるが、予備タンクが無いとはしない（#1763）
      expect([w.keeper.dockerStopped(), w.keeper.reserveMissing()]).toEqual([true, false]);
    }
  });
});

describe("止まる前に動いていたセッションの再開の依頼", () => {
  const of = (id: string, state: "running" | "stopped") => ({ session_id: id, state });

  it("Docker を使えて止まっていると分かった回にだけ頼み、済んだと返るまで持つ", () => {
    const resumes = createSessionResumes();
    expect(resumes.due()).toBe(false);
    resumes.ask(["ses_a", "ses_b"]);
    expect(resumes.due()).toBe(true);
    expect(resumes.next(undefined)).toEqual([]);
    expect(resumes.due()).toBe(false);
    expect(resumes.next({ state: "storage_reserving", sessions: [of("ses_a", "stopped")] })).toEqual([]);
    const both = { state: "ready" as const, sessions: [of("ses_a", "stopped"), of("ses_b", "stopped")] };
    expect(resumes.next(both)).toEqual(["ses_a", "ses_b"]);
    resumes.settled(["ses_a"]);
    expect(resumes.next(both)).toEqual(["ses_b"]);
  });

  it("もう動いているか、消えたセッションは頼まずに忘れる", () => {
    const resumes = createSessionResumes();
    resumes.ask(["ses_a", "ses_b", "ses_c"]);
    expect(resumes.next({ state: "ready", sessions: [of("ses_a", "running"), of("ses_c", "stopped")] })).toEqual(["ses_c"]);
    expect(resumes.next({ state: "ready", sessions: [of("ses_a", "stopped"), of("ses_c", "stopped")] })).toEqual(["ses_c"]);
  });
});

describe("予備タンクが無い間", () => {
  it("初めての PC で空きが足りない間は、3 回片付けて待ち、通常のコンテナを動かさない。空きが戻れば作ってから許す", async () => {
    const w = world({ free: 25 });
    // 確かめる前は、予備タンクが無いと知らせない（#1763）
    expect(w.keeper.reserveMissing()).toBe(false);
    await w.tick();
    expect(w.events).toEqual(["cleanup", "cleanup", "cleanup"]);
    expect(w.keeper.allowed()).toBe(false);
    expect(w.keeper.hostState("ready")).toBe("storage_reserving");
    expect(w.keeper.reserveMissing()).toBe(true);
    w.setFree(40);
    await w.tick();
    expect(w.events.at(-1)).toBe("reserve_created");
    expect(w.keeper.allowed()).toBe(true);
    expect(w.keeper.reserveMissing()).toBe(false);
  });

  it("置いた予備タンクが消えたら、作り直すまで通常のコンテナを動かさない", async () => {
    const w = world({ free: 25, reserve: true });
    await w.tick();
    expect(w.keeper.allowed()).toBe(true);
    w.dropReserve();
    await w.tick();
    expect(w.keeper.allowed()).toBe(false);
    expect(w.keeper.hostState("ready")).toBe("storage_reserving");
  });
});

describe("コンテナを起こす入口の判定", () => {
  const calls: string[][] = [];
  const runner: CommandRunner = async (args) => {
    calls.push([...args]);
    return { code: 0, stdout: "", stderr: "" };
  };

  it("コンテナを起こす引数（run・start・restart・unpause と container の形）だけを止め、片付けと読み取りは通す", async () => {
    let open = false;
    const docker = guardDocker(runner, () => open);
    for (const args of [["run", "--rm", "img"], ["start", "nd-ses_a"], ["container", "start", "c"], ["restart", "c"], ["unpause", "c"]]) {
      await expect(docker(args)).rejects.toMatchObject({ code: "STORAGE_RESERVING" });
    }
    for (const args of [["rmi", "img"], ["builder", "prune"], ["rm", "c"], ["exec", "c", "ls"], ["update", "--restart", "no", "c"], ["info"]]) await docker(args);
    expect(calls.map((c) => c[0])).toEqual(["rmi", "builder", "rm", "exec", "update", "info"]);
    open = true;
    await docker(["start", "nd-ses_a"]);
    expect(calls.at(-1)).toEqual(["start", "nd-ses_a"]);
    expect(startsContainer(["container", "inspect", "c"])).toBe(false);
  });

  it("ログインの流す実行器も、起こせない間はコンテナを起こさない", async () => {
    let started = 0;
    const stream: StreamRunner = () => {
      started += 1;
      return { onOutput: () => undefined, write: () => undefined, kill: () => undefined, exited: Promise.resolve(0) };
    };
    await expect(guardStream(stream, () => false)(["run", "-i", "img"]).exited).rejects.toMatchObject({ code: "STORAGE_RESERVING" });
    expect(started).toBe(0);
    expect(await guardStream(stream, () => true)(["run", "-i", "img"]).exited).toBe(0);
  });
});

describe("Docker Desktop を見て起こす", () => {
  it("macOS はアプリのプロセスを見て、Docker Desktop の CLI が無ければアプリを開く。Linux の Docker Engine は起こさない", async () => {
    const ran: string[] = [];
    const host = createDockerHost("darwin", async (command, args) => {
      ran.push([command, ...args].join(" "));
      return command === "docker" ? 1 : 0;
    });
    expect(await host.desktopRunning("docker_desktop_mac")).toBe(true);
    expect(await host.restartDocker("docker_desktop_mac")).toBe(true);
    expect(ran).toEqual(["pgrep -x com.docker.backend", "docker desktop restart", "open -a Docker"]);
    expect(await host.desktopRunning("docker_engine_linux")).toBeNull();
    expect(await host.restartDocker("docker_engine_linux")).toBe(false);
  });
});

describe("始める指示をストレージの上限で始められなかったときの判定（#4264。detail/storage-reserve.md の「ストレージの上限で始められないとき」）", () => {
  const reading = (freeGb: number) => ({ target: TARGET, freeBytes: freeGb * GB, totalBytes: 460 * GB, atMs: 0 });
  const limitOf = (w: ReturnType<typeof world>, freeGb: number) => startLimitOf("storage_reserving", reading(freeGb), w.keeper);

  // 停止の下限は 20 GB で、抜けるにはさらに 5 GB 要る
  it.each([
    [24, { capacity: { now: 436, limit: 435, unit: "GB", reduce: "remove" } }],
    [25, { waiting: true }],
  ])("停止の段階で空きが %d GB なら、抜けるのに要る空きがあるかで分ける", (freeGb, expected) => {
    expect(startLimitOf("storage_low", reading(freeGb), world({ free: freeGb }).keeper)).toEqual(expected);
  });

  it("予備タンクを確かめる前は待たせ、片付けても足りずに諦めたら、今の値・上限・減らし方を返す。空きが戻れば、作り直すのを待たせる", async () => {
    const w = world({ free: 25 });
    expect(limitOf(w, 25)).toEqual({ waiting: true });
    await w.tick();
    // 停止の下限 20 GB・余裕 5 GB・予備タンク 5 GB を残す
    expect(limitOf(w, 25)).toEqual({ capacity: { now: 435, limit: 430, unit: "GB", reduce: "remove" } });
    expect(limitOf(w, 30)).toEqual({ waiting: true });
  });

  it("空きは足りるのに予備タンクを置けない間は、どちらとも言わない。足りなくなれば、足りないことを返す", async () => {
    const w = world({ free: 100, sparse: true });
    await w.tick();
    expect(limitOf(w, 100)).toBeNull();
    w.setFree(10);
    await w.tick();
    expect(limitOf(w, 10)).toMatchObject({ capacity: { reduce: "remove" } });
  });

  it.each(["storage_low", "storage_reserving"] as const)("空きを測れなければ、どちらとも言わない（%s）", (code) => {
    expect(startLimitOf(code, null, world({ free: 1 }).keeper)).toBeNull();
  });
});
