import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("始める・停止・再開・削除", () => {
  const refreshes = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "exec" && c.includes(NAMES.container) && c.includes("/work/.nd/home/.local/state/nd-runtime/nd-runtime.mjs"));

  it("動いているコンテナの hook を、起動し直さずに今の版へ 1 回だけ入れ替える。失敗したら次に試し直す（#764）", async () => {
    const docker = fakeDocker();
    const inputs: (string | undefined)[] = [];
    let fail = true;
    const problems: string[] = [];
    const flaky: CommandRunner = async (args, opts) => {
      if (!args.includes("--interactive") || args.includes("/opt/nd-session/session.sh")) return await docker.runner(args, opts);
      docker.calls.push([...args]);
      inputs.push(opts?.input);
      return fail ? bad(1, "") : ok();
    };
    const m = manager(docker, { docker: flaky, onProblem: (reason: string) => problems.push(reason) });
    const running = [{ session_id: SES, state: "running" as const }];
    m.refreshHooks([{ session_id: SES, state: "stopped" }]);
    m.refreshHooks(running);
    await vi.waitFor(() => expect(problems).toEqual(["session_hook_not_refreshed"]));
    fail = false;
    m.refreshHooks(running);
    m.refreshHooks(running);
    await vi.waitFor(() => expect(inputs).toEqual(["// runtime", "// runtime"]));
    expect(refreshes(docker)).toHaveLength(2);
    // 前の版で始めたコンテナにも、足りない statusLine の設定が入る
    expect(refreshes(docker)[1]?.join(" ")).toContain("hook-install");
    expect(docker.calls.some((c) => c[0] === "stop" || c[0] === "start")).toBe(false);
  });

  describe("入れ替えた後の写しの見回り（#2104）", () => {
    const COPY = "/work/.nd/home/.local/state/nd-runtime/nd-runtime.mjs";
    const IMAGE = "/opt/nd-session/nd-runtime.mjs";
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

    /** 写しを今の版に入れ替えた後、写しの中身を `copy` にして（null なら消して）2 回見回る。写しを置いた回数と、記録に残した理由を返す */
    const patrol = async (copy: string | null) => {
      const docker = fakeDocker();
      const files = new Map([[IMAGE, "// image"]]);
      const problems: string[] = [];
      const contents: (string | undefined)[] = [];
      const runner: CommandRunner = async (args, opts) => {
        const paths = args.slice(args.indexOf("sha256sum") + 1);
        if (args.includes("sha256sum")) return { code: paths.every((path) => files.has(path)) ? 0 : 1, stdout: paths.flatMap((path) => (files.has(path) ? [`${sha256(files.get(path)!)}  ${path}\n`] : [])).join(""), stderr: "" };
        if (args.includes(COPY)) {
          contents.push(opts?.input);
          files.set(COPY, opts?.input ?? "");
        }
        return await docker.runner(args, opts);
      };
      const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
      const beat = async () => {
        m.refreshHooks([{ session_id: SES, state: "running" }]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      m.refreshHooks([{ session_id: SES, state: "running" }]);
      await vi.waitFor(() => expect(contents).toEqual(["// runtime"]));
      await beat();
      if (copy === null) files.delete(COPY);
      else files.set(COPY, copy);
      await beat();
      await vi.waitFor(() => expect(contents.length).toBe(copy === "export {};\n" ? 2 : 1));
      await beat();
      return { placed: contents, problems, copy: files.get(COPY) };
    };

    it("置いた版ともイメージの版とも違えば、今の版に置き直し、記録に残す", async () => {
      expect(await patrol("export {};\n")).toEqual({ placed: ["// runtime", "// runtime"], problems: ["session_hook_broken"], copy: "// runtime" });
    });

    it.each([
      ["置いた版のまま", "// runtime"],
      ["イメージの版", "// image"],
      ["まだ無い", null],
    ])("写しが%sなら、置き直さない", async (_name, copy) => {
      expect(await patrol(copy)).toMatchObject({ placed: ["// runtime"], problems: [] });
    });
  });

  it("動いているコンテナの手順と claude の入口も、起動し直さずに今の版へ入れ替える。失敗したら次に試し直す（#1099）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    let fail = true;
    const replaced: string[][] = [];
    const flaky: CommandRunner = async (args, opts) => {
      if (!args.includes("/opt/nd-session/session.sh")) return await docker.runner(args, opts);
      replaced.push([...args]);
      return fail ? bad(1, "") : ok();
    };
    const m = manager(docker, { docker: flaky, onProblem: (reason: string) => problems.push(reason) });
    const running = [{ session_id: SES, state: "running" as const }];
    m.refreshHooks(running);
    await vi.waitFor(() => expect(problems).toEqual(["session_guide_not_refreshed"]));
    fail = false;
    m.refreshHooks(running);
    await vi.waitFor(() => expect(replaced).toHaveLength(2));
    expect(replaced[1]).toEqual(expect.arrayContaining(["--user", "0", NAMES.container, expect.stringContaining("claude-entry")]));
    // 動いているコンテナにも、nd-approvals の入口を置く（#1372）
    expect(replaced[1]).toEqual(expect.arrayContaining([expect.stringContaining("approvals-entry")]));
    m.refreshHooks(running);
    await m.idle();
    expect(replaced).toHaveLength(2);
  });

  it("ハートビートごとに、動いているコンテナでバトラーを立て直す手順を打つ。3 回続けて失敗したら記録に残し、その後も試し直す（#1446）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    let fail = true;
    docker.scripts["butler"] = () => (fail ? bad(14, "") : ok());
    const m = manager(docker, { onProblem: (reason: string) => problems.push(reason) });
    const butlers = () => docker.calls.filter((c) => c[0] === "exec" && c.at(-1) === "butler");
    const beat = async (sessions: Parameters<SessionManager["keepButlers"]>[0], expected: number) => {
      m.keepButlers(sessions);
      await vi.waitFor(() => expect(butlers()).toHaveLength(expected));
      // 打ち終えて、結果を数えるまで待つ
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const running = [{ session_id: SES, state: "running" as const }];
    // 止まっているコンテナでは打たない
    m.keepButlers([{ session_id: SES2, state: "stopped" }]);
    await beat(running, 1);
    await beat(running, 2);
    expect(problems).toEqual([]);
    await beat(running, 3);
    await vi.waitFor(() => expect(problems).toEqual(["session_butler_not_started"]));
    await beat(running, 4);
    fail = false;
    await beat(running, 5);
    expect(butlers().every((c) => c.join(" ") === `exec ${NAMES.container} bash /opt/nd-session/session.sh butler`)).toBe(true);
    // 動いていれば、手順が何もせずに成功を返す。続けての失敗の数は数え直す
    fail = true;
    await beat(running, 6);
    await beat(running, 7);
    expect(problems).toEqual(["session_butler_not_started"]);
    // コンテナも会話も起動し直さない
    expect(docker.calls.some((c) => c[0] === "stop" || c[0] === "start")).toBe(false);
  });

  describe("NDF のメジャーバージョンの違いでバトラーを立てられないとき（#3869）", () => {
    const MIXED = { code: 23, stdout: "version_mixed: 12 13\n", stderr: "" };
    const world = () => {
      const docker = fakeDocker();
      const problems: { reason: string; facts: unknown }[] = [];
      const m = manager(docker, { onProblem: (reason: string, facts?: unknown) => problems.push({ reason, facts }) });
      const asked = () => docker.calls.filter((c) => c.includes("ask-restart"));
      /** ハートビート 1 回。butler の手順が `result` を返す */
      const beat = async (result: { code: number; stdout: string; stderr: string }) => {
        docker.scripts["butler"] = () => result;
        m.keepButlers([{ session_id: SES, state: "running" }]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await m.idle();
      };
      return { docker, problems, asked, beat };
    };

    it("3 回続いたら、2 つのバージョンを添えて記録を 1 回残し、再起動を聞く手順を 1 回だけ打つ", async () => {
      const { problems, asked, beat } = world();
      await beat(MIXED);
      await beat(MIXED);
      expect(asked()).toEqual([]);
      for (let i = 0; i < 3; i += 1) await beat(MIXED);
      expect(problems).toEqual([{ reason: "session_butler_version_mixed", facts: { session_id: SES, exit_code: 23, running_major: 12, current_major: 13 } }]);
      expect(asked()).toEqual([["exec", "-i", NAMES.container, "bash", "/opt/nd-session/session.sh", "ask-restart", "12", "13"]]);
    });

    it("ほかの失敗では聞かず、混ざったら数え直す", async () => {
      const { problems, asked, beat } = world();
      for (const result of [MIXED, MIXED, bad(14, ""), MIXED, MIXED, bad(14, ""), bad(14, ""), bad(14, "")]) await beat(result);
      expect(asked()).toEqual([]);
      expect(problems.map((p) => p.reason)).toEqual(["session_butler_not_started"]);
    });

    it("依頼を出せなければ、次のハートビートで試し直し、3 回続いたら記録に残す", async () => {
      const { docker, problems, asked, beat } = world();
      let refuses = true;
      docker.scripts["ask-restart"] = () => (refuses ? bad(14, "") : ok());
      for (let i = 0; i < 5; i += 1) await beat(MIXED);
      expect(asked()).toHaveLength(3);
      expect(problems.map((p) => p.reason)).toEqual(["session_butler_version_mixed", "session_restart_not_asked"]);
      refuses = false;
      await beat(MIXED);
      await beat(MIXED);
      expect(asked()).toHaveLength(4);
    });
  });

  it("再開では、前のイメージの hook に戻す手順の後で、今の版に入れ替える（#764）", async () => {
    const docker = fakeDocker();
    await process(manager(docker), instruction());
    const started = docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start"));
    expect(refreshes(docker)).toHaveLength(1);
    expect(docker.calls.indexOf(refreshes(docker)[0] as string[])).toBeGreaterThan(started);
  });

  it("始めるときも再開するときも、会話の起動の前に、コンテナの中の tmux の設定と、hook の元になる nd ランタイムと、手順を今の版に入れ替えて、AI の CLI と NDF を新しくする（#810・#844・#885・#1363）", async () => {
    const docker = fakeDocker();
    const inputs: string[] = [];
    const m = manager(docker, {
      docker: (async (args, opts) => {
        if (args.includes("--user") && args[0] === "exec" && !args.includes("/opt/nd-session/language.json") && !args.includes("/opt/nd-session/project-image.json") && !args.includes("plugins-keep") && !args.includes("session-skills")) inputs.push(opts?.input ?? "");
        return await docker.runner(args, opts);
      }) satisfies CommandRunner,
    });
    const order = () => docker.calls.flatMap((c) => (c[0] !== "exec" ? [] : c.includes("/etc/tmux.conf") ? ["tmux.conf"] : c.includes("plugins-keep") ? ["plugins"] : c.includes("session-skills") ? ["skills"] : c.includes("/opt/nd-session/nd-runtime.mjs") ? ["nd-runtime"] : c.includes("/opt/nd-session/language.json") ? ["language"] : c.includes("/opt/nd-session/project-image.json") ? ["project-image"] : c.includes("/opt/nd-session/clis.sh") ? ["clis"] : c.includes("--user") ? ["replace"] : c.includes("update-ndf") ? ["update-ndf"] : c.includes("start") ? ["start"] : []));
    await process(m, instruction());
    expect(order()).toEqual(["tmux.conf", "nd-runtime", "clis", "clis", "replace", "update-ndf", "language", "skills", "project-image", "plugins", "start"]);
    await process(m, instruction({ kind: "stop", generation: 2 }));
    docker.calls.length = 0;
    await process(m, instruction({ generation: 3 }));
    expect(order()).toEqual(["tmux.conf", "nd-runtime", "clis", "clis", "replace", "update-ndf", "language", "skills", "project-image", "plugins", "start"]);
    const [tmuxConf, script, clis] = await Promise.all(["tmux.conf", "session.sh", "clis.sh"].map(async (name) => await readFile(new URL(`../session/${name}`, import.meta.url), "utf8")));
    // 途中の 1 つは停止の前の分。前の版の手順で始めたコンテナも、今の版の手順で区切る（#865）。AI の CLI は、今の版の手順を置いてから root で打つ
    expect(inputs).toEqual([tmuxConf, "// runtime", clis, "", script, script, tmuxConf, "// runtime", clis, "", script]);
    expect(docker.calls.filter((c) => c.at(-1) === "/opt/nd-session/clis.sh" && c.includes("bash"))).toEqual([["exec", "--interactive", "--user", "0", NAMES.container, "bash", "/opt/nd-session/clis.sh"]]);
  });

  it("tmux の設定を入れ替えられなくても、NDF を新しくして会話を始め、記録に残す（#844）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.includes("/etc/tmux.conf") ? bad(1, "") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_tmux_conf_not_refreshed"]);
    expect(docker.calls.some((c) => c.includes("update-ndf"))).toBe(true);
  });

  it("AI の CLI を最新にできなくても、今ある版で会話を始め、NDF は新しくし、記録に残す（#1363）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.at(-1) === "/opt/nd-session/clis.sh" && args[2] === "--user" && args[3] === "0" && args.includes("bash") ? bad(1, "最新にできなかった CLI: claude") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_cli_not_updated"]);
    expect(docker.calls.some((c) => c.includes("update-ndf"))).toBe(true);
  });

  it("AI の CLI の手順を置けなければ、前の手順を打たずに今ある版で会話を始め、記録に残す（#1363）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.includes("/opt/nd-session/clis.sh") && args.includes("sh") ? bad(1, "no space left on device") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_cli_not_updated"]);
    expect(docker.calls.some((c) => c.at(-1) === "/opt/nd-session/clis.sh" && c.includes("bash"))).toBe(false);
  });

  it("NDF を新しくできなくても、今ある版で会話を始め、記録に残す（#810）", async () => {
    const docker = fakeDocker();
    docker.scripts["update-ndf"] = bad(1, "could not resolve host");
    const problems: string[] = [];
    expect(await process(manager(docker, { onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_ndf_not_updated"]);
  });
});
