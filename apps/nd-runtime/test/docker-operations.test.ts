import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { DockerEndpointError } from "../src/docker-engine.ts";
import type { DockerOperationDeps } from "../src/docker-operations/area.ts";
import { createExecStreams } from "../src/docker-operations/streams.ts";
import { createStatusReads } from "../src/session-status.ts";
import { runDockerOperation } from "../src/docker-operations.ts";
import { maskOf } from "../src/session-secrets.ts";
import { sessionNames } from "../src/session-containers.ts";
import { fakePartDocker, noOperationTargets } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// Docker の決めた操作（#1765・#1767）。一覧に無い名前・ほかのコンテナ・形の違う引数を断り、管理者で打たない

const OWN = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TAKEN = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const NOT_SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a3";
const MISSING = "ses_01890a5d-ac96-774b-bcce-0000000000a4";
const nameOf = (id: string): string => sessionNames(id, MACHINE_ID).container;
const exec = (over: object = {}) => ({ name: "session_exec", session_id: OWN, command: "cat", args: [], timeout_ms: 1_000, ...over });

const login = (over: object = {}) => ({ name: "login_container_exec", login_id: LOGIN, command: "claude-url", account: "main", ...over });
const LOGIN = "aul_01890a5d-ac96-774b-bcce-0000000000b1";
const LOGIN_OTHER = "aul_01890a5d-ac96-774b-bcce-0000000000b2";
const LOGIN_FAKE = "aul_01890a5d-ac96-774b-bcce-0000000000b3";
const DEV = "a".repeat(64);
const HIDDEN = "b".repeat(64);

/** 偽の `docker exec -i`。標準入力をそのまま標準出力へ返す */
type FakeExec = { args: readonly string[]; stream: PassThrough; killed: boolean };

const setup = (over: Partial<DockerOperationDeps> = {}) => {
  const docker = fakePartDocker("/nonexistent");
  const add = (name: string, machine: string, role: string): void => void docker.containers.set(name, { running: true, labels: { "dev.nd-factory.machine": machine, "dev.nd-factory.role": role }, image: "x" });
  add(nameOf(OWN), MACHINE_ID, "session");
  // 名前が同じでも、ラベルが違えば相手にしない
  add(nameOf(TAKEN), "mch_other", "session");
  add(nameOf(NOT_SESSION), MACHINE_ID, "runtime");
  add(`nd-auth-${LOGIN}`, MACHINE_ID, "auth-hold");
  add(`nd-auth-${LOGIN_OTHER}`, "mch_other", "auth-hold");
  add(`nd-auth-${LOGIN_FAKE}`, MACHINE_ID, "session");
  add(sessionNames(TAKEN, MACHINE_ID).carry, "mch_other", "carry");
  add(sessionNames(OWN, MACHINE_ID).carry, MACHINE_ID, "carry");
  const channel = new AbortController();
  const execs: FakeExec[] = [];
  const streams = createExecStreams(async (args) => {
    const one: FakeExec = { args, stream: new PassThrough(), killed: false };
    execs.push(one);
    return { stream: one.stream, kill: () => void (one.killed = true) };
  }, channel.signal);
  const deps: DockerOperationDeps = { docker: docker.run, machineId: MACHINE_ID, maskOf: async () => null, ...noOperationTargets, statuses: createStatusReads(), streams, signal: channel.signal, ...over };
  return { docker, execs, channel, run: async (params: unknown) => await runDockerOperation(deps, params) };
};

it("コンテナの ID と、動いているかを返す", async () => {
  expect(await setup().run({ name: "container_states" })).toContainEqual({ id: `id-${nameOf(OWN)}`, running: true });
});

it("自分のマシンのセッションのコンテナの中で、セッションの利用者としてコマンドを打つ", async () => {
  const { docker, run } = setup();
  await run(exec({ args: ["--privileged"], cwd: "/work/web" }));
  // コマンドは確かめたコンテナの ID の後ろにだけ置くので、docker のオプションにならない
  expect(docker.calls.at(-1)).toEqual(["exec", "--workdir", "/work/web", "--user", "node", `id-${nameOf(OWN)}`, "cat", "--privileged"]);
});

it("標準入力を渡せる", async () => {
  const inputs: unknown[] = [];
  const { docker } = setup();
  const run = setup({ docker: async (args, opts) => (args[0] === "exec" ? (inputs.push([args, opts?.input]), { code: 0, stdout: "", stderr: "" }) : await docker.run(args)) }).run;
  await run(exec({ input: "渡す文" }));
  expect(inputs).toEqual([[["exec", "--interactive", "--user", "node", `id-${nameOf(OWN)}`, "cat"], "渡す文"]]);
});

it("伏せて返すと頼まれたら、成功した出力の JSON の行からも値を伏せる。値が分からなければ出力を返さない", async () => {
  const { docker } = setup();
  const answer: CommandRunner = async (args) => (args[0] === "exec" ? { code: 0, stdout: `{"a":"pass\\"word-1"}\n警告 plain-word-2\n`, stderr: "" } : await docker.run(args));
  const known = setup({ docker: answer, maskOf: async () => maskOf(['pass"word-1', "plain-word-2"]) });
  expect(await known.run(exec({ masked: true }))).toMatchObject({ code: 0, stdout: '{"a":"[redacted]"}\n警告 [redacted]\n' });
  expect(await setup({ docker: answer }).run(exec({ masked: true }))).toEqual({ error: "EMASK" });
});

it("時間切れは種類だけを返し、`ndf` の失敗の出力からは、渡したシークレットの値を伏せてからコンテナの部分へ返す", async () => {
  const { docker } = setup();
  const failing = (result: () => ReturnType<CommandRunner>): CommandRunner => async (args) => (args[0] === "exec" ? await result() : await docker.run(args));
  const timedOut = setup({ docker: failing(() => Promise.reject(Object.assign(new Error("docker exec …"), { code: "ETIMEDOUT" }))) });
  expect(await timedOut.run(exec())).toEqual({ error: "ETIMEDOUT" });

  const leaky = failing(async () => ({ code: 1, stdout: "", stderr: "token=値そのもの" }));
  const known = setup({ docker: leaky, maskOf: async () => (text) => text.replaceAll("値そのもの", "***") });
  expect(await known.run(exec({ command: "ndf" }))).toMatchObject({ code: 1, stderr: "token=***" });
  // 渡した値が分からなければ、出力を渡さない
  expect(await setup({ docker: leaky }).run(exec({ command: "ndf" }))).toMatchObject({ code: 1, stderr: "" });
});

it.each([
  ["一覧に無い名前", { name: "run", image: "alpine" }],
  ["ほかのマシンのコンテナ", exec({ session_id: TAKEN })],
  ["セッションでない自分のコンテナ", exec({ session_id: NOT_SESSION })],
  ["無いコンテナ", exec({ session_id: MISSING })],
  ["セッションの ID でないコンテナの名前", exec({ session_id: "nd-runtime" })],
  ["オプションの形の名前", exec({ session_id: "--privileged" })],
  ["オプションの形のコマンド", exec({ command: "--privileged" })],
  ["利用者の指定", exec({ user: "0" })],
  ["引数の無い頼み", null],
  ["ログインの待ちのコンテナへの、決まったもののほかのコマンド", login({ command: "sh" })],
  ["ログインの待ちのコンテナへの、オプションの形のアカウントの名前", login({ account: "--privileged" })],
  ["ほかのマシンのログインの待ちのコンテナ", login({ login_id: LOGIN_OTHER })],
  ["ログインの待ちでないコンテナ", login({ login_id: LOGIN_FAKE })],
  ["ログインの待ちのコンテナのひな形の指定", { name: "login_container_create", login_id: LOGIN, image: "alpine", mount: "/:/host" }],
])("%sを断り、docker exec を打たない", async (_, params) => {
  const { docker, run } = setup();
  await expect(run(params)).rejects.toMatchObject({ name: "Error", code: -32602 });
  expect(docker.calls.filter(([command]) => command === "exec")).toEqual([]);
});

describe("出し入れを続ける実行", () => {
  const open = (over: object = {}) => ({ name: "session_stream_open", session_id: OWN, command: "bash", args: ["/opt/nd-session/session.sh", "editor-files", "acme/web"], ...over });
  const base64 = (text: string): string => Buffer.from(text).toString("base64");

  it("セッションの利用者で打ち、番号で書いて読み、終わったら番号を捨てる", async () => {
    const { execs, run } = setup();
    expect(await run(open({ cwd: "/work/web" }))).toEqual({ stream_id: 1 });
    expect(execs[0]!.args).toEqual(["exec", "--interactive", "--workdir", "/work/web", "--user", "node", `id-${nameOf(OWN)}`, "bash", "/opt/nd-session/session.sh", "editor-files", "acme/web"]);
    // 読むのを先に頼んでおける
    const reading = run({ name: "session_stream_read", stream_id: 1 });
    await run({ name: "session_stream_write", stream_id: 1, data: base64("一覧"), end: false });
    expect(await reading).toEqual({ data: base64("一覧") });
    await run({ name: "session_stream_write", stream_id: 1, data: "", end: true });
    expect(await run({ name: "session_stream_read", stream_id: 1 })).toEqual({ data: null });
    await expect(run({ name: "session_stream_read", stream_id: 1 })).rejects.toMatchObject({ code: -32602 });
  });

  it("閉じるか通り道が切れたら、コマンドを止める", async () => {
    const { channel, execs, run } = setup();
    await run(open());
    await run(open());
    await run({ name: "session_stream_close", stream_id: 1 });
    expect(execs.map(({ killed }) => killed)).toEqual([true, false]);
    channel.abort();
    expect(execs.map(({ killed }) => killed)).toEqual([true, true]);
  });

  it.each([
    ["ほかのマシンのコンテナ", open({ session_id: TAKEN })],
    ["セッションでない自分のコンテナ", open({ session_id: NOT_SESSION })],
    ["利用者の指定", open({ user: "0" })],
    ["オプションの形のコマンド", open({ command: "--privileged" })],
    ["値を伏せられない ndf", open({ command: "ndf" })],
    ["開いていない番号への書き込み", { name: "session_stream_write", stream_id: 9, data: "", end: false }],
  ])("%sを断り、何も打たない", async (_, params) => {
    const { execs, run } = setup();
    await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect(execs).toEqual([]);
  });

  it("同時に開ける数を超えたら断る", async () => {
    const { run } = setup();
    for (let i = 0; i < 1_024; i += 1) await run(open());
    await expect(run(open())).rejects.toMatchObject({ code: -32602 });
    await run({ name: "session_stream_close", stream_id: 1 });
    expect(await run(open())).toEqual({ stream_id: 1_025 });
  });
});

describe("端末の口のあるシェル", () => {
  const open = (over: object = {}) => ({ name: "session_terminal_open", session_id: OWN, folder: "/work/web", cols: 80, rows: 24, ...over });
  const world = (over: Partial<DockerOperationDeps> = {}) => {
    const shell = { stream: new PassThrough(), sizes: [] as unknown[], ends: 0 };
    const started: unknown[] = [];
    const openShell: DockerOperationDeps["openShell"] = async (_docker, container, folder, size) => {
      started.push([container, folder, size]);
      return { stream: shell.stream, resize: async (next) => void shell.sizes.push(next), exitCode: async () => 7, end: async () => void (shell.ends += 1) };
    };
    return { shell, started, ...setup({ openShell, ...over }) };
  };

  it("確かめたコンテナの ID で起こし、大きさを変え、終わったら終了コードを返す。子のプロセスを終えるのは、閉じたとき", async () => {
    const { shell, started, run } = world();
    expect(await run(open())).toEqual({ stream_id: 1 });
    expect(started).toEqual([[`id-${nameOf(OWN)}`, "/work/web", { cols: 80, rows: 24 }]]);
    await run({ name: "session_terminal_resize", stream_id: 1, cols: 100, rows: 30 });
    expect(shell.sizes).toEqual([{ cols: 100, rows: 30 }]);
    shell.stream.end();
    expect(await run({ name: "session_stream_read", stream_id: 1 })).toEqual({ data: null, code: 7 });
    expect(shell.ends).toBe(0);
    await run({ name: "session_stream_close", stream_id: 1 });
    expect(shell.ends).toBe(1);
  });

  it("通り道が切れたら、シェルと子のプロセスを終える", async () => {
    const { shell, channel, run } = world();
    await run(open());
    channel.abort();
    expect(shell.ends).toBe(1);
  });

  it("Docker の接続先が UNIX ソケットでなければ、その理由を返す", async () => {
    expect(await world({ openShell: () => Promise.reject(new DockerEndpointError()) }).run(open())).toEqual({ error: "endpoint" });
  });

  it.each([
    ["ほかのマシンのコンテナ", open({ session_id: TAKEN })],
    ["セッションでない自分のコンテナ", open({ session_id: NOT_SESSION })],
    ["利用者の指定", open({ user: "0" })],
    ["コマンドの指定", open({ command: "sh" })],
    ["シェルでない番号の大きさ", { name: "session_terminal_resize", stream_id: 9, cols: 80, rows: 24 }],
  ])("%sを断り、何も起こさない", async (_, params) => {
    const { started, run } = world();
    await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect(started).toEqual([]);
  });
});

describe("ログインの待ちのコンテナ", () => {
  const loginContainers: DockerOperationDeps["loginContainers"] = {
    authArgs: async (command, _build, name) => [...(name === undefined ? [] : [name]), ...command],
    authHoldArgs: async (name, seconds) => ["run", "--name", name, "--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", "dev.nd-factory.role=auth-hold", "sh", "hold", String(seconds)],
    authExecArgs: (name, command) => ["exec", "--interactive", name, ...command],
    authHolds: async () => [`nd-auth-${LOGIN}`, `nd-auth-${LOGIN_OTHER}`],
  };

  it("同じログインの残りを消してから、本体のひな形で起こす", async () => {
    const { docker, run } = setup({ loginContainers });
    await run({ name: "login_container_create", login_id: LOGIN });
    expect(docker.calls.filter(([command]) => command === "rm" || command === "run")).toEqual([["rm", "--force", `id-nd-auth-${LOGIN}`], await loginContainers.authHoldArgs(`nd-auth-${LOGIN}`, 600)]);
  });

  it("確かめたコンテナの ID で決まったコマンドを打ち、認証コードは標準入力だけで渡す", async () => {
    const { docker, run } = setup({ loginContainers });
    expect(await run(login({ command: "claude-code", input: "認証コード\n" }))).toMatchObject({ code: 0 });
    expect(docker.calls.at(-1)).toEqual(["exec", "--interactive", `id-nd-auth-${LOGIN}`, "login", "claude-code", "main"]);
  });

  it("残りをすべて消すときも、ほかのマシンのものは消さない", async () => {
    const { docker, run } = setup({ loginContainers });
    await run({ name: "login_container_remove", login_id: null });
    await run({ name: "login_container_remove", login_id: LOGIN_FAKE });
    expect(docker.calls.filter(([command]) => command === "rm")).toEqual([["rm", "--force", `id-nd-auth-${LOGIN}`]]);
  });

  it("デバイスの形の CLI の出力を続けて読み、終わりに終了コードを返す。閉じると CLI を止めてコンテナを消す", async () => {
    let emit: (text: string) => void = () => undefined;
    let exit: (code: number) => void = () => undefined;
    const written: string[] = [];
    const started: (readonly string[])[] = [];
    const { docker, run } = setup({
      loginContainers,
      stream: (args) => {
        started.push(args);
        const exited = new Promise<number>((resolve) => (exit = resolve));
        return { onOutput: (listener) => (emit = listener), write: (text) => written.push(text), kill: () => exit(137), exited };
      },
    });
    const { stream_id } = (await run({ name: "login_device_open", login_id: LOGIN, kind: "github" })) as { stream_id: number };
    expect(started).toEqual([[`nd-auth-${LOGIN}`, "login", "github"]]);
    emit("ABCD-1234\n");
    expect(await run({ name: "session_stream_read", stream_id })).toEqual({ data: Buffer.from("ABCD-1234\n").toString("base64") });
    await run({ name: "session_stream_write", stream_id, data: Buffer.from("\n").toString("base64"), end: false });
    expect(written).toEqual(["\n"]);
    await expect(run({ name: "session_terminal_resize", stream_id, cols: 80, rows: 24 })).rejects.toMatchObject({ code: -32602 });
    const last = run({ name: "session_stream_read", stream_id });
    docker.containers.set(`nd-auth-${LOGIN}`, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "auth-hold" }, image: "x" });
    await run({ name: "session_stream_close", stream_id });
    expect(await last).toEqual({ data: null, code: 137 });
    expect(docker.containers.has(`nd-auth-${LOGIN}`)).toBe(false);
  });

  it.each([
    ["Claude アカウントのデバイスの形", { name: "login_device_open", login_id: LOGIN, kind: "claude" }],
    ["イメージの指定", { name: "login_device_open", login_id: LOGIN, kind: "github", image: "alpine" }],
    ["コマンドの指定", { name: "auth_status", command: "sh" }],
    ["知らない認証", { name: "auth_logout", kind: "aws", account: null }],
  ])("%sを断り、何も打たない", async (_, params) => {
    const { docker, run } = setup({ loginContainers });
    await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect(docker.calls).toEqual([]);
  });
});

describe("再開用のコピーをまとめる一時のコンテナ", () => {
  const read = (over: object = {}) => ({ name: "carry_container_read", session_id: OWN, file: "/tmp/nd-carry-a1B2c3/first.tar.zst", ...over });

  it("まとめた中身のファイルだけを、確かめたコンテナの ID で読む", async () => {
    const { execs, run } = setup();
    expect(await run(read())).toEqual({ stream_id: 1 });
    expect(execs.map(({ args }) => args)).toEqual([["exec", `id-${sessionNames(OWN, MACHINE_ID).carry}`, "cat", "/tmp/nd-carry-a1B2c3/first.tar.zst"]]);
  });

  it.each([
    ["まとめた中身でないファイル", read({ file: "/work/web/.env" })],
    ["上のフォルダーをたどるファイル", read({ file: "/tmp/nd-carry-a/../../etc/passwd" })],
    ["ほかのマシンのコンテナ", read({ session_id: TAKEN })],
    ["ひな形の指定", { name: "carry_container_create", session_id: OWN, image: "alpine", mount: "/:/host" }],
  ])("%sを断り、何も打たない", async (_, params) => {
    const { docker, execs, run } = setup();
    await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect([execs, docker.calls.filter(([command]) => command !== "container")]).toEqual([[], []]);
  });

  it("消すときも、ほかのマシンのものは消さない", async () => {
    const { docker, run } = setup();
    await run({ name: "carry_container_remove", session_id: TAKEN });
    await run({ name: "carry_container_remove", session_id: OWN });
    expect(docker.calls.filter(([command]) => command === "rm")).toEqual([["rm", "--force", `id-${sessionNames(OWN, MACHINE_ID).carry}`]]);
  });
});

describe("開発コンテナ", () => {
  const devExec = (over: object = {}) => ({ name: "dev_container_exec", docker_container_id: DEV, command: { kind: "install" }, ...over });
  const devContainers: DockerOperationDeps["devContainers"] = {
    scan: async () => ({
      listed: [{ docker_container_id: DEV, name: "web-dev-1", source: null, state: "not_installed" }],
      remaining: 0,
      facts: new Map(),
      chosen: [],
      excluded: [
        { id: HIDDEN, name: "others-db", reason: "not_mine" },
        { id: "c".repeat(64), name: "api-dev-1", reason: "unreadable" },
      ],
    }),
    run: async (id) => (id === DEV ? { code: 0, stdout: "置いた", stderr: "" } : null),
  };

  it("一覧に、持ち主のものと確かめられないコンテナの名前も ID も載せない", async () => {
    const found = await setup({ devContainers }).run({ name: "dev_containers" });
    expect(found).toMatchObject({ listed: [{ name: "web-dev-1" }], unreadable: ["c".repeat(64)] });
    expect(JSON.stringify(found)).not.toMatch(new RegExp(`others-db|${HIDDEN}`));
  });

  it("本体が許した相手で打った結果を返し、許さない相手は断る", async () => {
    const { run } = setup({ devContainers });
    expect(await run(devExec())).toEqual({ code: 0, stdout: "置いた", stderr: "" });
    await expect(run(devExec({ docker_container_id: HIDDEN }))).rejects.toMatchObject({ code: -32602 });
  });

  it.each([
    ["一覧に無いコマンド", devExec({ command: { kind: "sh", script: "id" } })],
    ["決まったコマンドに足した引数", devExec({ command: { kind: "install", args: ["--privileged"] } })],
    ["会話の読み書きでない収集の頼み", devExec({ command: { kind: "collect", request: { op: "sweep", docker_ids: [], now: 0 } } })],
    ["コンテナの名前", devExec({ docker_container_id: "web-dev-1" })],
  ])("%sを、本体の係へ渡さずに断る", async (_, params) => {
    const asked: string[] = [];
    const { run } = setup({ devContainers: { ...devContainers, run: async (id) => (asked.push(id), null) } });
    await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect(asked).toEqual([]);
  });
});
