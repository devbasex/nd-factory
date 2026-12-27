import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { createPolls, type PollsDeps } from "../src/run/polls.ts";
import type { RunBase } from "../src/run/base.ts";
import { readSessionApprovals, type SessionPlace } from "../src/session-approvals.ts";
import { createSessionJobs } from "../src/session-jobs.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { noOperate } from "./fixtures/runtime-container.ts";

// 質問か承認待ちが出てから、nd ランタイムが資料を送り始めるまで（decisions.md の「質問が出てから行が出るまで」、#2289）。
// コンテナの中のコマンドは偽物で、印（mark の行）と `--status` の答えを差し替える。印を作る本物の sh は relay-reading.integration.test.ts が確かめる

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as SessionPlace["container_id"];
const WAITING = { name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what: "本番へのマージ" } };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const isStatus = (args: readonly string[]) => args.includes("--status");

/** NDF の動くセッションのコンテナが 1 つある。打った `docker exec` の引数を残す */
function fakeContainer() {
  const state = { mark: "1 1", items: [] as object[], execs: [] as (readonly string[])[] };
  const docker: CommandRunner = async (args) => {
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(`${SES} running`);
    if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
    state.execs.push(args);
    if (args.at(-1) === `/nd-relay/${SES}`) return ok(`mark\t${state.mark}\n`);
    if (args.includes("git")) return ok("https://github.com/acme/web.git\n");
    if (args.includes("--version")) return ok("ndf 12.2.10\n");
    if (isStatus(args)) return ok(JSON.stringify({ items: args.includes("supervisor") ? [] : state.items, metrics: { status_version: 1 } }));
    if (args.includes("ask")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
    return ok("web");
  };
  return { state, docker };
}

/** 承認待ちが出たときの要約値。サーバーがその資料を求める */
async function digestOfWaiting(): Promise<string> {
  const { state, docker } = fakeContainer();
  state.items = [WAITING];
  const [place] = await readSessionApprovals([{ container_id: SES, run: (command) => (args) => docker(["exec", "c", command, ...args]) }]);
  return place!.approvals[0]!.digest;
}

async function startWith(docker: CommandRunner): Promise<Harness> {
  h = await createHarness({ server: { interval: 60 } });
  h.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: docker });
  return h;
}

describe("runCommand: 質問と承認待ちの印", () => {
  it("承認待ちが出てから 10 秒以内に、資料を送り始める", async () => {
    const { state, docker } = fakeContainer();
    const { server, clock, runFor, runUntil, times } = await startWith(docker);
    server.wantedApprovals = [{ container_id: SES, digest: await digestOfWaiting() }];
    // 60 秒ごとの読み取りが終わった直後に出す。印が無ければ、次の読み取りまで 1 分近く待つ
    await runFor(65_000);
    state.items = [WAITING];
    state.mark = "2 2";
    const appearedAt = clock.now();
    await runUntil(() => server.approvals.length > 0);
    const sentAt = times[server.paths.findIndex((path) => path.endsWith("approvals/create"))]!;
    expect(sentAt - appearedAt).toBeLessThanOrEqual(10_000);
  }, 60_000);

  it("何も変わらない間は、`--status` も `docker exec` も、直す前より多く打たない", async () => {
    const { state, docker } = fakeContainer();
    const { runFor } = await startWith(docker);
    await runFor(65_000);
    state.execs.length = 0;
    await runFor(300_000);
    // 直す前の実装（種類ごとに 10 秒ごとの `docker exec`）は、同じ 5 分に `--status` を 10 回、`docker exec` を合わせて 250 回打っていた
    expect(state.execs.filter(isStatus).length).toBeLessThanOrEqual(10);
    expect(state.execs.length).toBeLessThanOrEqual(250);
  }, 60_000);
});

describe("createPolls: 読んでいる間の変化", () => {
  it("`ndf` の様子を読んでいる間に印が変わったら、読み終えてから、間隔を待たずにもう一度読む", async () => {
    let mark = "1 1";
    let reads = 0;
    let finish = (): void => undefined;
    const place: SessionPlace = { container_id: SES, run: () => async () => ok(`mark\t${mark}\n`) };
    const base = { log: () => undefined, signal: undefined, status: { paused: false }, waker: { wake: () => undefined } } as unknown as RunBase;
    const polls = createPolls(base, {
      sessions: { places: async () => [place], jobs: createSessionJobs({ runnerOf: (_id, command) => place.run(command), operate: noOperate }), manager: { checkSidecars: async () => undefined } },
      approvals: () => ({
        read: async () => {
          reads += 1;
          await new Promise<void>((resolve) => (finish = resolve));
          return false;
        },
      }),
      queues: () => ({ read: async () => false }),
      areas: () => [],
    } as unknown as PollsDeps);
    const turn = async (at: number) => {
      polls.area.poll?.(at);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await turn(0);
    mark = "2 2";
    await turn(5_000);
    await turn(5_001);
    expect(reads).toBe(1);
    finish();
    await turn(5_002);
    await turn(5_003);
    expect(reads).toBe(2);
    finish();
    await turn(10_000);
    expect(reads).toBe(2);
  });

  it("キューの読み取りが長引いている間に印が変わっても、承認はその終わりを待たずに読み、読めたらすぐ起こす", async () => {
    let mark = "1 1";
    let reads = 0;
    let wakes = 0;
    const place: SessionPlace = { container_id: SES, run: () => async () => ok(`mark\t${mark}\n`) };
    const base = { log: () => undefined, signal: undefined, status: { paused: false }, waker: { wake: () => (wakes += 1) } } as unknown as RunBase;
    const polls = createPolls(base, {
      sessions: { places: async () => [place], jobs: createSessionJobs({ runnerOf: (_id, command) => place.run(command), operate: noOperate }), manager: { checkSidecars: async () => undefined } },
      approvals: () => ({
        read: async () => {
          reads += 1;
          return mark === "2 2";
        },
      }),
      queues: () => ({ read: () => new Promise<boolean>(() => undefined) }),
      areas: () => [],
    } as unknown as PollsDeps);
    const turn = async (at: number) => {
      polls.area.poll?.(at);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await turn(0);
    expect(reads).toBe(1);
    mark = "2 2";
    await turn(5_000);
    const before = wakes;
    await turn(5_001);
    expect(reads).toBe(2);
    expect(wakes).toBe(before + 1);
  });
});

describe("readSessionApprovals: 複数のコンテナ", () => {
  it("1 つのコンテナの `ndf` が戻らない間も、ほかのコンテナの `ndf` を読み始める", async () => {
    const { state, docker } = fakeContainer();
    state.items = [WAITING];
    const started: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const placeOf = (container_id: string, isHeld: boolean): SessionPlace => ({
      container_id: container_id as SessionPlace["container_id"],
      run: (command) => async (args) => {
        if (command === "ndf") {
          started.push(container_id);
          if (isHeld) await held;
        }
        return await docker(["exec", "c", command, ...args]);
      },
    });
    const reading = readSessionApprovals([placeOf("ses_a", true), placeOf("ses_b", false)]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toContain("ses_b");
    release();
    // 結果は、渡したコンテナの順のまま
    expect((await reading).map(({ container_id, approvals }) => [container_id, approvals.length])).toEqual([["ses_a", 1], ["ses_b", 1]]);
  });
});
