import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JWK } from "jose";
import { SEND_AT_FILE } from "../../src/client.ts";
import { createCollectorContext } from "../../src/collect.ts";
import { createDeviceKey } from "../../src/keystore.ts";
import type { RuntimeLogger } from "../../src/logs.ts";
import { createLogger } from "@nd-factory/core/log";
import { runCommand, type RunDeps } from "../../src/run.ts";
import type { ReserveKeeper } from "../../src/storage-recovery.ts";
import { readState, writeState, type RuntimeState } from "../../src/state.ts";
import { fakeIo, MACHINE_ID, TOKEN, type FakeIo } from "../support.ts";
import { createFakeClock, type FakeClock } from "./clock.ts";
import { startMachineServer, type MachineServer, type MachineServerOptions } from "./machine-server.ts";
import { fakeDocker, makeContainer, type FakeDocker } from "./collector.ts";
import type { FakeHome } from "./sessions.ts";

/** 予備タンクを確かめた後の見張り。予備タンクを扱わないテストは、通常のコンテナをいつも起こせる */
const OPEN_RESERVE: ReserveKeeper = { tick: async () => undefined, allowed: () => true, hostState: (docker) => docker, reserveMissing: () => false, reserveUnplaceable: () => false, dockerStopped: () => false };

// `run` を、一時のディレクトリ・偽の HTTP のサーバー・手で進める時計で動かす道具。
// 待ちは時計の上でだけ起こり、次に解ける待ちの時刻へ時計を飛ばして進める（何十秒もの間隔を、本物の待ちなしで試す）

export const START_MS = Date.parse("2026-12-10T01:00:00Z");

/** 会話の置き場にする開発コンテナの ID（Docker のコンテナの ID は `d1`） */
export const CONTAINER_ID = "c1";

export type Harness = {
  root: string;
  dir: string;
  jwk: JWK;
  fake: FakeHome;
  /** 既定の偽の docker。動いている開発コンテナは `c1` だけ */
  docker: FakeDocker;
  server: MachineServer;
  clock: FakeClock;
  io: FakeIo;
  /** 要求を受けた時計の時刻（`server.paths` と同じ順） */
  times: number[];
  start(deps?: Partial<RunDeps>): void;
  /** 止める合図を送り、終了コードを返す */
  stop(): Promise<number>;
  /** `run` が自分で終わるのを待つ */
  finished(): Promise<number>;
  /** 条件が成り立つまで、時計を次の待ちの時刻へ飛ばして進める。成り立たなければ投げる。`strideMs` は `runFor` と同じ */
  runUntil(condition: () => boolean, maxSteps?: number, strideMs?: number): Promise<void>;
  /**
   * 時計を `ms` だけ進める（間の待ちを順に解く）。1 歩ごとに本物の時間で落ち着きを待つので、`run` が数秒ごとに起きる長い区間は歩数だけ遅くなる。
   * 途中の 1 回ごとを見ない区間は、`strideMs` で 1 歩に進める長さの下限を渡して歩数を減らす。時計の飛び（スリープ）とみなされない 180 秒未満にする
   */
  runFor(ms: number, strideMs?: number): Promise<void>;
  /** 要求が落ち着く（`run` が待ちに入る）まで、本物の時間で待つ */
  settle(): Promise<void>;
  /** これから `run` を起こす通知（`wake`）を送る印。届いた `run` が次の待ちに入るまで、時計を進めない。待ちに入っている間に、送る直前で呼ぶ */
  expectWake(): void;
  cleanup(): Promise<void>;
};

/**
 * 一時のディレクトリの置き場。`run` は回ごとに状態のファイルを fsync で書くので、実ディスクに置くと、並んで走るほかのテストの
 * 書き込みでディスクが詰まったときに何秒も止まる。テストの共通の準備（tools/test/support/temp-root.ts）がメモリの上に作った置き場が
 * あればそこを使う（無い OS では、ふつうの一時ディレクトリ）
 */
const scratchBase = (): string => process.env.ND_TEST_MEMORY_DIR ?? tmpdir();

/** 落ち着いたとみなすまでに、何も動いていないことを続けて見る、イベントループの回数 */
const QUIET_TURNS = 10;

/** ファイルの読み書き・子プロセス・送信の途中のものが残っているか。残る間は、本物の時間を決め打ちで待たずに終わりを待つ */
export const inFlight = (): boolean => process.getActiveResourcesInfo().some((name) => /Req|ProcessWrap|ConnectWrap|WriteWrap|ShutdownWrap/.test(name));

export async function createHarness(opts: { server?: MachineServerOptions; state?: Partial<RuntimeState>; sendAt?: "empty" | "missing" } = {}): Promise<Harness> {
  const root = await realpath(await mkdtemp(join(scratchBase(), "nd-runtime-run-")));
  const dir = join(root, "state");
  const clock = createFakeClock(START_MS);
  const times: number[] = [];
  const server = await startMachineServer({ ...opts.server });
  // 受けた時刻を時計で記録する（フェイクのサーバーは時計を知らないので、経路の数が増えたときに今の時刻を足す）
  const jwk = await createDeviceKey("file", dir);
  const volume = join(root, "nd-relay");
  const container = await makeContainer(volume, CONTAINER_ID, { dockerId: "d1" });
  const fake: FakeHome = { home: join(root, "home"), relay: container.dir, projects: container.projects };
  await mkdir(fake.home, { recursive: true });
  // 収集コンテナへ写す配布物
  await writeFile(join(dir, "nd-runtime.mjs"), "export {};\n");
  const docker = fakeDocker(volume, { ps: ["d1 running"] });
  await writeState(dir, {
    api: server.origin,
    token: TOKEN,
    machine_id: MACHINE_ID,
    machine_state: "online",
    key_storage: "file",
    key_jwk: jwk as Record<string, unknown>,
    server_nonce: "server-nonce-0001",
    ...opts.state,
  });
  // 見本の会話は開発コンテナの中にある。フロントからの送信と回答を、持ち主が許したものとする
  await writeFile(join(dir, "dev-containers.json"), JSON.stringify({ added: [], rechecked_at: 0, input: true }));
  if (opts.sendAt !== "missing") await writeFile(join(dir, SEND_AT_FILE), "", { mode: 0o600 });
  const io = fakeIo({ home: fake.home });
  let abort: AbortController | null = null;
  let running: Promise<number> | null = null;

  // `run` が待ちの外で動いている間は真。通知で切り上げた待ちは時計に残るので、待ちの数だけでは `run` が待っているかが分からない。
  // 待ちを登録したら待っている、最後に登録した待ちが解けるか切り上げられたらまた動いている、とみなす。
  // 時計の読み取りでは決めない。`run` が待ちに入った後も裏の処理（開発コンテナの調べなど）が時計を読むので、動いていると取り違えて `settle` が上限まで止まる
  let busy = false;
  let lastSleep = 0;
  const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    lastSleep += 1;
    const id = lastSleep;
    const resumed = (): void => {
      if (id === lastSleep) busy = true;
    };
    busy = false;
    signal?.addEventListener("abort", resumed, { once: true });
    await clock.sleep(ms);
    resumed();
  };

  const noteTimes = (): void => {
    while (times.length < server.paths.length) times.push(clock.now());
  };

  const settle = async (): Promise<void> => {
    let quiet = 0;
    let turns = 0;
    let last = clock.registered();
    const deadline = Date.now() + 5_000;
    while (quiet < QUIET_TURNS) {
      // すぐに落ち着かなければ、終わりを待つ処理に CPU を空けて待つ
      const waiting = quiet === 0 && (turns >= QUIET_TURNS || inFlight());
      turns += 1;
      await new Promise<void>((resolve) => (waiting ? setTimeout(resolve, 1) : setImmediate(resolve)));
      noteTimes();
      const current = clock.registered();
      quiet = !busy && current === last && clock.sleeping() > 0 && !inFlight() ? quiet + 1 : 0;
      last = current;
      if (Date.now() > deadline) return;
    }
  };

  const harness: Harness = {
    root,
    dir,
    jwk,
    fake,
    docker,
    server,
    clock,
    io,
    times,
    start: (deps = {}) => {
      abort = new AbortController();
      busy = true;
      running = runCommand(dir, io.io, {
        version: "0.1.0",
        signal: abort.signal,
        nowMs: clock.now,
        sleep,
        collector: createCollectorContext(docker.run, {}, join(dir, "nd-runtime.mjs")),
        logger: testLogger(io),
        reserveKeeper: OPEN_RESERVE,
        ...deps,
      }).finally(() => {
        busy = false;
      });
    },
    stop: async () => {
      abort?.abort();
      // 待ちを解いて、ループが止める合図を見られるようにする
      clock.advanceTo(clock.now() + 1);
      const code = running === null ? 0 : await running;
      running = null;
      return code;
    },
    finished: async () => {
      const promise = running;
      if (promise === null) return 0;
      const code = await promise;
      running = null;
      return code;
    },
    settle,
    expectWake: () => {
      busy = true;
    },
    runUntil: async (condition, maxSteps = 3_000, strideMs = 1) => {
      for (let step = 0; step < maxSteps; step += 1) {
        await settle();
        if (condition()) return;
        const next = clock.nextAt();
        if (next === null) throw new Error("待ちが無く、条件が成り立たない");
        clock.advanceTo(Math.max(next, clock.now() + strideMs));
      }
      throw new Error("条件が成り立たなかった");
    },
    runFor: async (ms, strideMs = 1) => {
      const target = clock.now() + ms;
      for (let step = 0; step < 3_000 && clock.now() < target; step += 1) {
        await settle();
        const next = clock.nextAt();
        clock.advanceTo(next === null ? target : Math.min(Math.max(next, clock.now() + strideMs), target));
      }
      await settle();
    },
    cleanup: async () => {
      await harness.stop().catch(() => 0);
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
  return harness;
}

/** ログの行を `io.err` へ書くロガー（テストはログの中身を `io.err` で見る） */
export function testLogger(io: FakeIo): RuntimeLogger {
  return { ...createLogger({ request_id: "test", fn: "nd-runtime", endpoint: "run" }, (line) => io.io.err(line)), failed: () => false };
}

export async function readRunState(dir: string): Promise<RuntimeState> {
  const state = await readState(dir);
  if (state === null) throw new Error("状態が無い");
  return state;
}
