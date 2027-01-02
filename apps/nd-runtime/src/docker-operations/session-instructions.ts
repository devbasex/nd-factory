import type { SessionCarryRestored, SessionHandoffReceived, SessionLogEntry, SessionSettingsDelivered, SessionStartCheck, SessionStartLimit, SessionStopped } from "@nd-factory/contracts/runtime-channel/session-instructions";
import { CarryRefused } from "../session-carry-git.ts";
import { exitCodeOf, type SessionInstructionParts, sessionNames } from "../session-containers.ts";
import type { AreaOperations, DockerOperationDeps } from "./area.ts";
import { hostOf, settled } from "./session-host.ts";
import { ownSessionId } from "./sessions.ts";

// 指示の手順が、`docker` のほかに本体へ頼むもの（docs/nd-factory/detail/session-container-operations.md の「指示の手順が本体に頼むもの」）。
// サービスとの受け渡し・状態ディレクトリ・証明・フィーチャートグルは本体が持ち、シークレットと証明の値を結果に載せない

const partsOf = ({ sessionParts }: DockerOperationDeps): SessionInstructionParts => sessionParts.instructionParts();

/**
 * サービスへ送るかログに残す文から、渡した値を伏せる。伏せる値が分からなければ文を捨てる。
 * ただし、止まっているか無いコンテナの失敗の文は Docker の答えで、渡した値が出ないので、そのまま残す
 */
async function shown(deps: DockerOperationDeps, sessionId: string, text: string): Promise<string> {
  if (text === "") return "";
  const mask = await deps.maskOf(sessionId);
  if (mask !== null) return mask(text);
  const stopped = await hostOf(deps)
    .inspectContainer(sessionNames(sessionId, deps.machineId).container, sessionId)
    .then((found) => found === null || (!found.running && !found.paused), () => false);
  return stopped ? text : "";
}

/** 本体のログに残す */
async function writeLog(deps: DockerOperationDeps, entry: SessionLogEntry): Promise<void> {
  const parts = partsOf(deps);
  switch (entry.kind) {
    case "problem": {
      const { kind: _, reason, ...facts } = entry;
      return parts.onProblem(reason, facts);
    }
    case "start_trouble": {
      const { kind: _, session_id, text, ...trouble } = entry;
      return parts.onStartTrouble?.(session_id, { ...trouble, text: await shown(deps, session_id, text) });
    }
    case "instruction_failed": {
      const { kind: _, session_id, text, ...trouble } = entry;
      return parts.onInstructionFailed?.(session_id, { ...trouble, text: await shown(deps, session_id, text) });
    }
    case "stop_progress":
      return parts.onStopProgress?.(entry.session_id, entry.phase);
    case "project_dockerfile": {
      const { kind: _, ...facts } = entry;
      return parts.onProjectDockerfile?.(facts);
    }
    case "out_of_memory":
      return parts.onOutOfMemory(entry.session_id, entry.killed, entry.total);
    case "tmp_not_cleared":
      return parts.onTmpNotCleared?.(entry.session_id, entry.left, entry.kilobytes);
  }
}

/** 証明ごとの、入れ替えの止め方 */
const HOLDS = {
  cloud: async (parts, sessionId) => parts.forgetCloudTokens(sessionId),
  mission: async (parts, sessionId) => await parts.holdMissionToken?.(sessionId),
  connector: async (parts, sessionId) => await parts.holdConnectorProof?.(sessionId),
} as const satisfies Record<string, (parts: SessionInstructionParts, sessionId: string) => Promise<void>>;

/** 本体の見回りと覚えを共にするものの置き方 */
const KEPT = {
  plugins: async (kept, sessionId) => await kept.placeForStart(sessionId),
  project: async (kept, sessionId) => await kept.placeReceivedProject(sessionId),
  hook: async (kept, sessionId) => await kept.refreshHook(sessionId),
  forget: async (kept, sessionId) => kept.forgetPlaced(sessionId),
} as const satisfies Record<string, (kept: SessionInstructionParts["kept"], sessionId: string) => Promise<void>>;

export const INSTRUCTION_OPERATIONS = {
  session_start_check: async (deps): Promise<SessionStartCheck> => {
    const parts = partsOf(deps);
    return {
      machine_stopped: (await parts.machineStopped?.()) === true,
      containers_allowed: parts.containersAllowed?.() !== false,
      starts_stopped: parts.startsStopped?.() === true,
      features: {
        mission_scenarios: parts.usesMissionScenarios?.() === true,
        plugins: parts.usesPlugins?.() === true,
        mission_token: (parts.missionApi?.() ?? null) !== null,
        connectors: parts.usesConnectors?.() === true,
        session_settings: parts.usesSettingsSkill?.() === true,
      },
    };
  },
  session_start_limit: async (deps, { code }): Promise<SessionStartLimit> => (await partsOf(deps).startLimit?.(code)) ?? null,
  session_report: async (deps, { report }) => {
    const masked = report.kind === "failed" ? { ...report, problem: { ...report.problem, text: await shown(deps, report.session_id, report.problem.text) } } : report;
    partsOf(deps).report(masked);
    return null;
  },
  session_stopped: async (deps, { session_id, restart }): Promise<SessionStopped> => ({ local_env: (await partsOf(deps).onSessionStopped?.(session_id, restart)) ?? null }),
  session_log: async (deps, { entry }) => {
    await writeLog(deps, entry);
    return null;
  },
  session_image_ensure: async (deps) =>
    await settled(async () => {
      await partsOf(deps).ensureImage();
      return null;
    }),
  project_image_choose: async (deps, { repository }) => await settled(async () => await partsOf(deps).projectImageOf(repository)),
  session_kept_place: async (deps, { session_id, placement }) => {
    // 忘れるだけなら、コンテナを作る前に失敗したセッションでも行う
    if (placement !== "forget") await ownSessionId(deps, session_id);
    await KEPT[placement](partsOf(deps).kept, session_id);
    return null;
  },
  session_proof_hold: async (deps, { session_id, proof }) => {
    await HOLDS[proof](partsOf(deps), session_id);
    return null;
  },
  session_connector_proof_place: async (deps, { session_id }) => {
    await ownSessionId(deps, session_id);
    await partsOf(deps).takeConnectorProof?.(session_id);
    return null;
  },
  session_carry_receive: async (deps, { session_id, generation }) => {
    partsOf(deps).carryIn?.receive({ session_id, generation });
    return null;
  },
  session_carry_restore: async (deps, { session_id, generation }): Promise<SessionCarryRestored> => {
    await ownSessionId(deps, session_id);
    const { carryIn } = partsOf(deps);
    if (carryIn === undefined) return { problem: "failed" };
    // 戻せなかった理由は、受け取る側（session-carry-receiver.ts）が記録に残す
    return await carryIn.restore({ session_id, generation }).then(
      () => ({ problem: null }),
      (error: unknown) => ({ problem: error instanceof CarryRefused && error.code === "invalid" ? "invalid" : "failed" }),
    );
  },
  session_carry_claim: async (deps, { session_id, generation, carry }): Promise<boolean> => (await partsOf(deps).carryIn?.claim({ session_id, generation, ...(carry ? { carry } : {}) })) ?? true,
  session_carry_release: async (deps, { session_id, copy }) => {
    const parts = partsOf(deps);
    await (copy === "outgoing" ? parts.releaseCarry?.(session_id) : parts.carryIn?.release(session_id));
    return null;
  },
  session_carry_forget: async (deps, { session_id, record }) => {
    const parts = partsOf(deps);
    await (record === "left" ? parts.forgetLeft?.(session_id) : parts.carryIn?.forget(session_id));
    return null;
  },
  session_handoff_receive: async (deps, { session_id, generation }): Promise<SessionHandoffReceived> => await partsOf(deps).receiveHandoff({ session_id, generation }),
  session_settings_deliver: async (deps, { session_id }): Promise<SessionSettingsDelivered> => {
    await ownSessionId(deps, session_id);
    return await partsOf(deps).deliverSettings(session_id).then(
      () => ({ delivered: true }),
      (error: unknown) => ({ delivered: false, ...exitCodeOf(error) }),
    );
  },
  session_sidecar_clear: async (deps, { session_id }) => {
    await partsOf(deps).beforeSidecar?.(session_id);
    return null;
  },
} satisfies Partial<AreaOperations<"session_containers">>;
