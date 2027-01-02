import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionProblemCode, SessionStep } from "@nd-factory/contracts/rows/local";
import { type LoggedInstruction, SessionFailure, type SessionManager, Superseded } from "../session-containers.ts";
import { type InstructionDeps, script, type SessionOperations } from "./host.ts";
import type { InstructionQueue, Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { KeptParts } from "./instruction-handling.ts";
import { createEntrusted, type InstructionPart } from "./entrusted.ts";
import type { Consultations } from "./consultations.ts";
import type { Pauses } from "./pause.ts";
import type { Stops } from "./stop.ts";
import type { Removal } from "./remove.ts";
import type { Start } from "./start.ts";

// フロントからの指示を受け取り、種類ごとの手順で進めて、結果を知らせる

/** 指示の種類ごとの手順 */
export type InstructionActions = {
  readonly start: Start;
  readonly stops: Stops;
  readonly pauses: Pauses;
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
export function createInstructions(deps: InstructionDeps, { findPart, runStep }: SessionOperations, queue: InstructionQueue, { replaceScript }: ContainerFiles, { masked, maskOf }: Pick<KeptParts, "masked" | "maskOf">, actions: InstructionActions, part?: InstructionPart) {
  const { signal } = deps;
  const { report } = queue;
  const { start } = actions.start;
  const { stop, interrupt } = actions.stops;
  const { pause, unpause } = actions.pauses;
  const { remove } = actions.removal;
  const { refusePush, hand } = actions.consultations;

  /** 止まった実行の続きを流す。始まったことだけを知らせ、進みは次に読むキューで届く */
  const continueRun = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("run");
    queue.mustBeEnabled(i);
    if (i.issue === undefined || (await findPart(i.session_id, "session"))?.running !== true) throw new SessionFailure("run_not_started", "");
    await replaceScript(i.session_id);
    await script(await runStep(i.session_id, { kind: "run", repository: i.repository, issue: i.issue }), "run_not_started");
    return { session_id: i.session_id, generation: i.generation, kind: "run_started" };
  };

  const procedures: Readonly<Record<SessionInstruction["kind"], (i: SessionInstruction, step: Step) => Promise<SessionReport>>> = { start, stop, push: refusePush, hand, run: continueRun, delete: remove, pause, unpause };

  /** 指示の種類ごとの手順の前に、作業場所を空け、休ませている PC では始める指示を断る */
  const clearTheWay = async ({ kind, session_id }: SessionInstruction): Promise<void> => {
    await deps.releaseCarry?.(session_id);
    // コンテナを止めるか作り直す指示の間は、後の分を戻さない
    if (kind === "start" || kind === "stop" || kind === "delete") await deps.carryIn?.release(session_id);
    // 利用者が PC を休ませている間は、始める指示を行わない（pc-stop.md の「自動では動き出さない」）。止める・消す指示は行う
    if ((kind === "start" || kind === "run" || kind === "unpause") && (await deps.machineStopped?.()) === true) throw new SessionFailure("machine_stopped", "");
  };

  /**
   * 出力から、渡した値を伏せられるか。nd ランタイムを起こし直した後は、渡した値をコンテナの置き場から読み直す。
   * 読み直せなくても、止まったコンテナには置き場が無いので、止める・削除の出力（Docker の答え）に値は出ない。続きを流す出力は、中の手順のものなので認めない
   */
  const isMaskable = async ({ kind, session_id }: SessionInstruction): Promise<boolean> => {
    if ((await maskOf(session_id)) !== null) return true;
    return kind !== "run" && (await findPart(session_id, "session").then((found) => found?.running !== true, () => false));
  };

  /** 段階 `at` での失敗を知らせる。手順が落ちたときの出力には、渡した値が出ることがあるので、伏せてから載せる */
  const reportFailure = async (i: SessionInstruction, at: SessionStep, error: unknown): Promise<void> => {
    if (!(error instanceof SessionFailure)) deps.onProblem("session_error", { session_id: i.session_id });
    const showable = !isLogged(i.kind) || !(error instanceof SessionFailure) || error.text === "" || (await isMaskable(i));
    const problem = error instanceof SessionFailure ? { code: error.code, text: masked(i.session_id, error.text), ...error.limit } : { code: UNEXPECTED[i.kind], text: "" };
    const trouble = { step: at, problem: problem.code, text: showable ? problem.text : "", relaunched: false };
    if (i.kind === "start") deps.onStartTrouble?.(i.session_id, trouble);
    else if (isLogged(i.kind)) deps.onInstructionFailed?.(i.session_id, { instruction: i.kind, ...trouble });
    report({ session_id: i.session_id, generation: i.generation, kind: "failed", step: at, problem });
  };

  /** 始める指示の、今の段階。失敗したら止まった段階を残し、始め終えたら消す */
  const starts = new Map<string, { readonly step: SessionStep; readonly running: boolean }>();
  const noteStart = (i: SessionInstruction, step: SessionStep, running: boolean): void => {
    if (i.kind === "start") starts.set(i.session_id, { step, running });
  };

  /** 止める・消す指示を受けて、止まったとまだ伝えていないセッションと、その指示の世代 */
  const stopping = new Map<string, number>();
  const stopSettled = ({ session_id, generation }: SessionInstruction): void => {
    if (stopping.get(session_id) === generation) stopping.delete(session_id);
  };
  /** 止めたか消したことを伝え、連れて止めた検証環境の名前を、止まった知らせに添える */
  const withLocalEnv = async (i: SessionInstruction, done: SessionReport): Promise<SessionReport> => {
    if (done.kind !== "stopped" && done.kind !== "deleted") return done;
    stopSettled(i);
    const name = (await deps.onSessionStopped?.(i.session_id, i.restart === true)) ?? null;
    return done.kind === "stopped" && name !== null ? { ...done, local_env: name } : done;
  };

  /** コンテナの部分に任せた指示 */
  const entrusted = createEntrusted({ ...(part === undefined ? {} : { instructionPart: part }), signal, wait: deps.wait }, queue, { noteStep: (i, step) => noteStart(i, step, true), stopTold: stopSettled });

  /** もう一度行うと二重に効く手順（`ndf run` を始める・Issue を作る）が途中で切れたときの結果。行えたかは分からないので、時間切れと同じに知らせる */
  const unknownResult = (i: SessionInstruction): SessionReport | null => {
    if (i.kind === "run") throw new SessionFailure("run_not_started", "");
    return i.kind === "hand" ? { session_id: i.session_id, generation: i.generation, kind: "handed", urls: [], problem: { code: "hand_unknown", text: "" } } : null;
  };

  /** ここで行う。`cut` は、前に始めて途中で切れた指示 */
  const handleHere = async (i: SessionInstruction, cut: boolean): Promise<void> => {
    let at: SessionStep = firstStepOf(i.kind);
    noteStart(i, at, true);
    const step: Step = (next) => {
      if (signal?.aborted === true || queue.overtaken(i)) throw new Superseded();
      at = next;
      noteStart(i, at, true);
      report({ session_id: i.session_id, generation: i.generation, kind: "step", step: next });
    };
    try {
      await clearTheWay(i);
      if (cut) step(at);
      report(await withLocalEnv(i, (cut ? unknownResult(i) : null) ?? (await procedures[i.kind](i, step))));
      if (i.kind === "start" || i.kind === "delete") starts.delete(i.session_id);
    } catch (error) {
      noteStart(i, at, false);
      if (i.carry === true) await deps.carryIn?.release(i.session_id);
      if (error instanceof Superseded || signal?.aborted === true) return;
      await reportFailure(i, at, error);
    } finally {
      stopSettled(i);
    }
  };

  const handle = async (i: SessionInstruction): Promise<void> => {
    const done = await entrusted.handle(i, firstStepOf(i.kind));
    if (done === "not_taken" || done === "cut") return await handleHere(i, done === "cut" || queue.wasCut(i));
    stopSettled(i);
    if ((i.kind === "start" || i.kind === "delete") && done.result !== null && done.result.kind !== "failed") starts.delete(i.session_id);
    else noteStart(i, done.at, false);
  };

  const accept: SessionManager["accept"] = (instructions, enabledTeams) => {
    queue.enableTeams(enabledTeams);
    for (const i of instructions) {
      if (!queue.admit(i)) continue;
      if (i.kind === "stop") deps.onStopProgress?.(i.session_id, "received");
      interrupt(i);
      entrusted.announce(i);
      // 前の指示の後に並んでいる間も、始める途中と数える
      noteStart(i, firstStepOf(i.kind), true);
      if (i.kind === "stop" || i.kind === "delete") stopping.set(i.session_id, i.generation);
      queue.enqueue(i, handle);
    }
  };

  return {
    accept,
    entrusted,
    startOf: (sessionId: string) => starts.get(sessionId) ?? null,
    underway: (): readonly string[] => [...[...starts].flatMap(([sessionId, { running }]) => (running ? [sessionId] : [])), ...stopping.keys()],
  };
}
