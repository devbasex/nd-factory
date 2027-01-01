import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { openContainerState } from "../src/container-state.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { createContainerFiles } from "../src/session-manager/container-files.ts";
import { createSessionOperations, type InstructionDeps } from "../src/session-manager/host.ts";
import { createInstructionHandling } from "../src/session-manager/instruction-handling.ts";
import { type InstructionState, openInstructionState } from "../src/session-manager/instruction-state.ts";
import { createInstructionQueue } from "../src/session-manager/queue.ts";
import { createValuePlacement } from "../src/session-manager/value-placement.ts";
import { createOperatingManager, createOwned } from "./fixtures/session-manager.ts";
import { MACHINE_ID } from "./support.ts";

// 起き直した後に続きから始めるための、指示の状態と、指示の処理の境目（#3534）

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as const;
const SECRET = "hunter2-very-secret-value";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const instruction = (over: Partial<SessionInstruction> = {}): SessionInstruction => ({ session_id: SES, generation: 1, kind: "stop", repository: "acme/web", branch: null, confirmed: null, team_id: TEAM, ...over });
const STOPPED: SessionReport = { session_id: SES, generation: 1, kind: "stopped" };

let root: string;
let stateRoot: string;
let problems: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-instruction-state-"));
  stateRoot = join(root, "state");
  problems = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const open = async (): Promise<InstructionState> => await openInstructionState(await openContainerState(stateRoot), (reason) => void problems.push(reason));
const written = async (): Promise<string> => await readFile(join(stateRoot, "instructions.json"), "utf8");

/** 起こす。`answer` が答えない `docker` は、セッションのコンテナがまだ無い PC として答える */
function start(instructionState: InstructionState | undefined, { answer = () => undefined, signal }: { readonly answer?: (line: string) => CommandResult | undefined; readonly signal?: AbortSignal } = {}): SessionManager {
  const owned = createOwned();
  const docker: CommandRunner = async (args) => answer(args.join(" ")) ?? (args[0] === "version" ? ok("29.4.3\n") : (owned.answer(args) ?? ok()));
  return createOperatingManager({
    dir: root, machineId: MACHINE_ID, docker, collectorName: "nd-relay-collector", bundlePath: join(root, "nd-runtime.mjs"), wait: async () => undefined, signal,
    receiveSecrets: async () => [], receiveCloudTokens: async () => true, receiveHandoff: async () => null, forgetCloudTokens: () => undefined, deliverSettings: async () => undefined,
    onOutOfMemory: () => undefined, onReport: () => undefined, onProblem: (reason) => void problems.push(reason),
    ...(instructionState === undefined ? {} : { instructionState }),
  });
}
/** 指示を渡し、処理と状態の書き込みが済むまで待つ */
const give = async (m: SessionManager, i: SessionInstruction): Promise<readonly SessionReport[]> => {
  m.accept([i], [TEAM]);
  await m.idle();
  return m.reports();
};

describe("起き直した後の指示の続き", () => {
  it("結果を送っていない指示は、知らせを読み直して送れるようにし、もう一度届いても受けない", async () => {
    await give(start(await open()), instruction());

    const lines: string[] = [];
    const again = start(await open(), { answer: (line) => void lines.push(line) });
    expect(again.reports()).toEqual([STOPPED]);
    expect(await give(again, instruction())).toEqual([STOPPED]);
    expect(lines).toEqual([]);
  });

  it("結果を送り終えた指示は、もう一度届いても受けず、新しい世代は受ける", async () => {
    const first = start(await open());
    first.sent(await give(first, instruction()));
    await first.idle();

    const again = start(await open());
    expect(await give(again, instruction())).toEqual([]);
    expect(await give(again, instruction({ generation: 2 }))).toEqual([{ ...STOPPED, generation: 2 }]);
  });

  it("読み直した知らせを送り終えた後も、その指示を受けない", async () => {
    await give(start(await open()), instruction());
    const again = start(await open());
    again.sent(again.reports());
    expect(await give(again, instruction())).toEqual([]);
  });

  it("処理の途中で止まった指示は、もう一度届いたら受けて、終わりまで行う", async () => {
    const stopping = new AbortController();
    const cut = start(await open(), {
      signal: stopping.signal,
      answer: () => {
        stopping.abort();
        throw new Error("aborted");
      },
    });
    expect((await give(cut, instruction())).map((r) => r.kind)).toEqual(["step"]);

    const again = start(await open());
    expect(await give(again, instruction())).toEqual([STOPPED]);
  });

  it("前の世代の指示は、起き直した後も受けない", async () => {
    await give(start(await open()), instruction({ generation: 3 }));
    expect(await give(start(await open()), instruction({ generation: 2 }))).toEqual([{ ...STOPPED, generation: 3 }]);
  });

  it("消したと知らせたセッションの世代は、残さない", async () => {
    const m = start(await open());
    m.sent(await give(m, instruction({ kind: "delete" })));
    await m.idle();
    expect(JSON.parse(await written())).toEqual({ generations: {}, underway: [], reports: [] });
  });

  it("状態が壊れていれば、初めから始める", async () => {
    await give(start(await open()), instruction());
    await writeFile(join(stateRoot, "instructions.json"), '{"generations":{');
    const again = start(await open());
    expect(again.reports()).toEqual([]);
    expect(await give(again, instruction())).toEqual([STOPPED]);
  });

  it("状態を書けなくても指示を処理し、記録に残す", async () => {
    const m = start(await open());
    await rm(stateRoot, { recursive: true });
    await writeFile(stateRoot, "");
    expect(await give(m, instruction())).toEqual([STOPPED]);
    expect(new Set(problems)).toEqual(new Set(["instruction_state_not_saved"]));
  });

  it("状態の置き場を渡さなければ、何も書かず、結果を送り終えた指示がもう一度届いたら受ける", async () => {
    const m = start(undefined);
    m.sent(await give(m, instruction()));
    expect(await give(m, instruction())).toEqual([STOPPED]);
    expect(await readdir(root)).not.toContain("state");
  });
});

describe("状態に書かないもの", () => {
  it.each<[string, SessionReport, SessionReport]>([
    ["失敗の出力", { session_id: SES, generation: 1, kind: "failed", step: "claude", problem: { code: "claude_failed", text: SECRET } }, { session_id: SES, generation: 1, kind: "failed", step: "claude", problem: { code: "claude_failed", text: "" } }],
    ["Issue を作れなかった出力", { session_id: SES, generation: 1, kind: "handed", urls: [], problem: { code: "hand_failed", text: SECRET } }, { session_id: SES, generation: 1, kind: "handed", urls: [], problem: { code: "hand_failed", text: "" } }],
    [
      "始めたときの出力",
      { session_id: SES, generation: 1, kind: "running", project_image: { code: "build_failed", text: SECRET }, docker_problem: SECRET },
      { session_id: SES, generation: 1, kind: "running", project_image: { code: "build_failed", text: "" }, docker_problem: "" },
    ],
  ])("%s の文は落とし、種類だけを残す", async (_, report, kept) => {
    const state = await open();
    state.save({ generations: { [SES]: 1 }, underway: [], reports: [report] });
    await state.settled();
    expect(await written()).not.toContain(SECRET);
    expect((await open()).before.reports).toEqual([kept]);
  });

  it("手順の出力に渡した値が出て、伏せる値が分からなくても、状態に値を書かない", async () => {
    // 伏せる値を読み直せないので、送る知らせには出力がそのまま載る
    const m = start(await open(), { answer: (line) => (line.startsWith("container inspect") || line.startsWith("exec") ? { code: 1, stdout: "", stderr: `token=${SECRET}` } : undefined) });
    expect(JSON.stringify(await give(m, instruction()))).toContain(SECRET);
    expect(await written()).not.toContain(SECRET);
    expect((await open()).before.reports).toMatchObject([{ kind: "failed", problem: { text: "" } }]);
  });
});

describe("指示の処理と本体の持ち物の境目", () => {
  it("docker・状態ディレクトリ・シークレットの値を渡さずに組み立て、決めた操作だけで指示を終える", async () => {
    const asked: string[] = [];
    const answers: Partial<Record<DockerOperation["name"], unknown>> = { session_part_find: null, session_volume_find: false };
    const deps: InstructionDeps = {
      now: () => 0, wait: async () => undefined,
      operate: async ({ name }) => {
        asked.push(name);
        return name in answers ? answers[name] : ok();
      },
      receiveHandoff: async () => null, forgetCloudTokens: () => undefined, deliverSettings: async () => undefined, onOutOfMemory: () => undefined, onReport: () => undefined, onProblem: (reason) => void problems.push(reason),
      instructionState: await open(),
    };
    const operations = createSessionOperations(deps);
    const queue = createInstructionQueue(deps);
    const files = createContainerFiles(deps, operations);
    const { instructions } = createInstructionHandling(deps, { operations, queue, files, images: { ensureImage: async () => undefined, projectImageOf: async () => ({ project: null }) }, values: createValuePlacement(deps, operations, files) }, {
      masked: (_sessionId, text) => text, maskOf: async () => null, placeForStart: async () => undefined, placeReceivedProject: async () => undefined, forgetPlaced: () => undefined, refreshHook: async () => undefined,
    });

    instructions.accept([instruction()], [TEAM]);
    await queue.idle();
    expect(queue.reports()).toEqual([STOPPED]);
    expect(new Set(asked)).toEqual(new Set(["session_part_find"]));
    expect(problems).toEqual([]);
  });
});
