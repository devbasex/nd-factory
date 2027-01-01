import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { EndedInstruction } from "@nd-factory/contracts/runtime-channel/session-instructions";
import type { SessionStep } from "@nd-factory/contracts/rows/local";
import { stepsOut } from "../session-containers.ts";
import type { ManagerDeps } from "./host.ts";
import { type InstructionQueue, isResult } from "./queue.ts";

// 指示の処理を nd ランタイムのコンテナの部分に任せる、本体の側（docs/nd-factory/detail/session-container-operations.md の「指示の処理をコンテナの部分に任せる」）。
// 本体は、裏の見回りと重ならない順に 1 つずつ渡し、知らせを受ける。答えを受けられなければ、本体が同じ実装で引き取る

/** 指示の処理を任せる相手（runtime-container.ts）。どれも投げない */
export type InstructionPart = {
  /** これまで任せていた相手が、まだ開く途中か */
  opening(): boolean;
  /** 行う番が来る前の指示を伝える。開いていなければ何もしない */
  announce(instruction: SessionInstruction): void;
  /** 終わりまで行ってもらう。`not_taken` は相手が始めていない、`cut` は始めた後に答えを受けられなくなった。`cut` でも、頼まれた Docker の操作はすべて終わっている */
  handle(instruction: SessionInstruction, enabledTeams: readonly string[]): Promise<"done" | "not_taken" | "cut">;
  /** 終えた指示を伝える。伝わらなければ偽 */
  settle(ended: readonly EndedInstruction[]): Promise<boolean>;
};

/** 起きた後に、相手が開くのを待つ回数と間隔。起き直す前に終えた指示は相手の状態にだけ残るので、本体が先に行うと二重になる */
const OPENING_WAITS = 60;
const OPENING_WAIT_MS = 1_000;

/** 段階を覚える口 */
type Notes = { readonly noteStep: (i: SessionInstruction, step: SessionStep) => void; readonly stopTold: (i: SessionInstruction) => void };
type Entrusted = { readonly instruction: SessionInstruction; at: SessionStep; result: SessionReport | null };

export function createEntrusted({ instructionPart: part, signal, wait }: Pick<ManagerDeps, "instructionPart" | "signal" | "wait">, queue: InstructionQueue, { noteStep, stopTold }: Notes) {
  /** 今任せている指示（セッションごとに 1 つ） */
  const entrusted = new Map<string, Entrusted>();
  /** 結果を送り終えて、まだ相手に伝わっていない指示（セッションごとに最後の 1 つ） */
  const unsettled = new Map<string, EndedInstruction>();
  let opened: Promise<void> | null = null;

  const waitOpening = async (): Promise<void> => {
    for (let waits = 0; waits < OPENING_WAITS && part?.opening() === true && signal?.aborted !== true; waits += 1) await wait(OPENING_WAIT_MS);
  };
  const settle = async (): Promise<void> => {
    const ended = [...unsettled.values()];
    if (part === undefined || ended.length === 0 || !(await part.settle(ended))) return;
    for (const one of ended) if (unsettled.get(one.session_id) === one) unsettled.delete(one.session_id);
  };

  const noteAt = (one: Entrusted, step: SessionStep): void => {
    if (queue.overtaken(one.instruction)) return;
    one.at = step;
    noteStep(one.instruction, step);
    const { session_id, generation } = one.instruction;
    queue.report({ session_id, generation, kind: "step", step });
  };

  return {
    announce: (i: SessionInstruction): void => part?.announce(i),
    /** 任せる。`not_taken` と `cut` なら本体が行う。行ったら、最後の段階と結果の知らせを返す。新しい指示に替わったか、前に終えていれば、結果は null */
    handle: async (i: SessionInstruction, at: SessionStep): Promise<Readonly<Pick<Entrusted, "at" | "result">> | "not_taken" | "cut"> => {
      if (part === undefined) return "not_taken";
      await (opened ??= waitOpening());
      await settle();
      const one: Entrusted = { instruction: i, at, result: null };
      entrusted.set(i.session_id, one);
      const handled = await part.handle(i, queue.teams());
      entrusted.delete(i.session_id);
      // 結果を受けた後に切れたなら、もう一度行わない
      return handled === "done" || one.result !== null ? one : handled;
    },
    /** 相手からの知らせを、送る列に入れる。前に受けた結果と、任せていない指示の段階は捨てる */
    receive: (report: SessionReport): void => {
      const found = entrusted.get(report.session_id);
      const one = found?.instruction.generation === report.generation ? found : undefined;
      if (report.kind === "step") {
        if (one !== undefined) noteAt(one, report.step);
        return;
      }
      if (queue.hasEnded(report)) return;
      if (one !== undefined) one.result = report;
      queue.report(report);
    },
    /** 相手がセッションを止めたか消した */
    stopped: (sessionId: string): void => {
      const one = entrusted.get(sessionId);
      if (one !== undefined) stopTold(one.instruction);
    },
    stopOutput: (sessionId: string): ((text: string) => void) | undefined => {
      const one = entrusted.get(sessionId);
      return one && stepsOut((step) => noteAt(one, step));
    },
    /** サービスへ送り終えた知らせを受け、終えた指示を相手に伝える */
    sent: (reports: readonly SessionReport[]): void => {
      if (part === undefined) return;
      for (const report of reports) if (isResult(report)) unsettled.set(report.session_id, { session_id: report.session_id, generation: report.generation, deleted: report.kind === "deleted" });
      void settle();
    },
    entrusting: (): boolean => entrusted.size > 0,
  };
}
