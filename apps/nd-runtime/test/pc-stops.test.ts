import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createStopOrders, finishQuit, isMachineStopped, type PcStopDeps, quitMachine, readStopMark, settleStart, startMachine, STOP_FILE, stopMachine, type StopMark, writeRunning } from "../src/pc-stops.ts";
import { readCarryWaits, writeCarryWaits } from "../src/session-carry-wait.ts";
import { MACHINE_ID } from "./support.ts";

// PC を休ませる・戻す（docs/nd-factory/pc-stop.md の「テストで確かめること」）。偽の Docker で、止める順と、触れるコンテナを確かめる

const COLLECTOR = "nd-relay-collector";
const RUNNING_A = "ses_00000000-0000-7000-8000-00000000000a";
const RUNNING_B = "ses_00000000-0000-7000-8000-00000000000b";
const STOPPED_C = "ses_00000000-0000-7000-8000-00000000000c";
/** 利用者が自分で作ったコンテナ。nd-factory のラベルが無い */
const USER_CONTAINER = "my-postgres";

/** paused は、一時停止で凍っているか。本物と同じく、`running` は真のままにする */
type Container = { labels: Record<string, string>; running: boolean; paused?: boolean };

/** 偽の Docker。`gitBusy` は、コンテナの中で `pgrep -x git` が「ある」を返す残りの回数 */
function fakeDocker(gitBusy: Record<string, number> = {}) {
  const session = (id: string, running: boolean): [string, Container] => [
    `nd-${id}`,
    { labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": id, "dev.nd-factory.role": "session", "dev.nd-factory.repository": "acme/web" }, running },
  ];
  const containers = new Map<string, Container>([
    session(RUNNING_A, true),
    session(RUNNING_B, true),
    session(STOPPED_C, false),
    [COLLECTOR, { labels: {}, running: true }],
    [USER_CONTAINER, { labels: {}, running: true }],
  ]);
  const calls: string[][] = [];
  let available = true;
  /** `docker unpause` が失敗するコンテナ */
  const unpausable = new Set<string>();
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const runner: CommandRunner = async (args) => {
    calls.push([...args]);
    if (!available) throw Object.assign(new Error("docker が無い"), { code: "ENOENT" });
    const [first, second = ""] = args;
    if (first === "ps") {
      const wanted = args.flatMap((a) => {
        const [, key, value] = /^label=(.+?)=(.+)$/.exec(a) ?? [];
        return key === undefined ? [] : [{ key, value }];
      });
      const found = [...containers.entries()].filter(([, c]) => c.running && wanted.every(({ key, value }) => c.labels[key] === value));
      if (args.includes("{{.Names}}")) return ok(found.map(([name]) => name).join("\n"));
      return ok(found.map(([, c]) => `${c.labels["dev.nd-factory.session"]} ${c.labels["dev.nd-factory.repository"]} ${c.paused === true ? "paused" : "running"}`).join("\n"));
    }
    if (first === "container" && second === "inspect") {
      const c = containers.get(args.at(-1) ?? "");
      return c === undefined ? { code: 1, stdout: "", stderr: "Error: No such container" } : ok(args.includes("{{.State.Running}} {{.State.Paused}}") ? `${c.running} ${c.paused === true}` : String(c.running));
    }
    if (first === "exec" && containers.get(second)?.paused === true) return { code: 1, stdout: "", stderr: "Container is paused" };
    if (first === "pause" || first === "unpause") {
      const c = containers.get(second);
      if (c === undefined || unpausable.has(second)) return { code: 1, stdout: "", stderr: "Error" };
      c.paused = first === "pause";
    }
    if (first === "exec" && args.includes("pgrep")) {
      const left = gitBusy[second] ?? 0;
      gitBusy[second] = left - 1;
      return left > 0 ? ok("123") : { code: 1, stdout: "", stderr: "" };
    }
    if (first === "stop" || first === "start") {
      const c = containers.get(second);
      if (c === undefined) return { code: 1, stdout: "", stderr: "Error: No such container" };
      c.running = first === "start";
    }
    return ok();
  };
  return {
    runner,
    calls,
    containers,
    unpausable,
    unplug: () => {
      available = false;
    },
  };
}
type FakeDocker = ReturnType<typeof fakeDocker>;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-pc-stops-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function depsOf(docker: FakeDocker, over: Partial<PcStopDeps> = {}): PcStopDeps & { lines: string[] } {
  const lines: string[] = [];
  let now = Date.parse("2026-12-21T03:30:00.000Z");
  return {
    dir,
    machineId: MACHINE_ID,
    collectorName: COLLECTOR,
    docker: docker.runner,
    reserveReady: async () => true,
    disableService: async () => true,
    enableService: async () => true,
    out: (line) => void lines.push(line),
    now: () => now,
    wait: async (ms) => {
      now += ms;
    },
    lines,
    ...over,
  };
}

const prepared = (docker: FakeDocker): string[] => docker.calls.filter((c) => c[0] === "exec" && c.includes("/opt/nd-session/session.sh") && c.includes("stop")).map((c) => c[1] ?? "");
const runningNames = (docker: FakeDocker): string[] => [...docker.containers.entries()].filter(([, c]) => c.running).map(([name]) => name);

describe("再開用のコピーを待つ", () => {
  /** コピーを作れる常駐が動いている様子 */
  const offer = async (): Promise<void> => {
    await writeFile(join(dir, "lock"), `${process.pid}\n`);
    await writeCarryWaits(dir, []);
  };
  const SENDING = expect.stringContaining("コピーを送っています");

  it("止めたセッションを常駐に頼み、最初の分を送り終えたら、上限を待たずに先へ進む。待つ間は収集コンテナを止めない", async () => {
    await offer();
    const docker = fakeDocker();
    const asked: unknown[] = [];
    const started = depsOf(docker);
    const deps = {
      ...started,
      wait: async (ms: number) => {
        await started.wait(ms);
        const waits = await readCarryWaits(dir);
        if (waits === null || waits.length === 0) return;
        asked.push([waits.sort(), docker.containers.get(COLLECTOR)?.running]);
        if (asked.length === 3) await writeCarryWaits(dir, []);
      },
    };
    expect(await stopMachine(deps, { force: false })).toBe(0);
    expect(asked).toEqual(Array.from({ length: 3 }, () => [[RUNNING_A, RUNNING_B], true]));
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
  });

  it("送り終えなくても、60 秒で先へ進んで止める", async () => {
    await offer();
    const docker = fakeDocker();
    const deps = depsOf(docker);
    const from = deps.now();
    expect(await stopMachine(deps, { force: true })).toBe(0);
    expect(deps.lines).toContainEqual(SENDING);
    expect(deps.now() - from).toBeGreaterThanOrEqual(60_000);
    expect(deps.now() - from).toBeLessThan(75_000);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
  });

  it.each([
    ["コピーを作れない（待ちのファイルが無い）", async () => await writeFile(join(dir, "lock"), `${process.pid}\n`)],
    ["常駐が動いていない", async () => await writeCarryWaits(dir, [])],
  ])("%sなら、待たない", async (_name, arrange) => {
    await arrange();
    const deps = depsOf(fakeDocker());
    expect(await stopMachine(deps, { force: false })).toBe(0);
    expect(deps.lines).not.toContainEqual(SENDING);
  });
});

describe("この PC を休ませる（stop）", () => {
  it("1 回の操作で、動いているセッションだけに支度ありの止める手順を打ち、nd-factory のコンテナを残らず止める。利用者のコンテナには触れない", async () => {
    const docker = fakeDocker();
    const deps = depsOf(docker);

    expect(await stopMachine(deps, { force: false })).toBe(0);

    expect(prepared(docker).sort()).toEqual([`nd-${RUNNING_A}`, `nd-${RUNNING_B}`]);
    // 強制でなく、区切りを待つ手順（force を付けない）
    expect(docker.calls.filter((c) => c.includes("/opt/nd-session/session.sh")).some((c) => c.includes("force"))).toBe(false);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
    expect(docker.calls.some((c) => c.includes(USER_CONTAINER))).toBe(false);
    const mark = await readStopMark(dir);
    expect(mark).toMatchObject({ kind: "rest", from: "pc", phase: "stopped", left: [] });
    expect(mark?.sessions.sort()).toEqual([RUNNING_A, RUNNING_B]);
    expect(deps.lines.at(-1)).toContain("安全に止まりました");
  });

  it("Git の書き込みが続いている間は docker stop を打たず、終わってから止める", async () => {
    const docker = fakeDocker({ [`nd-${RUNNING_A}`]: 2 });

    expect(await stopMachine(depsOf(docker), { force: false })).toBe(0);

    const ofA = docker.calls.filter((c) => c.includes(`nd-${RUNNING_A}`));
    const probes = ofA.flatMap((c, at) => (c.includes("pgrep") ? [at] : []));
    const stopAt = ofA.findIndex((c) => c[0] === "stop");
    // 「ある」が 2 回、「無い」が 1 回の後に止める
    expect(probes).toHaveLength(3);
    expect(stopAt).toBeGreaterThan(probes.at(-1) ?? Infinity);
  });

  it("上限を過ぎても Git の書き込みの途中では止めず、待っているコンテナを出して待ち続ける", async () => {
    const docker = fakeDocker({ [`nd-${RUNNING_A}`]: 5 });
    const deps = depsOf(docker, { gitWaitMs: 4_000 });

    expect(await stopMachine(deps, { force: false })).toBe(0);

    expect(deps.lines.some((l) => l.startsWith(`nd-${RUNNING_A}:`) && l.includes("Git の書き込み"))).toBe(true);
    const ofA = docker.calls.filter((c) => c.includes(`nd-${RUNNING_A}`));
    expect(ofA.findIndex((c) => c[0] === "stop")).toBeGreaterThan(ofA.findLastIndex((c) => c.includes("pgrep")));
  });

  it("--now（今すぐ止める）は強制の手順を打ち、Git の書き込みを待たない", async () => {
    const docker = fakeDocker({ [`nd-${RUNNING_A}`]: 100 });

    expect(await stopMachine(depsOf(docker), { force: true })).toBe(0);

    expect(docker.calls.filter((c) => c.includes("/opt/nd-session/session.sh")).every((c) => c.includes("force"))).toBe(true);
    expect(docker.calls.some((c) => c.includes("pgrep"))).toBe(false);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
  });

  it("サーバーに届かなくても PC の側だけで止められる（サーバーを呼ばない）。Docker を呼べなければ、印だけを残して失敗で返す", async () => {
    const docker = fakeDocker();
    docker.unplug();
    const deps = depsOf(docker);

    expect(await stopMachine(deps, { force: false })).toBe(1);

    expect(await isMachineStopped(dir)).toBe(true);
    expect(deps.lines.join("\n")).toContain("Docker を起動してから");
  });

  it("2 回打っても、前の印で止めたセッションを戻す対象から落とさない", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });
    await stopMachine(depsOf(docker), { force: false });

    expect((await readStopMark(dir))?.sessions.sort()).toEqual([RUNNING_A, RUNNING_B]);
  });
});

describe("一時停止中のセッションがあるときに休ませる（#3006）", () => {
  const CONTAINER = `nd-${RUNNING_A}`;
  const SIDECAR = `${CONTAINER}-docker`;
  /** A を、サイドカーとともに凍らせる */
  const pausedDocker = ({ sidecar = true } = {}): FakeDocker => {
    const docker = fakeDocker();
    docker.containers.get(CONTAINER)!.paused = true;
    if (sidecar) docker.containers.set(SIDECAR, { labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": RUNNING_A, "dev.nd-factory.role": "docker" }, running: true, paused: true });
    return docker;
  };
  /** A のコンテナを変えるか、中で打った呼び出し */
  const steps = (docker: FakeDocker): string[] =>
    docker.calls.flatMap(([name = "", target = "", ...rest]) => (["pause", "unpause", "stop"].includes(name) && target.startsWith(CONTAINER) ? [`${name} ${target}`] : name === "exec" && target === CONTAINER && rest.includes("stop") ? ["prepare"] : []));

  it("サイドカー、コンテナの順に戻してから支度をして止め、戻すときに起こす対象に入れない", async () => {
    const docker = pausedDocker();
    await writeRunning(dir, [RUNNING_A]);
    expect(await stopMachine(depsOf(docker), { force: false })).toBe(0);
    expect(steps(docker)).toEqual([`unpause ${SIDECAR}`, `unpause ${CONTAINER}`, "prepare", `stop ${SIDECAR}`, `stop ${CONTAINER}`]);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
    expect(await readStopMark(dir)).toMatchObject({ phase: "stopped", sessions: [RUNNING_B], left: [] });
  });

  it("サイドカーの無いセッションでは、コンテナだけを戻して止める", async () => {
    const docker = pausedDocker({ sidecar: false });
    expect(await stopMachine(depsOf(docker), { force: true })).toBe(0);
    expect(steps(docker).filter((step) => step.startsWith("unpause"))).toEqual([`unpause ${CONTAINER}`]);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
  });

  it("予備タンクを確かめる前なら、今すぐ止めるでも戻さず、一時停止のまま残して、止まらなかったと知らせる。ほかのセッションは止める", async () => {
    const docker = pausedDocker();
    const deps = depsOf(docker, { reserveReady: async () => false });
    expect(await stopMachine(deps, { force: true })).toBe(1);
    expect(steps(docker)).toEqual([]);
    expect(docker.containers.get(CONTAINER)).toMatchObject({ running: true, paused: true });
    expect(docker.containers.get(`nd-${RUNNING_B}`)?.running).toBe(false);
    expect(await readStopMark(dir)).toMatchObject({ sessions: [RUNNING_B], left: [CONTAINER, SIDECAR] });
    expect(deps.lines).toContain(`${CONTAINER}: 一時停止から戻せなかったため、一時停止のまま残しました`);
    expect(deps.lines.at(-1)).toContain("止まらなかったコンテナがあります");
  });

  it("コンテナだけを戻せなければ、先に戻したサイドカーを凍らせ直して残す", async () => {
    const docker = pausedDocker();
    docker.unpausable.add(CONTAINER);
    expect(await stopMachine(depsOf(docker), { force: false })).toBe(1);
    expect(steps(docker)).toEqual([`unpause ${SIDECAR}`, `unpause ${CONTAINER}`, `pause ${SIDECAR}`]);
    expect(docker.containers.get(SIDECAR)?.paused).toBe(true);
  });

  it("戻した後に止める途中で終わり、打ち直しても、起こす対象に入れない", async () => {
    const docker = pausedDocker();
    const aborting = new AbortController();
    const cut: CommandRunner = async (args, opts) => {
      if (args[0] === "exec" && args[1] === CONTAINER) aborting.abort();
      return await docker.runner(args, opts);
    };
    expect(await stopMachine(depsOf(docker, { docker: cut, signal: aborting.signal }), { force: false })).toBe(1);
    expect(docker.containers.get(CONTAINER)).toMatchObject({ running: true, paused: false });
    expect(await stopMachine(depsOf(docker), { force: true })).toBe(0);
    expect((await readStopMark(dir))?.sessions).toEqual([RUNNING_B]);
  });
});

// 現状固定。止める順を段ごとに分ける前の、途中で終わる道と、止まったことの確かめの分かれ道（#3392）
describe("休ませる途中で終わる・止まったと確かめられない", () => {
  const NAMES = "{{.Names}}";
  const stops = (docker: FakeDocker): string[] => docker.calls.flatMap(([name, target = ""]) => (name === "stop" ? [target] : []));

  it.each([
    ["動いているセッションを調べている間", (args: readonly string[]) => args[0] === "ps", { stopped: [], collector: true }],
    ["収集コンテナを止めている間", (args: readonly string[]) => args[0] === "stop" && args[1] === COLLECTOR, { stopped: [RUNNING_A, RUNNING_B], collector: false }],
    ["止まったかを確かめている間", (args: readonly string[]) => args.includes(NAMES), { stopped: [RUNNING_A, RUNNING_B], collector: false }],
  ])("%sに常駐が止まる合図を受けたら、そこで終わり、止めている途中の印を残す", async (_name, isCut, { stopped, collector }) => {
    const docker = fakeDocker();
    const aborting = new AbortController();
    const cut: CommandRunner = async (args, opts) => {
      if (isCut(args)) aborting.abort();
      return await docker.runner(args, opts);
    };
    const deps = depsOf(docker, { docker: cut, signal: aborting.signal });
    expect(await stopMachine(deps, { force: true })).toBe(1);
    expect([RUNNING_A, RUNNING_B].filter((id) => docker.containers.get(`nd-${id}`)?.running === false)).toEqual(stopped);
    expect(docker.containers.get(COLLECTOR)?.running).toBe(collector);
    expect(await readStopMark(dir)).toMatchObject({ phase: "stopping", left: [], sessions: [RUNNING_A, RUNNING_B] });
    expect(deps.lines).toEqual(["2 個のセッションを今すぐ止めています"]);
  });

  it("再開用のコピーを待つ間に合図を受けたら、収集コンテナを止めずに終わる", async () => {
    await writeFile(join(dir, "lock"), `${process.pid}\n`);
    await writeCarryWaits(dir, []);
    const docker = fakeDocker();
    const aborting = new AbortController();
    expect(await stopMachine(depsOf(docker, { signal: aborting.signal, wait: async () => aborting.abort() }), { force: true })).toBe(1);
    expect(runningNames(docker).sort()).toEqual([USER_CONTAINER, COLLECTOR].sort());
    expect((await readStopMark(dir))?.phase).toBe("stopping");
  });

  it("1 回で止まらなかったコンテナは止め直し、止まれば安全に止まったと出す", async () => {
    const docker = fakeDocker();
    let ignored = 1;
    const slow: CommandRunner = async (args, opts) => (args[0] === "stop" && args[1] === `nd-${RUNNING_B}` && ignored-- > 0 ? { code: 1, stdout: "", stderr: "timeout" } : await docker.runner(args, opts));
    const deps = depsOf(docker, { docker: slow });
    expect(await stopMachine(deps, { force: false })).toBe(0);
    expect(stops(docker).at(-1)).toBe(`nd-${RUNNING_B}`);
    expect(deps.lines).toEqual(["2 個のセッションを、区切りまで進めてから止めています", "安全に止まりました。戻すには start を実行してください"]);
    expect(await readStopMark(dir)).toMatchObject({ phase: "stopped", left: [], from: "pc", kind: "rest" });
  });

  it.each([
    ["rest", "stop"],
    ["quit", "quit"],
  ] as const)("止めた後に Docker を呼べなくなったら、確かめられなかったと知らせて失敗で返す（%s）", async (kind, command) => {
    const docker = fakeDocker();
    const lost: CommandRunner = async (args, opts) => {
      if (args.includes(NAMES)) docker.unplug();
      return await docker.runner(args, opts);
    };
    const deps = depsOf(docker, { docker: lost });
    expect(await stopMachine(deps, { force: true, kind, from: "front" })).toBe(1);
    expect(deps.lines.at(-1)).toBe(`Docker を呼べなくなったため、コンテナが止まったかを確かめられませんでした。Docker を起動してから、もう一度 ${command} を実行してください`);
    expect(await readStopMark(dir)).toMatchObject({ phase: "stopped", left: [], kind, from: "front" });
  });
});

describe("休ませた PC を戻す（start）", () => {
  it("収集コンテナを起こし、印を「戻している途中」にして始める指示を受ける。印に残す再開の対象は休ませる前に動いていたものだけで、もともと止まっていたものは起こさない", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });
    const stopped = await readStopMark(dir);
    const deps = depsOf(docker);

    expect(await startMachine(deps)).toBe(0);

    expect(await isMachineStopped(dir)).toBe(false);
    expect(docker.containers.get(COLLECTOR)?.running).toBe(true);
    const mark = await readStopMark(dir);
    expect(mark).toMatchObject({ phase: "starting", generation: (stopped?.generation ?? 0) + 1 });
    expect(mark?.sessions.sort()).toEqual([RUNNING_A, RUNNING_B]);
    expect(deps.lines.join("\n")).not.toContain(STOPPED_C);
    // セッションのコンテナは PC の側で起こさない（サーバーの再開の照らしを通す）
    expect(docker.containers.get(`nd-${STOPPED_C}`)?.running).toBe(false);
    expect(docker.calls.filter((c) => c[0] === "start").map((c) => c[1])).toEqual([COLLECTOR]);
  });

  it("サーバーが受けた世代と同じなら印を消し、受けた後に stop を打ち直していれば消さない", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });
    await startMachine(depsOf(docker));
    const starting = (await readStopMark(dir))?.generation ?? 0;

    expect(await settleStart(dir, starting - 1)).toBe(false);
    expect(await settleStart(dir, starting)).toBe(true);
    expect(await readStopMark(dir)).toBeNull();

    await stopMachine(depsOf(docker), { force: false });
    await startMachine(depsOf(docker));
    const seen = (await readStopMark(dir))?.generation ?? 0;
    await stopMachine(depsOf(docker), { force: false });
    expect(await settleStart(dir, seen)).toBe(false);
    expect(await isMachineStopped(dir)).toBe(true);
  });

  it("サーバーに届かない間に止めて戻しても、印は PC に残り、つながった回に送れる", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });
    await startMachine(depsOf(docker));

    // 常駐は、この印をハートビートの stop にそのまま載せる（契約の形で読める）
    expect(await readStopMark(dir)).toMatchObject({ kind: "rest", from: "pc", phase: "starting" });
  });

  it("予備タンクが無い間は、収集コンテナを起こさずに印だけを戻す（常駐が予備タンクを確かめてから起こす）", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });

    expect(await startMachine(depsOf(docker, { reserveReady: async () => false }))).toBe(0);
    expect(docker.calls.filter((c) => c[0] === "start")).toEqual([]);
    expect(await isMachineStopped(dir)).toBe(false);
  });

  it("止めたセッションが無ければ、印をすぐ消す", async () => {
    const docker = fakeDocker();
    for (const c of docker.containers.values()) if (c.labels["dev.nd-factory.role"] === "session") c.running = false;
    await stopMachine(depsOf(docker), { force: false });

    expect(await startMachine(depsOf(docker))).toBe(0);
    expect(await readStopMark(dir)).toBeNull();
  });

  it("休ませていなければ何もしない", async () => {
    const docker = fakeDocker();
    expect(await startMachine(depsOf(docker))).toBe(0);
    expect(docker.calls).toEqual([]);
  });

  it("壊れた印でも、休ませている側に倒し、start で戻せる", async () => {
    await writeFile(join(dir, STOP_FILE), "{壊れた", { mode: 0o600 });
    expect(await isMachineStopped(dir)).toBe(true);

    expect(await startMachine(depsOf(fakeDocker()))).toBe(0);
    await expect(readFile(join(dir, STOP_FILE), "utf8")).rejects.toThrow();
  });
});

const markOf = (over: Partial<StopMark>): StopMark => ({ kind: "rest", generation: 5, stopped_at: "2026-12-21T03:30:00.000Z", from: "front", sessions: [], phase: "stopping", left: [], ...over });
/** 受けた指示を行い終えるまで待つ */
const settled = async (orders: { busy: () => boolean }) => {
  while (orders.busy()) await new Promise((resolve) => setTimeout(resolve, 1));
};
const ordersOf = (docker: FakeDocker, over: Partial<PcStopDeps> = {}) => {
  const failed: string[] = [];
  const seen: unknown[] = [];
  const quits: string[] = [];
  // 知らせを受けたその時の進み。印は止めている途中の形（中身は進みに効かない）
  const orders = createStopOrders(
    depsOf(docker, over),
    () => void seen.push(orders.progress(markOf({}))),
    (kind) => void failed.push(kind),
    () => void quits.push("quit"),
  );
  /** 今の印と受けた指示を載せたハートビートを、サーバーが受けた */
  const deliver = async () => {
    const mark = await readStopMark(dir);
    orders.delivered({ ...(mark === null ? {} : { stop: mark }), stop_taken: orders.taken() });
  };
  /** 終了を届け終えるまで、ハートビートを送り続ける */
  const settledSending = async () => {
    while (orders.busy()) {
      await deliver();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  return { orders, failed, seen, quits, deliver, settledSending };
};
const until = async (condition: () => Promise<boolean>) => {
  while (!(await condition())) await new Promise((resolve) => setTimeout(resolve, 1));
};

describe("フロントから受けた休ませる・戻す（#1769）", () => {
  const ORDER = "0193a000-0000-7000-8000-000000000001";
  const LATER = "0193a000-0000-7000-8000-000000000002";
  const writeMark = async (mark: StopMark) => await writeFile(join(dir, STOP_FILE), JSON.stringify(mark), { mode: 0o600 });
  it("休ませる指示は、止め終えると受けたと返す ID になり、サーバーが受けたら消える。同じ指示は 2 回行わない", async () => {
    const docker = fakeDocker();
    const { orders, failed } = ordersOf(docker);

    orders.accept({ kind: "rest", order_id: ORDER, force: false });
    orders.accept({ kind: "rest", order_id: ORDER, force: false });
    await settled(orders);

    expect(failed).toEqual([]);
    expect(await readStopMark(dir)).toMatchObject({ kind: "rest", from: "front", phase: "stopped" });
    expect(prepared(docker).sort()).toEqual([`nd-${RUNNING_A}`, `nd-${RUNNING_B}`]);
    expect(orders.taken()).toBe(ORDER);
    // 止め終えたら、進みは写しに添えない
    expect(orders.progress(await readStopMark(dir))).toBeNull();
    orders.delivered({ stop_taken: ORDER });
    expect(orders.taken()).toBeUndefined();
  });

  it("止めている間は、セッションごとの段と、待っている Git を写しに添える", async () => {
    const docker = fakeDocker({ [`nd-${RUNNING_A}`]: 2 });
    const { orders, seen } = ordersOf(docker);

    orders.accept({ kind: "rest", order_id: ORDER, force: false });
    await settled(orders);

    expect(seen).toContainEqual({ sessions: expect.arrayContaining([expect.objectContaining({ session_id: RUNNING_A, step: expect.any(String) })]), failed: false });
  });

  it("止めている途中に今すぐ止めるを受けると、Git の書き込みを待たずに強制へ切り替える", async () => {
    const docker = fakeDocker({ [`nd-${RUNNING_A}`]: 1_000_000 });
    // 待つたびにほかの処理へ譲る。譲らないと、Git を待つ繰り返しが終わるまで、2 つ目の指示を出せない
    const { orders } = ordersOf(docker, { wait: () => new Promise((resolve) => setImmediate(resolve)) });

    orders.accept({ kind: "rest", order_id: ORDER, force: false });
    // 止める順が Git を待ち始めるまで進める
    while (!docker.calls.some((c) => c.includes("pgrep"))) await new Promise((resolve) => setTimeout(resolve, 1));
    orders.accept({ kind: "rest", order_id: LATER, force: true });
    await settled(orders);

    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
    expect(orders.taken()).toBe(LATER);
  });

  it("戻す指示は、押したときの世代が今の印と同じときだけ行い、古い世代なら何もせずに受けたと返す", async () => {
    const docker = fakeDocker();
    await stopMachine(depsOf(docker), { force: false });
    const generation = (await readStopMark(dir))?.generation ?? 0;
    const { orders } = ordersOf(docker);

    orders.accept({ kind: "start", order_id: ORDER, generation: generation - 1 });
    await settled(orders);
    expect(await readStopMark(dir)).toMatchObject({ phase: "stopped", generation });
    expect(orders.taken()).toBe(ORDER);

    orders.accept({ kind: "start", order_id: LATER, generation });
    await settled(orders);
    expect(await readStopMark(dir)).toMatchObject({ phase: "starting", generation: generation + 1 });
    expect(orders.taken()).toBe(LATER);
  });

  it("Docker を呼べずに止められなければ、失敗を知らせ、写しの進みに失敗を添える", async () => {
    const docker = fakeDocker();
    docker.unplug();
    const { orders, failed } = ordersOf(docker);

    orders.accept({ kind: "rest", order_id: ORDER, force: false });
    await settled(orders);

    expect(failed).toEqual(["rest"]);
    expect(orders.progress(await readStopMark(dir))).toEqual({ sessions: [], failed: true });
  });

  it("フロントから止めている途中で常駐が落ちても、起きたときに続きから止める。PC で打った途中の印は続けない", async () => {
    const docker = fakeDocker();
    await writeMark(markOf({}));
    const { orders } = ordersOf(docker);

    await orders.recover();
    await settled(orders);

    expect(await readStopMark(dir)).toMatchObject({ phase: "stopped" });
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);

    const other = fakeDocker();
    await writeMark(markOf({ generation: 9, from: "pc" }));
    const fromPc = ordersOf(other);
    await fromPc.orders.recover();
    await settled(fromPc.orders);
    expect(other.calls).toEqual([]);
  });
});

describe("フロントから受けた終了する（#3195）", () => {
  const ORDER = "0193a000-0000-7000-8000-000000000001";
  const LATER = "0193a000-0000-7000-8000-000000000002";
  const quit = (order_id = ORDER, force = false) => ({ kind: "quit" as const, order_id, force });

  it("quit と同じ順で止め、止め終えた印をサーバーが受けてから、常駐を終えてよいと知らせる", async () => {
    const docker = fakeDocker();
    const { orders, quits, deliver, settledSending } = ordersOf(docker);

    orders.accept(quit());
    await until(async () => (await readStopMark(dir))?.phase === "stopped" && orders.taken() === ORDER);
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", from: "front", left: [] });
    expect(prepared(docker).sort()).toEqual([`nd-${RUNNING_A}`, `nd-${RUNNING_B}`]);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
    // 止めている途中の古い写しが届いても、まだ終えない
    orders.delivered({});
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(quits).toEqual([]);

    await deliver();
    await settledSending();
    expect(quits).toEqual(["quit"]);
  });

  it("コンテナが止まったと確かめられなければ失敗を知らせ、常駐を終えない", async () => {
    const docker = fakeDocker();
    docker.unplug();
    const { orders, failed, quits } = ordersOf(docker);

    orders.accept(quit());
    await settled(orders);

    expect([failed, quits]).toEqual([["quit"], []]);
    expect(orders.taken()).toBe(ORDER);
    expect(orders.progress(await readStopMark(dir))).toEqual({ sessions: [], failed: true });
  });

  it("休ませている途中に受けたら休ませ終えてから終了し、終了している途中の休ませるは終了するのまま済ませる", async () => {
    const docker = fakeDocker();
    const { orders, quits, settledSending } = ordersOf(docker);

    orders.accept({ kind: "rest", order_id: LATER, force: false });
    orders.accept(quit());
    orders.accept({ kind: "rest", order_id: "0193a000-0000-7000-8000-000000000003", force: false });
    await settledSending();

    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", phase: "stopped" });
    expect(prepared(docker)).toHaveLength(2);
    expect(quits).toEqual(["quit"]);
  });

  it("サーバーに届く前に PC で戻したら、終了しない", async () => {
    const docker = fakeDocker();
    const { orders, quits, settledSending } = ordersOf(docker);

    orders.accept(quit());
    await until(async () => (await readStopMark(dir))?.phase === "stopped");
    await startMachine(depsOf(docker));
    await settledSending();

    expect(quits).toEqual([]);
  });

  it("終了している途中で常駐が落ちても、起きたときに続きから終了する", async () => {
    await writeFile(join(dir, STOP_FILE), JSON.stringify({ kind: "quit", generation: 5, stopped_at: "2026-12-21T03:30:00.000Z", from: "front", sessions: [], phase: "stopping", left: [] } satisfies StopMark), { mode: 0o600 });
    const { orders, quits, settledSending } = ordersOf(fakeDocker());

    await orders.recover();
    await settledSending();

    expect(quits).toEqual(["quit"]);
  });
});

describe("nd-factory を終了する（quit）と戻す（start）", () => {
  /** 常駐サービスの偽物。止めると PC の起動で起きなくなり、戻すと起きる */
  const service = () => {
    const state = { enabled: true, events: [] as string[] };
    return {
      state,
      over: {
        disableService: async () => {
          state.events.push("disable");
          state.enabled = false;
          return true;
        },
        enableService: async () => {
          state.events.push("enable");
          state.enabled = true;
          return true;
        },
      } satisfies Partial<PcStopDeps>,
    };
  };

  it("休ませるのと同じに止めて止まったことを確かめてから、常駐サービスを止めて PC の起動で起きないようにし、start で常駐を戻してから戻す", async () => {
    const docker = fakeDocker();
    const s = service();
    const deps = depsOf(docker, s.over);

    expect(await quitMachine(deps, { force: false })).toBe(0);
    expect(prepared(docker).sort()).toEqual([`nd-${RUNNING_A}`, `nd-${RUNNING_B}`]);
    expect(runningNames(docker)).toEqual([USER_CONTAINER]);
    expect(s.state).toEqual({ enabled: false, events: ["disable"] });
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", phase: "stopped" });
    expect(deps.lines.at(-1)).toContain("PC を起動し直しても、常駐サービスは起動しません");

    expect(await startMachine(depsOf(docker, s.over))).toBe(0);
    expect(s.state).toEqual({ enabled: true, events: ["disable", "enable"] });
    expect(docker.containers.get(COLLECTOR)?.running).toBe(true);
    const mark = await readStopMark(dir);
    expect(mark).toMatchObject({ kind: "quit", phase: "starting" });
    expect(mark?.sessions.sort()).toEqual([RUNNING_A, RUNNING_B]);
  });

  it("フロントからの終了の残りは、quit と同じ処理で常駐サービスを止め、起動で起きなくする。その前に戻していれば触れない", async () => {
    const docker = fakeDocker();
    const s = service();
    const notices: string[] = [];
    const notify = async (_title: string, body: string) => void notices.push(body);
    await stopMachine(depsOf(docker), { force: false, kind: "quit", from: "front" });

    expect(await finishQuit(depsOf(docker, s.over), notify)).toBe(0);
    expect(s.state).toEqual({ enabled: false, events: ["disable"] });
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", from: "front", phase: "stopped" });

    expect(await finishQuit(depsOf(docker, { disableService: async () => false }), notify)).toBe(1);
    expect(notices).toEqual([expect.stringContaining("nd-runtime quit")]);

    await startMachine(depsOf(docker, s.over));
    expect(await finishQuit(depsOf(docker, s.over), notify)).toBe(0);
    expect(s.state).toEqual({ enabled: true, events: ["disable", "enable"] });
  });

  it("コンテナが止まったと確かめられなければ、常駐サービスを止めない", async () => {
    const docker = fakeDocker();
    docker.unplug();
    const s = service();
    const deps = depsOf(docker, s.over);

    expect(await quitMachine(deps, { force: false })).toBe(1);
    expect(s.state.events).toEqual([]);
    expect(deps.lines.join("\n")).toContain("もう一度 quit を実行してください");
  });

  it("常駐サービスを戻せなければ、印を戻さずに失敗で返す（もう一度 start を打てば続く）", async () => {
    const docker = fakeDocker();
    await quitMachine(depsOf(docker, service().over), { force: false });

    expect(await startMachine(depsOf(docker, { enableService: async () => false }))).toBe(1);
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", phase: "stopped" });
  });

  it("終了した後に stop を打っても、終了した印のままにする。休ませただけなら、start で常駐サービスに触れない", async () => {
    const docker = fakeDocker();
    const s = service();
    await quitMachine(depsOf(docker, s.over), { force: false });
    await stopMachine(depsOf(docker, s.over), { force: false });
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit" });

    await rm(join(dir, STOP_FILE));
    const rested = service();
    await stopMachine(depsOf(fakeDocker(), rested.over), { force: false });
    await startMachine(depsOf(fakeDocker(), rested.over));
    expect(rested.state.events).toEqual([]);
  });

  it("Docker が止まっている間に止まって、まだ再開していないセッションも、戻す対象に入れる", async () => {
    const docker = fakeDocker();
    await writeRunning(dir, [STOPPED_C]);

    await stopMachine(depsOf(docker), { force: false });
    expect((await readStopMark(dir))?.sessions.sort()).toEqual([RUNNING_A, RUNNING_B, STOPPED_C]);
  });
});
