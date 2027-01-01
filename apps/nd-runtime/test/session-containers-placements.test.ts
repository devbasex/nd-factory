import { spawnSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { refuseUnsafeArgs, sessionNames } from "../src/session-containers.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID, TOKEN } from "./support.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { instruction, manager, process, sessionCreates, TEAM } from "./fixtures/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe("コンテナに渡すもの（I29）", () => {
  it("登録の token・端末キー・状態ディレクトリ・ホストの Docker のソケットを渡さず、ログインは認証ボリュームからだけ入れる", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const m = manager(docker);
    await process(m, instruction());
    await process(m, instruction({ kind: "stop", generation: 2 }));
    await process(m, instruction({ generation: 3 }));
    await process(m, instruction({ kind: "delete", generation: 4 }));
    const launches = docker.calls.filter((c) => c[0] === "create" || c[0] === "run");
    expect(launches.length).toBeGreaterThanOrEqual(6);
    for (const args of launches) {
      const text = args.join(" ");
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("ndfm_");
      expect(text).not.toContain(root);
      expect(text).not.toContain("/var/run/docker.sock");
      const values = (name: string) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]] : []));
      // PC 本体の空きのファイルは、自分の分だけをマウントした共有ディレクトリの中（disk-space.md の「NDF との受け渡し」）
      for (const env of values("--env")) expect(env).toMatch(/^(?:NDF_MACHINE=nd-0000000000a1|ND_RELAY_CONTAINER_NAME=web|NDF_ASK_SCREEN=1|NDF_HOST_DISK_FILE=\/nd-relay\/ses_[0-9a-f-]+\/host-disk\.json)$/);
      for (const mount of values("--mount")) expect(mount).toMatch(/^type=volume,src=nd-[A-Za-z0-9_-]+,dst=\//);
      for (const flag of ["-v", "--volume", "--privileged", "-p", "--publish", "--env-file"]) expect(args).not.toContain(flag);
    }
    const container = sessionCreates(docker)[0] ?? [];
    expect(container).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "no-new-privileges", `NDF_HOST_DISK_FILE=/nd-relay/${instruction().session_id}/host-disk.json`]));
    const sources = container.flatMap((arg, i) => (arg === "--mount" ? [/src=([^,]+)/.exec(container[i + 1] ?? "")?.[1]] : []));
    expect(new Set(sources)).toEqual(new Set([NAMES.work, NAMES.auth, "nd-relay"]));
    // 登録の token は、exec の引数にも標準入力にも無い
    expect(docker.calls.flat().join(" ")).not.toContain("ndfm_");
  });

  it.each([
    [["--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock"]],
    [["--mount=type=bind,src=/,dst=/host"]],
    [["-v", "/var/run/docker.sock:/var/run/docker.sock"]],
    [["--volume=/:/host"]],
    [["--privileged"]],
    [["--env", "ND_TOKEN=x"]],
    [["--env", "NDF_MACHINE"]],
    [["--env-file", "x"]],
    [["--network", "host"]],
    [["--publish", "80:80"]],
    [["--device", "/dev/sda"]],
    [["--tmpfs", "/tmp"]],
    [["--tmpfs", "/run/nd-secrets:size=64m,mode=0777"]],
    [["--tmpfs=/run/nd-secrets:size=64m,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev"]],
  ])("%j を含む引数では起動しない", (args) => {
    expect(() => refuseUnsafeArgs(["create", ...args, "image"])).toThrow("コンテナに渡せない引数");
  });

  it("組み立てるイメージの Dockerfile に、秘密を受け取る所が無い", async () => {
    const text = await readFile(new URL("../session/Dockerfile", import.meta.url), "utf8");
    expect([...text.matchAll(/^ARG (\S+)/gm)].map((m) => m[1])).toEqual(["BASE"]);
  });
});

describe("共有文書の置き場（#862）", () => {
  const place = (github_repo: string | null) => ({ web_origin: "https://nd.example.com", team_id: TEAM, project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo }) as const;
  const RUNNING = [{ session_id: SES, state: "running" as const }];
  const PLACE_FILE = "/opt/nd-session/nd-doc.json";
  /** 置く仕事を頼んだ中身を残す。`answer` が置けたかを答える */
  const placing = (answer: () => number | null = () => 0) => {
    const placed: unknown[] = [];
    const jobs = {
      place_documents: async ({ place: given }: { place: unknown }) => {
        placed.push(given);
        return answer();
      },
      renew_cloud_tokens: async () => true,
    };
    return { placed, jobs };
  };

  it("変わったときだけ置き直し、載らなくなれば消す。止まっているコンテナには触れない", () => {
    const { placed, jobs } = placing();
    const m = manager(fakeDocker(), { jobs });
    m.placeDocuments([{ session_id: SES, place: place(null) }], [{ session_id: SES, state: "stopped" }]);
    expect(placed).toEqual([]);
    for (const repository of [null, "acme/shared", "acme/shared"]) m.placeDocuments([{ session_id: SES, place: place(repository) }], RUNNING);
    m.placeDocuments([], RUNNING);
    expect(placed).toEqual([place(null), place("acme/shared"), null]);
  });

  it("置けなければ記録に残し、次に試し直す。始め直したコンテナにも置き直す", async () => {
    const problems: string[] = [];
    let fail = true;
    const { placed, jobs } = placing(() => (fail ? 23 : 0));
    const m = manager(fakeDocker(), { jobs, onProblem: (reason: string) => problems.push(reason) });
    const given = [{ session_id: SES, place: place("acme/shared") }];
    m.placeDocuments(given, RUNNING);
    await vi.waitFor(() => expect(problems).toEqual(["session_documents_not_placed"]));
    fail = false;
    m.placeDocuments(given, RUNNING);
    m.placeDocuments(given, RUNNING);
    expect(placed).toHaveLength(2);
    await process(m, instruction());
    m.placeDocuments(given, RUNNING);
    expect(placed).toHaveLength(3);
  });

  it("置く手順は、置き場のファイルと、nd ランタイムを呼ぶ nd-doc を書く", async () => {
    const docker = fakeDocker();
    manager(docker).placeDocuments([{ session_id: SES, place: place("acme/shared") }], RUNNING);
    const call = await vi.waitFor(() => docker.inputs.find((c) => c.args.includes(PLACE_FILE)) ?? Promise.reject(new Error("まだ置いていない")));
    const [file, entry] = [join(root, "nd-doc.json"), join(root, "nd-doc")];
    const args = call.args.slice(call.args.indexOf("sh") + 1).map((arg) => (arg === PLACE_FILE ? file : arg === "/usr/local/bin/nd-doc" ? entry : arg));
    const done = spawnSync("sh", args, { input: call.input, encoding: "utf8" });
    expect([done.status, done.stderr]).toEqual([0, ""]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(place("acme/shared"));
    expect((await stat(entry)).mode & 0o777).toBe(0o755);
    expect(await readFile(entry, "utf8")).toBe('#!/bin/sh\nexec bash /opt/nd-session/session.sh runtime nd-doc "$@"\n');
  });
  it("ハートビートの応答の置き場を、動いているセッションへ置く。相談のセッションは載らないので置かない", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction(), instruction({ session_id: SES2, repository: "acme/notes", consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } })];
    server.enabledTeams = [TEAM];
    server.documentPlaces = [{ session_id: SES, place: place("acme/shared") }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.filter((r) => r.kind === "running").length === 2 && docker.calls.some((c) => c.includes(PLACE_FILE) && c.includes(sessionNames(SES2, MACHINE_ID).container)));
    const given = docker.inputs.filter((c) => c.args.includes(PLACE_FILE) && c.input !== "");
    expect(given.length).toBeGreaterThan(0);
    for (const { args, input } of given) expect([args.includes(NAMES.container), JSON.parse(input)]).toEqual([true, place("acme/shared")]);
    expect(server.invalid).toBe(0);
  });
});

describe("ローカル検証環境の入口（#2948）", () => {
  it("トグルが On なら、動いているセッションに nd-app を置く。検証環境を連れて止めていなければ、止まった知らせに名前を添えない", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.featureFlags = [{ name: "local_environment", on: true }];
    server.documentPlaces = [{ session_id: SES, place: { web_origin: "https://nd.example.com", team_id: TEAM, project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo: null } }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => docker.calls.some((c) => c.includes(NAMES.container) && c.at(-1)?.includes("runtime nd-app") === true));
    server.sessionInstructions = [instruction({ kind: "stop", generation: 2 })];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "stopped"));
    expect(server.sessionReports.find((r) => r.kind === "stopped")).not.toHaveProperty("local_env");
    expect(server.invalid).toBe(0);
  });
});

describe("会話の hook が読むフィーチャートグル（#3978）", () => {
  it("On の間だけ、動いているセッションに置く。切り替わったときだけ打ち、Off になれば消す", async () => {
    const file = "/opt/nd-session/features.json";
    const docker = fakeDocker();
    let isOn = true;
    const m = manager(docker, { usesSettingsSkill: () => isOn });
    const keep = (state: "running" | "stopped"): void => m.placeSessionFeatures([{ session_id: SES, state }]);
    const placed = () => docker.inputs.filter((c) => c.args.includes(file)).map((c) => c.input);
    keep("stopped");
    keep("running");
    keep("running");
    isOn = false;
    keep("running");
    await vi.waitFor(() => expect(placed()).toEqual(['{"session_settings":true}', ""]));
  });
});

describe("短いセッション ID の一覧（#989）", () => {
  const RUNNING = [{ session_id: SES, state: "running" as const }];
  const NUMBERS_FILE = "/opt/nd-session/session-numbers.json";
  const numbers = (name: string | null) => ({ short_id: 12, sessions: [{ short_id: 3, name, repository: "acme/web", branch: null, state: "stopped" as const }] });
  const calls = (docker: FakeDocker) => docker.calls.filter((c) => c.includes(NUMBERS_FILE));
  const placed = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.includes(NUMBERS_FILE)).map((c) => (c.input === "" ? null : (JSON.parse(c.input) as unknown)));

  it("変わったときだけ root で置き直し、載らなくなれば消す。止まっているコンテナには触れない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    m.placeSessionNumbers([{ session_id: SES, numbers: numbers(null) }], [{ session_id: SES, state: "stopped" }]);
    expect(calls(docker)).toEqual([]);
    for (const name of [null, "ログインの改善", "ログインの改善"]) m.placeSessionNumbers([{ session_id: SES, numbers: numbers(name) }], RUNNING);
    m.placeSessionNumbers([], RUNNING);
    await vi.waitFor(() => expect(placed(docker)).toEqual([numbers(null), numbers("ログインの改善"), null]));
    expect(calls(docker)[0]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
    expect(calls(docker).at(-1)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container, "rm", "-f", NUMBERS_FILE]);
  });

  it("置けなければ記録に残し、次に試し直す", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    let fail = true;
    const runner: CommandRunner = async (args, opts) => {
      const result = await docker.runner(args, opts);
      return fail && args.includes(NUMBERS_FILE) ? bad(1, "") : result;
    };
    const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
    const given = [{ session_id: SES, numbers: numbers(null) }];
    m.placeSessionNumbers(given, RUNNING);
    await vi.waitFor(() => expect(problems).toEqual(["session_numbers_not_placed"]));
    fail = false;
    m.placeSessionNumbers(given, RUNNING);
    m.placeSessionNumbers(given, RUNNING);
    await vi.waitFor(() => expect(calls(docker)).toHaveLength(2));
  });

  it("ハートビートの応答の一覧を、動いているセッションへ置く", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.sessionNumbers = [{ session_id: SES, numbers: numbers("ログインの改善") }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => placed(docker).some((given) => given !== null));
    expect(calls(docker).every((c) => c.includes(NAMES.container))).toBe(true);
    expect(placed(docker).filter((given) => given !== null)).toEqual([numbers("ログインの改善")]);
    expect(server.invalid).toBe(0);
  });

});

describe("プロジェクトの設定の写し（#1143）", () => {
  const RUNNING = [{ session_id: SES, state: "running" as const }];
  const PROJECT_FILE = "/opt/nd-session/project.json";
  const project = (subs: readonly string[]) => ({
    name: "acme-web",
    consultation: false,
    repositories: [{ github_repo: "acme/web", primary: true }, ...subs.map((github_repo) => ({ github_repo, primary: false }))],
    secrets: [{ name: "ACME_TOKEN", kind: "env" as const, description: "社内のレジストリ" }],
    clouds: ["aws" as const],
  });
  const placed = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.includes(PROJECT_FILE)).map((c) => (c.input === "" ? null : (JSON.parse(c.input) as unknown)));
  const scripts = (docker: FakeDocker) => docker.calls.flatMap((c) => (c.includes("/opt/nd-session/session.sh") ? [c.slice(c.indexOf("/opt/nd-session/session.sh") + 1)] : []));

  it("変わったときだけ root で置き直し、置いたら project の手順で計画に合わせる。載らなくなれば消す。止まっているコンテナには触れない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    m.placeSessionProjects([{ session_id: SES, project: project(["acme/plugins"]) }], [{ session_id: SES, state: "stopped" }]);
    for (const subs of [["acme/plugins"], ["acme/plugins", "acme/docs"], ["acme/plugins", "acme/docs"]]) m.placeSessionProjects([{ session_id: SES, project: project(subs) }], RUNNING);
    m.placeSessionProjects([], RUNNING);
    await m.idle();
    expect(placed(docker)).toEqual([project(["acme/plugins"]), project(["acme/plugins", "acme/docs"]), null]);
    const writes = docker.calls.filter((c) => c.includes(PROJECT_FILE));
    expect(writes[0]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
    expect(writes.at(-1)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container, "rm", "-f", PROJECT_FILE]);
    // 秘密の値は渡していないので、写しに入らない。消したときは、計画に合わせない
    expect(scripts(docker)).toEqual([["project"], ["project"]]);
  });

  it("置けなければ記録に残し、次に試し直す", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    let fail = true;
    const runner: CommandRunner = async (args, opts) => {
      const result = await docker.runner(args, opts);
      return fail && args.includes(PROJECT_FILE) ? bad(1, "") : result;
    };
    const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
    const given = [{ session_id: SES, project: project([]) }];
    m.placeSessionProjects(given, RUNNING);
    await m.idle();
    expect(problems).toEqual(["session_project_not_placed"]);
    expect(scripts(docker)).toEqual([]);
    fail = false;
    m.placeSessionProjects(given, RUNNING);
    m.placeSessionProjects(given, RUNNING);
    await m.idle();
    expect(docker.calls.filter((c) => c.includes(PROJECT_FILE))).toHaveLength(2);
    expect(scripts(docker)).toEqual([["project"]]);
  });

  it("始めるときと再開するときは、受け取った写しをリポジトリの取得の前に置く。相談のセッションにも置く", async () => {
    for (const consultation of [undefined, { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false }]) {
      const docker = fakeDocker();
      const m = manager(docker);
      m.placeSessionProjects([{ session_id: SES, project: { ...project(["acme/plugins"]), consultation: consultation !== undefined } }], []);
      expect((await process(m, instruction(consultation === undefined ? {} : { consultation })))[0]?.kind).toBe("running");
      const at = docker.calls.findIndex((c) => c.includes(PROJECT_FILE));
      const fetched = docker.calls.findIndex((c) => c.includes("clone") || c.includes("consult-fetch"));
      expect([at > 0, at < fetched]).toEqual([true, true]);
      // 開始の手順が計画に合わせるので、project の手順は打たない
      expect(scripts(docker).some((c) => c[0] === "project")).toBe(false);
    }
  });

  it("ハートビートの応答の写しを、動いているセッションへ置く", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: [] });
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    server.sessionProjects = [{ session_id: SES, project: project(["acme/plugins"]) }];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => placed(docker).some((given) => given !== null));
    expect(placed(docker).filter((given) => given !== null)).toEqual([project(["acme/plugins"])]);
    expect(server.invalid).toBe(0);
  });
});

describe("対話の言語（#1208）", () => {
  const LANGUAGE_FILE = "/opt/nd-session/language.json";
  const placed = (docker: FakeDocker) => docker.calls.filter((c) => c.includes(LANGUAGE_FILE));
  const claudeStarted = (docker: FakeDocker) => docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start"));

  it("始めるときと再開するときは、指示の言語を Claude Code の起動の前に root で置く。相談のセッションにも置く", async () => {
    for (const consultation of [undefined, { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false }]) {
      const docker = fakeDocker();
      const m = manager(docker);
      expect((await process(m, instruction({ language: "en", ...(consultation === undefined ? {} : { consultation }) })))[0]?.kind).toBe("running");
      const at = docker.calls.findIndex((c) => c.includes(LANGUAGE_FILE));
      expect(docker.calls[at]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
      expect(JSON.parse(docker.inputs.find((c) => c.args.includes(LANGUAGE_FILE))?.input ?? "")).toEqual({ language: "en", claude: "English", label: "英語" });
      expect([at > 0, at < claudeStarted(docker)]).toEqual([true, true]);
    }
  });

  it("指示に言語が無ければ（前の版の API）、前に置いた言語を消す", async () => {
    const docker = fakeDocker();
    expect((await process(manager(docker), instruction()))[0]?.kind).toBe("running");
    expect(placed(docker)).toEqual([["exec", "--interactive", "--user", "0", NAMES.container, "rm", "-f", LANGUAGE_FILE]]);
  });

  it("置けなければ記録に残し、会話は始める", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.includes(LANGUAGE_FILE) ? bad(1, "") : await docker.runner(args, opts));
    const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
    expect((await process(m, instruction({ language: "ja" })))[0]?.kind).toBe("running");
    expect(problems).toContain("session_language_not_placed");
  });
});
