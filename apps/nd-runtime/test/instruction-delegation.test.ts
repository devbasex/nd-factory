import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { StartLimit } from "@nd-factory/contracts/rows/local";
import { CHANNEL_PROTOCOL, SESSION_JOBS } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createRuntimeContainer, RUNTIME_CONTAINER, type RuntimeContainer } from "../src/runtime-container.ts";
import { readSessionFiles } from "../src/session-image.ts";
import type { SessionManager, SessionManagerDeps } from "../src/session-containers.ts";
import { createSessionJobs } from "../src/session-jobs.ts";
import { createSessionManager } from "../src/session-manager.ts";
import { sha256Hex } from "../src/tail.ts";
import { fakeDocker, type FakeDocker, NAMES, SES } from "./fixtures/fake-docker.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, replying } from "./fixtures/runtime-container.ts";
import { DONE, instruction, manager as localManager, process, TEAM } from "./fixtures/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { MACHINE_ID } from "./support.ts";

// セッションの指示の処理を nd ランタイムのコンテナの部分に任せ、動かなければ本体で行う（#3535）。
// 偽の Docker の中で本物のコンテナの部分を動かし、本体の本物の決めた操作を通す

useSessionRoot();

const PART = "// コンテナの部分\n";
const refuse = (): Promise<never> => Promise.reject(new Error("使わない"));

type World = {
  readonly m: SessionManager;
  readonly container: RuntimeContainer;
  readonly part: FakePartDocker;
  readonly logs: (readonly [string, unknown])[];
  /** コンテナの部分を置いて開く */
  open(): Promise<void>;
};

const worlds: World[] = [];
let docker: FakeDocker;
/** セッションのコンテナへ打つ `docker` の前に挟む処理 */
let before: (args: readonly string[]) => Promise<void> | void;
beforeEach(() => {
  docker = fakeDocker();
  before = () => undefined;
});
afterEach(async () => {
  for (const { container, part } of worlds.splice(0)) {
    container.close();
    await part.ended();
  }
});

/** 本体を起こす。もう一度呼ぶと、同じ状態ディレクトリとボリュームで起き直した本体になる */
async function boot(over: Partial<SessionManagerDeps> = {}): Promise<World> {
  const volume = join(root, "nd-relay");
  await mkdir(volume, { recursive: true });
  const part = fakePartDocker(volume);
  const logs: [string, unknown][] = [];
  const session: CommandRunner = async (args, opts) => {
    await before(args);
    return await docker.runner(args, opts);
  };
  const isPart = (args: readonly string[]): boolean => args.some((arg) => arg === RUNTIME_CONTAINER || arg.startsWith(`${RUNTIME_CONTAINER}:`) || arg === "nd-runtime-state");
  const container: RuntimeContainer = await createRuntimeContainer({
    ...noOperationTargets,
    dir: root, machineId: MACHINE_ID, version: "2027.101.900", image: "node:24.0.0-alpine",
    docker: async (args, opts) => await (isPart(args) ? part.run(args, opts) : session(args, opts)),
    exec: part.exec,
    maskOf: async (sessionId) => await m.maskOf(sessionId),
    sessionParts: { containersAllowed: () => true, dir: root, bundlePath: join(root, "nd-runtime.mjs"), collectorName: "nd-relay-collector", files: readSessionFiles, published: null, values: () => m.values, instructionParts: () => m.instructionParts },
    startable: async () => true, inUse: () => m.entrusting(), removeCollector: async () => undefined, restoreCollector: async () => undefined, now: Date.now,
    log: (event, facts) => void logs.push([event, facts]),
  });
  const jobs = createSessionJobs({ runnerOf: () => refuse, maskedRunnerOf: () => refuse, sharedRunnerOf: () => refuse, operate: refuse, readRelayFile: async () => null });
  const m = createSessionManager({
    dir: root, machineId: MACHINE_ID, docker: session, operate: container.operate, instructionPart: container.instructions, jobs, collectorName: "nd-relay-collector", collectorReplaced: container.open, bundlePath: join(root, "nd-runtime.mjs"),
    wait: async () => await new Promise((resolve) => setTimeout(resolve, 1)),
    receiveSecrets: async () => [], receiveCloudTokens: async () => true, receiveHandoff: async () => null, forgetCloudTokens: () => undefined, deliverSettings: async () => undefined, onOutOfMemory: () => undefined, onReport: () => undefined,
    onProblem: (reason) => void logs.push(["problem", reason]),
    onStopProgress: (_sessionId, phase) => void logs.push(["stop_progress", phase]),
    ...over,
  });
  const world: World = {
    m, container, part, logs,
    open: async () => {
      await container.update({ version: "2027.101.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(PART));
      await container.keep();
    },
  };
  worlds.push(world);
  return world;
}
async function opened(over?: Partial<SessionManagerDeps>): Promise<World> {
  const world = await boot(over);
  await world.open();
  expect(world.container.open()).toBe(true);
  return world;
}

const give = async (m: SessionManager, i: SessionInstruction): Promise<readonly SessionReport[]> => {
  m.accept([i], [TEAM]);
  await m.idle();
  return m.reports();
};
const state = async (): Promise<{ generations: object; underway: unknown[]; reports: SessionReport[] }> => JSON.parse(await readFile(join(root, "nd-relay-state", "instructions.json"), "utf8")) as never;
/** コンテナとボリュームを変える `docker` */
const changes = (): string[] => docker.calls.filter(([first, second]) => ["create", "start", "stop", "rm", "kill", "pause", "unpause"].includes(String(first)) || (first === "volume" && second !== "inspect")).map((args) => args.join(" "));
/** セッションの手順（session.sh）を打った回数 */
const scripts = (name: string): number => docker.calls.filter((args) => args.some((arg, i) => args[i - 1] === "/opt/nd-session/session.sh" && arg === name)).length;

describe("コンテナの部分に任せる", () => {
  const LIFE: readonly SessionInstruction[] = [instruction(), instruction({ generation: 2, kind: "stop" }), instruction({ generation: 3 }), instruction({ generation: 4, kind: "pause" }), instruction({ generation: 5, kind: "unpause" }), instruction({ generation: 6, kind: "delete", confirmed: null })];

  it("始める・止める・再開・一時停止・削除を、本体の中で行うときと同じ順の docker で行い、同じ結果を知らせる", async () => {
    const own = localManager(docker);
    const expected: SessionReport[] = [];
    for (const i of LIFE) expected.push(...(await process(own, i)));
    const byBody = changes();
    expect(expected.map(({ kind }) => kind)).toEqual(["running", "stopped", "running", "paused", "running", "deleted"]);

    docker = fakeDocker();
    const { m, logs } = await opened();
    const reports: SessionReport[] = [];
    for (const i of LIFE) reports.push(...(await process(m, i)));
    expect(reports).toEqual(expected);
    expect(changes()).toEqual(byBody);
    // 仕事の失敗も、断った操作も無い
    expect(logs.filter(([event]) => event.startsWith("runtime_container_job") || event === "runtime_container_refused" || event === "problem")).toEqual([]);
    expect(logs.filter(([event]) => event === "stop_progress").map(([, phase]) => phase)).toEqual(["received", "stopped"]);
    expect(m.underway()).toEqual([]);
  });

  it("指示の状態をボリュームに置き、送り終えた結果を消す", async () => {
    const { m } = await opened();
    await give(m, instruction());
    await vi.waitFor(async () => expect(await state()).toMatchObject({ generations: { [SES]: 1 }, underway: [], reports: [{ kind: "running" }] }));
    m.sent(m.reports());
    await vi.waitFor(async () => expect(await state()).toEqual({ generations: { [SES]: 1 }, underway: [], reports: [] }));
  });

  it("任せている間は段階が本体に届き、新しい指示が来たら前の指示を打ち切って、後の指示だけを終える", async () => {
    const { m } = await opened();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    before = async (args) => {
      if (args.includes("clone")) {
        reached = true;
        await held;
      }
    };
    m.accept([instruction()], [TEAM]);
    await vi.waitFor(() => expect(reached).toBe(true));
    expect(m.startOf(SES)).toEqual({ step: "repository", running: true });
    expect(m.reports()).toMatchObject([{ kind: "step", step: "repository" }]);
    expect(m.entrusting()).toBe(true);

    m.accept([instruction({ generation: 2, kind: "stop" })], [TEAM]);
    release();
    await m.idle();
    expect(m.reports()).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    expect(scripts("start")).toBe(0);
    expect(docker.containers.get(NAMES.container)?.running).toBe(false);
  });

  it("失敗を、本体の中で行うときと同じ種類で知らせる", async () => {
    const { m } = await opened();
    m.accept([instruction()], []);
    await m.idle();
    expect(m.reports()).toMatchObject([{ ...DONE, kind: "failed", problem: { code: "team_not_enabled" } }]);
    expect(m.startOf(SES)).toMatchObject({ running: false });
  });

  it("ストレージの上限で始められないとき、本体が測った結果を知らせに載せ、本体が読めなければ前の版と同じ形で知らせる（#4264）", async () => {
    const capacity = { now: 436, limit: 435, unit: "GB", reduce: "remove" } as const;
    let limit: StartLimit | null = { capacity };
    const { m } = await opened({ startsStopped: () => true, startLimit: async (code) => (code === "storage_low" ? limit : null) });
    expect(await process(m, instruction())).toMatchObject([{ kind: "failed", problem: { code: "storage_low", text: "", capacity } }]);
    limit = null;
    const [report] = await process(m, instruction({ generation: 2 }));
    expect(report).toHaveProperty("problem", { code: "storage_low", text: "" });
  });

  it("コンテナの部分に渡すのは 2 つのボリュームだけで、Docker のソケット・端末キー・ホストのパスを渡さず、ネットワークも持たせない", async () => {
    const { m, part } = await opened();
    await give(m, instruction());
    const made = part.calls.filter(([command]) => command === "run");
    expect(made).toHaveLength(1);
    const args = made[0]!;
    expect(args.flatMap((arg, i) => (args[i - 1] === "--mount" ? [arg] : []))).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    expect(args.join(" ")).toContain("--network none");
    for (const given of ["-v", "--volume", "--env", "-e", "--env-file", "--privileged", "--device"]) expect(args).not.toContain(given);
    expect(part.calls.flat().join(" ")).not.toMatch(/docker\.sock|device-key|\.key\b/);
    // 入れるファイルは、確かめた配布物だけ
    expect(part.calls.filter(([command]) => command === "cp").map((cp) => cp[1])).toEqual([join(root, "nd-runtime-container.mjs")]);
  });
});

describe("コンテナの部分が動かないとき", () => {
  it("開いていなければ、本体が行う", async () => {
    const { m } = await boot();
    expect(await give(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
  });

  it("名乗りに指示の仕事が無ければ、本体が行う", async () => {
    const asked: string[] = [];
    const world = await boot();
    world.part.agent = replying(Object.keys(SESSION_JOBS), (method) => void asked.push(method));
    await world.open();
    expect(world.container.open()).toBe(true);
    expect(await give(world.m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(asked).toEqual(["collect"]);
  });

  it("途中で切れたら、頼まれていた操作が終わってから本体が引き取り、開き直した後に同じ指示が届いても行わない", async () => {
    const { m, container, part, open } = await opened();
    await process(m, instruction());
    docker.calls.length = 0;

    /** 止める操作の途中で切る。切れた後も、打ち始めた `docker stop` はしばらく続く */
    let stops = 0;
    let running = 0;
    before = async (args) => {
      if (args[0] !== "stop") return;
      expect((running += 1)).toBe(1);
      stops += 1;
      if (stops === 1) part.cut();
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
    };
    const stop = instruction({ generation: 2, kind: "stop" });
    expect(await give(m, stop)).toMatchObject([{ generation: 2, kind: "stopped" }]);
    // 先の操作で止まっていれば、引き取った本体は打たない
    expect(stops).toBe(1);
    m.sent(m.reports());

    await open();
    expect(container.open()).toBe(true);
    docker.calls.length = 0;
    expect(await give(m, stop)).toEqual([]);
    expect(changes()).toEqual([]);
    expect(scripts("stop")).toBe(0);
  });

  it("続きを流す指示は、結果を受けた後に切れても、もう一度流さない", async () => {
    const { m, part } = await opened();
    await process(m, instruction());
    const { report } = m.instructionParts;
    const parts = vi.spyOn(m.instructionParts, "report").mockImplementation((r) => {
      report(r);
      if (r.kind === "run_started") part.cut();
    });
    expect(await give(m, instruction({ generation: 2, kind: "run", issue: 12 }))).toEqual([{ ...DONE, generation: 2, kind: "run_started" }]);
    expect(parts).toHaveBeenCalled();
    expect(scripts("run")).toBe(1);
  });

  it("続きを流す指示は、途中で切れたら、本体でもう一度流さずに、行えなかったと知らせる", async () => {
    const { m, part } = await opened();
    await process(m, instruction());
    before = (args) => {
      if (args.includes("/opt/nd-session/session.sh") && args.includes("run") && args[0] === "exec") part.cut();
    };
    expect(await process(m, instruction({ generation: 2, kind: "run", issue: 12 }))).toMatchObject([{ generation: 2, kind: "failed", step: "run", problem: { code: "run_not_started" } }]);
    expect(scripts("run")).toBe(1);
  });

  it("Issue を作る引き渡しの途中で本体ごと落ちたら、起き直した後に同じ指示が届いても、作り直さずに、分からないと知らせる", async () => {
    const talk = { consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } } as const;
    const hand = instruction({ ...talk, generation: 2, kind: "hand", handover: { repository: "acme/web", private: true, texts: { issues: [{ title: "題", body: "文" }], mvv: null } } });
    const first = await opened();
    await process(first.m, instruction(talk));
    let reached = false;
    before = async (args) => {
      if (!args.includes("consult-issue")) return;
      reached = true;
      await new Promise(() => undefined);
    };
    first.m.accept([hand], [TEAM]);
    await vi.waitFor(() => expect(reached).toBe(true));
    await vi.waitFor(async () => expect((await state()).underway).toEqual([{ session_id: SES, generation: 2, begun: true }]));
    first.container.close();
    await first.part.ended();

    docker.calls.length = 0;
    before = () => undefined;
    const again = await opened();
    expect(await give(again.m, hand)).toEqual([{ ...DONE, generation: 2, kind: "handed", urls: [], problem: { code: "hand_unknown", text: "" } }]);
    expect(scripts("consult-issue")).toBe(0);
  });

  it("結果を送る前に本体が起き直しても、残した結果を送り、同じ指示を行わない", async () => {
    const first = await opened();
    await give(first.m, instruction());
    await vi.waitFor(async () => expect((await state()).reports).toHaveLength(1));
    first.container.close();
    docker.calls.length = 0;

    const again = await boot();
    // 開く前に届いた指示も、開くのを待ってから任せる
    again.m.accept([instruction()], [TEAM]);
    await again.open();
    await again.m.idle();
    expect(again.m.reports()).toEqual([{ ...DONE, kind: "running" }]);
    expect(changes()).toEqual([]);
    expect(scripts("start")).toBe(0);
  });

  it("本体が終えた指示を、後から開いたコンテナの部分にも伝える", async () => {
    const { m, open } = await boot();
    await process(m, instruction());
    await open();
    docker.calls.length = 0;
    expect(await give(m, instruction())).toEqual([]);
    expect(changes()).toEqual([]);
  });
});

describe("動いているセッションを止めずに移る", () => {
  it("本体で始めたセッションが動いたままコンテナの部分へ移り、切れて戻る間も、セッションのコンテナとサイドカーへ stop・rm・kill を打たない", async () => {
    docker.scripts["clone"] = { code: 0, stdout: "ndf: yes\ndocker: yes\n", stderr: "" };
    const first = await boot();
    await process(first.m, instruction());
    expect([NAMES.container, NAMES.sidecar].map((name) => docker.containers.get(name)?.running)).toEqual([true, true]);
    docker.calls.length = 0;
    first.container.close();

    // 新しい版の本体が起き、コンテナの部分を入れ、動いているセッションの指示を任せ、切れて本体に戻り、また開く
    const { m, part, container, open } = await opened();
    await process(m, instruction({ generation: 2, kind: "run", issue: 12 }));
    part.cut();
    await vi.waitFor(() => expect(container.open()).toBe(false));
    await process(m, instruction({ generation: 3, kind: "run", issue: 13 }));
    await open();
    expect(container.open()).toBe(true);
    await process(m, instruction({ generation: 4, kind: "run", issue: 14 }));

    expect(scripts("run")).toBe(3);
    const all = [...docker.calls, ...part.calls];
    const own = [NAMES.container, NAMES.sidecar, docker.containers.get(NAMES.container)?.labels["id"]].filter((name) => name !== undefined);
    expect(all.filter((args) => ["stop", "rm", "kill"].includes(args[0]!) && args.some((arg) => own.some((name) => arg.includes(name))))).toEqual([]);
    expect(docker.calls.filter((args) => ["stop", "rm", "kill"].includes(args[0]!))).toEqual([]);
    expect([NAMES.container, NAMES.sidecar].map((name) => docker.containers.get(name)?.running)).toEqual([true, true]);
  });
});
