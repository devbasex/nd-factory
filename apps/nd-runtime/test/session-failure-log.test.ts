import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { ProblemFacts } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { instruction, manager, process, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// セッションへの指示の失敗と、コンテナの失敗の理由を、ログの行に残す（docs/nd-factory/runtime-log-reading.md の「今のログに足りない行」）

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

type Line = Readonly<Record<string, unknown>>;
const VALUE = "acme-secret-value-1";
/** 認証の値の形。そのまま書くと漏れの検査に当たるので、つないで作る */
const TOKEN = `${"gh"}p_${"a1B2".repeat(9)}`;
const GIVEN = ok(JSON.stringify([{ name: "ACME_TOKEN", kind: "env", value: VALUE }]));
const UNREADABLE = bad(1, "");

/** `docker` の決まったコマンドだけを失敗させる。`secrets` は、渡した値をコンテナの置き場から読み直した答え */
const failing = (docker: FakeDocker, fails: (args: readonly string[]) => CommandResult | undefined, secrets: CommandResult = GIVEN): CommandRunner => async (args, opts) =>
  args.at(-1)?.includes("secrets.json") ? secrets : (fails(args) ?? (await docker.runner(args, opts)));

const dockerWith = (running: boolean): FakeDocker => {
  const docker = fakeDocker();
  const labels = (role: string) => ({ "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": role, "dev.nd-factory.session": SES });
  docker.containers.set(NAMES.container, { running, labels: labels("session"), args: [] });
  return docker;
};

/** nd ランタイムを起こして `given` を流し、行 `name` が `count` 行出たら読む */
const linesOf = async (runner: CommandRunner, given: SessionInstruction, name: string, count = 1): Promise<Line[]> => {
  h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
  const { io, server, dir } = h;
  await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
  server.enabledTeams = [TEAM];
  server.sessionInstructions = [given];
  h.start({ collector: createCollectorContext(runner, {}, join(dir, "nd-runtime.mjs")) });
  const lines = (): Line[] => io.err.flatMap((text) => (text.startsWith("{") ? [JSON.parse(text) as Line] : [])).filter((line) => line["msg"] === name);
  await h.runUntil(() => lines().length >= count);
  await h.stop();
  return lines();
};

/** Docker のコマンドを、出力 `text` で失敗させる */
const failStop = (text: string) => (args: readonly string[]) => (args[0] === "stop" ? bad(1, text) : undefined);
const failRemove = (text: string) => (args: readonly string[]) => (args[0] === "rm" ? bad(1, text) : undefined);
const failRun = (text: string) => (args: readonly string[]) => (args.includes("/opt/nd-session/session.sh") && args.includes("run") ? bad(1, text) : undefined);

const CASES = [
  { kind: "stop", fail: failStop, over: {}, problem: "stop_failed" },
  { kind: "delete", fail: failRemove, over: {}, problem: "delete_failed" },
  { kind: "run", fail: failRun, over: { issue: 40 }, problem: "run_not_started" },
] as const;

describe("session_instruction_failed", { timeout: 30_000 }, () => {
  it.each(CASES)("$kind の指示が失敗すると、段階・理由の種類・伏せ字を通した出力の末尾を残す", async ({ kind, fail, over, problem }) => {
    const lines = await linesOf(failing(dockerWith(true), fail(`token=${VALUE} で失敗`)), instruction({ kind, ...over }), "session_instruction_failed");
    expect(lines).toEqual([expect.objectContaining({ level: "warn", session_id: SES, instruction: kind, step: kind, problem, text: "token=[redacted] で失敗", relaunched: false })]);
  });

  it.each(CASES)("$kind の出力に認証の値が混ざっても、ログに残さない", async ({ kind, fail, over }) => {
    const lines = await linesOf(failing(dockerWith(true), fail(`${TOKEN} で失敗`)), instruction({ kind, ...over }), "session_instruction_failed");
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it("渡した値を読み直せなければ、続きを流す手順の出力を残さない", async () => {
    const lines = await linesOf(failing(dockerWith(true), failRun(`token=${VALUE} で失敗`), UNREADABLE), instruction({ kind: "run", issue: 40 }), "session_instruction_failed");
    expect(lines).toEqual([expect.objectContaining({ instruction: "run", problem: "run_not_started", text: "" })]);
  });

  it("止まったコンテナには渡した値が無いので、読み直せなくても、削除の失敗の出力を残す", async () => {
    const lines = await linesOf(failing(dockerWith(false), failRemove("container is in use"), UNREADABLE), instruction({ kind: "delete" }), "session_instruction_failed");
    expect(lines).toEqual([expect.objectContaining({ instruction: "delete", text: "container is in use" })]);
  });

  it("ほかの指示の失敗は残さない", async () => {
    const failed: unknown[] = [];
    const [report] = await process(manager(dockerWith(true), { onInstructionFailed: (...given: unknown[]) => failed.push(given) }), instruction({ kind: "push" }));
    expect([report?.kind, failed]).toEqual(["failed", []]);
  });
});

describe("session_stop_progress", { timeout: 30_000 }, () => {
  it.each([false, true])("止める指示（再起動 %s）を受けたときと、コンテナを止めたときに、時刻の付いた行を 1 つずつ残す", async (restart) => {
    const lines = await linesOf(dockerWith(true).runner, instruction({ kind: "stop", ...(restart ? { restart } : {}) }), "session_stop_progress", 2);
    expect(lines).toEqual(["received", "stopped"].map((phase) => expect.objectContaining({ level: "info", session_id: SES, phase, time: expect.any(String) })));
  });

  it("コンテナを止められなければ、止めた行を残さない", async () => {
    const phases: string[] = [];
    const docker = dockerWith(true);
    const [report] = await process(manager(docker, { docker: failing(docker, failStop("止まらない")), onStopProgress: (_id: string, phase: string) => phases.push(phase) }), instruction({ kind: "stop" }));
    expect(report).toMatchObject({ kind: "failed" });
    expect(phases).toEqual(["received"]);
  });
});

describe("session_container_problem", { timeout: 30_000 }, () => {
  /** 行の、共通の項目（時刻など）を除いた項目 */
  const known = (lines: readonly Line[], reason: string) => lines.filter((line) => line["reason"] === reason).map(({ session_id, exit_code, text }) => ({ session_id, exit_code, text }));

  it("セッションの分かる失敗にはその ID と終了コードを残し、コマンドの出力は残さない", async () => {
    const docker = dockerWith(true);
    docker.scripts["stop"] = bad(3, `/work/web で失敗 ${VALUE}`);
    const lines = await linesOf(docker.runner, instruction({ kind: "stop" }), "session_container_problem");
    expect(known(lines, "session_stop_not_clean")).toEqual([{ session_id: SES, exit_code: 3, text: undefined }]);
    expect(JSON.stringify(lines)).not.toMatch(/\/work|acme-secret/);
  });

  it("セッションの分からない失敗も、ID の無い行に終了コードを残す", async () => {
    const docker = fakeDocker();
    const lines = await linesOf(failing(docker, (args) => (args[0] === "build" ? bad(17, "組み立てられない") : undefined)), instruction(), "session_container_problem");
    expect(known(lines, "image_prepare_failed")[0]).toEqual({ session_id: undefined, exit_code: 17, text: undefined });
  });

  /** 始める手順の、続けられる失敗を集める */
  const problemsOf = async (docker: FakeDocker, over: object = {}, given: Partial<SessionInstruction> = {}): Promise<Record<string, ProblemFacts | undefined>> => {
    const problems: Record<string, ProblemFacts | undefined> = {};
    await process(manager(docker, { ...over, onProblem: (reason: string, facts?: ProblemFacts) => (problems[reason] = facts) }), instruction(given));
    return problems;
  };

  it("始める手順の途中の失敗にも、セッションの ID と終了コードを添える", async () => {
    const docker = fakeDocker();
    docker.scripts["update-ndf"] = bad(5, "");
    expect(await problemsOf(docker)).toEqual({ session_ndf_not_updated: { session_id: SES, exit_code: 5 } });
  });

  it("決めた操作の中で失敗したコマンドの終了コードも添える", async () => {
    const docker = fakeDocker();
    const refused = failing(docker, (args) => (args.some((arg) => arg.endsWith("/language.json")) ? bad(6, "") : undefined));
    expect(await problemsOf(docker, { docker: refused })).toEqual({ session_language_not_placed: { session_id: SES, exit_code: 6 } });
  });

  it("コマンドの失敗でなければ、終了コードを添えない", async () => {
    const problems = await problemsOf(fakeDocker(), { deliverSettings: () => Promise.reject(Object.assign(new Error("/home/node を読めない"), { code: "EACCES" })) });
    expect(problems).toEqual({ ndf_settings_not_delivered: { session_id: SES } });
  });
});
