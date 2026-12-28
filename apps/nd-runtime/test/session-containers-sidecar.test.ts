import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { sidecarMemory } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, type Made, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import { DONE, GIB, instruction, manager, process } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("始める・停止・再開・削除", () => {
  it("docker を使うリポジトリにだけ、特権の無いサイドカーを付ける", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    expect(docker.containers.has(NAMES.sidecar)).toBe(false);
    docker.scripts["clone"] = ok("docker: yes\n");
    await process(m, instruction({ generation: 2 }));
    const { args, running } = docker.containers.get(NAMES.sidecar) as Made;
    expect(running).toBe(true);
    expect(args).toEqual(expect.arrayContaining(["--network", `container:${NAMES.container}`, "--memory", String(4 * GIB), "--memory-swap", String(8 * GIB)]));
    expect(args).not.toContain("--privileged");
  });

  // rootless の Docker の中で、本物のサイドカーが出したもの（2026-12-27）
  const REFUSED = "[rootlesskit:parent] error: failed to setup UID/GID map: newuidmap 71 [0 1000 1 1 100000 65536] failed: newuidmap: write to uid_map failed: Operation not permitted";
  const missionStart = (over: Partial<SessionInstruction> = {}) => instruction({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", mission: true } as never, ...over });
  const noted = (docker: FakeDocker) => docker.calls.filter((c) => c.includes("/opt/nd-session/docker-problem.json"));

  it("サイドカーを起こせない PC でも、ミッションのセッションは始め、理由を知らせと会話の案内へ渡す。起こせるようになって再開したら消す（#2837）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    let waits = 0;
    const m = manager(docker, { onProblem: (reason: string) => problems.push(reason), wait: async () => void (waits += 1) });
    docker.sidecarError = REFUSED;
    const [report] = await process(m, missionStart());
    expect(report).toMatchObject({ kind: "running", docker_problem: REFUSED });
    expect(problems).toContain("session_sidecar_not_started");
    // 終わったサイドカーを待ち続けない
    expect(waits).toBe(0);
    expect(docker.containers.has(NAMES.sidecar)).toBe(false);
    expect(docker.inputs.find((i) => i.args.includes("/opt/nd-session/docker-problem.json"))?.input).toBe(JSON.stringify({ text: REFUSED }));
    docker.sidecarError = null;
    await process(m, missionStart({ kind: "stop", generation: 2 }));
    const [resumed] = await process(m, missionStart({ generation: 3 }));
    expect(resumed).toMatchObject({ kind: "running" });
    expect(resumed).not.toHaveProperty("docker_problem");
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
    expect(noted(docker).at(-1)).toEqual(expect.arrayContaining(["rm", "-f"]));
  });

  it("docker を使うリポジトリの開発のセッションは、サイドカーを起こせなければ、出力を添えて失敗にする（#2837）", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    docker.sidecarError = REFUSED;
    expect(await process(manager(docker), instruction())).toEqual([{ ...DONE, kind: "failed", step: "sidecar", problem: { code: "container_failed", text: REFUSED } }]);
    expect(noted(docker)).toEqual([]);
  });

  it.each([
    ["rootless の Docker", "         0       1000          1\n         1     100000      65536\n", true],
    ["userns-remap の Docker", "         0     165536      65536\n", true],
    ["番号を置き換えない Docker", "         0          0 4294967295\n", false],
    ["既定の範囲も入る、広い範囲の rootless の Docker", "         0       1000          1\n         1     100000     200000\n", false],
    ["範囲を読めない Docker", "", false],
  ])("%sでは、サイドカーの番号の範囲と作業場所の権限を、PC の Docker に合わせる（#2837）", async (_name, uidMap, narrow) => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    docker.uidMap = uidMap;
    expect(await process(manager(docker), instruction())).toMatchObject([{ kind: "running" }]);
    const placed = docker.calls.flatMap((c, at) => (c[0] === "cp" && String(c.at(-1)).startsWith(`${NAMES.sidecar}:`) ? [{ to: c.at(-1), at }] : []));
    expect(placed.map((p) => p.to)).toEqual(narrow ? [`${NAMES.sidecar}:/etc/subuid`, `${NAMES.sidecar}:/etc/subgid`] : []);
    const started = docker.calls.findIndex((c) => c[0] === "start" && c[1] === NAMES.sidecar);
    for (const { at } of placed) expect(at).toBeLessThan(started);
    const share = docker.calls.find((c) => c.includes("share")) ?? [];
    expect(share.slice(share.indexOf("share"))).toEqual(narrow ? ["share", "1001"] : ["share"]);
  });

  const shares = (docker: FakeDocker) => docker.calls.filter((c) => c.at(-1) === "share");

  it("docker を使うリポジトリでは、始めるときも再開のときも、サイドカーの前に作業場所だけをマウントした一時のコンテナで権限を付ける（#773）", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    expect(shares(docker)).toEqual([]);
    docker.scripts["clone"] = ok("docker: yes\n");
    await process(m, instruction({ generation: 2 }));
    const [share] = shares(docker) as [string[]];
    expect(share.filter((_, n) => share[n - 1] === "--mount")).toEqual([`type=volume,src=${NAMES.work},dst=/work`]);
    expect(share).toEqual(expect.arrayContaining(["--rm", "--network", "none", "no-new-privileges"]));
    expect(docker.calls.indexOf(share)).toBeLessThan(docker.calls.findIndex((c) => c[0] === "start" && c[1] === NAMES.sidecar));
    await process(m, instruction({ kind: "stop", generation: 3 }));
    await process(m, instruction({ generation: 4 }));
    expect(shares(docker)).toHaveLength(2);
  });

  it("作業場所に権限を付けられなくても、理由を記録してセッションを始める（#773）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    docker.scripts["clone"] = ok("docker: yes\n");
    docker.scripts["share"] = bad(1, "setfacl: /work: Operation not supported");
    expect(await process(manager(docker, { onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_work_not_shared"]);
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
  });
});

describe("サイドカーのメモリの上限（#930）", () => {
  it.each([
    ["30 GB の PC は半分", 30 * GIB, 15 * GIB],
    ["8 GB の PC は 4 GB", 8 * GIB, 4 * GIB],
    ["8 GB を割り当てた VM（7.7 GiB に見える）も 4 GB", 7.7 * GIB, 4 * GIB],
    ["4 GB より少ない PC は、ある分だけ", 3 * GIB, 3 * GIB],
    ["読めなければ 4 GB", null, 4 * GIB],
  ])("%s", (_, total, expected) => {
    expect(sidecarMemory(total)).toBe(expected);
  });

  /** 4 GB で作ったサイドカーが動いていて、Docker が使えるメモリを 30 GB と読める Docker */
  const withOldSidecar = async (): Promise<FakeDocker> => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    await process(manager(docker), instruction());
    expect(docker.containers.get(NAMES.sidecar)?.memory).toBe(4 * GIB);
    docker.memTotal = String(30 * GIB);
    docker.calls.length = 0;
    return docker;
  };
  const updates = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "update");
  const restarts = (docker: FakeDocker) => docker.calls.filter((c) => ["create", "start", "stop", "restart", "rm"].includes(c[0] as string));
  const UPDATE = ["update", "--memory", String(15 * GIB), "--memory-swap", String(30 * GIB), NAMES.sidecar];

  it("nd ランタイムを起動し直すと、動いているサイドカーを、作り直しも再起動もせずに 1 回だけ新しい上限にする", async () => {
    const docker = await withOldSidecar();
    const m = manager(docker);
    await m.checkSidecars();
    await m.checkSidecars();
    expect(updates(docker)).toEqual([UPDATE]);
    expect(restarts(docker)).toEqual([]);
  });

  it("セッションの起動でも、今あるサイドカーを作り直さずに新しい上限にする", async () => {
    const docker = await withOldSidecar();
    expect(await process(manager(docker), instruction({ generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "running" }]);
    expect(updates(docker)).toEqual([UPDATE]);
    expect(restarts(docker)).toEqual([]);
  });

  it("上限を変えられなくても、記録に残してセッションの起動を続け、次の見回りで試し直す", async () => {
    const docker = await withOldSidecar();
    const problems: string[] = [];
    let fail = true;
    const runner: CommandRunner = async (args, opts) => (fail && args[0] === "update" ? bad(1, "cannot update") : await docker.runner(args, opts));
    const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
    expect(await process(m, instruction({ generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "running" }]);
    expect(problems).toEqual(["session_sidecar_memory_not_updated"]);
    fail = false;
    await m.checkSidecars();
    expect(docker.containers.get(NAMES.sidecar)?.memory).toBe(15 * GIB);
  });

  it("Docker が使えるメモリを読めない間は、上げた上限を 4 GB へ戻さない", async () => {
    const docker = await withOldSidecar();
    await manager(docker).checkSidecars();
    docker.memTotal = "";
    await manager(docker).checkSidecars();
    expect(docker.containers.get(NAMES.sidecar)?.memory).toBe(15 * GIB);
  });

  it("強制終了の回数が増えたときだけ、セッションと回数を知らせる。起動し直した nd ランタイムは、前からの回数を知らせない", async () => {
    const docker = await withOldSidecar();
    docker.memoryKills = 4;
    const kills: unknown[][] = [];
    const m = manager(docker, { onOutOfMemory: (...args: unknown[]) => kills.push(args) });
    await m.checkSidecars();
    expect(kills).toEqual([]);
    docker.memoryKills = 6;
    await m.checkSidecars();
    await m.checkSidecars();
    expect(kills).toEqual([[SES, 2, 6]]);
  });

  it("起動したばかりのサイドカーは、最初の見回りまでの強制終了も知らせる", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const kills: unknown[][] = [];
    const m = manager(docker, { onOutOfMemory: (...args: unknown[]) => kills.push(args) });
    await process(m, instruction());
    docker.memoryKills = 1;
    await m.checkSidecars();
    expect(kills).toEqual([[SES, 1, 1]]);
  });
});
