import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import { BROKEN_REPOSITORIES_MAX, machineStopMark, SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { CHECK_SCRIPT, createInterruptions } from "../src/interruptions.ts";
import { readRunning, STOP_FILE, writeRunning } from "../src/pc-stops.ts";
import { startsContainer } from "../src/storage-recovery.ts";
import { gitConfigEnv, MACHINE_ID } from "./support.ts";

// 操作せずに止まるとき（docs/nd-factory/pc-stop.md の「操作せずに止まるとき」）。Docker の終了・突然の停止・OS の終了の後に、止まったセッションだけを
// 確かめてから再開を頼み、Docker を自分では起こさないことを、偽の Docker で確かめる。Git の確かめの手順は、本物の git で打つ

const A = "ses_00000000-0000-7000-8000-00000000000a";
const B = "ses_00000000-0000-7000-8000-00000000000b";
const C = "ses_00000000-0000-7000-8000-00000000000c";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-interruptions-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

/** 偽の Docker。確かめの一時のコンテナは `checks` の出力を返す（無ければ壊れていない）。`running` は動いているセッションのコンテナ */
function world(over: { checks?: Record<string, string> } = {}) {
  const calls: string[][] = [];
  const running = new Set<string>();
  const docker: CommandRunner = async (args) => {
    calls.push([...args]);
    const [first, second] = args;
    if (first === "container" && second === "inspect") return ok("sha256:image\n");
    if (first === "run") {
      const session = /src=nd-(ses_[^,]+)-work/.exec(args.join(" "))?.[1] ?? "";
      return ok(over.checks?.[session] ?? "checked: 0\n");
    }
    if (first === "ps") return ok([...running].map((id) => `${id} acme/web`).join("\n"));
    if (first === "exec" || first === "stop") {
      running.delete(String(second).replace(/^nd-/, "").replace(/-docker$/, ""));
      return ok();
    }
    return ok();
  };
  let checked = 0;
  const logs: string[] = [];
  const interruptions = createInterruptions({
    dir,
    machineId: MACHINE_ID,
    docker,
    stop: { machineId: MACHINE_ID, docker, out: () => undefined, now: () => 0, wait: async () => undefined },
    now: () => Date.parse("2026-12-22T00:00:00.000Z"),
    onChecked: () => {
      checked += 1;
    },
    logger: { info: (msg) => void logs.push(msg), warn: (msg) => void logs.push(msg) },
  });
  /** 確かめが済むまで、ハートビートの回を繰り返す */
  const copyAfterChecks = async (reading: HeartbeatContainers) => {
    const before = checked;
    const first = await interruptions.copy(reading);
    if (first !== null) return first;
    for (let i = 0; checked === before && i < 200; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    if (checked === before) return first;
    return await interruptions.copy(reading);
  };
  return { interruptions, calls, running, logs, copyAfterChecks };
}

const ready = (sessions: Record<string, "running" | "stopped" | "paused">): HeartbeatContainers => ({ state: "ready", sessions: Object.entries(sessions).map(([session_id, state]) => ({ session_id, state })), free_memory_bytes: 0 });
const DOCKER_DOWN: HeartbeatContainers = { state: "docker_unavailable", free_memory_bytes: 0 };

describe("利用者が Docker を終了したとき", () => {
  it("止まっている間は Docker を起こさず再開も頼まない。Docker が戻ったら、止まる前に動いていたセッションだけを確かめてから再開を頼む", async () => {
    const w = world();
    // Docker が動いていて、A と B が動いている。C は人が前から止めている
    expect(await w.interruptions.copy(ready({ [A]: "running", [B]: "running", [C]: "stopped" }))).toBeNull();
    expect(await readRunning(dir)).toEqual([A, B]);

    // 利用者が Docker を終了した
    for (let i = 0; i < 5; i += 1) expect(await w.interruptions.copy(DOCKER_DOWN)).toBeNull();
    expect(w.calls.filter((c) => startsContainer(c) || c.includes("desktop"))).toEqual([]);
    expect(await readRunning(dir)).toEqual([A, B]);

    // 利用者が Docker を起動した。コンテナは止まっている
    const copy = await w.copyAfterChecks(ready({ [A]: "stopped", [B]: "stopped", [C]: "stopped" }));
    expect(copy).toMatchObject({ from: "os", phase: "starting", generation: 1 });
    expect(copy?.sessions.sort()).toEqual([A, B]);
    expect(copy).not.toHaveProperty("broken");
    // 確かめは、止まったセッションの作業場所を、読むだけ・ネットワーク無しの一時のコンテナで見る
    const checks = w.calls.filter((c) => c[0] === "run");
    expect(checks).toHaveLength(2);
    for (const c of checks) expect(c).toEqual(expect.arrayContaining(["--rm", "--network", "none", "--cap-drop", "ALL"]));
    expect(checks.every((c) => c.some((a) => a.endsWith(",readonly")))).toBe(true);
    // コンテナは PC の側では起こさない（サーバーの再開の照らしを通す）
    expect(w.calls.filter((c) => c[0] === "start")).toEqual([]);

    // サーバーが受けたら、もう頼まない
    await w.interruptions.settled(1);
    expect(await w.interruptions.copy(ready({ [A]: "stopped", [B]: "stopped", [C]: "stopped" }))).toBeNull();
    expect(await readRunning(dir)).toEqual([]);
  });

  it("Docker が動いている間に人が止めたセッションは、その後 Docker が止まって戻っても再開しない", async () => {
    const w = world();
    await w.interruptions.copy(ready({ [A]: "running", [B]: "running" }));
    w.interruptions.instructed([{ session_id: B, kind: "stop" }]);
    await w.interruptions.copy(ready({ [A]: "running", [B]: "running" }));
    await w.interruptions.copy(DOCKER_DOWN);

    expect((await w.copyAfterChecks(ready({ [A]: "stopped", [B]: "stopped" })))?.sessions).toEqual([A]);
  });

  it("ハートビートの間に Docker が終わって戻っても（収集コンテナで Docker を呼べなかった）、止まったセッションを見つける", async () => {
    const w = world();
    await w.interruptions.copy(ready({ [A]: "running" }));
    w.interruptions.dockerLost();

    expect((await w.copyAfterChecks(ready({ [A]: "stopped" })))?.sessions).toEqual([A]);
  });

  it("Docker を呼べるまま止まったセッション（人がコンテナを止めた・中で落ちた）は、再開しない", async () => {
    const w = world();
    await w.interruptions.copy(ready({ [A]: "running" }));

    expect(await w.interruptions.copy(ready({ [A]: "stopped" }))).toBeNull();
    expect(w.calls.filter((c) => c[0] === "run")).toEqual([]);
  });

  it("予備タンクを確かめる前（storage_reserving）は、再開を頼まない", async () => {
    const w = world();
    await w.interruptions.copy(ready({ [A]: "running" }));
    await w.interruptions.copy(DOCKER_DOWN);

    expect(await w.interruptions.copy({ ...ready({ [A]: "stopped" }), state: "storage_reserving" })).toBeNull();
    expect((await w.copyAfterChecks(ready({ [A]: "stopped" })))?.sessions).toEqual([A]);
  });
});

describe("突然の停止と、次の起動の確かめ", () => {
  it("一時停止中のセッションは、止まったものとも動いていたものともせず、後で止まっても再開しない（#3006）", async () => {
    await writeRunning(dir, [A]);
    const w = world();

    expect(await w.interruptions.copy(ready({ [A]: "paused" }))).toBeNull();
    expect(await readRunning(dir)).toEqual([]);
    await w.interruptions.copy(DOCKER_DOWN);
    expect(await w.interruptions.copy(ready({ [A]: "stopped" }))).toBeNull();
    expect(w.calls.filter((c) => c[0] === "run")).toEqual([]);
  });

  it("前の起動の動いていた記録が残っていれば、起動の後の最初の回に、止まっていたものだけを確かめてから再開を頼む", async () => {
    await writeRunning(dir, [A, B]);
    const w = world();

    const copy = await w.copyAfterChecks(ready({ [A]: "stopped", [B]: "running" }));
    expect(copy).toMatchObject({ from: "os", phase: "starting", sessions: [A] });
    // 動いているもの（nd ランタイムだけが起こし直された）は確かめない
    expect(w.calls.filter((c) => c[0] === "run").map((c) => c.join(" "))).toEqual([expect.stringContaining(`src=nd-${A}-work`)]);
  });

  it("Git のリポジトリが壊れたセッションは起こさず、写しに壊れたリポジトリを載せる", async () => {
    await writeRunning(dir, [A, B]);
    const w = world({ checks: { [A]: "broken: web\nbroken: web/.worktrees/run/7\nchecked: 1\n" } });

    const copy = await w.copyAfterChecks(ready({ [A]: "stopped", [B]: "stopped" }));
    expect(copy?.sessions).toEqual([B]);
    expect(copy?.broken).toEqual([{ session_id: A, repositories: ["web", "web/.worktrees/run/7"] }]);
    expect(w.interruptions.remaining()).toEqual({});
  });

  it("壊れたリポジトリと起こすセッションを上限で切ったら、残りの数を写しの外に分け、写しは前の版の API が知る項目だけにする（#4047）", async () => {
    const ids = Array.from({ length: SESSION_CONTAINERS_MAX + 2 }, (_, i) => `ses_00000000-0000-7000-8000-${String(i).padStart(12, "0")}`);
    const first = ids[0]!;
    await writeRunning(dir, ids);
    const names = Array.from({ length: BROKEN_REPOSITORIES_MAX + 3 }, (_, i) => `web/${i}`);
    const w = world({ checks: { [first]: [...names.map((name) => `broken: ${name}`), "checked: 0", ""].join("\n") } });

    const copy = await w.copyAfterChecks(ready(Object.fromEntries(ids.map((id) => [id, "stopped" as const]))));
    // 前の版の API の形は、写しの中の知らない項目と、上限を超えた一覧を断る
    expect(machineStopMark.parse(copy)).toEqual(copy);
    expect(Object.keys(copy ?? {}).sort()).toEqual(["broken", "from", "generation", "kind", "left", "phase", "sessions", "stopped_at"]);
    expect(copy?.broken).toEqual([{ session_id: first, repositories: names.slice(0, BROKEN_REPOSITORIES_MAX) }]);
    expect(copy?.sessions).toHaveLength(SESSION_CONTAINERS_MAX - 1);
    const remaining = { stop_sessions_remaining: 2, broken_repositories_remaining: [{ session_id: first, remaining: 3 }] };
    expect(w.interruptions.remaining()).toEqual(remaining);

    // 受けてもらった後は、切った分だけを頼む
    await w.interruptions.settled(1);
    expect((await w.copyAfterChecks(ready(Object.fromEntries(ids.map((id) => [id, "stopped" as const])))))?.sessions).toEqual(ids.slice(SESSION_CONTAINERS_MAX));
    expect(w.interruptions.remaining()).toEqual({});
  });

  it("確かめの手順を打てなければ、記録に残して壊れていないとみなす（再開を止め続けない）", async () => {
    await writeRunning(dir, [A]);
    const w = world({ checks: { [A]: "" } });

    expect((await w.copyAfterChecks(ready({ [A]: "stopped" })))?.sessions).toEqual([A]);
    expect(w.logs).toContain("session_check_failed");
  });

  it("利用者が休ませた後は、確かめも再開もせず、印のまま送り、動いていた記録を消す", async () => {
    await writeRunning(dir, [A]);
    const mark = { kind: "quit", generation: 2, stopped_at: "2026-12-21T03:30:00.000Z", from: "pc", sessions: [B], phase: "stopped", left: [] };
    await writeFile(join(dir, STOP_FILE), JSON.stringify(mark));
    const w = world();

    expect(await w.interruptions.copy(ready({ [A]: "stopped", [B]: "stopped" }))).toEqual(mark);
    expect(w.calls).toEqual([]);
    expect(await readRunning(dir)).toEqual([]);
  });

  it("戻している途中の印に、操作せずに止まったものを足して、確かめてから頼む。サーバーが受けたら印を消す", async () => {
    await writeRunning(dir, [A]);
    await writeFile(join(dir, STOP_FILE), JSON.stringify({ kind: "rest", generation: 3, stopped_at: "2026-12-21T03:30:00.000Z", from: "pc", sessions: [B], phase: "starting", left: [] }));
    const w = world();

    const copy = await w.copyAfterChecks(ready({ [A]: "stopped", [B]: "stopped" }));
    expect(copy).toMatchObject({ kind: "rest", from: "pc", generation: 3, phase: "starting" });
    expect(copy?.sessions.sort()).toEqual([A, B]);
    await w.interruptions.settled(3);
    expect(await readdir(dir)).not.toContain(STOP_FILE);
  });
});

describe("OS の終了（SIGTERM）", () => {
  it("動いているセッションを強制で並べて止め、次の起動で再開するよう記録に残す", async () => {
    const w = world();
    w.running.add(A).add(B);

    await w.interruptions.osEnding(new Promise(() => undefined));

    const scripts = w.calls.filter((c) => c[0] === "exec" && c.includes("/opt/nd-session/session.sh"));
    expect(scripts.map((c) => c[1]).sort()).toEqual([`nd-${A}`, `nd-${B}`]);
    for (const c of scripts) expect(c).toContain("force");
    expect(w.calls.filter((c) => c[0] === "stop").map((c) => c[1]).sort()).toEqual([`nd-${A}`, `nd-${A}-docker`, `nd-${B}`, `nd-${B}-docker`]);
    expect(await readRunning(dir)).toEqual([A, B]);
    // 止めている途中に見たコンテナの様子で、記録を書き換えない
    await w.interruptions.copy(ready({ [A]: "stopped", [B]: "stopped" }));
    expect(await readRunning(dir)).toEqual([A, B]);
  });

  it("与えられた時間を過ぎたら、止め終わるのを待たずに終わる", async () => {
    const w = world();
    w.running.add(A);
    const hanging: CommandRunner = async () => await new Promise(() => undefined);
    const interruptions = createInterruptions({ dir, machineId: MACHINE_ID, docker: hanging, stop: { machineId: MACHINE_ID, docker: hanging, out: () => undefined, now: () => 0, wait: async () => undefined }, now: () => 0, onChecked: () => undefined, logger: { info: () => undefined, warn: () => undefined } });

    await interruptions.osEnding(Promise.resolve());
  });

  it("利用者が休ませていれば、何も止めない", async () => {
    await writeFile(join(dir, STOP_FILE), JSON.stringify({ kind: "rest", generation: 2, stopped_at: "2026-12-21T03:30:00.000Z", from: "pc", sessions: [], phase: "stopped", left: [] }));
    const w = world();
    w.running.add(A);

    await w.interruptions.osEnding(new Promise(() => undefined));
    expect(w.calls).toEqual([]);
  });
});

describe("Git の確かめの手順（本物の git）", () => {
  let work: string;
  const run = async (command: string, args: readonly string[], cwd = work): Promise<{ code: number; out: string }> =>
    await new Promise((resolve) =>
      execFile(command, [...args], { cwd, env: { PATH: env["PATH"] ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" } }, (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` }),
      ),
    );
  const check = async (): Promise<string> => (await run("bash", ["-c", CHECK_SCRIPT, "bash", work])).out;

  beforeEach(async () => {
    work = join(dir, "work");
    await mkdir(join(work, ".nd"), { recursive: true });
    for (const name of ["web", "api"]) {
      await run("git", ["init", "-q", "-b", "main", name]);
      await writeFile(join(work, name, "a.txt"), name);
      await run("git", ["add", "a.txt"], join(work, name));
      await run("git", ["commit", "-q", "-m", "first"], join(work, name));
    }
  });

  it("壊れていなければ、何も挙げずに見終える。途切れた実行の数を数える", async () => {
    await writeFile(join(work, ".nd", "runs-stopping"), '{"name":"#7"}\n{"name":"#8"}\n');
    expect(await check()).toBe("checked: 2\n");
  });

  it("書き込みの途中で残ったロックと、履歴の欠けたリポジトリを挙げる", async () => {
    await writeFile(join(work, "web", ".git", "index.lock"), "");
    const head = (await run("git", ["rev-parse", "HEAD"], join(work, "api"))).out.trim();
    await rm(join(work, "api", ".git", "objects", head.slice(0, 2), head.slice(2)));

    expect((await check()).split("\n").sort()).toEqual(["", "broken: api", "broken: web", "checked: 0"]);
  });
});

describe("満杯からの復旧で止まったセッション（#1762・#1770）", () => {
  const stopped = ready({ [A]: "stopped", [B]: "stopped", [C]: "stopped" });
  /** 確かめが済み、頼んでよいものが決まるまで待つ */
  const untilChecked = async (w: ReturnType<typeof world>, count: number) => {
    for (let i = 0; w.logs.filter((l) => l === "session_checked").length < count && i < 200; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  };

  it("確かめが済むまで頼まず、済んだら resume_sessions だけで頼む。サーバーが済ませたら忘れる", async () => {
    const w = world();
    await w.interruptions.copy(ready({ [A]: "running", [B]: "running" }));
    w.interruptions.dockerLost();
    w.interruptions.add([A]);

    // B は利用者が Docker を終了したときと同じに写しで頼み、A は写しに載せない
    expect(await w.interruptions.copy(stopped)).toBeNull();
    expect(w.interruptions.checkedOf([A, B])).toEqual([]);
    await untilChecked(w, 2);
    expect(await w.interruptions.copy(stopped)).toMatchObject({ phase: "starting", sessions: [B] });
    expect(w.interruptions.checkedOf([A, B])).toEqual([A]);

    // 写しを受けた後も、済んだと返るまで A は残り、常駐が止まっても記録から続けられる
    await w.interruptions.settled(1);
    expect(await w.interruptions.copy(stopped)).toBeNull();
    expect(w.interruptions.checkedOf([A])).toEqual([A]);
    expect(await readRunning(dir)).toEqual([A]);
    w.interruptions.resumed([A]);
    expect(w.interruptions.checkedOf([A])).toEqual([]);
    expect(await w.interruptions.copy(stopped)).toBeNull();
    expect(await readRunning(dir)).toEqual([]);
  });

  it("リポジトリが壊れていれば resume_sessions で頼まず、写しの broken で知らせる", async () => {
    const w = world({ checks: { [A]: "broken: web\nchecked: 0\n" } });
    w.interruptions.add([A]);
    expect(await w.copyAfterChecks(stopped)).toMatchObject({ phase: "starting", sessions: [], broken: [{ session_id: A, repositories: ["web"] }] });
    expect(w.interruptions.checkedOf([A])).toEqual([]);
  });

  it("人が止めたか、コンテナが消えたか、もう動いているものは頼まない", async () => {
    const w = world();
    w.interruptions.add([A, B, C]);
    await w.interruptions.copy(stopped);
    await untilChecked(w, 3);
    w.interruptions.instructed([{ session_id: A, kind: "stop" }]);
    expect(await w.interruptions.copy(ready({ [A]: "stopped", [B]: "running" }))).toBeNull();
    expect(w.interruptions.checkedOf([A, B, C])).toEqual([]);
  });
});
