import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDetachRecord, writeDetachRecord } from "../src/detach-record.ts";
import { DELETED_HINT } from "../src/deleted-machine.ts";
import { readStopMark } from "../src/pc-stops.ts";
import { PAUSED_FILE } from "../src/status.ts";
import { A, type FakeDocker, fakeDocker, removals, WEB } from "./fixtures/detach-docker.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 常駐を通しで動かし、フロントからの切り離しの指示と、登録を解除された 401 の扱いを確かめる（#3001。docs/nd-factory/detail/pc-stops.md）

const ID = "0193a1b2-0000-7000-8000-000000000001";
const DELETED = { status: 401, body: { type: "about:blank", status: 401, reason: "machine_deleted" } };

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const running = (docker: FakeDocker): string[] => [...docker.containers.entries()].flatMap(([name, c]) => (c.running ? [name] : []));
const starts = (docker: FakeDocker): string[][] => docker.calls.filter(([first, second]) => first === "start" || first === "run" || (first === "container" && second === "start"));

/** `run` が自分で終わるまで、時計を進める */
async function finish(harness: Harness): Promise<number> {
  let code: number | undefined;
  void harness.finished().then((ended) => (code = ended));
  while (code === undefined) {
    harness.clock.advanceTo(harness.clock.nextAt() ?? harness.clock.now() + 1);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return code;
}

/** 切り離しで消すコマンド。常駐がふだんから片付ける一時のコンテナは除く */
const removed = (docker: FakeDocker): string[][] => removals(docker).filter((args) => !args.at(-1)?.endsWith("-cleanup"));

describe("フロントからの切り離しの指示", () => {
  it.each([
    ["ふだん", false],
    ["会話の送信を一時停止している間", true],
  ])("%sも、一覧を送って答えを待ち、残し終えたら、残りを消すプロセスを起こして終了コード 0 で終わる", async (_name, paused) => {
    h = await createHarness();
    const { server, dir } = h;
    if (paused) await writeFile(join(dir, PAUSED_FILE), new Date(h.clock.now()).toISOString());
    const docker = fakeDocker({ [A]: [WEB] });
    const spawned: string[] = [];
    server.detachWanted = { detach_id: ID, answers: null };
    h.start({ sessionDocker: docker.runner, startRemoval: () => void spawned.push("removal") });
    await h.runUntil(() => server.detachReports.length === 1);
    const [listed] = server.detachReports;
    if (listed?.phase !== "choosing") throw new Error("一覧が届いていない");
    expect(spawned).toEqual([]);

    server.detachWanted = { detach_id: ID, answers: listed.changes.map(({ change_id, changes, commits, stashes, digest }) => ({ change_id, changes, commits, stashes, digest, choice: "push" as const })) };
    expect(await finish(h)).toBe(0);
    expect(spawned).toEqual(["removal"]);
    expect(server.detachReports.map(({ phase }) => phase)).toEqual(["choosing", "saving"]);
    expect((await readDetachRecord(dir))?.stage).toBe("removing");
    expect(removed(docker)).toEqual([]);
    expect(server.invalid).toBe(0);
  });

  it("消している途中で PC が落ちたら、起き直した常駐は何も送らず、残りを消すプロセスを起こして終わる", async () => {
    h = await createHarness();
    await writeDetachRecord(h.dir, { detach_id: ID, stage: "removing", answers: [], settled: [] });
    const spawned: string[] = [];
    h.start({ startRemoval: () => void spawned.push("removal") });
    expect(await h.finished()).toBe(0);
    expect(spawned).toEqual(["removal"]);
    expect(h.server.paths).toEqual([]);
  });
});

describe("フロントからの終了の指示（#3195）", () => {
  it("止め終えた印を届けてから、常駐サービスを止めるプロセスを起こして終了コード 0 で終わる", async () => {
    h = await createHarness();
    const { server, dir } = h;
    const docker = fakeDocker({ [A]: [WEB] });
    const spawned: string[] = [];
    server.stopWanted = { kind: "quit", order_id: ID, force: false };
    h.start({ sessionDocker: docker.runner, startQuit: () => void spawned.push(`quit: ${server.stopWanted === null ? "受けた" : "まだ"}`) });

    expect(await finish(h)).toBe(0);
    expect(spawned).toEqual(["quit: 受けた"]);
    expect(await readStopMark(dir)).toMatchObject({ kind: "quit", from: "front", phase: "stopped", sessions: [A] });
    expect(running(docker)).toEqual(["my-postgres", "my-dev"]);
    expect(server.invalid).toBe(0);
  });
});

describe("登録を解除された PC（401 machine_deleted）", () => {
  it("動いているセッションをすべて強制で止めて detach を案内し、データを消さない。起き直しても何も起こさない", async () => {
    h = await createHarness({ server: { respondWith: () => DELETED } });
    const docker = fakeDocker({ [A]: [WEB] });
    const before = [docker.containers.size, docker.volumes.size, docker.images.size];
    // 強制では、Git の書き込みを待たない
    docker.busyGit(1_000_000);
    const notices: string[] = [];
    const deps = { sessionDocker: docker.runner, osNotice: async (_title: string, body: string) => (notices.push(body), "shown" as const) };
    h.start(deps);
    expect(await h.finished()).toBe(3);

    expect(running(docker)).toEqual(["my-postgres", "my-dev"]);
    expect(await readStopMark(h.dir)).toMatchObject({ phase: "stopped", sessions: [A] });
    expect(notices).toEqual([DELETED_HINT]);
    expect(DELETED_HINT).toContain("nd-runtime detach");
    expect(removed(docker)).toEqual([]);
    expect([docker.containers.size, docker.volumes.size, docker.images.size]).toEqual(before);

    docker.calls.length = 0;
    const sent = h.server.paths.length;
    h.start(deps);
    expect(await h.finished()).toBe(0);
    expect(starts(docker)).toEqual([]);
    expect(running(docker)).toEqual(["my-postgres", "my-dev"]);
    expect(h.server.paths).toHaveLength(sent);
    expect(notices).toHaveLength(1);
  });
});
