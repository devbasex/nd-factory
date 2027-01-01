import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerEngine, EngineContainer } from "../src/docker-engine.ts";
import { createMachineStatus } from "../src/machine-status.ts";
import type * as StateModule from "../src/state.ts";
import { createWorkspaceSizes, sizesCommand } from "../src/workspace-sizes.ts";
import { MACHINE_ID } from "./support.ts";

// セッションのコンテナの中の大きさ（docs/nd-factory/detail/machine-status.md の「コンテナの中の大きさ」）。「ステータス」パネルの頼みと同じ入口から確かめる

/** 始まった書き込み。中身は本物のまま、終わりをテストが待てるように覚える */
const writes = vi.hoisted((): Promise<unknown>[] => []);
vi.mock("../src/state.ts", async (importOriginal) => {
  const real = await importOriginal<typeof StateModule>();
  const writeSmall: typeof real.writeSmall = async (path, content) => {
    const writing = real.writeSmall(path, content);
    writes.push(writing);
    return await writing;
  };
  return { ...real, writeSmall };
});

const run = promisify(execFile);
const SES_A = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES_B = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
const T0 = Date.parse("2026-12-31T00:00:00.000Z");
const MINUTE = 60_000;
const VALUES = { worktrees: 2, worktree_bytes: 700, ndf_bytes: 400, sqlite_bytes: 300 };
const WHOLE = { work_bytes: 1, docker_bytes: 2, layer_bytes: 3, measured_at: "2026-12-30T23:30:00.000Z" };
const sizesAt = (ms: number) => ({ ...VALUES, measured_at: new Date(ms).toISOString() });

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-sizes-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Asked = { readonly container: string; readonly timeoutMs: number | undefined; readonly answer: (stdout: string) => void; readonly fail: () => void };

/** 作り物の PC。中の大きさの測定は、テストが答えるまで終わらない。同じ clock で作り直すと、nd ランタイムだけを起き直した形になる */
function pc({ clock = { ms: T0 }, running = [SES_A, SES_B], stopped = [] }: { clock?: { ms: number }; running?: readonly string[]; stopped?: readonly string[] } = {}) {
  const asked: Asked[] = [];
  const logs: object[] = [];
  const state = { running, stopped };
  const containerOf = (id: string, isRunning: boolean): EngineContainer => ({ id: `box-${id}`, names: [id], running: isRunning, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": id, "dev.nd-factory.role": "session" } });
  const engine: DockerEngine = {
    containers: async () => [...state.running.map((id) => containerOf(id, true)), ...state.stopped.map((id) => containerOf(id, false))],
    // 役ごとの数の手順には、読めない答えを返す
    output: async (container, { command, timeoutMs }) => (command[0] !== "nice" ? "" : await new Promise<string>((resolve, reject) => asked.push({ container: container.slice("box-".length), timeoutMs, answer: resolve, fail: () => reject(new Error("止まった")) }))),
  };
  const log = (name: string, fields?: object) => void logs.push({ name, ...fields });
  const workspaceSizes = createWorkspaceSizes({ dir: root, engine, now: () => clock.ms, log, signal: undefined });
  const measure = createMachineStatus({
    engine,
    load: { cpu: async () => ({ used_percent: 1, cores: 1 }), memory: async () => ({ available_bytes: 1, total_bytes: 2 }), swap: async () => ({ used_bytes: 0, total_bytes: 0 }) },
    platform: "linux",
    machineId: MACHINE_ID,
    collectorName: "nd-relay-collector",
    storage: () => null,
    containerSizes: () => WHOLE,
    workspaceSizes,
    runsOf: () => null,
    now: () => clock.ms,
    log,
  });
  /** パネルが 1 回頼み、セッションごとの行を受ける */
  const ask = async () => Object.fromEntries(((await measure()).sessions ?? []).map((session) => [session.session_id, session]));
  /** index 番目の測定に答え、その値が置かれるまで待つ */
  const answer = async (index: number, stdout = JSON.stringify(VALUES)) => {
    asked[index]!.answer(stdout);
    await settled();
  };
  return { clock, asked, logs, state, ask, answer, workspaceSizes };
}
/** 裏の測定の、ファイルの書き込みと次の始まりを待つ。書き込みの長さは PC の混み具合で変わるので、決まった時間でなく、終わりを待つ */
const settled = async () => {
  // 書き込みのほかは待ちを挟まないので、1 周で、書き込みの始まりか次の測定の始まりまで進む
  const turn = async () => await new Promise((resolve) => setImmediate(resolve));
  await turn();
  while (writes.length > 0) {
    await Promise.all(writes.splice(0));
    await turn();
  }
};
const savedIds = async () => Object.keys(JSON.parse(await readFile(join(root, "workspace-sizes.json"), "utf8")) as object);

describe("コンテナの中の手順", () => {
  const git = async (cwd: string, ...args: string[]) => await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  const measured = async (work: string): Promise<unknown> => {
    // 優先度を下げたままだと、PC が混んでいる間は順番が回らず、時間切れになる。下げることは「5 分で止めたセッション」のテストが確かめるので、ここでは手順だけを打つ
    const [command, ...args] = sizesCommand(work, join(work, "state")).slice(["nice", "-n", "19"].length);
    return JSON.parse((await run(command!, args)).stdout);
  };

  it("worktree の数と合計・.ndf の下と NDF の状態・SQLite の大きさを数える。メインの作業場所と、消えた worktree は数えない", async () => {
    const repo = join(root, "acme web");
    await mkdir(join(repo, ".ndf/run"), { recursive: true });
    await mkdir(join(root, "state/queue"), { recursive: true });
    await git(repo, "init", "-q");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "a");
    for (const name of ["one", "two", "gone"]) await git(repo, "worktree", "add", "-q", "--detach", `.worktrees/${name}`);
    await rm(join(repo, ".worktrees/gone"), { recursive: true });
    await writeFile(join(repo, ".worktrees/one/big"), Buffer.alloc(300_000, 1));
    await writeFile(join(repo, "main-only"), Buffer.alloc(3_000_000, 1));
    await writeFile(join(repo, ".ndf/run/dbos.sqlite"), Buffer.alloc(100_000, 1));
    await writeFile(join(repo, ".ndf/run/dbos.sqlite-wal"), Buffer.alloc(20_000, 1));
    await writeFile(join(root, "state/queue/dbos.sqlite"), Buffer.alloc(50_000, 1));
    const sizes = (await measured(root)) as typeof VALUES;
    expect(sizes).toMatchObject({ worktrees: 2, sqlite_bytes: 170_000 });
    expect(sizes.worktree_bytes).toBeGreaterThanOrEqual(300_000);
    expect(sizes.worktree_bytes).toBeLessThan(1_000_000);
    expect(sizes.ndf_bytes).toBeGreaterThanOrEqual(170_000);
    expect(sizes.ndf_bytes).toBeLessThan(1_000_000);
  });

  it("何も無ければ 0 にし、リポジトリを読めなければ worktree の欄だけを null にする", async () => {
    expect(await measured(root)).toEqual({ worktrees: 0, worktree_bytes: 0, ndf_bytes: 0, sqlite_bytes: 0 });
    await mkdir(join(root, "broken"));
    await writeFile(join(root, "broken/.git"), "gitdir: /no/such/place\n");
    expect(await measured(root)).toEqual({ worktrees: null, worktree_bytes: null, ndf_bytes: 0, sqlite_bytes: 0 });
  });
});

describe("測った値", () => {
  it("測り終わるのを待たずに答え、測り終わったら、コンテナ全体の内訳と一緒に、測った時刻を付けて返す", async () => {
    const at = pc({ running: [SES_A] });
    const first = (await at.ask())[SES_A]!;
    expect(first).not.toHaveProperty("workspace_sizes");
    expect(first.container_sizes).toEqual(WHOLE);
    at.clock.ms += MINUTE;
    await at.answer(0);
    expect((await at.ask())[SES_A]).toMatchObject({ container_sizes: WHOLE, workspace_sizes: sizesAt(T0 + MINUTE) });
  });

  it("5 分で止めたセッションだけを null にし、ほかのセッションの値は返す。次のセッションは、止まるまで始めない", async () => {
    const at = pc();
    await at.ask();
    // 手順がコンテナの中で 5 分で止まるのを、それより長く待つ
    expect(sizesCommand("/work", "/state").slice(0, 7)).toEqual(["nice", "-n", "19", "timeout", "-k", "5", "300"]);
    expect(at.asked[0]!.timeoutMs).toBeGreaterThan(305_000);
    at.clock.ms += 5 * MINUTE;
    await at.ask();
    expect(at.asked.map(({ container }) => container)).toEqual([SES_A]);
    // 止められた手順は、何も出さない
    await at.answer(0, "");
    expect(at.asked.map(({ container }) => container)).toEqual([SES_A, SES_B]);
    await at.answer(1);
    at.clock.ms += MINUTE;
    const sessions = await at.ask();
    expect(sessions[SES_A]).toMatchObject({ container_sizes: WHOLE, workspace_sizes: null });
    expect(sessions[SES_B]).toMatchObject({ container_sizes: WHOLE, workspace_sizes: sizesAt(T0 + 5 * MINUTE) });
    expect(at.logs).toContainEqual({ name: "machine_status_unmeasured", part: "workspace", reason: "timeout", session_id: SES_A });
  });

  it("止まっているセッションは測らず、前に測れた値をその時刻と返し、無ければ欄を省く。止まる途中で測れなくても、前の値を残す", async () => {
    const at = pc({ running: [SES_A], stopped: [SES_B] });
    await at.ask();
    await at.answer(0);
    at.clock.ms += 60 * MINUTE;
    await at.ask();
    at.state.running = [];
    at.state.stopped = [SES_A, SES_B];
    at.asked[1]!.fail();
    await settled();
    at.clock.ms += 120 * MINUTE;
    const sessions = await at.ask();
    expect(sessions[SES_A]).toMatchObject({ running: false, workspace_sizes: sizesAt(T0) });
    expect(sessions[SES_B]).not.toHaveProperty("workspace_sizes");
    expect(at.asked.map(({ container }) => container)).toEqual([SES_A, SES_A]);
  });
});

describe("測る間隔", () => {
  it("前の測定から 60 分たつまでは測り直さない。たっても頼みが届くまで測らず、最初の頼みで測り直す", async () => {
    const at = pc({ running: [SES_A] });
    await at.ask();
    await at.answer(0);
    at.clock.ms = T0 + 60 * MINUTE - 1;
    await at.ask();
    expect(at.asked).toHaveLength(1);
    // 頼みの無い間は、時計のほかに測定を起こすもの（タイマー）を持たない
    vi.useFakeTimers();
    try {
      at.clock.ms = T0 + 180 * MINUTE;
      await vi.advanceTimersByTimeAsync(180 * MINUTE);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(at.asked).toHaveLength(1);
    // 測り直す間は、前の値を返す
    expect((await at.ask())[SES_A]!.workspace_sizes).toEqual(sizesAt(T0));
    expect(at.asked).toHaveLength(2);
  });

  it("nd ランタイムを起き直しても、前の値と時刻を返し、60 分たつまで測り直さない。測れなかったときも同じ", async () => {
    const before = pc();
    await before.ask();
    await before.answer(0);
    await before.answer(1, "");
    const clock = { ms: T0 + 60 * MINUTE - 1 };
    const after = pc({ clock });
    const sessions = await after.ask();
    expect([sessions[SES_A]!.workspace_sizes, sessions[SES_B]!.workspace_sizes]).toEqual([sizesAt(T0), null]);
    expect(after.asked).toEqual([]);
    clock.ms = T0 + 60 * MINUTE + 5_000;
    await after.ask();
    expect(after.asked).toHaveLength(1);
  });

  it("前の測定が終わらないうちは、60 分を過ぎて頼まれても、次の測定を始めない", async () => {
    const at = pc();
    await at.ask();
    at.clock.ms += 61 * MINUTE;
    await at.ask();
    expect(at.asked.map(({ container }) => container)).toEqual([SES_A]);
    await at.answer(0);
    expect(at.asked.map(({ container }) => container)).toEqual([SES_A, SES_B]);
  });

  it("置いた値を読めなければ、測り直す", async () => {
    await writeFile(join(root, "workspace-sizes.json"), "{");
    const at = pc({ running: [SES_A] });
    expect((await at.ask())[SES_A]).not.toHaveProperty("workspace_sizes");
    expect(at.asked).toHaveLength(1);
  });
});

describe("セッションの削除", () => {
  it("そのセッションの値だけを状態ディレクトリから消し、ほかのセッションの値は残す", async () => {
    const at = pc();
    await at.ask();
    await at.answer(0);
    await at.answer(1);
    expect(await savedIds()).toEqual([SES_A, SES_B]);
    await at.workspaceSizes.forget(SES_A);
    expect(await savedIds()).toEqual([SES_B]);
    expect((await pc({ clock: at.clock }).ask())[SES_B]!.workspace_sizes).toEqual(sizesAt(T0));
  });

  it("測っている間か、順番を待つ間に削除したら、測らず、値を書き戻さない", async () => {
    const at = pc();
    await at.ask();
    await at.workspaceSizes.forget(SES_A);
    await at.workspaceSizes.forget(SES_B);
    await at.answer(0);
    expect(at.asked).toHaveLength(1);
    await expect(savedIds()).rejects.toThrow("ENOENT");
  });
});
