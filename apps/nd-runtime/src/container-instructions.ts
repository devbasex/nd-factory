import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { DockerOperation, INSTRUCTION_JOBS } from "@nd-factory/contracts/runtime-channel";
import { projectChoice } from "@nd-factory/contracts/runtime-channel/session-containers";
import { sessionCarryRestored, sessionHandoffReceived, type SessionLogEntry, sessionSettingsDelivered, type SessionStartCheck, sessionStartCheck, sessionStartLimit, sessionStopped } from "@nd-factory/contracts/runtime-channel/session-instructions";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import type { ContainerState } from "./container-state.ts";
import { RpcUnanswered } from "./rpc-peer.ts";
import { CarryRefused } from "./session-carry-git.ts";
import { createContainerFiles } from "./session-manager/container-files.ts";
import { createSessionOperations, type InstructionDeps } from "./session-manager/host.ts";
import { createInstructionHandling, type KeptParts } from "./session-manager/instruction-handling.ts";
import { openInstructionState } from "./session-manager/instruction-state.ts";
import { createInstructionQueue } from "./session-manager/queue.ts";
import { createValuePlacement } from "./session-manager/value-placement.ts";

// コンテナの部分で、セッションの指示を処理する（docs/nd-factory/detail/session-container-operations.md の「指示の処理をコンテナの部分に任せる」）。
// 手順は本体の中と同じ実装（session-manager/instruction-handling.ts）で、`docker` と本体の持ち物には、決めた操作を頼んで触れる

/** 決めた操作の答えを待つ長さ。打つ長さの上限は操作ごとに本体が決めるので、それより先に諦めない */
const OPERATION_MS = 24 * 60 * 60_000;

type Params<N extends keyof typeof INSTRUCTION_JOBS> = z.output<(typeof INSTRUCTION_JOBS)[N]["params"]>;
export type ContainerInstructions = {
  readonly jobs: { readonly [N in keyof typeof INSTRUCTION_JOBS]: (params: Params<N>) => Promise<null> };
  /** 起き直す前に終えて、サービスへ送り終えたと聞いていない結果を、もう一度本体へ渡す。名乗りの後に呼ぶ */
  resume(): void;
  /** 通り道が閉じた。処理をやめ、状態を書き終える */
  close(): Promise<void>;
};

export async function createContainerInstructions(operate: (operation: DockerOperation, timeoutMs: number) => Promise<unknown>, state: ContainerState): Promise<ContainerInstructions> {
  const closing = new AbortController();
  const { signal } = closing;
  /** 本体に頼む。通り道が切れたら、失敗を指示の結果にしないよう、先に処理をやめる */
  const ask = async (operation: DockerOperation): Promise<unknown> => {
    try {
      return await operate(operation, OPERATION_MS);
    } catch (error) {
      if (error instanceof RpcUnanswered) closing.abort();
      throw error;
    }
  };
  /** 答えを待たずに頼む。頼みは書いた順に届く */
  const tell = (operation: DockerOperation): void => void ask(operation).catch(() => undefined);
  const log = (entry: SessionLogEntry): void => tell({ name: "session_log", entry });

  /** 始めてよいかと、手順を分けるフィーチャートグル。始める指示は、手順の前に必ず読み直す（machineStopped） */
  let check: SessionStartCheck | null = null;
  const instructionState = await openInstructionState(state, (reason) => log({ kind: "problem", reason }));
  const deps: InstructionDeps = {
    signal,
    now: createClock().epochMs,
    wait: async (ms) => await new Promise((resolve) => setTimeout(resolve, ms)),
    operate: ask,
    instructionState,
    collectorReplaced: () => true,
    onReport: () => deliver(),
    machineStopped: async () => {
      check = sessionStartCheck.parse(await ask({ name: "session_start_check" }));
      return check.machine_stopped;
    },
    containersAllowed: () => check?.containers_allowed !== false,
    startsStopped: () => check?.starts_stopped === true,
    startLimit: async (code) => sessionStartLimit.parse(await ask({ name: "session_start_limit", code })),
    usesMissionScenarios: () => check?.features.mission_scenarios === true,
    usesPlugins: () => check?.features.plugins === true,
    usesConnectors: () => check?.features.connectors === true,
    usesSettingsSkill: () => check?.features.session_settings === true,
    // 手順は null かだけを見る。値を使うのは、証明を置く本体の操作
    missionApi: () => (check?.features.mission_token === true ? "" : null),
    onSessionStopped: async (session_id, restart) => sessionStopped.parse(await ask({ name: "session_stopped", session_id, restart })).local_env,
    onProblem: (reason, { session_id, exit_code, cli_failures } = {}) =>
      log({ kind: "problem", reason, ...(session_id === undefined ? {} : { session_id }), ...(exit_code === undefined ? {} : { exit_code }), ...(cli_failures === undefined ? {} : { cli_failures: [...cli_failures] }) }),
    onProjectDockerfile: (facts) => log({ kind: "project_dockerfile", ...facts }),
    onStartTrouble: (session_id, trouble) => log({ kind: "start_trouble", session_id, ...trouble }),
    onInstructionFailed: (session_id, trouble) => log({ kind: "instruction_failed", session_id, ...trouble }),
    // 受けたことは、本体が受けたときに残している
    onStopProgress: (session_id, phase) => (phase === "stopped" ? log({ kind: "stop_progress", session_id, phase }) : undefined),
    onOutOfMemory: (session_id, killed, total) => log({ kind: "out_of_memory", session_id, killed, total }),
    onTmpNotCleared: (session_id, left, kilobytes) => log({ kind: "tmp_not_cleared", session_id, left, kilobytes }),
    forgetCloudTokens: (session_id) => tell({ name: "session_proof_hold", session_id, proof: "cloud" }),
    holdMissionToken: async (session_id) => void (await ask({ name: "session_proof_hold", session_id, proof: "mission" })),
    holdConnectorProof: async (session_id) => void (await ask({ name: "session_proof_hold", session_id, proof: "connector" })),
    takeConnectorProof: async (session_id) => void (await ask({ name: "session_connector_proof_place", session_id })),
    beforeSidecar: async (session_id) => void (await ask({ name: "session_sidecar_clear", session_id })),
    releaseCarry: async (session_id) => void (await ask({ name: "session_carry_release", session_id, copy: "outgoing" })),
    forgetLeft: async (session_id) => void (await ask({ name: "session_carry_forget", session_id, record: "left" })),
    receiveHandoff: async ({ session_id, generation }) => sessionHandoffReceived.parse(await ask({ name: "session_handoff_receive", session_id, generation })),
    deliverSettings: async (session_id) => {
      const { delivered, exit_code } = sessionSettingsDelivered.parse(await ask({ name: "session_settings_deliver", session_id }));
      if (!delivered) throw Object.assign(new Error("設定を渡せませんでした"), { code: exit_code });
    },
    carryIn: {
      receive: ({ session_id, generation }) => tell({ name: "session_carry_receive", session_id, generation }),
      restore: async ({ session_id, generation }) => {
        const { problem } = sessionCarryRestored.parse(await ask({ name: "session_carry_restore", session_id, generation }));
        if (problem === "invalid") throw new CarryRefused("invalid", "");
        if (problem !== null) throw new Error("再開用のコピーを戻せませんでした");
      },
      claim: async ({ session_id, generation, carry }) => z.boolean().parse(await ask({ name: "session_carry_claim", session_id, generation, carry: carry === true })),
      release: async (session_id) => void (await ask({ name: "session_carry_release", session_id, copy: "incoming" })),
      forget: async (session_id) => void (await ask({ name: "session_carry_forget", session_id, record: "incoming" })),
    },
  };
  /** 本体が持つ覚えで置く。置けなくても、本体の中で行うときと同じく続ける */
  const placeKept = async (session_id: string, placement: "plugins" | "project" | "hook"): Promise<void> => void (await ask({ name: "session_kept_place", session_id, placement }).catch(() => null));
  const kept: KeptParts = {
    // 出力と知らせの文は、本体が、渡すときと受けるときに伏せる
    masked: (_sessionId, text) => text,
    maskOf: async () => (text) => text,
    placeForStart: async (sessionId) => await placeKept(sessionId, "plugins"),
    placeReceivedProject: async (sessionId) => await placeKept(sessionId, "project"),
    refreshHook: async (sessionId) => await placeKept(sessionId, "hook"),
    forgetPlaced: (session_id) => tell({ name: "session_kept_place", session_id, placement: "forget" }),
  };

  const operations = createSessionOperations(deps);
  const queue = createInstructionQueue(deps);
  const files = createContainerFiles(deps, operations);
  const images = {
    ensureImage: async () => await operations.ask(z.null(), { name: "session_image_ensure" }),
    projectImageOf: async (repository: string) => await operations.ask(projectChoice, { name: "project_image_choose", repository }),
  };
  const { instructions, interrupt } = createInstructionHandling(deps, { operations, queue, files, images, values: createValuePlacement(deps, operations, files) }, kept);

  /** 渡し始めた知らせと、渡せなかった結果 */
  const delivered = new WeakSet<SessionReport>();
  const undelivered = new Set<string>();
  const keyOf = (i: { readonly session_id: string; readonly generation: number }): string => `${i.session_id}#${i.generation}`;
  let delivering: Promise<void> = Promise.resolve();
  /** まだ渡していない知らせを、できた順に本体へ渡す。結果は、サービスへ送り終えたと聞くまで状態に残す */
  function deliver(): void {
    for (const report of queue.reports()) {
      if (delivered.has(report)) continue;
      delivered.add(report);
      const giving = ask({ name: "session_report", report });
      // 段階は、渡せなくても次の段階か結果で追い付く
      if (report.kind === "step") {
        void giving.catch(() => undefined);
        queue.sent([report]);
      } else delivering = Promise.all([delivering, giving.catch(() => undelivered.add(keyOf(report)))]).then(() => undefined);
    }
  }

  return {
    jobs: {
      announce_instruction: async ({ instruction }) => {
        queue.announce({ session_id: instruction.session_id, generation: instruction.generation });
        interrupt(instruction);
        return null;
      },
      handle_instruction: async ({ instruction, enabled_teams }) => {
        instructions.accept([instruction], enabled_teams);
        await queue.settled(instruction.session_id);
        await delivering;
        if (signal.aborted || undelivered.has(keyOf(instruction))) throw new Error("結果を渡せませんでした");
        return null;
      },
      settle_instructions: async ({ ended }) => {
        for (const { session_id, generation, deleted } of ended) queue.settle({ session_id, generation }, deleted);
        return null;
      },
    },
    resume: () => deliver(),
    close: async () => {
      closing.abort();
      await instructionState.settled();
    },
  };
}
