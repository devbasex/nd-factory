import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import { CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, CommandRunner, StreamRunner } from "../src/command.ts";
import { createNdfAuthManager, DEVICE_JOBS, type NdfAuthManager } from "../src/ndf-auths.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionJobs, delegateJobs, partJobs } from "../src/session-jobs.ts";
import { sha256Hex } from "../src/tail.ts";
import added from "./fixtures/ndf-account-add.json" with { type: "json" };
import { type FakePartDocker, fakePartDocker, noOperationTargets, replying } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// NDF の認証のログインを、nd ランタイムのコンテナの部分に行わせる（#3018）。偽の Docker の中で本物のコンテナの部分を動かす

const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
const HOLD = `nd-auth-${LOGIN}`;
const SESSION = sessionNames("ses_01890a5d-ac96-774b-bcce-0000000000a1", MACHINE_ID).container;
const PART = "// コンテナの部分\n";
const NEXT = "// 次のコンテナの部分\n";
const PLAIN = "example-auth-code-0123456789#example-state";
const LABELS = ["--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", "dev.nd-factory.role=auth-hold"];
const DEVICE_TEXT = "ABCD-1234 https://github.com/login/device\n";
const WAITING = { login_id: LOGIN, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null };
const SUCCEEDED = { login_id: LOGIN, kind: "succeeded" };

type Cli = { readonly args: readonly string[]; readonly written: string[]; emit(text: string): void; exit(code: number): void };
let root: string;
let part: FakePartDocker;
let container: RuntimeContainer;
let auths: NdfAuthManager;
/** 起こしたデバイスの形の CLI */
let clis: Cli[];
/** 本体が認証のコンテナで打った手順と標準入力 */
let steps: [string, string | undefined][];
/** 本体の中の実装へ直に頼まれた、Docker の決めた操作 */
let direct: string[];
let problems: string[];

const sampleOf = ({ exit, stdout }: { exit: number; stdout: string }): CommandResult => ({ code: exit, stdout, stderr: "" });
const docker: CommandRunner = async (args, opts) => {
  const line = args.join(" ");
  if (!/ (status|logout|login) ?/.test(` ${line} `)) return await part.run(args, opts);
  steps.push([line, opts?.input]);
  if (line.includes("claude-url")) return sampleOf(added.samples.url_waiting);
  if (line.includes("claude-code")) return sampleOf(added.samples.code_succeeded);
  return { code: 0, stdout: line.includes("status") ? JSON.stringify({ github: "ready" }) : "", stderr: "" };
};
const stream: StreamRunner = (args) => {
  let emit: (text: string) => void = () => undefined;
  let exit: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => (exit = resolve));
  const written: string[] = [];
  part.containers.set(HOLD, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "auth-hold" }, image: "x" });
  clis.push({ args, written, emit: (text) => emit(text), exit: (code) => (part.containers.delete(HOLD), exit(code)) });
  return { onOutput: (listener) => (emit = listener), write: (text) => written.push(text), kill: () => exit(137), exited };
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-auth-logins-"));
  part = fakePartDocker(root);
  part.containers.set(SESSION, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  [clis, steps, direct, problems] = [[], [], [], []];
  container = await createRuntimeContainer({
    dir: root,
    machineId: MACHINE_ID,
    version: "2026.1228.900",
    image: "node:24.0.0-alpine",
    docker,
    exec: part.exec,
    maskOf: async () => null,
    ...noOperationTargets,
    stream,
    loginContainers: {
      authArgs: async (command, _build, name) => ["run", ...(name === undefined ? [] : ["--name", name, ...LABELS]), "sh", ...command],
      authHoldArgs: async (name, seconds) => ["run", "--name", name, ...LABELS, "sh", "hold", String(seconds)],
      authExecArgs: (name, command) => ["exec", name, ...command],
      authHolds: async () => [],
    },
    startable: async () => true,
    inUse: () => auths.working(),
    removeCollector: async () => undefined,
    restoreCollector: async () => undefined,
    now: () => Date.now(),
    log: () => undefined,
  });
  const noRunner = (): CommandRunner => () => Promise.reject(new Error("使わない"));
  const local = createSessionJobs({
    runnerOf: noRunner,
    maskedRunnerOf: noRunner,
    sharedRunnerOf: noRunner,
    readRelayFile: async () => null,
    operate: async (operation) => {
      direct.push(operation.name);
      return await container.operate(operation);
    },
  });
  auths = createNdfAuthManager({
    jobs: delegateJobs(container, local),
    deviceSides: () => [partJobs(container, DEVICE_JOBS) ?? [], local].flat(),
    prepareLogin: async () => undefined,
    authHolds: async () => [],
    now: () => Date.now(),
    onReport: () => undefined,
    onProblem: (reason) => problems.push(reason),
  });
});
afterEach(async () => {
  container.close();
  await rm(root, { recursive: true, force: true });
});

const place = async (content = PART): Promise<void> => {
  await container.update({ version: "2026.1228.901", sha256: sha256Hex(content), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(content));
  await container.keep();
};
const login = (over: Partial<MachineAuthLogin> = {}): MachineAuthLogin => ({ login_id: LOGIN, kind: "github", name: null, state: "requested", sealed: null, ...over });
const reported = async (kind: string): Promise<void> => await vi.waitFor(() => expect(auths.reports().map((r) => r.kind)).toContain(kind));
const started = async (count: number): Promise<Cli> => {
  await vi.waitFor(() => expect(clis).toHaveLength(count));
  return clis[count - 1]!;
};

/** デバイスの形と Claude アカウントのログインと、認証を外す指示を、続けて行う */
async function doAll(): Promise<unknown> {
  auths.accept([login()]);
  const cli = await started(clis.length + 1);
  cli.emit(`Press Enter to open ${DEVICE_TEXT}`);
  await reported("waiting");
  await vi.waitFor(() => expect(cli.written).toEqual(["\n"]));
  const shown = auths.reports();
  cli.exit(0);
  await auths.idle();
  const device = auths.reports();
  auths.sent(device, undefined);

  auths.accept([login({ kind: "claude", name: "main" })]);
  await auths.idle();
  const [waiting] = auths.reports();
  auths.sent(auths.reports(), undefined);
  auths.accept([login({ kind: "claude", name: "main", state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN) })]);
  await auths.idle();
  const claude = auths.reports();
  auths.sent(claude, undefined);

  auths.accept([login({ kind: "codex", removal: true })]);
  await auths.idle();
  const removed = auths.reports();
  auths.sent(removed, undefined);
  return { shown, device, url: waiting?.kind === "waiting" ? waiting.url : null, claude, removed, statuses: auths.statuses(), steps: steps.splice(0) };
}

describe("コンテナの部分が動いている", () => {
  it("4 つの認証のログイン・状態の読み出し・認証を外す指示を、本体の中の実装と同じ結果と同じ `docker` で行う", async () => {
    const byBody = await doAll();
    expect(byBody).toMatchObject({ shown: [WAITING], device: [WAITING, SUCCEEDED], url: "https://claude.example.com/oauth/authorize?code=true&state=example", claude: [{ kind: "received" }, SUCCEEDED], removed: [SUCCEEDED] });
    expect(direct).toContain("login_device_open");
    direct = [];
    await place();
    expect(container.open()).toBe(true);
    expect(await doAll()).toEqual(byBody);
    expect(direct).toEqual([]);
    expect(problems).toEqual([]);
    for (const kind of ["codex", "kiro"] as const) {
      auths.accept([login({ kind })]);
      const cli = await started(clis.length + 1);
      expect(cli.args.slice(-2)).toEqual(["login", kind]);
      cli.emit(DEVICE_TEXT);
      cli.exit(0);
      await auths.idle();
      expect(auths.reports().at(-1)).toEqual(SUCCEEDED);
      auths.sent(auths.reports(), undefined);
    }
    expect(direct).toEqual([]);
  });

  it("コンテナの部分に Docker のソケットも端末キーの置き場もネットワークも渡さず、動いているセッションのコンテナに触れない", async () => {
    await place();
    await doAll();
    const created = part.calls.find((args) => args[0] === "run" && args.includes("nd-runtime"))!;
    expect(created.join(" ")).toContain("--network none");
    expect(created.filter((_, i) => created[i - 1] === "--mount")).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    for (const word of ["docker.sock", "DOCKER_HOST", root]) expect(created.join(" ")).not.toContain(word);
    expect(part.calls.filter((args) => args.join(" ").includes(SESSION))).toEqual([]);
    expect(part.containers.get(SESSION)?.running).toBe(true);
  });

  it("取り消すと、CLI を止めてログインのコンテナを消し、取り消しだけを知らせる", async () => {
    await place();
    auths.accept([login()]);
    (await started(1)).emit(DEVICE_TEXT);
    await reported("waiting");
    auths.accept([], [LOGIN]);
    await auths.idle();
    expect(part.containers.has(HOLD)).toBe(false);
    expect(auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cancelled" }]);
    expect(direct).toEqual([]);
  });

  it("ログインの途中は、コンテナの部分を新しいものに替えず、終わってから替える", async () => {
    await place();
    auths.accept([login()]);
    const cli = await started(1);
    await place(NEXT);
    cli.emit(DEVICE_TEXT);
    await reported("waiting");
    cli.exit(0);
    await auths.idle();
    expect(auths.reports().at(-1)).toEqual(SUCCEEDED);
    const opened = (): number => part.calls.filter((args) => args[0] === "cp").length;
    expect(opened()).toBe(1);
    await container.keep();
    expect(opened()).toBe(2);
  });
});

describe("コンテナの部分が動かない", () => {
  it("認証の仕事を名乗らない前の版のコンテナの部分では、本体が行う", async () => {
    part.agent = replying(["read_queue"], () => undefined);
    await place();
    expect(container.open()).toBe(true);
    expect(await doAll()).toMatchObject({ device: [WAITING, SUCCEEDED], claude: [{ kind: "received" }, SUCCEEDED], removed: [SUCCEEDED] });
    expect(direct).toContain("login_device_open");
  });

  it("URL を知らせる前に通り道が切れたら、本体で始め直して、ログインを終える", async () => {
    await place();
    auths.accept([login()]);
    await started(1);
    part.cut();
    const cli = await started(2);
    cli.emit(DEVICE_TEXT);
    await reported("waiting");
    cli.exit(0);
    await auths.idle();
    expect(auths.reports()).toEqual([WAITING, SUCCEEDED]);
  });

  it("URL を知らせた後に通り道が切れたら、始め直さずに失敗を知らせ、ログインのコンテナを残さない", async () => {
    await place();
    auths.accept([login()]);
    (await started(1)).emit(DEVICE_TEXT);
    await reported("waiting");
    part.cut();
    await auths.idle();
    expect(auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "failed", problem: "cli_failed" });
    expect(clis).toHaveLength(1);
    expect(part.containers.has(HOLD)).toBe(false);
  });

  it("認証コードを渡した答えを受けられなければ、本体でやり直さず、失敗と理由を残す", async () => {
    const DONE = { problem: null, trouble: null };
    part.agent = replying(["auth_login_url", "auth_login_code", "auth_login_stop"], (method) => {
      if (method === "auth_login_url") return { result: { ...DONE, url: "https://claude.example.com/oauth" } };
      return method === "auth_login_code" ? { error: { code: -32603, message: "行えませんでした" } } : method === "auth_login_stop" ? { result: null } : undefined;
    });
    await place();
    auths.accept([login({ kind: "claude", name: "main" })]);
    await auths.idle();
    const [waiting] = auths.reports();
    auths.accept([login({ kind: "claude", name: "main", state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN) })]);
    await auths.idle();
    expect(auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "failed", problem: "cli_failed" });
    expect(problems).toEqual(["ndf_login_result_unknown"]);
    expect(steps).toEqual([]);
  });
});
