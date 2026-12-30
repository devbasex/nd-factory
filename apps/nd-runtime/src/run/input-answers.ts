import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { answerOnce, type CollectorContext } from "../collect.ts";
import type { AnswerInput, QuestionAnswer } from "../questions.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { placeOf, type ReceivedInputs } from "./received-inputs.ts";

// 問いへの答えの入力を、待っている hook へ渡す

export type InputAnswersDeps = {
  readonly received: ReceivedInputs;
  readonly collector: CollectorContext;
  readonly dev: DevWatch;
  readonly jobs: Pick<SessionJobs, "command_terminal">;
};

export function createInputAnswers({ log }: RunBase, { received, collector, dev, jobs }: InputAnswersDeps) {
  /** 手元に答えを置いた入力の ID */
  const placed = new Set<string>();
  /** 渡す先の端末に人の書きかけの文がある答えの入力の ID。端末を見るたびに作り直す */
  let drafted: ReadonlySet<string> = new Set();
  const putAt = (input: AnswerInput, answer: QuestionAnswer | null): Promise<boolean> =>
    dev.relay.knows(input.container_id) ? dev.relay.answer(dev.added(), input, answer) : answerOnce(collector, input, answer);

  return {
    drafted: (): ReadonlySet<string> => drafted,
    /**
     * まだ置いていない答えの、渡す先の端末を見る。答えはフロントからオーガナイザーの会話へだけ届くので、その端末だけを見る。
     * 待たせるのは、書きかけがあると分かったときだけにする。問いの選択肢を出している・端末を読めない・開発コンテナのときは、今のまま hook へ渡す
     */
    look: async (): Promise<void> => {
      const waiting = received.list.filter((i) => i.question_id !== null && isSessionContainer(i.container_id) && !placed.has(i.input_id));
      const found = new Set<string>();
      for (const container of new Set(waiting.map((i) => i.container_id))) {
        if ((await jobs.command_terminal({ session_id: container })) !== "draft") continue;
        for (const { container_id, input_id } of waiting) if (container_id === container) found.add(input_id);
      }
      drafted = found;
    },
    /** claimed を記した答えを、待っている hook へ渡す。渡せなければ、次の繰り返しでもう一度試す */
    place: async (answers: readonly AnswerInput[]): Promise<void> => {
      for (const input of answers) {
        if (placed.has(input.input_id)) continue;
        if (await putAt(input, { input_id: input.input_id, answers: input.answers })) placed.add(input.input_id);
        else log("answer_not_placed", placeOf(input));
      }
    },
    /** 結果を返し終えた答えを片付ける。`left` は、結果をまだ返していない入力 */
    close: async (input: AnswerInput, left: readonly MachineInput[]): Promise<void> => {
      placed.delete(input.input_id);
      // 同じ問いに、結果をまだ返していない入力が残る間は、その判断に使うファイルを消さない
      if (!left.some((i) => i.container_id === input.container_id && i.session_id === input.session_id && i.question_id === input.question_id)) await putAt(input, null);
    },
  };
}
