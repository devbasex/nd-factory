import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { answerOnce, type CollectorContext } from "../collect.ts";
import type { AnswerInput, QuestionAnswer } from "../questions.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { placeOf } from "./received-inputs.ts";

// 問いへの答えの入力を、待っている hook へ渡す

export type InputAnswersDeps = {
  readonly collector: CollectorContext;
  readonly dev: DevWatch;
};

export function createInputAnswers({ log }: RunBase, { collector, dev }: InputAnswersDeps) {
  /** 手元に答えを置いた入力の ID */
  const placed = new Set<string>();
  const putAt = (input: AnswerInput, answer: QuestionAnswer | null): Promise<boolean> =>
    dev.relay.knows(input.container_id) ? dev.relay.answer(dev.added(), input, answer) : answerOnce(collector, input, answer);

  return {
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
