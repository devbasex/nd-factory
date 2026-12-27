import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { sessionNames, type SessionManager } from "../src/session-containers.ts";
import { PROJECT_IMAGE_NAME } from "../src/project-image.ts";
import { COLLECTOR_IMAGE } from "../src/session-image.ts";
import { createOperatingManager } from "./fixtures/session-operate.ts";
import { MACHINE_ID } from "./support.ts";

// 現状固定: createSessionManager を関心ごとのモジュールへ分ける前（#2833）に、ほかのテストが通っていなかった経路の今の動きを、入口から固定する

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as const;
const NAMES = sessionNames(SES, MACHINE_ID);
const COLLECTOR = "nd-relay-collector";
const LABELS = { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": SES };

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = ""): CommandResult => ({ code: 1, stdout: "", stderr });
type Answer = (args: readonly string[], line: string) => CommandResult | undefined;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-manager-"));
  await writeFile(join(root, "nd-runtime.mjs"), "// runtime");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `answer` が答えないコマンドは成功にする。コンテナとボリュームは、`answer` が答えなければ無い */
function make(answer: Answer, over: object = {}) {
  const lines: string[] = [];
  const problems: string[] = [];
  const docker: CommandRunner = async (args) => {
    const line = args.join(" ");
    lines.push(line);
    if (args[0] === "version") return ok("29.4.3\n");
    // 決めた操作が、打つ相手を確かめて ID を読む。名前を ID とする
    if (args.some((arg) => arg.includes("{{.Id}}"))) return ok(`${String(args.at(-1))} ${MACHINE_ID} session\n`);
    return answer(args, line) ?? (/^(?:container|volume) inspect /.test(line) ? bad("Error: no such container") : ok());
  };
  const m: SessionManager = createOperatingManager({
    dir: root, machineId: MACHINE_ID, docker, collectorName: COLLECTOR, bundlePath: join(root, "nd-runtime.mjs"), wait: async () => undefined,
    receiveSecrets: async () => [], receiveCloudTokens: async () => true, receiveHandoff: async () => null, forgetCloudTokens: () => undefined, deliverSettings: async () => undefined,
    onOutOfMemory: () => undefined, onReport: () => undefined, onProblem: (reason) => void problems.push(reason), ...over,
  });
  return { m, lines, problems };
}
const instruction = (over: Partial<SessionInstruction> = {}): SessionInstruction => ({ session_id: SES, generation: 1, kind: "start", repository: "acme/web", branch: null, confirmed: null, team_id: TEAM, ...over });
const reportsOf = async (m: SessionManager, i: SessionInstruction): Promise<readonly SessionReport[]> => {
  m.accept([i], [TEAM]);
  await m.idle();
  return m.reports();
};

describe("指示の処理の失敗", () => {
  it.each([
    ["start", "image", "container_failed"],
    ["stop", "stop", "stop_failed"],
    ["push", "push", "push_failed"],
    ["hand", "hand", "hand_failed"],
    ["run", "run", "run_not_started"],
    ["delete", "delete", "delete_failed"],
  ] as const)("思わぬ失敗では、%s の失敗の種類を中身なしで知らせ、記録に残す", async (kind, step, code) => {
    const troubles: unknown[] = [];
    const { m, problems } = make(() => undefined, { releaseCarry: async () => Promise.reject(new Error("secret")), onStartTrouble: (_id: string, trouble: unknown) => troubles.push(trouble) });
    expect(await reportsOf(m, instruction({ kind }))).toEqual([{ session_id: SES, generation: 1, kind: "failed", step, problem: { code, text: "" } }]);
    expect(problems).toEqual(["session_error"]);
    expect(troubles).toEqual(kind === "start" ? [{ step: "image", problem: "container_failed", text: "", relaunched: false }] : []);
  });

  it.each([
    ["hand", "hand_failed"],
    ["run", "run_not_started"],
  ] as const)("中身の足りない %s の指示は、Docker を呼ばずに断る", async (kind, code) => {
    const { m, lines } = make(() => undefined);
    expect(await reportsOf(m, instruction({ kind }))).toMatchObject([{ kind: "failed", step: kind, problem: { code, text: "" } }]);
    expect(lines).toEqual([]);
  });

  it("nd ランタイムが止まる途中では、失敗を知らせも記録もしない", async () => {
    const stopping = new AbortController();
    const { m, problems } = make((_args, line) => {
      if (!line.includes("session.sh clone")) return undefined;
      stopping.abort();
      throw new Error("aborted");
    }, { signal: stopping.signal });
    expect(await reportsOf(m, instruction())).toEqual([{ session_id: SES, generation: 1, kind: "step", step: "repository" }]);
    expect(problems.filter((p) => p !== "session_image_not_published")).toEqual([]);
  });
});

describe("始める手順の途中の失敗", () => {
  it("コンテナを作れなければ、出力を添えて container の段階で失敗する", async () => {
    const { m } = make((args) => (args[0] === "create" ? bad("no space") : undefined));
    expect(await reportsOf(m, instruction())).toEqual([{ session_id: SES, generation: 1, kind: "failed", step: "container", problem: { code: "container_failed", text: "no space" } }]);
  });

  it("動いているサイドカーの Docker が応えなければ、60 回待ってから、サイドカーのログを添えて失敗する", async () => {
    const waits: number[] = [];
    let started = false;
    const { m } = make((args, line) => {
      if (line === `start ${NAMES.sidecar}`) started = true;
      if (started && line === `container inspect ${NAMES.sidecar}`) return ok(JSON.stringify([{ Config: { Labels: LABELS }, State: { Running: true } }]));
      return line.includes("session.sh clone") ? ok("docker: yes\n") : line === `exec ${NAMES.container} docker version` ? bad() : args[0] === "logs" ? ok("dockerd: failed") : undefined;
    }, { wait: async (ms: number) => void waits.push(ms) });
    expect(await reportsOf(m, instruction())).toMatchObject([{ kind: "failed", step: "sidecar", problem: { code: "container_failed", text: "dockerd: failed" } }]);
    expect(waits).toEqual(Array.from({ length: 60 }, () => 1_000));
  });

  it("共通のイメージで始めた理由を置けなくても始め、記録に残す", async () => {
    const { m, problems } = make((_args, line) => (line.includes("/opt/nd-session/project-image.json") ? bad() : undefined));
    expect(await reportsOf(m, instruction())).toMatchObject([{ kind: "running", project_image: { code: "unreadable", text: "" } }]);
    expect(problems).toContain("project_image_not_noted");
  });
});

describe("収集コンテナ", () => {
  it.each([
    ["自分のイメージなら消す", COLLECTOR_IMAGE, ok(), true, []],
    ["別のイメージなら残す", "acme/other", ok(), false, []],
    ["消せなければ記録に残す", COLLECTOR_IMAGE, bad(), true, ["collector_not_removed"]],
  ] as const)("removeCollector は、%s", async (_name, image, removed, tried, expected) => {
    const { m, lines, problems } = make((args) => (args[0] === "container" ? ok(`${image}\n`) : args[0] === "rm" ? removed : undefined));
    await m.removeCollector();
    expect(lines.includes(`rm --force ${COLLECTOR}`)).toBe(tried);
    expect(problems).toEqual(expected);
  });

  it("restoreCollector は、nd ランタイムのコンテナが代わっていれば何もせず、作れなければ記録に残す", async () => {
    const replaced = make(() => undefined, { collectorReplaced: () => true });
    await replaced.m.restoreCollector();
    expect(replaced.lines).toEqual([]);
    const failing = make((args) => (args[0] === "run" ? bad() : undefined));
    await failing.m.restoreCollector();
    expect(failing.problems).toEqual(["collector_not_restored"]);
  });

  it("keepCollector は、止まっているものを起こせなければ記録に残す", async () => {
    const { m, lines, problems } = make((args) => (args[0] === "container" ? ok("false unless-stopped\n") : bad()));
    await m.keepCollector();
    expect(lines.slice(1)).toEqual([`update --restart no ${COLLECTOR}`, `start ${COLLECTOR}`]);
    expect(problems).toEqual(["collector_restart_not_updated", "collector_not_started"]);
  });
});

describe("裏の見回り", () => {
  it("前の版のイメージを片付けられなければ、記録に残す", async () => {
    const { m, problems } = make((args) => (args[0] === "image" ? bad() : undefined));
    await m.cleanup();
    expect(problems).toEqual(["image_prune_failed"]);
  });

  it("プロジェクトのイメージを用意できなければ記録に残し、片付けではプロジェクトのイメージに触れない", async () => {
    const { m, lines, problems } = make((_args, line) => (line.startsWith("ps --all --filter") ? bad() : undefined));
    await m.prepareImage();
    expect(problems).toEqual(["project_image_prepare_failed"]);
    expect(lines.find((line) => line.startsWith("image ls"))).not.toContain(`reference=${PROJECT_IMAGE_NAME}`);
    expect(m.busy()).toBe(false);
  });

  it("認証ボリュームが無ければ、プロジェクトの Dockerfile を読まず、片付けではプロジェクトのイメージに触れない", async () => {
    const { m, lines, problems } = make((_args, line) => (line.startsWith("ps --all --filter") ? ok("acme/web\n") : undefined));
    await m.prepareImage();
    expect(problems).toEqual([]);
    expect(lines.some((line) => line.includes("project-dockerfile"))).toBe(false);
    expect(lines.find((line) => line.startsWith("image ls"))).not.toContain(`reference=${PROJECT_IMAGE_NAME}`);
  });

  it("サイドカーの確かめは重ねず、確かめられなければ記録に残す", async () => {
    const { m, lines, problems } = make((args, line) => (args[0] === "ps" ? ok(`${SES}\n`) : line.startsWith("container inspect") ? bad("daemon error") : undefined));
    await Promise.all([m.checkSidecars(), m.checkSidecars()]);
    expect(lines.filter((line) => line.startsWith("ps "))).toHaveLength(1);
    expect(problems).toEqual(["session_sidecar_not_checked"]);
    await m.checkSidecars();
    expect(lines.filter((line) => line.startsWith("ps "))).toHaveLength(2);
  });
});

it("再開用のコピーをまとめる引数は、止まったコンテナにだけ作り、作業場所と会話ログを読むだけでマウントする", async () => {
  const inspected = (running: boolean) => make((args) => (args[0] === "container" ? ok(JSON.stringify([{ Image: "sha256:abc", Config: { Labels: LABELS }, State: { Running: running } }])) : undefined)).m;
  expect(await make(() => undefined).m.carryArgs(SES, 60)).toBeNull();
  expect(await inspected(true).carryArgs(SES, 60)).toBeNull();
  const args = (await inspected(false).carryArgs(SES, 60)) ?? [];
  expect(args.slice(-5)).toEqual(["sha256:abc", "bash", "/opt/nd-session/session.sh", "hold", "60"]);
  expect(args.filter((arg) => arg.startsWith("type=volume"))).toEqual([`type=volume,src=${NAMES.work},dst=/work,readonly`, `type=volume,src=nd-relay,dst=/nd-relay/${SES},volume-subpath=${SES},readonly`]);
  expect(args.join(" ")).toContain("--network none");
});
