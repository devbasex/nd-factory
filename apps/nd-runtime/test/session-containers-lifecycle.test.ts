import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { guardDocker } from "../src/storage-recovery.ts";
import { sessionNames, type SessionManager } from "../src/session-containers.ts";
import { COLLECTOR_IMAGE } from "../src/session-image.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, fakeDocker, type FakeDocker, type Made, NAMES, ok, seedSessions, SES, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("始める・停止・再開・削除", () => {
  it("ユーザーと所有PC の ndf設定は、始めるときも再開するときも、Claude Code を起動する前に渡す。渡せなくても始める（#752）", async () => {
    const docker = fakeDocker();
    const started: boolean[] = [];
    const problems: string[] = [];
    const deliverSettings = async (sessionId: string): Promise<void> => {
      expect(sessionId).toBe(SES);
      started.push(docker.calls.some((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start")));
      docker.calls.length = 0;
      throw new Error("docker が応えない");
    };
    const m = manager(docker, { deliverSettings, onProblem: (code: string) => problems.push(code) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    await process(m, instruction({ generation: 2, kind: "stop" }));
    docker.calls.length = 0;
    expect(await process(m, instruction({ generation: 3, kind: "start" }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    expect(started).toEqual([false, false]);
    expect(problems).toEqual(["ndf_settings_not_delivered", "ndf_settings_not_delivered"]);
  });

  it.each([
    ["付いていれば、会話を起こす手順にだけ渡す", { context_extension: true } as const, ["--env", "ND_CONTEXT_EXTENSION=1"]],
    ["無ければ、渡さない", {}, []],
  ])("上限の延長に答えられる印が%s", async (_name, over, expected) => {
    const docker = fakeDocker();
    expect(await process(manager(docker), instruction(over))).toEqual([{ ...DONE, kind: "running" }]);
    const execs = docker.calls.filter((c) => c[0] === "exec" && c.includes("/opt/nd-session/session.sh"));
    const start = execs.find((c) => c.includes("start"))!;
    expect(start.slice(1, start.indexOf(NAMES.container))).toEqual(expected);
    expect(execs.filter((c) => c !== start).flat()).not.toContain("ND_CONTEXT_EXTENSION=1");
  });

  it("イメージ・コンテナ・リポジトリ・Claude の順に進め、段階を知らせる", async () => {
    const docker = fakeDocker();
    const steps: string[] = [];
    const m: SessionManager = manager(docker, { onReport: () => steps.push(...m.reports().flatMap((r) => (r.kind === "step" ? [r.step] : []))) });
    expect(await process(m, instruction({ branch: "feature/login" }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(steps).toEqual(["image", "access", "project_image", "container", "repository", "claude"]);
    const scripts = docker.calls.flatMap((c) => (c.includes("/opt/nd-session/session.sh") ? [c.slice(c.indexOf("/opt/nd-session/session.sh") + 1)] : []));
    expect(scripts).toEqual([["init", SES], ["access", "acme/web"], ["project-dockerfile", "acme/web"], ["clone", "acme/web", "feature/login"], [expect.stringMatching(/^\d+$/)], ["update-ndf"], ["session-skills"], ["plugins-keep"], ["start", SES, "acme/web"]]);
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(true);
    // 収集コンテナは Docker と一緒に自動で起きない。nd ランタイムが予備タンクを確かめてから起こす（disk-space.md の「予備タンクが無い間」）
    expect(docker.containers.get("nd-relay-collector")?.args.join(" ")).toContain("--restart no");
    expect(await m.state()).toEqual({ state: "ready", sessions: [{ session_id: SES, state: "running" }], free_memory_bytes: 4096 });
  });

  it("クローンで分かった NDF の設定の有無とブランチを知らせる。決まりに合わない名前は落とし、30 個までにする", async () => {
    const docker = fakeDocker();
    const branches = ["main", "bad name", ...Array.from({ length: 40 }, (_, n) => `feature/${n}`)];
    docker.scripts["clone"] = ok(["docker: no", "ndf: no", ...branches.map((b) => `branch: ${b}`)].join("\n"));
    const [report] = await process(manager(docker), instruction());
    const facts = report?.kind === "running" ? report.repository : undefined;
    expect(facts?.ndf).toBe(false);
    expect(facts?.branches).toHaveLength(30);
    expect(facts?.branches.slice(0, 2)).toEqual(["main", "feature/0"]);
    // 全部の数を出さない前の版のコンテナでは、残りの数を付けない
    expect(facts).not.toHaveProperty("branches_remaining");
  });

  it.each([
    ["31 個あれば、残りは 1", 31, 31, 1],
    ["コンテナが 31 個で切っても、全部の数から数える", 31, 45, 15],
    ["ちょうど 30 個なら付けない", 30, 30, undefined],
    ["0 個なら付けない", 0, 0, undefined],
  ])("候補に載せなかったブランチの残りの数を知らせる: %s（#4163）", async (_name, listed, total, remaining) => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok(["docker: no", "ndf: no", `branches: ${total}`, ...Array.from({ length: listed }, (_, n) => `branch: feature/${n}`)].join("\n"));
    const [report] = await process(manager(docker), instruction());
    const facts = report?.kind === "running" ? report.repository : undefined;
    expect(facts?.branches).toHaveLength(Math.min(listed, 30));
    expect(facts?.branches_remaining).toBe(remaining);
  });

  it.each([
    ["読めた", "login: acme-dev", { github_login: "acme-dev" }],
    ["GitHub の名前の形でない", "login: a b", {}],
    ["前の版のコンテナ", "docker: no", {}],
  ])("クローンのときに読んだ本人の GitHub の名前を知らせる: %s（#2235）", async (_name, line, expected) => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok(["docker: no", "ndf: yes", line, "branch: main"].join("\n"));
    const [report] = await process(manager(docker), instruction());
    expect(report?.kind === "running" ? report.repository : undefined).toEqual({ ndf: true, branches: ["main"], ...expected });
  });

  it("コンテナの名前・ホスト名・NDF_MACHINE を、セッションごとに固定する", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    const first = docker.containers.get(NAMES.container)?.args ?? [];
    expect(first).toEqual(expect.arrayContaining(["--hostname", "nd-0000000000a1", "NDF_MACHINE=nd-0000000000a1"]));
    // 消えたコンテナを作り直しても、同じ名前になる
    docker.containers.delete(NAMES.container);
    await process(m, instruction({ generation: 2 }));
    expect(docker.containers.get(NAMES.container)?.args).toEqual(first);
    expect(sessionNames(SES2, MACHINE_ID).host).toBe("nd-0000000000a2");
  });

  it("止めると、作業を区切ってからコンテナを止める。再開は同じコンテナを起こす", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    docker.calls.length = 0;
    expect(await process(m, instruction({ kind: "stop", generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    const order = docker.calls.map((c) => c.join(" "));
    expect(order.findIndex((c) => c.includes("session.sh stop acme/web"))).toBeLessThan(order.indexOf(`stop ${NAMES.container}`));
    expect(await m.state()).toMatchObject({ sessions: [{ state: "stopped" }] });
    expect(await process(m, instruction({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    expect(sessionCreates(docker)).toEqual([]);
    expect(docker.volumes.has(NAMES.work)).toBe(true);
  });

  it("止めた・消したことを伝え、連れて止めた検証環境の名前を、止まった知らせに添える。再起動の印も渡す（#2948）", async () => {
    const docker = fakeDocker();
    const told: unknown[] = [];
    const m: SessionManager = manager(docker, {
      onSessionStopped: async (sessionId: string, isRestarting: boolean) => {
        // 止まったことを伝えるときには、もう途中と数えない
        told.push([sessionId, isRestarting, m.underway()]);
        return isRestarting ? null : "shop";
      },
    });
    m.accept([instruction()], [TEAM]);
    expect(m.underway()).toEqual([SES]);
    await m.idle();
    m.sent(m.reports());
    expect(m.underway()).toEqual([]);

    m.accept([instruction({ kind: "stop", generation: 2, restart: true })], [TEAM]);
    expect(m.underway()).toEqual([SES]);
    await m.idle();
    expect(m.reports().filter((r) => r.kind === "stopped")).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    m.sent(m.reports());

    await process(m, instruction({ generation: 3 }));
    expect(await process(m, instruction({ kind: "stop", generation: 4 }))).toEqual([{ ...DONE, generation: 4, kind: "stopped", local_env: "shop" }]);
    await process(m, instruction({ kind: "delete", generation: 5 }));
    expect(told).toEqual([
      [SES, true, []],
      [SES, false, []],
      [SES, false, []],
    ]);
  });

  it("PC を休ませている間は、再開・続きの実行の指示を行わずに machine_stopped で返し、止める指示は行う（#1721）", async () => {
    const docker = fakeDocker();
    let stopped = false;
    const m = manager(docker, { machineStopped: async () => stopped });
    await process(m, instruction());
    await process(m, instruction({ kind: "stop", generation: 2 }));
    stopped = true;
    docker.calls.length = 0;

    const refused = await process(m, instruction({ generation: 3 }), instruction({ kind: "run", generation: 4, issue: 7 }));

    expect(refused.filter((r) => r.kind === "failed").map((r) => (r.kind === "failed" ? r.problem.code : null))).toEqual(["machine_stopped", "machine_stopped"]);
    expect(docker.calls.filter((c) => c[0] === "start" || c[0] === "create" || c[0] === "run")).toEqual([]);
    expect(await m.state()).toMatchObject({ sessions: [{ state: "stopped" }] });
  });

  it("強制で止めると、session.sh の stop に force を渡し、区切れなくてもコンテナを止める（#1494）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const m = manager(docker, { onProblem: (code: string) => problems.push(code) });
    await process(m, instruction());
    docker.calls.length = 0;
    docker.scripts["stop"] = { code: 124, stdout: "", stderr: "" };
    expect(await process(m, instruction({ kind: "stop", generation: 2, force: true }))).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    const order = docker.calls.map((c) => c.join(" "));
    expect(order.some((c) => c.endsWith("session.sh stop acme/web 120 force"))).toBe(true);
    expect(order).toContain(`stop ${NAMES.container}`);
    expect(problems).toEqual(["session_stop_not_clean"]);
  });

  describe("支度の進みと切り替え（#1494）", () => {
    /** 止める手順を、出力に段階を出してから、`release` を呼ぶまで終わらない偽物にする */
    const holdStop = (docker: FakeDocker) => {
      let release: (result: CommandResult) => void = () => undefined;
      const runner = docker.runner;
      const held: FakeDocker = {
        ...docker,
        runner: (async (args, opts) => {
          if (!args.includes("/opt/nd-session/session.sh") || args[args.indexOf("/opt/nd-session/session.sh") + 1] !== "stop" || args.includes("force")) return await runner(args, opts);
          docker.calls.push([...args]);
          opts?.onOutput?.("step: set");
          opts?.onOutput?.("tle\nstep: push\n");
          return await new Promise<CommandResult>((resolve) => (release = resolve));
        }) as CommandRunner,
      };
      return { held, release: (result: CommandResult) => release(result) };
    };
    const until = async (check: () => boolean): Promise<void> => {
      for (let n = 0; n < 500 && !check(); n += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };

    it("止める手順が出す支度の段階を、行ごとに知らせる", async () => {
      const docker = fakeDocker();
      const { held, release } = holdStop(docker);
      const m = manager(held);
      await process(m, instruction());
      m.accept([instruction({ kind: "stop", generation: 2 })], [TEAM]);
      await until(() => m.reports().some((r) => r.kind === "step" && r.step === "push"));
      expect(m.reports()).toEqual([{ ...DONE, generation: 2, kind: "step", step: "push" }]);
      release(ok("step: stop\n"));
      await m.idle();
      expect(m.reports()).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    });

    it("支度の間に新しい世代の指示（取りやめ）が来たら、打ち切りの印を置き、コンテナを止めずに新しい指示で動かし続ける", async () => {
      const docker = fakeDocker();
      const { held, release } = holdStop(docker);
      const m = manager(held);
      await process(m, instruction());
      m.accept([instruction({ kind: "stop", generation: 2 })], [TEAM]);
      await until(() => docker.calls.some((c) => c.join(" ").includes("session.sh stop acme/web")));
      docker.calls.length = 0;
      m.accept([instruction({ generation: 3 })], [TEAM]);
      await until(() => docker.calls.some((c) => c.join(" ").endsWith("session.sh interrupt")));
      release({ code: 75, stdout: "", stderr: "" });
      await m.idle();
      expect(docker.calls.map((c) => c.join(" "))).not.toContain(`stop ${NAMES.container}`);
      expect(m.reports().filter((r) => r.kind !== "step")).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
      expect(await m.state()).toMatchObject({ sessions: [{ state: "running" }] });
    });

    it.each([
      ["支度の途中", false],
      ["コンテナを止めた後、知らせる前", true],
    ])("再起動の%sに nd ランタイムが起き直しても、渡り直した停止の指示を終えて知らせ、続く始める指示で動き出す（#1908）", async (_name, halted) => {
      const docker = fakeDocker();
      const before = manager(holdStop(docker).held);
      await process(before, instruction());
      // 前の nd ランタイムは、止まった知らせを送らずに消える（止める手順の終わりを受け取らない）
      before.accept([instruction({ kind: "stop", generation: 2 })], [TEAM]);
      await until(() => docker.calls.some((c) => c.join(" ").includes("session.sh stop acme/web")));
      if (halted) (docker.containers.get(NAMES.container) as Made).running = false;

      const after = manager(docker);
      expect(await process(after, instruction({ kind: "stop", generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
      expect(await process(after, instruction({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
      expect(await after.state()).toMatchObject({ sessions: [{ state: "running" }] });
    });

    it("支度の間に強制の停止へ切り替えたら、支度を打ち切って強制で止める", async () => {
      const docker = fakeDocker();
      const { held, release } = holdStop(docker);
      const m = manager(held);
      await process(m, instruction());
      m.accept([instruction({ kind: "stop", generation: 2 })], [TEAM]);
      await until(() => docker.calls.some((c) => c.join(" ").includes("session.sh stop acme/web")));
      m.accept([instruction({ kind: "stop", generation: 3, force: true })], [TEAM]);
      await until(() => docker.calls.some((c) => c.join(" ").endsWith("session.sh interrupt")));
      release({ code: 75, stdout: "", stderr: "" });
      await m.idle();
      expect(docker.calls.some((c) => c.join(" ").endsWith("session.sh stop acme/web 120 force"))).toBe(true);
      expect(m.reports().filter((r) => r.kind !== "step")).toEqual([{ ...DONE, generation: 3, kind: "stopped" }]);
      expect(await m.state()).toMatchObject({ sessions: [{ state: "stopped" }] });
    });
  });

  it("続きを流す指示は、手順を今の版にしてから、指した Issue だけを流す。始められなければ出力を添えて知らせ、セッションは動いたままにする（#865）", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    docker.calls.length = 0;
    expect(await process(m, instruction({ kind: "run", generation: 2, issue: 567 }))).toEqual([{ ...DONE, generation: 2, kind: "run_started" }]);
    const scripts = docker.calls.flatMap((c) => (c.includes("/opt/nd-session/session.sh") ? [c.slice(c.indexOf("/opt/nd-session/session.sh") + 1)] : []));
    expect(scripts).toEqual([[expect.stringMatching(/^\d+$/)], ["run", "acme/web", "567"]]);

    docker.scripts["run"] = bad(1, "tmux が無い");
    expect(await process(m, instruction({ kind: "run", generation: 3, issue: 567 }))).toEqual([{ ...DONE, generation: 3, kind: "failed", step: "run", problem: { code: "run_not_started", text: "tmux が無い" } }]);
    docker.calls.length = 0;
    expect(await process(m, instruction({ kind: "run", generation: 4, issue: 567, team_id: "team_01890a5d-ac96-774b-bcce-0000000000ee" as typeof TEAM }))).toMatchObject([{ kind: "failed", problem: { code: "team_not_enabled" } }]);
    expect(docker.calls).toEqual([]);
    expect(await m.state()).toMatchObject({ sessions: [{ state: "running" }] });
  });

  it("二重の指示でも、コンテナは 1 つ。処理の途中と、結果を送る前の指示は、もう一度受けない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    m.accept([instruction(), instruction()], [TEAM]);
    m.accept([instruction()], [TEAM]);
    await m.idle();
    m.accept([instruction()], [TEAM]);
    await m.idle();
    expect(m.reports()).toEqual([{ ...DONE, kind: "running" }]);
    expect(sessionCreates(docker)).toHaveLength(1);
  });

  it("起こし直した後も自分のコンテナを見つけ、途中から続ける", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = bad(12, "fatal: unable to access");
    expect(await process(manager(docker), instruction())).toEqual([{ ...DONE, kind: "failed", step: "repository", problem: { code: "clone_failed", text: "fatal: unable to access" } }]);
    docker.scripts["clone"] = ok("docker: no\n");
    const again = manager(docker);
    expect(await again.state()).toMatchObject({ sessions: [{ session_id: SES, state: "running" }] });
    expect(await process(again, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(sessionCreates(docker)).toHaveLength(1);
    expect(docker.calls.filter((c) => c[0] === "build")).toHaveLength(2);
  });

  it.each([
    [1, "running"],
    [2, "failed"],
  ])("イメージの組み立ての出力が止まれば、1 回だけ始め直す（%i 回止まると %s）", async (stalls, kind) => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const watched: (number | undefined)[] = [];
    let left = stalls;
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] === "build") {
        watched.push(opts?.idleMs);
        if (left > 0) {
          left -= 1;
          throw Object.assign(new Error("docker の出力が 120 秒進みませんでした"), { code: "EIDLE" });
        }
      }
      return await docker.runner(args, opts);
    };
    const [report] = await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction());
    expect(report?.kind).toBe(kind);
    if (report?.kind === "failed") {
      expect(report).toMatchObject({ step: "image", problem: { code: "image_failed" } });
      expect(report.problem.text).toContain("120 秒");
    }
    // 組み立てはどれも出力を見張る。2 回止まったら、それ以上始め直さない
    expect(watched.length).toBe(kind === "running" ? 3 : 2);
    expect(watched.every((ms) => ms === 120_000)).toBe(true);
    expect(problems).toEqual(Array.from({ length: Math.min(stalls, 1) }, () => "image_build_stalled"));
  });

  it.each([
    ["access", 10, "access", "github_login_required"],
    ["access", 11, "access", "repo_not_writable"],
    // GitHub に確かめられない
    ["access", 1, "access", "clone_failed"],
    ["clone", 15, "repository", "issue_authors_open"],
    ["start", 13, "claude", "claude_login_required"],
    ["start", 14, "claude", "claude_failed"],
  ])("%s が %i で終わると、段階と理由を知らせる", async (name, code, step, problem) => {
    const docker = fakeDocker();
    docker.scripts[name] = bad(code, "\u001b[31m理由\u001b[0m");
    expect(await process(manager(docker), instruction())).toEqual([{ ...DONE, kind: "failed", step, problem: { code: problem, text: "理由" } }]);
    // 書き込めると確かめるまで、コンテナを作らない
    expect(docker.containers.has(NAMES.container)).toBe(name !== "access");
  });

  it("始められなかった理由と、会話が始まらずに起こし直したことを、渡した値を伏せて呼ぶ側へ伝える（#2802）", async () => {
    const troubles: unknown[] = [];
    const docker = fakeDocker();
    const m = manager(docker, { onStartTrouble: (...of: unknown[]) => void troubles.push(of) });
    docker.scripts["start"] = ok("relaunched: 会話が始まりません\n");
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(troubles.splice(0)).toEqual([[SES, { step: "claude", problem: "claude_failed", text: "会話が始まりません", relaunched: true }]]);
    docker.scripts["start"] = bad(14, "会話が始まりません");
    await process(m, instruction({ generation: 2 }));
    expect(troubles.splice(0)).toEqual([[SES, { step: "claude", problem: "claude_failed", text: "会話が始まりません", relaunched: false }]]);
    expect(m.startOf(SES)).toEqual({ step: "claude", running: false });
  });

  it("使用するチームの外と、チームの分からない指示では始めない。停止は受ける", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    const refused = [{ ...DONE, kind: "failed", step: "image", problem: { code: "team_not_enabled", text: "" } }];
    for (const [i, teams] of [[instruction(), []], [instruction({ team_id: undefined }), [TEAM]]] as const) {
      m.accept([i], teams);
      await m.idle();
      expect(m.reports()).toEqual(refused);
      m.sent(m.reports());
    }
    expect(docker.calls).toEqual([]);
    m.accept([instruction({ kind: "stop", generation: 2 })], []);
    await m.idle();
    expect(m.reports()).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
  });

  it.each([
    ["上限ちょうど", 0, {}],
    ["上限より 3 件多い", 3, { sessions_remaining: 3 }],
  ])("コンテナの一覧を上限で切ったときだけ、残りの数を返す: %s（#3932）", async (_name, over, expected) => {
    const docker = fakeDocker();
    seedSessions(docker, SESSION_CONTAINERS_MAX + over);
    const { sessions, ...rest } = await manager(docker).state();
    expect(sessions).toHaveLength(SESSION_CONTAINERS_MAX);
    expect(rest).toEqual({ state: "ready", free_memory_bytes: 4096, ...expected });
  });

  it("Docker が無い・古いときは、始めずに理由を知らせる", async () => {
    const docker = fakeDocker();
    docker.version = "25.0.3";
    expect(await process(manager(docker), instruction())).toMatchObject([{ kind: "failed", step: "image", problem: { code: "docker_too_old" } }]);
    const none = manager(docker, { docker: async () => Promise.reject(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })) });
    expect(await none.state()).toEqual({ state: "docker_unavailable", free_memory_bytes: 4096 });
    expect(await process(none, instruction())).toMatchObject([{ kind: "failed", step: "image", problem: { code: "docker_unavailable" } }]);
  });

  it("予備タンクを確かめる前は、始める・再開する指示を、イメージを用意する前に storage_reserving で断る", async () => {
    const docker = fakeDocker();
    expect(await process(manager(docker, { containersAllowed: () => false }), instruction())).toMatchObject([{ kind: "failed", step: "image", problem: { code: "storage_reserving" } }]);
    expect(docker.calls.filter((c) => ["build", "run", "create", "start", "pull"].includes(c[0] ?? ""))).toEqual([]);
  });

  it("コンテナを起こす実行器が断ったら、始める指示は storage_reserving で失敗にする", async () => {
    const docker = fakeDocker();
    expect(await process(manager(docker, { docker: guardDocker(docker.runner, () => false) }), instruction())).toMatchObject([{ kind: "failed", problem: { code: "storage_reserving" } }]);
    expect(docker.containers.has(NAMES.container)).toBe(false);
  });

  it("前の版が付けた収集コンテナの再起動の設定を外し、止まっていれば、起こしてよいときだけ起こす", async () => {
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: false, labels: {}, args: ["run", "--detach", "--name", "nd-relay-collector", "--restart", "unless-stopped", COLLECTOR_IMAGE, "sh"] });
    let open = false;
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] === "container" && args.some((a) => a.includes("RestartPolicy"))) {
        const found = docker.containers.get("nd-relay-collector");
        docker.calls.push([...args]);
        return ok(`${found?.running} ${found?.args.includes("unless-stopped") ? "unless-stopped" : "no"}\n`);
      }
      if (args[0] === "update" && args[1] === "--restart") {
        docker.calls.push([...args]);
        const found = docker.containers.get("nd-relay-collector") as Made;
        found.args = found.args.filter((a) => a !== "unless-stopped");
        return ok();
      }
      return await docker.runner(args, opts);
    };
    const m = manager(docker, { docker: guardDocker(runner, () => open) });
    await m.keepCollector();
    expect(docker.calls).toContainEqual(["update", "--restart", "no", "nd-relay-collector"]);
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(false);
    open = true;
    await m.keepCollector();
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(true);
    expect(docker.calls.filter((c) => c[0] === "update")).toHaveLength(1);
  });

  it("PC を休ませている間は、止めた収集コンテナを起こさない（#1721）", async () => {
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: false, labels: {}, args: [] });
    const runner: CommandRunner = async (args, opts) => (args[0] === "container" && args.some((a) => a.includes("RestartPolicy")) ? ok(`${docker.containers.get("nd-relay-collector")?.running} no\n`) : await docker.runner(args, opts));
    let stopped = true;
    const m = manager(docker, { docker: runner, machineStopped: async () => stopped });
    await m.keepCollector();
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(false);
    stopped = false;
    await m.keepCollector();
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(true);
  });

  it("新しい指示が来たら、始める途中の指示をやめる", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    docker.scripts["access"] = () => {
      m.accept([instruction({ kind: "stop", generation: 2 })], [TEAM]);
      return ok();
    };
    const reports = await process(m, instruction());
    await m.idle();
    expect([...reports, ...m.reports()].filter((r) => r.kind !== "step")).toEqual([{ ...DONE, generation: 2, kind: "stopped" }]);
    expect(docker.containers.has(NAMES.container)).toBe(false);
  });
});

it("指示の手順は、どれも決めた操作だけで Docker に触れる。直に打つのは、値を伏せるために渡したシークレットを読み直すときだけ（#2919）", async () => {
  const docker = fakeDocker();
  const direct: string[][] = [];
  const recorder: CommandRunner = async (args, opts) => {
    direct.push([...args]);
    return await docker.runner(args, opts);
  };
  const over = { docker: recorder, operationDocker: docker.runner, receiveHandoff: async () => ({ repository: "acme/web", name: "a.md", body: "引継ぎ" }) };
  const m = manager(docker, over);
  docker.scripts["clone"] = ok("docker: yes\n");
  const kinds: string[] = [];
  const steps: Partial<SessionInstruction>[] = [{ kind: "start", handoff: true }, { kind: "pause" }, { kind: "unpause" }, { kind: "run", issue: 1 }, { kind: "stop" }, { kind: "start" }, { kind: "delete" }];
  for (const [i, step] of steps.entries()) kinds.push(...(await process(m, instruction({ ...step, generation: i + 1 }))).map(({ kind }) => kind));
  expect(kinds).toEqual(["running", "paused", "running", "run_started", "stopped", "running", "deleted"]);
  expect(docker.inputs.some(({ input }) => input === "引継ぎ")).toBe(true);
  expect(direct).toEqual([]);

  // 起こし直した後の失敗。渡した値を、コンテナの置き場から読み直す
  await process(m, instruction({ generation: 10 }));
  docker.scripts["run"] = bad(1, "失敗");
  expect(await process(manager(docker, over), instruction({ kind: "run", issue: 1, generation: 11 }))).toMatchObject([{ kind: "failed" }]);
  expect(direct).toEqual([["exec", NAMES.container, "sh", "-c", expect.stringContaining("cat ")]]);
});
