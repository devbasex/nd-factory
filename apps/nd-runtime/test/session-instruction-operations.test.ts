import { tmpdir } from "node:os";
import { dockerOperation, type DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { INSTRUCTION_OPERATIONS } from "@nd-factory/contracts/runtime-channel/session-instructions";
import { expect, it, vi } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { DockerOperationDeps } from "../src/docker-operations/area.ts";
import { createExecStreams } from "../src/docker-operations/streams.ts";
import { runDockerOperation } from "../src/docker-operations.ts";
import { CarryRefused } from "../src/session-carry-git.ts";
import { type SessionInstructionParts, sessionNames } from "../src/session-containers.ts";
import type { SessionFiles } from "../src/session-image.ts";
import { type Mask, maskOf } from "../src/session-secrets.ts";
import { createStatusReads } from "../src/session-status.ts";
import { createOperatingManager } from "./fixtures/session-manager.ts";
import { noOperationTargets } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// 指示の手順が、`docker` のほかに本体へ頼むもの（#3286）。名前と引数が決まっていて、シークレットと証明の値を引数にも結果にも載せない

const OWN = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const VALUE = "作り物のシークレットの値";
const FILES = { "base.Dockerfile": "FROM a\nRUN 1", Dockerfile: "FROM b\nRUN 1\nRUN 2", "project.Dockerfile": "FROM c", "clis.sh": "clis", "kiro.sh": "kiro", "gwscli.sh": "gwscli", "session.sh": "手順", "tmux.conf": "tmux", "google-files.md": "google", "nd-relay-container-setup.sh": "relay" } satisfies SessionFiles;
const session = { session_id: OWN };
const received = { ...session, generation: 2 };
const failed = (text: string) => ({ ...received, kind: "failed", step: "claude", problem: { code: "claude_failed", text } });
const trouble = { step: "claude", problem: "claude_failed", text: `token=${VALUE}`, relaunched: false };
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

type Over = { readonly parts?: Partial<SessionInstructionParts>; readonly mask?: Mask | null; readonly running?: boolean };

/** 自分のコンテナが 1 つある本体。`calls` は、本体の部品の呼び出しを、名前と引数で控える */
function setup({ parts = {}, mask = maskOf([VALUE]), running = true }: Over = {}) {
  const calls: unknown[][] = [];
  const noted = (name: string, answer?: unknown) => (...args: unknown[]) => {
    calls.push([name, ...args]);
    return answer as never;
  };
  const later = (name: string, answer?: unknown) => noted(name, Promise.resolve(answer));
  const instructionParts: SessionInstructionParts = {
    report: noted("report"),
    imageProgress: noted("imageProgress"),
    onProblem: noted("onProblem"),
    onStartTrouble: noted("onStartTrouble"),
    onInstructionFailed: noted("onInstructionFailed"),
    onStopProgress: noted("onStopProgress"),
    onProjectDockerfile: noted("onProjectDockerfile"),
    onOutOfMemory: noted("onOutOfMemory"),
    onTmpNotCleared: noted("onTmpNotCleared"),
    onSessionStopped: later("onSessionStopped", "web"),
    forgetCloudTokens: noted("forgetCloudTokens"),
    holdMissionToken: later("holdMissionToken"),
    holdConnectorProof: later("holdConnectorProof"),
    takeConnectorProof: later("takeConnectorProof"),
    releaseCarry: later("releaseCarry"),
    forgetLeft: later("forgetLeft"),
    beforeSidecar: later("beforeSidecar"),
    receiveHandoff: later("receiveHandoff", { repository: "acme/web", name: "next", body: "本文" }),
    deliverSettings: later("deliverSettings"),
    carryIn: { receive: noted("carryIn.receive"), restore: later("carryIn.restore"), claim: later("carryIn.claim", true), release: later("carryIn.release"), forget: later("carryIn.forget") },
    ...parts,
  };
  const container = sessionNames(OWN, MACHINE_ID).container;
  const docker: CommandRunner = async (args) => {
    if (args.at(-1) !== container) return { code: 1, stdout: "", stderr: "Error: No such container" };
    if (args.includes("--format")) return ok(`id-own ${MACHINE_ID} session\n`);
    return ok(JSON.stringify([{ Config: { Labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": OWN } }, State: { Running: running } }]));
  };
  const signal = new AbortController().signal;
  const deps: DockerOperationDeps = {
    ...noOperationTargets,
    docker,
    machineId: MACHINE_ID,
    maskOf: async () => mask,
    statuses: createStatusReads(),
    streams: createExecStreams(() => Promise.reject(new Error("使わない")), signal),
    signal,
    sessionParts: { ...noOperationTargets.sessionParts, instructionParts: () => instructionParts },
  };
  return { calls, deps, run: async (params: object) => await runDockerOperation(deps, params) };
}

const log = (kind: string, over: object) => ({ name: "session_log", entry: { kind, ...over } });

/** 頼みと、本体の部品の呼び出しと、結果 */
const ASKS: readonly (readonly [params: Readonly<Record<string, unknown>> & { name: string }, called: readonly unknown[] | null, result: unknown])[] = [
  [{ name: "session_start_check" }, null, { machine_stopped: false, containers_allowed: true, starts_stopped: false, features: { mission_scenarios: false, plugins: false, mission_token: false, connectors: false, session_settings: false } }],
  [{ name: "session_report", report: { ...received, kind: "step", step: "image" } }, ["report", { ...received, kind: "step", step: "image" }], null],
  [{ name: "session_report", report: failed(`token=${VALUE}`) }, ["report", failed("token=[redacted]")], null],
  [{ name: "session_stopped", ...session, restart: true }, ["onSessionStopped", OWN, true], { local_env: "web" }],
  [log("problem", { reason: "session_error", ...session, exit_code: 3 }), ["onProblem", "session_error", { ...session, exit_code: 3 }], null],
  [log("start_trouble", { ...session, ...trouble }), ["onStartTrouble", OWN, { ...trouble, text: "token=[redacted]" }], null],
  [log("instruction_failed", { ...session, instruction: "run", ...trouble }), ["onInstructionFailed", OWN, { instruction: "run", ...trouble, text: "token=[redacted]" }], null],
  [log("stop_progress", { ...session, phase: "stopped" }), ["onStopProgress", OWN, "stopped"], null],
  [log("project_dockerfile", { repository: "acme/web", commit: "0123456789abcdef0123456789abcdef01234567", digest: "0123456789ab" }), ["onProjectDockerfile", { repository: "acme/web", commit: "0123456789abcdef0123456789abcdef01234567", digest: "0123456789ab" }], null],
  [log("out_of_memory", { ...session, killed: 1, total: 4 }), ["onOutOfMemory", OWN, 1, 4], null],
  [log("tmp_not_cleared", { ...session, left: 2, kilobytes: 8 }), ["onTmpNotCleared", OWN, 2, 8], null],
  [{ name: "session_image_progress", progress: { step: 0, total: 5 } }, ["imageProgress", { step: 0, total: 5 }], null],
  [{ name: "session_image_progress", progress: null }, ["imageProgress", null], null],
  [{ name: "session_proof_hold", ...session, proof: "cloud" }, ["forgetCloudTokens", OWN], null],
  [{ name: "session_proof_hold", ...session, proof: "mission" }, ["holdMissionToken", OWN], null],
  [{ name: "session_proof_hold", ...session, proof: "connector" }, ["holdConnectorProof", OWN], null],
  [{ name: "session_connector_proof_place", ...session }, ["takeConnectorProof", OWN], null],
  [{ name: "session_carry_receive", ...received }, ["carryIn.receive", received], null],
  [{ name: "session_carry_restore", ...received }, ["carryIn.restore", received], { problem: null }],
  [{ name: "session_carry_claim", ...received, carry: true }, ["carryIn.claim", { ...received, carry: true }], true],
  [{ name: "session_carry_claim", ...received, carry: false }, ["carryIn.claim", received], true],
  [{ name: "session_carry_release", ...session, copy: "outgoing" }, ["releaseCarry", OWN], null],
  [{ name: "session_carry_release", ...session, copy: "incoming" }, ["carryIn.release", OWN], null],
  [{ name: "session_carry_forget", ...session, record: "incoming" }, ["carryIn.forget", OWN], null],
  [{ name: "session_carry_forget", ...session, record: "left" }, ["forgetLeft", OWN], null],
  [{ name: "session_handoff_receive", ...received }, ["receiveHandoff", received], { repository: "acme/web", name: "next", body: "本文" }],
  [{ name: "session_settings_deliver", ...session }, ["deliverSettings", OWN, sessionNames(OWN, MACHINE_ID).container], { delivered: true }],
  [{ name: "session_sidecar_clear", ...session }, ["beforeSidecar", OWN], null],
];

it("下の表は、指示の手順が本体に頼むもののすべてを持つ", () => {
  expect(new Set(ASKS.map(([{ name }]) => name))).toEqual(new Set(INSTRUCTION_OPERATIONS.map((operation) => operation.shape.name.value)));
});

it.each(ASKS.map((ask) => [JSON.stringify(ask[0]).slice(0, 110), ...ask] as const))("%s は、本体の部品を 1 回だけ呼び、文から渡した値を伏せる", async (_, params, called, result) => {
  const { calls, run } = setup();
  expect(await run(params)).toEqual(result);
  expect(calls).toEqual(called === null ? [] : [called]);
});

it.each(ASKS.map(([params]) => [JSON.stringify(params).slice(0, 110), params] as const))("%s に、値を載せる項目を足すと断る", async (_, params) => {
  const { calls, run } = setup();
  for (const extra of [{ secrets: [VALUE] }, { token: VALUE }]) await expect(run({ ...params, ...extra })).rejects.toMatchObject({ code: -32602 });
  expect(calls).toEqual([]);
});

it("本体の部品が値を含む誤りで落ちても、結果に種類だけを返す", async () => {
  const leaky = (error: Error) => async () => await Promise.reject(error);
  const { run } = setup({ parts: { deliverSettings: leaky(Object.assign(new Error(VALUE), { code: 7 })) } });
  expect(await run({ name: "session_settings_deliver", ...session })).toEqual({ delivered: false, exit_code: 7 });
  const carryIn = (error: Error) => ({ ...setup().deps.sessionParts.instructionParts().carryIn!, restore: leaky(error) });
  const restore = { name: "session_carry_restore", ...received };
  expect(await setup({ parts: { carryIn: carryIn(new CarryRefused("invalid", VALUE)) } }).run(restore)).toEqual({ problem: "invalid" });
  expect(await setup({ parts: { carryIn: carryIn(new Error(VALUE)) } }).run(restore)).toEqual({ problem: "failed" });
});

it("伏せる値が分からなければ、動いているコンテナの失敗の文は捨て、止まったコンテナの Docker の答えは残す", async () => {
  const textOf = async (running: boolean) => {
    const { calls, run } = setup({ mask: null, running });
    await run({ name: "session_report", report: failed("理由") });
    return calls;
  };
  expect(await textOf(true)).toEqual([["report", failed("")]]);
  expect(await textOf(false)).toEqual([["report", failed("理由")]]);
});

it.each(["session_connector_proof_place", "session_settings_deliver", "session_carry_restore"])("%s は、このマシンのセッションのコンテナでなければ断る", async (name) => {
  const { calls, run } = setup();
  await expect(run({ name, session_id: OTHER, ...(name === "session_carry_restore" ? { generation: 2 } : {}) })).rejects.toMatchObject({ code: -32602 });
  expect(calls).toEqual([]);
});

it("始めてよいかと、フィーチャートグルの今の値を返す。ミッションの証明の宛先は返さない", async () => {
  const { run } = setup({ parts: { machineStopped: async () => true, containersAllowed: () => false, startsStopped: () => true, usesPlugins: () => true, missionApi: () => "https://nd.example.com" } });
  expect(await run({ name: "session_start_check" })).toEqual({ machine_stopped: true, containers_allowed: false, starts_stopped: true, features: { mission_scenarios: false, plugins: true, mission_token: true, connectors: false, session_settings: false } });
});

it("頼まれた知らせは本体の送る列に入り、組み立ての進み具合は待っている人へ、前に進んだときだけ届く", async () => {
  let finish = (): void => undefined;
  /** 本体のログインが待っている組み立て。頼まれた組み立てが済むまで終わらない */
  const own = new Promise<CommandResult>((resolve) => { finish = () => resolve(ok()); });
  let builds = 0;
  const docker: CommandRunner = async (args, opts) => {
    if (args[0] === "version") return ok("29.0.0\n");
    if (args[0] !== "build") return args[0] === "image" ? { code: 1, stdout: "", stderr: "No such image" } : ok();
    builds += 1;
    if (builds === 1) return await own;
    for (const line of ["#5 [2/3] RUN 1\n", "#6 [1/3] FROM b\n", "#7 [3/3] RUN 2\n"]) opts?.onOutput?.(line);
    return ok();
  };
  const manager = createOperatingManager({
    dir: tmpdir(), machineId: MACHINE_ID, docker, collectorName: "nd-collector", bundlePath: "/nonexistent", files: FILES, published: null,
    receiveSecrets: () => Promise.reject(new Error("使わない")), receiveCloudTokens: async () => false, receiveHandoff: async () => null, forgetCloudTokens: () => undefined,
    deliverSettings: async () => undefined, onReport: () => undefined, onProblem: () => undefined, onOutOfMemory: () => undefined,
  });
  const { deps } = setup();
  const ask = async (operation: DockerOperation) => await runDockerOperation({ ...deps, docker, sessionParts: { ...deps.sessionParts, containersAllowed: () => true, dir: tmpdir(), files: async () => FILES, instructionParts: () => manager.instructionParts } }, operation);

  await ask(dockerOperation.parse({ name: "session_report", report: { ...received, kind: "paused" } }));
  expect(manager.reports()).toEqual([{ ...received, kind: "paused" }]);

  const seen: unknown[] = [];
  const login = manager.prepareLogin((progress) => seen.push(progress));
  await vi.waitFor(() => expect(builds).toBe(1));
  seen.length = 0;
  await ask({ name: "session_image_build", layer: "session", steps: { offset: 2, total: 5 }, timeout_ms: 1_000 });
  expect(seen).toEqual([{ step: 3, total: 5 }, { step: 4, total: 5 }]);
  finish();
  await login;
});
