import { spawnSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionMembersOf } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, SES, SES2 } from "./fixtures/fake-docker.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, manager, process, TEAM } from "./fixtures/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// セッションのコンテナに置く、チームのメンバーの一覧（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」。#3672）

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const FILE = "/opt/nd-session/members.json";
const PROJECT_FILE = "/opt/nd-session/project.json";
const START = Date.parse("2026-12-30T10:00:00.250Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RUNNING = [{ session_id: SES, state: "running" as const }];
const STOPPED = [{ session_id: SES, state: "stopped" as const }];
const PAUSED = [{ session_id: SES, state: "paused" as const }];
const TWO = { github_user_ids: ["1002", "1003"], unlinked: 1 };
const ONE = { github_user_ids: ["1002"], unlinked: 0 };
const listOf = (version: number, members: SessionMembersOf["members"]): SessionMembersOf[] => [{ session_id: SES, version, members }];
const fileOf = (members: object, confirmed_at = "2026-12-30T10:00:00Z") => ({ version: 1, confirmed_at, ...members });

const writes = (docker: FakeDocker) => docker.inputs.filter(({ args }) => args.includes(FILE));
/** 置いた中身を順に並べたもの。消したら null */
const placed = (docker: FakeDocker) => writes(docker).map(({ input }) => (input === "" ? null : (JSON.parse(input) as unknown)));

function setup({ fails = () => false }: { fails?: (args: readonly string[]) => boolean } = {}) {
  const docker = fakeDocker();
  const clock = { ms: START };
  const problems: string[] = [];
  const runner: CommandRunner = async (args, opts) => {
    const result = await docker.runner(args, opts);
    return args.includes(FILE) && fails(args) ? bad(1, "") : result;
  };
  const m: SessionManager = manager(docker, { docker: runner, now: () => clock.ms, onProblem: (reason: string) => problems.push(reason) });
  /** ハートビートを 1 回送って `answer` を受け、裏の配置が済むのを待つ。送った求めを返す */
  const beat = async (answer: SessionMembersOf[] = [], sessions: Parameters<SessionManager["placeSessionMembers"]>[1] = RUNNING) => {
    const ask = m.membersAsk();
    m.placeSessionMembers(answer, sessions);
    await new Promise((resolve) => setImmediate(resolve));
    return ask;
  };
  return { docker, clock, problems, m, beat };
}

describe("置くファイル", () => {
  it("決めた形の JSON を、root の持ち物で、root のほかの人が書けない形で置く。umask が 0 の Docker でも、書きかけから書けない", async () => {
    const { docker, beat } = setup();
    await beat(listOf(3, TWO));
    const [write] = writes(docker);
    expect(write?.args.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
    const path = join(root, "members.json");
    const [sh, flag, script, ...rest] = write?.args.slice(5).map((arg) => (arg === FILE ? path : arg)) ?? [];
    expect([sh, flag]).toEqual(["sh", "-c"]);
    // 権限を変える手前で、書きかけのファイルの権限も見る
    const watched = script?.replace("&& chmod", '&& stat -c %a "$new" && chmod') ?? "";
    const done = spawnSync("sh", ["-c", `umask 0; exec sh -c "$0" "$@"`, watched, ...rest], { input: write?.input, encoding: "utf8" });
    expect([done.status, done.stdout.trim()]).toEqual([0, "644"]);
    expect((await stat(path)).mode & 0o777).toBe(0o644);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, confirmed_at: "2026-12-30T10:00:00Z", github_user_ids: ["1002", "1003"], unlinked: 1 });
  });

  it("応答に呼び名とメールアドレスが混ざっても、ファイルに入れない", async () => {
    const { docker, beat } = setup();
    await beat(listOf(1, { ...TWO, names: ["見本 太郎"], emails: ["ops@example.com"] } as SessionMembersOf["members"]));
    expect(placed(docker)).toEqual([fileOf(TWO)]);
  });
});

describe("置き直す時", () => {
  it("出入り・プロジェクトの移動・GitHub のつなぎ外しで版が変われば置き直し、変わらなければ何も打たない。渡せる一覧が無くなれば消す", async () => {
    const { docker, beat } = setup();
    expect(await beat(listOf(1, TWO))).toEqual({ held: [] });
    expect(await beat()).toEqual({ held: [{ session_id: SES, version: 1 }] });
    await beat(listOf(2, ONE));
    await beat();
    await beat(listOf(3, null));
    expect(await beat()).toEqual({ held: [{ session_id: SES, version: 3 }] });
    expect(placed(docker)).toEqual([fileOf(TWO), fileOf(ONE), null]);
  });

  it("始めるか再開したセッションに置き直す。止まっている間は触れず、版も持たない", async () => {
    const { docker, m, beat } = setup();
    await process(m, instruction());
    await beat(listOf(1, TWO));
    await process(m, instruction({ generation: 2 }));
    await beat();
    expect(placed(docker)).toEqual([fileOf(TWO), fileOf(TWO)]);
    await beat(listOf(2, ONE), STOPPED);
    expect(await beat([], STOPPED)).toEqual({ held: [] });
    expect(placed(docker)).toHaveLength(2);
    await beat(listOf(2, ONE));
    expect(placed(docker).at(-1)).toEqual(fileOf(ONE));
  });

  it("一時停止で凍っている間に変わった一覧は、覚えておいて、戻した後に置く", async () => {
    const { docker, beat } = setup();
    await beat(listOf(1, TWO));
    await beat(listOf(2, ONE), PAUSED);
    expect(placed(docker)).toEqual([fileOf(TWO)]);
    expect(await beat()).toEqual({ held: [{ session_id: SES, version: 2 }] });
    expect(placed(docker)).toEqual([fileOf(TWO), fileOf(ONE)]);
  });

  it("コンテナの様子を読めなかった回は、覚えた一覧を捨てない", async () => {
    const { beat } = setup();
    await beat(listOf(1, TWO));
    await beat([], []);
    expect(await beat()).toEqual({ held: [{ session_id: SES, version: 1 }] });
  });

  it("置けなければ古いファイルを消して記録に残し、次のハートビートで、求め直さずに試し直す", async () => {
    let isFull = false;
    const { docker, problems, beat } = setup({ fails: (args) => isFull && !args.includes("rm") });
    await beat(listOf(1, TWO));
    isFull = true;
    await beat(listOf(2, ONE));
    expect(placed(docker)).toEqual([fileOf(TWO), fileOf(ONE), null]);
    expect(problems).toEqual(["session_members_not_placed"]);
    isFull = false;
    expect(await beat()).toEqual({ held: [{ session_id: SES, version: 2 }] });
    expect(placed(docker).at(-1)).toEqual(fileOf(ONE));
  });
});

describe("確かめ直し", () => {
  it("一覧が変わらなくても、1 時間に 1 回は確かめ直しを求めて confirmed_at を新しくする。その間のハートビートでは求めない", async () => {
    const { docker, clock, m, beat } = setup();
    await beat(listOf(1, TWO));
    let asks = 0;
    for (let minute = 1; minute <= 180; minute += 1) {
      clock.ms = START + minute * MINUTE;
      const isAsked = m.membersAsk().confirm === true;
      if (isAsked) asks += 1;
      await beat(isAsked ? listOf(1, TWO) : []);
    }
    expect(asks).toBe(3);
    const times = placed(docker).map((file) => Date.parse((file as { confirmed_at: string }).confirmed_at));
    expect(times).toHaveLength(4);
    for (const [i, time] of times.entries()) if (i > 0) expect(time - (times[i - 1] ?? 0)).toBeLessThanOrEqual(HOUR);
  });

  it("答えが無い間は confirmed_at を新しくせず、ハートビートごとには求めない", async () => {
    const { docker, clock, beat } = setup();
    await beat(listOf(1, TWO));
    let asks = 0;
    for (let minute = 1; minute <= 120; minute += 1) {
      clock.ms = START + minute * MINUTE;
      if ((await beat()).confirm === true) asks += 1;
    }
    expect(placed(docker)).toEqual([fileOf(TWO)]);
    expect(asks).toBeGreaterThan(1);
    expect(asks).toBeLessThanOrEqual(14);
  });
});

describe("ハートビート", () => {
  it("一覧を求めて動いているセッションに置き、版を次の要求に載せる。出入りがあっても project.json を置き直さない", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server } = h;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction(), instruction({ session_id: SES2 })];
    server.enabledTeams = [TEAM];
    server.sessionProjects = [SES, SES2].map((session_id) => ({ session_id, project: { name: "acme-web", consultation: false, repositories: [{ github_repo: "acme/web", primary: true }], secrets: [], clouds: [] } }));
    server.sessionMembers = { version: 1, members: TWO };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const isHeld = (version: number) => server.heartbeats.at(-1)?.session_members?.held.filter((one) => one.version === version).length === 2;
    await h.runUntil(() => isHeld(1));
    await h.runFor(180_000);
    const projects = () => docker.calls.filter((c) => c.includes(PROJECT_FILE)).length;
    const [before, count] = [projects(), server.heartbeats.length];
    server.sessionMembers = { version: 2, members: ONE };
    await h.runUntil(() => isHeld(2));
    await h.runFor(180_000);
    expect(placed(docker).at(-1)).toMatchObject({ version: 1, ...ONE });
    expect(before).toBeGreaterThan(0);
    expect(projects()).toBe(before);
    expect(server.heartbeats.slice(count).every(({ session_members }) => session_members !== undefined && session_members.confirm === undefined)).toBe(true);
    expect(server.invalid).toBe(0);
  });
});
