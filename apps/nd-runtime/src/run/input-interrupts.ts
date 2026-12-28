import type { InputResult, MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { RunBase } from "./base.ts";
import type { createInputCommands } from "./input-commands.ts";
import type { createInputMessages } from "./input-messages.ts";
import type { Readings } from "./readings.ts";
import { type Cancelled, conversationOf, placeOf, type ReceivedInputs } from "./received-inputs.ts";

// 応答の停止の入力を行う。まだ会話に渡っていない文か命令を添えた停止は、それを外すだけで、応答を止めない

export type InputInterruptsDeps = {
  readonly received: ReceivedInputs;
  readonly readings: Readings;
  readonly commands: Pick<ReturnType<typeof createInputCommands>, "cancel">;
  readonly messages: Pick<ReturnType<typeof createInputMessages>, "cancel">;
  readonly jobs: Pick<SessionJobs, "interrupt_response">;
};

export function createInputInterrupts({ log, status }: RunBase, { received, readings, commands, messages, jobs }: InputInterruptsDeps) {
  /** 応答を止めた結果（入力の ID ごと。メモリ）。結果を送り直す間に、もう一度止めない */
  const interrupted = new Map<string, "delivered" | "failed">();

  /** 応答の停止が添えた文か命令を、会話に渡る前なら外す。確かめられなければ null */
  const cancelMessageOf = async (stop: MachineInput, messageId: string): Promise<Cancelled | null> => {
    const message = received.list.find((i) => i.input_id === messageId);
    // もう結果を返し終えた文は、会話に渡っている
    if (message === undefined) return { handedTo: stop.session_id };
    return message.command === true ? commands.cancel(message, stop) : await messages.cancel(message);
  };
  /** 応答の停止 1 つを行い、返す結果を決める。文だけを外したときは、応答を止めない */
  const interruptOne = async (input: MachineInput): Promise<"delivered" | "failed" | null> => {
    if (status.paused || !isSessionContainer(input.container_id)) return null;
    const message = input.message_id === undefined ? undefined : await cancelMessageOf(input, input.message_id);
    if (message === null) return null;
    if (message === "withdrawn") return "delivered";
    const notice = readings.reportedAll().find((n) => n.containerId === input.container_id && n.sessionId === (message?.handedTo ?? input.session_id));
    return notice === undefined ? null : await jobs.interrupt_response({ ...conversationOf(notice), starting: message !== undefined });
  };

  return {
    /** 受け取った応答の停止を、すぐに行う。行えなかったものは手元で捨てる（持ち続けると後の応答を止める。渡せる間は、サーバーがまた渡す） */
    run: async (): Promise<void> => {
      for (const input of received.list.filter((i) => i.interrupt === true && !interrupted.has(i.input_id))) {
        const state = await interruptOne(input);
        if (state !== null) interrupted.set(input.input_id, state);
        else {
          received.list = received.list.filter((i) => i !== input);
          log("response_not_interrupted", placeOf(input));
        }
      }
    },
    /** 行った応答の停止の結果 */
    results: (): InputResult[] =>
      received.list.flatMap(({ input_id }) => {
        const state = interrupted.get(input_id);
        return state === undefined ? [] : [{ input_id, state }];
      }),
    /** 結果を返し終えた停止を片付ける。行った停止でなければ偽 */
    forget: (inputId: string): boolean => interrupted.delete(inputId),
  };
}
