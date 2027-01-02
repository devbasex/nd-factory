import { FRONT_UNSETTLED_MAX, type HeartbeatRequest, INPUT_BATCH_MAX, type InputResult, inputResultsResponse, inputsResponse, type MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { CollectorContext } from "../collect.ts";
import { type AnswerInput, planAnswers } from "../questions.ts";
import { createRelayedSessions } from "../relay-switch.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { createInputAnswers } from "./input-answers.ts";
import { createInputCommands } from "./input-commands.ts";
import { createHeldReports } from "./input-holds.ts";
import { createInputInterrupts } from "./input-interrupts.ts";
import { createInputMessages } from "./input-messages.ts";
import { type Link, type Step, UNREADABLE } from "./link.ts";
import type { Notices } from "./notices.ts";
import type { Readings } from "./readings.ts";
import type { ReceivedInputs } from "./received-inputs.ts";
import { createResends } from "./resends.ts";

// フロントからの入力（文・問いの答え・応答の停止・許す命令）を受け取り、種類ごとの扱いへ渡して、結果を返す

export type Inputs = ReturnType<typeof createInputs>;

export type InputsDeps = {
  readonly link: Link;
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly notices: Notices;
  readonly jobs: Pick<SessionJobs, "terminal_awaits_choice" | "command_terminal" | "type_command" | "wake_conversation" | "interrupt_response" | "follow_switches">;
  /** 人が触ったコンテナ */
  readonly onTouched: (containerIds: string[]) => void;
};

/** 受け取った入力の置き場と、種類ごとの扱い */
function createInputKinds(base: RunBase, { collector, readings, dev, notices, jobs }: InputsDeps) {
  const received: ReceivedInputs = { list: [], ownerName: null, due: false };
  const relayed = createRelayedSessions(jobs, base.now);
  /** 持ち主が PC で許していない、開発コンテナの会話への入力か */
  const isRefused = (input: MachineInput): boolean => !dev.input && !isSessionContainer(input.container_id);
  const holds = createHeldReports();
  const answers = createInputAnswers(base, { received, collector, dev, jobs });
  const commands = createInputCommands(base, { received, relayed, readings, notices, holds, jobs });
  const messages = createInputMessages(base, { received, relayed, collector, readings, dev, notices, holds, jobs, isRefused });
  const interrupts = createInputInterrupts(base, { received, readings, commands, messages, jobs });
  return { received, relayed, isRefused, holds, answers, commands, messages, interrupts };
}

type InputPlan = { results: InputResult[]; answers: AnswerInput[]; messages: MachineInput[] };

/** 受け取った入力のうち、今渡すものと、今返す結果 */
function planInputs({ received, isRefused, holds, answers: placing, commands, messages, interrupts }: ReturnType<typeof createInputKinds>, { dev, readings }: Pick<InputsDeps, "dev" | "readings">): InputPlan {
  // 読めていない間は、問いと会話の今の状態が分からないので、渡さずに待つ
  const readNow = ({ container_id }: MachineInput): boolean => (dev.relay.knows(container_id) ? !readings.devUnread.has(container_id) : readings.collectorOk);
  const known = received.list.filter(readNow);
  const answers = planAnswers(known, readings.questions, placing.drafted());
  const answered = answers.results.filter((result) => known.some((input) => input.input_id === result.input_id && holds.isNews(input, result)));
  const planned = messages.plan(known);
  const results = [...messages.withdrawn(), ...answered, ...planned.results];
  // 許していない開発コンテナの会話へは、何も置かずに断る。許しを取り消す前に渡ったものは、渡したと返す
  const refused = received.list.flatMap((input): InputResult[] => {
    if (!isRefused(input) || input.interrupt === true || (input.state !== "pending" && !readNow(input))) return [];
    if (results.some((r) => r.input_id === input.input_id && r.state === "delivered")) return [{ input_id: input.input_id, state: "delivered" }];
    // 渡し始めた文は、hook が受け取ったかもしれない
    return [{ input_id: input.input_id, state: "failed", ...(input.question_id === null ? { failure: input.state === "pending" ? "not_delivered" : "unconfirmed" } : {}) }];
  });
  const refusedIds = new Set(received.list.filter(isRefused).map((input) => input.input_id));
  const allowed = (input: { input_id: string }): boolean => !refusedIds.has(input.input_id);
  return { results: [...interrupts.results(), ...commands.results().filter(allowed), ...results.filter(allowed), ...refused], answers: answers.place.filter(allowed), messages: planned.place.filter(allowed) };
}

export function createInputs(base: RunBase, deps: InputsDeps) {
  const { muted, status } = base;
  const { onTouched } = deps;
  const { exchange, finish, handleFailure, afterOk } = deps.link;
  const kinds = createInputKinds(base, deps);
  const { received, holds, answers, commands, messages, interrupts } = kinds;
  const inputPlan = (): InputPlan => planInputs(kinds, deps);
  const resends = createResends<{ readonly result: InputResult; readonly containerId: string }>();
  /** 結果の送り直しを頼まれていて、渡し始めた入力か。会話に 2 度入らないよう、受け取り直さない。渡す前に戻っていれば、ふつうの入力として扱う */
  const isResultOnly = ({ input_id, state }: MachineInput): boolean => {
    if (state === "claimed") return resends.isAsked(input_id);
    resends.settle(input_id);
    return false;
  };

  /** フロントからの入力を受け取る。前に受け取った分は、サーバーの今の値で置き換える（取り下げた入力は消える） */
  const doInputs = async (): Promise<Step> => {
    received.due = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で received.due に残す
    const { data, failed } = await exchange("inputs", "local_inputs/list", { messages: true, interrupts: true, origins: true, commands: true, session_messages: true, acceptance_tests: true, message_failures: true, connector_auth: true }, inputsResponse, [], () => undefined);
    if (failed !== null) {
      // 拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      received.due = failed.kind !== "rejected";
      return handleFailure(failed);
    }
    received.list = data.inputs.filter((input) => !isResultOnly(input));
    received.ownerName = data.owner_name ?? null;
    onTouched(received.list.map((i) => i.container_id));
    return await finish(null);
  };

  /** 確定した入力と、もう渡せない入力を片付ける */
  const closeInput = async (input: MachineInput, result: InputResult | undefined): Promise<void> => {
    if (interrupts.forget(input.input_id)) return;
    const { question_id } = input;
    if (input.command === true) commands.forget(input.input_id);
    else if (question_id === null) await messages.close(input, result);
    else return await answers.close({ ...input, question_id }, received.list);
    // サーバーは会話の文と命令を 1 つずつ返すので、待っている次の文を受け取りに行く
    received.due = true;
  };

  /** 入力の結果を返す。claimed を記せた入力は手元へ渡し、終わった入力は片付ける */
  const doResults = async (): Promise<Step> => {
    const again = resends.due();
    const results: InputResult[] = [...again.map(({ result }) => result), ...inputPlan().results].slice(0, INPUT_BATCH_MAX);
    const containers = new Map<string, string>([...received.list.map((i) => [i.input_id, i.container_id] as const), ...again.map(({ result, containerId }) => [result.input_id, containerId] as const)]);
    /** 返し終えた結果を控える。渡し始めと、渡す前に戻したことは、結果でない */
    const keep = (result: InputResult): void => {
      const containerId = containers.get(result.input_id);
      if (result.state !== "claimed" && result.state !== "pending" && containerId !== undefined) resends.keep(result.input_id, { result, containerId });
      resends.settle(result.input_id);
    };
    const sessions = results.map(({ input_id }) => containers.get(input_id) ?? null);
    const { data, failed } = await exchange("results", "local_input_results/create", { results }, inputResultsResponse, sessions, () => {
      // 同じ結果を送り直さない。まだ終わっていない入力は、次のハートビートの応答で、また知らされる
      received.list = [];
      results.forEach(keep);
    });
    if (data?.results.length !== results.length) return handleFailure(failed ?? UNREADABLE);
    const ended = new Set<string>();
    for (const [index, result] of results.entries()) {
      const { input_id, state } = result;
      if ((state === "claimed" || state === "pending") && data.results[index] === "recorded") {
        received.list = received.list.map((i) => (i.input_id === input_id ? { ...i, state } : i));
        holds.note(result);
      } else {
        ended.add(input_id);
        holds.forget(input_id);
        keep(result);
      }
    }
    const closed = received.list.filter((i) => ended.has(i.input_id));
    received.list = received.list.filter((i) => !ended.has(i.input_id));
    for (const input of closed) await closeInput(input, results.find(({ input_id }) => input_id === input.input_id));
    await afterOk();
    return {};
  };

  return {
    /** 会話の一覧を読み直した */
    scanned: messages.followConversations,
    noteHanded: messages.noteHanded,
    /** 次の間隔を待たずに、入力を受け取りに行く */
    ask: (): void => {
      received.due = true;
    },
    /** 受け取って、まだ結果を返していない文と、問いへの答えの ID */
    unsettled: (): NonNullable<HeartbeatRequest["front_unsettled"]>["inputs"] => received.list.filter(({ interrupt }) => interrupt !== true).map(({ input_id }) => input_id).slice(0, FRONT_UNSETTLED_MAX),
    /** 結果だけを送り直す。結果が残っていない入力も、会話へは渡し直さない */
    resend: (inputId: string): void => {
      const isHeld = received.list.some(({ input_id }) => input_id === inputId);
      // まだ持っている入力の結果を求められるのは、サーバーで終わった後だけ。受け取り直して、サーバーの今の値に合わせる
      if (!resends.ask(inputId) && isHeld) received.due = true;
      received.list = received.list.filter(({ input_id }) => input_id !== inputId);
    },
    /** 受け取ってある入力を、会話へ渡す */
    deliver: async (): Promise<void> => {
      await interrupts.run();
      if (muted || status.paused) return;
      await commands.type();
      await answers.look();
      await messages.wake();
      const plan = inputPlan();
      await messages.place(plan.messages);
      await answers.place(plan.answers);
    },
    /** 起こしている会話を、次に見る時刻 */
    nextAtMs: (): number => (muted || status.paused ? Number.POSITIVE_INFINITY : messages.nextAtMs()),
    area: {
      steps: { inputs: doInputs, results: doResults },
      due: () => ({ inputsDue: received.due, resultsDue: resends.due().length > 0 || inputPlan().results.length > 0 }),
      heard: (response) => {
        if (response.has_inputs === true) received.due = true;
      },
      woken: (type) => {
        if (type === "input") received.due = true;
      },
    } satisfies RunArea as RunArea,
  };
}
