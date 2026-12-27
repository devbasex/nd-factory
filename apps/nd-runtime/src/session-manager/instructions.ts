import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionProblemCode, SessionStep } from "@nd-factory/contracts/rows/local";
import { SCRIPT, SessionFailure, type SessionManager, sessionNames, START_MS, Superseded } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";
import type { InstructionQueue, Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { SecretPlacer } from "./secrets.ts";
import type { Consultations } from "./consultations.ts";
import type { Stops } from "./stop.ts";
import type { Removal } from "./remove.ts";
import type { Start } from "./start.ts";

// フロントからの指示を受け取り、種類ごとの手順で進めて、結果を知らせる

/** 指示の種類ごとの手順 */
export type InstructionActions = {
  readonly start: Start;
  readonly stops: Stops;
  readonly removal: Removal;
  readonly consultations: Consultations;
};

/** 指示の処理 */
export function createInstructions(deps: ManagerDeps, { run, inspectContainer }: SessionHost, queue: InstructionQueue, { replaceScript }: ContainerFiles, { masked }: SecretPlacer, actions: InstructionActions) {
  const { machineId, signal } = deps;
  const { report } = queue;
  const { start } = actions.start;
  const { stop, interrupt } = actions.stops;
  const { remove } = actions.removal;
  const { refusePush, hand } = actions.consultations;

  /** 止まった実行の続きを流す。始まったことだけを知らせ、進みは次に読むキューで届く */
  const continueRun = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("run");
    queue.mustBeEnabled(i);
    const { container } = sessionNames(i.session_id, machineId);
    if (i.issue === undefined || (await inspectContainer(container, i.session_id))?.running !== true) throw new SessionFailure("run_not_started", "");
    await replaceScript(container);
    await script(await run(["exec", container, ...SCRIPT, "run", i.repository, String(i.issue)], START_MS), "run_not_started");
    return { session_id: i.session_id, generation: i.generation, kind: "run_started" };
  };

  const handle = async (i: SessionInstruction): Promise<void> => {
    const ident = { session_id: i.session_id, generation: i.generation };
    let at: SessionStep = i.kind === "start" ? "image" : i.kind;
    const step: Step = (next) => {
      if (signal?.aborted === true || queue.overtaken(i)) throw new Superseded();
      at = next;
      report({ ...ident, kind: "step", step: next });
    };
    // 手順が落ちたときの出力には、渡した値が出ることがある
    const mask = (text: string): string => masked(i.session_id, text);
    try {
      await deps.releaseCarry?.(i.session_id);
      // コンテナを止めるか作り直す指示の間は、後の分を戻さない
      if (i.kind === "start" || i.kind === "stop" || i.kind === "delete") await deps.carryIn?.release(i.session_id);
      // 利用者が PC を休ませている間は、始める指示を行わない（pc-stop.md の「自動では動き出さない」）。止める・消す指示は行う
      if ((i.kind === "start" || i.kind === "run") && (await deps.machineStopped?.()) === true) throw new SessionFailure("machine_stopped", "");
      report(await (i.kind === "start" ? start(i, step) : i.kind === "stop" ? stop(i, step) : i.kind === "push" ? refusePush(i, step) : i.kind === "hand" ? hand(i, step) : i.kind === "run" ? continueRun(i, step) : remove(i, step)));
    } catch (error) {
      if (i.carry === true) await deps.carryIn?.release(i.session_id);
      if (error instanceof Superseded || signal?.aborted === true) return;
      const otherwise: SessionProblemCode = i.kind === "start" ? "container_failed" : i.kind === "stop" ? "stop_failed" : i.kind === "push" ? "push_failed" : i.kind === "hand" ? "hand_failed" : i.kind === "run" ? "run_not_started" : "delete_failed";
      if (!(error instanceof SessionFailure)) deps.onProblem("session_error");
      const problem = error instanceof SessionFailure ? { code: error.code, text: mask(error.text) } : { code: otherwise, text: "" };
      if (i.kind === "start") deps.onStartTrouble?.(i.session_id, { step: at, problem: problem.code, text: problem.text, relaunched: false });
      report({ ...ident, kind: "failed", step: at, problem });
    }
  };

  const accept: SessionManager["accept"] = (instructions, enabledTeams) => {
    queue.enableTeams(enabledTeams);
    for (const i of instructions) {
      if (!queue.admit(i)) continue;
      interrupt(i);
      queue.enqueue(i, handle);
    }
  };

  return { accept };
}
