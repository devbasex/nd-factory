import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StopMark } from "../src/pc-stops.ts";
import type { PowerWatchDeps } from "../src/power-watch.ts";
import type { RunBase } from "../src/run/base.ts";
import { createStorage, type StorageDeps } from "../src/run/storage.ts";
import type { ReserveKeeper, ReserveKeeperDeps } from "../src/storage-recovery.ts";

// NOTE: 現状固定。createStorage を役目ごとに分けるリファクタリングの前に、今の出力を記録した（#3428）。期待値の根拠は今の実装の出力である

const START = Date.parse("2026-12-01T00:00:00.000Z");
const NO_DOCKER = async () => ({ code: 1, stdout: "", stderr: "" });
let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-run-storage-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup({ missing = false, sessions = [{ session_id: "ses_1", state: "running" }, { session_id: "ses_2", state: "stopped" }] as readonly { session_id: string; state: string }[] | null } = {}) {
  const seen = { wakes: 0, nowMs: START, interrupted: [] as (readonly string[])[], power: null as Pick<PowerWatchDeps, "onEvent" | "onSlept"> | null, powerStopped: false, keeperDeps: null as ReserveKeeperDeps | null };
  const keeper: ReserveKeeper = { tick: async () => undefined, allowed: () => true, hostState: (state) => state, reserveMissing: () => missing, reserveUnplaceable: () => false, dockerStopped: () => false };
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const base = {
    dir,
    io: { platform: "linux", env: {}, home: dir },
    machineId: "mch_1",
    now: () => seen.nowMs,
    sleep: async () => undefined,
    signal: undefined,
    waker: { wake: () => void seen.wakes++ },
    log: () => undefined,
    logger,
    deps: {
      reserveKeeper: (deps: ReserveKeeperDeps) => {
        seen.keeperDeps = deps;
        return keeper;
      },
      powerWatch: (watch: Pick<PowerWatchDeps, "onEvent" | "onSlept">) => {
        seen.power = watch;
        return () => {
          seen.powerStopped = true;
        };
      },
    },
  } as unknown as RunBase;
  const reserve: StorageDeps["reserve"] = { keeper: null };
  const storage = createStorage(base, {
    rawDocker: NO_DOCKER,
    docker: NO_DOCKER,
    sessions: { manager: { state: async () => ({ sessions }), cleanup: async () => undefined } } as unknown as StorageDeps["sessions"],
    reserve,
    lastHeartbeatAtMs: () => null,
    sendToOrganizer: async () => false,
    cleanLocalEnvs: async () => true,
    onInterrupted: (ids) => void seen.interrupted.push(ids),
  });
  return { storage, seen, reserve, keeper };
}

const body = (over: Partial<HeartbeatRequest>) => over as HeartbeatRequest;
const stopMark = (phase: string) => ({ phase }) as unknown as StopMark;

describe("createStorage のハートビートの欄（現状固定）", () => {
  it("知らせるものが無ければ何も載せず、持ち主の言語が分からないと分かったら求め、受け取ると載せない", async () => {
    const { storage } = setup();
    expect(storage.fields(null, [])).toEqual({});
    await storage.replied(body({}), { storage_acknowledged: "low" } as never, null);
    expect(storage.fields(null, [])).toEqual({ owner_wanted: true });
    await storage.replied(body({}), { owner: { language: "ja", machine_name: "pc" } } as never, null);
    expect(storage.fields(null, [])).toEqual({});
    expect(storage.report()).toEqual({});
    expect(storage.stage()).toBeNull();
  });

  it("予備タンクが無いことと、推移の記録を載せる", () => {
    const lines = [{ type: "asleep" }] as never;
    expect(setup({ missing: true }).storage.fields(null, lines)).toEqual({ reserve_missing: true, storage_log: lines });
  });

  it("休ませた印は電源の知らせより先に見て、起こしている間は見ない", () => {
    const { storage, seen } = setup();
    storage.watchPower();
    void seen.power!.onEvent("sleep");
    expect(storage.fields(stopMark("stopped"), [])).toMatchObject({ offline_reason: "user_stopped" });
    expect(storage.fields(stopMark("starting"), [])).toMatchObject({ offline_reason: "sleep" });
  });
});

describe("createStorage の止まる理由（現状固定）", () => {
  it("受けると起こして載せ、同じ理由がサーバーに届くまで待たせる", async () => {
    const { storage, seen } = setup();
    expect(storage.watchesPower()).toBe(false);
    storage.watchPower();
    expect([storage.watchesPower(), storage.area.unreported?.()]).toEqual([true, false]);
    let released = false;
    const waiting = seen.power!.onEvent("sleep").then(() => (released = true));
    expect([seen.wakes, storage.area.unreported?.()]).toEqual([1, true]);
    await storage.replied(body({ offline_reason: "shutdown" }), undefined, null);
    expect([released, storage.area.unreported?.()]).toEqual([false, true]);
    await storage.replied(body({ offline_reason: "sleep" }), undefined, null);
    await waiting;
    expect([storage.area.unreported?.(), storage.fields(null, [])]).toEqual([false, {}]);
  });

  it("60 秒を過ぎた理由は載せないが、待ちは解かない", () => {
    const { storage, seen } = setup();
    storage.watchPower();
    void seen.power!.onEvent("sleep");
    seen.nowMs += 59_999;
    expect(storage.fields(null, [])).toMatchObject({ offline_reason: "sleep" });
    seen.nowMs += 1;
    expect(storage.fields(null, [])).not.toHaveProperty("offline_reason");
    expect(storage.area.unreported?.()).toBe(true);
  });

  it("次の知らせが来るか終えると、前の待ちを解く。終えると見張りも止める", async () => {
    const { storage, seen } = setup();
    storage.watchPower();
    const first = seen.power!.onEvent("sleep");
    const second = seen.power!.onEvent("shutdown");
    await first;
    expect(storage.fields(null, [])).toMatchObject({ offline_reason: "shutdown" });
    storage.close();
    await second;
    expect([seen.powerStopped, storage.area.unreported?.()]).toEqual([true, false]);
  });
});

describe("createStorage の予備タンクの口（現状固定）", () => {
  it("作った見張りを入れ、動いているセッションだけを渡し、再開を頼まれたら知らせて起こす", async () => {
    const { storage, seen, reserve, keeper } = setup();
    expect([reserve.keeper, storage.keeper]).toEqual([keeper, keeper]);
    expect(await seen.keeperDeps!.runningSessions()).toEqual(["ses_1"]);
    expect(await seen.keeperDeps!.dockerAlive()).toBe(false);
    expect(await seen.keeperDeps!.userStopped()).toBe(false);
    expect(storage.area.due?.()).toEqual({ resumesDue: false });
    await seen.keeperDeps!.resume(["ses_1"]);
    expect([seen.interrupted, seen.wakes, storage.area.due?.()]).toEqual([[["ses_1"]], 1, { resumesDue: true }]);
  });

  it("Docker に聞けなければ、動いているセッションは分からない（null）とする", async () => {
    expect(await setup({ sessions: null }).seen.keeperDeps!.runningSessions()).toBeNull();
  });
});
