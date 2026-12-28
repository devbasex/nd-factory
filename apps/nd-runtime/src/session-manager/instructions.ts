import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionProblemCode, SessionStep } from "@nd-factory/contracts/rows/local";
import { type LoggedInstruction, SCRIPT, SessionFailure, type SessionManager, sessionNames, START_MS, Superseded } from "../session-containers.ts";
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

/** 種類の分からない失敗で知らせる、指示の種類ごとの失敗の種類 */
const UNEXPECTED: Readonly<Record<SessionInstruction["kind"], SessionProblemCode>> = { start: "container_failed", stop: "stop_failed", push: "push_failed", hand: "hand_failed", run: "run_not_started", delete: "delete_failed", pause: "pause_failed", unpause: "unpause_failed" };

/** 手順が段階を知らせる前に落ちたときの、失敗の段階 */
const firstStepOf = (kind: SessionInstruction["kind"]): SessionStep => {
  if (kind === "start") return "image";
  return kind === "pause" || kind === "unpause" ? "container" : kind;
};

/** 失敗をログに残す指示か。始める指示は onStartTrouble が残し、引き渡しの出力は会話の中身を含みうるので残さない */
const isLogged = (kind: SessionInstruction["kind"]): kind is LoggedInstruction => kind === "stop" || kind === "delete" || kind === "run";

/** 指示の処理 */
export function createInstructions(deps: ManagerDeps, { run, inspectContainer }: SessionHost, queue: InstructionQueue, { replaceScript }: ContainerFiles, { masked, maskOf }: SecretPlacer, actions: InstructionActions) {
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
    await replaceScript(i.session_id);
    await script(await run(["exec", container, ...SCRIPT, "run", i.repository, String(i.issue)], START_MS), "run_not_started");
    return { session_id: i.session_id, generation: i.generation, kind: "run_started" };
  };

  // 一時停止はまだ行えない。機能 pause を知らせていないので、サーバーはこの指示を返さない（#1847）
  const pauseUnsupported = async (i: SessionInstruction): Promise<SessionReport> => {
    throw new SessionFailure(UNEXPECTED[i.kind], "");
  };

  const procedures: Readonly<Record<SessionInstruction["kind"], (i: SessionInstruction, step: Step) => Promise<SessionReport>>> = { start, stop, push: refusePush, hand, run: continueRun, delete: remove, pause: pauseUnsupported, unpause: pauseUnsupported };

  /** 指示の種類ごとの手順の前に、作業場所を空け、休ませている PC では始める指示を断る */
  const clearTheWay = async ({ kind, session_id }: SessionInstruction): Promise<void> => {
    await deps.releaseCarry?.(session_id);
    // コンテナを止めるか作り直す指示の間は、後の分を戻さない
    if (kind === "start" || kind === "stop" || kind === "delete") await deps.carryIn?.release(session_id);
    // 利用者が PC を休ませている間は、始める指示を行わない（pc-stop.md の「自動では動き出さない」）。止める・消す指示は行う
    if ((kind === "start" || kind === "run") && (await deps.machineStopped?.()) === true) throw new SessionFailure("machine_stopped", "");
  };

  /**
   * 出力から、渡した値を伏せられるか。nd ランタイムを起こし直した後は、渡した値をコンテナの置き場から読み直す。
   * 読み直せなくても、止まったコンテナには置き場が無いので、止める・削除の出力（Docker の答え）に値は出ない。続きを流す出力は、中の手順のものなので認めない
   */
  const isMaskable = async ({ kind, session_id }: SessionInstruction): Promise<boolean> => {
    if ((await maskOf(session_id)) !== null) return true;
    return kind !== "run" && (await inspectContainer(sessionNames(session_id, machineId).container, session_id).then((found) => found?.running !== true, () => false));
  };

  /** 段階 `at` での失敗を知らせる。手順が落ちたときの出力には、渡した値が出ることがあるので、伏せてから載せる */
  const reportFailure = async (i: SessionInstruction, at: SessionStep, error: unknown): Promise<void> => {
    if (!(error instanceof SessionFailure)) deps.onProblem("session_error", { session_id: i.session_id });
    const showable = !isLogged(i.kind) || !(error instanceof SessionFailure) || error.text === "" || (await isMaskable(i));
    const problem = error instanceof SessionFailure ? { code: error.code, text: masked(i.session_id, error.text) } : { code: UNEXPECTED[i.kind], text: "" };
    const trouble = { step: at, problem: problem.code, text: showable ? problem.text : "", relaunched: false };
    if (i.kind === "start") deps.onStartTrouble?.(i.session_id, trouble);
    else if (isLogged(i.kind)) deps.onInstructionFailed?.(i.session_id, { instruction: i.kind, ...trouble });
    report({ session_id: i.session_id, generation: i.generation, kind: "failed", step: at, problem });
  };

  const handle = async (i: SessionInstruction): Promise<void> => {
    let at: SessionStep = firstStepOf(i.kind);
    const step: Step = (next) => {
      if (signal?.aborted === true || queue.overtaken(i)) throw new Superseded();
      at = next;
      report({ session_id: i.session_id, generation: i.generation, kind: "step", step: next });
    };
    try {
      await clearTheWay(i);
      report(await procedures[i.kind](i, step));
    } catch (error) {
      if (i.carry === true) await deps.carryIn?.release(i.session_id);
      if (error instanceof Superseded || signal?.aborted === true) return;
      await reportFailure(i, at, error);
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
