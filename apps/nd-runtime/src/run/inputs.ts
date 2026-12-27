import { imageLineOf } from "@nd-factory/contracts/image-lines";
import { INPUT_BATCH_MAX, type InputResult, inputResultsResponse, inputsResponse, type MachineInput, type MessageState, type SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { inputMark } from "@nd-factory/contracts/hook-notice";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { commandLineOf, type ParsedCommand, parseBuiltinCommand } from "@nd-factory/contracts/session-commands";
import { answerOnce, cancelOnce, type CollectorContext, imageOnce, messageOnce } from "../collect.ts";
import { keyOf } from "../conversations.ts";
import { createMessageImages } from "../message-images.ts";
import { planMessages } from "../messages.ts";
import { type AnswerInput, planAnswers, type QuestionAnswer } from "../questions.ts";
import { createRelayedSessions } from "../relay-switch.ts";
import { type CommandSituation, commandStep, type TypedCommand } from "../session-commands.ts";
import type { SessionNotice } from "../sessions.ts";
import { terminalRoleOf } from "../terminal.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { type Link, type Step, UNREADABLE } from "./link.ts";
import type { Notices } from "./notices.ts";
import type { Readings } from "./readings.ts";

// フロントからの入力（文・問いの答え・応答の停止・許す命令）を受け取り、会話へ渡して、結果を返す

/** hook が受け取った文が、会話ログに載るのを待つ長さ。載るのはふつう 1 秒のうちで、過ぎたら渡せなかったとする */
const LANDING_WAIT_MS = 60_000;

/** 端末の仕事に渡す、会話の指し方 */
const conversationOf = ({ containerId, sessionId, process }: SessionNotice) => ({ session_id: containerId, conversation_id: sessionId, process: process ?? null });

/** ログに書く、入力の先のセッションと会話 */
const placeOf = ({ container_id, session_id }: MachineInput): { session_id: string; conversation_id: string } => ({ session_id: container_id, conversation_id: session_id });

export type InputsDeps = {
  readonly link: Link;
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly notices: Notices;
  readonly jobs: Pick<SessionJobs, "terminal_awaits_choice" | "command_terminal" | "type_command" | "interrupt_response">;
  /** 人が触ったコンテナ */
  readonly onTouched: (containerIds: string[]) => void;
};

export function createInputs({ log, muted, now, signal, status, waker }: RunBase, { link, collector, readings, dev, notices, jobs, onTouched }: InputsDeps) {
  const { reportedAll, compactedAt } = readings;
  const { isGone, organizerStartedAfter } = notices;
  const { exchange, finish, handleFailure, afterOk } = link;
  /** hook が受け取り、まだ会話ログに載っていない文を、初めて見た時刻と、待つ長さを過ぎたもの（入力の ID） */
  const handedSince = new Map<string, number>();
  const lostMessages = new Set<string>();
  const relayed = createRelayedSessions();
  /** 受け取ったフロントからの入力と、手元に答えを置いた入力の ID と、文の頭に添える持ち主の呼び名 */
  let inputs: MachineInput[] = [];
  let ownerName: string | null = null;
  const placedInputs = new Set<string>();
  /** 応答を止めた結果（入力の ID ごと。メモリ）。結果を送り直す間に、もう一度止めない */
  const interrupted = new Map<string, "delivered" | "failed">();
  /** 会話に渡る前に外した文（入力の ID。メモリ）。結果を返すまでの間に、もう一度置かない */
  const cancelledMessages = new Set<string>();
  /** 許す命令の入力（入力の ID ごと。メモリ）。この nd ランタイムが claimed を記したもの・打った会話と命令・まだ返していない結果 */
  const claimedCommands = new Set<string>();
  const typedCommands = new Map<string, TypedCommand & { readonly sessionId: string }>();
  const commandReports = new Map<string, InputResult>();
  let inputsDue = false;

  /** 持ち主が PC で許していない、開発コンテナの会話への入力か */
  const isRefused = (input: MachineInput): boolean => !dev.input && !isSessionContainer(input.container_id);
  const inputPlan = (): { results: InputResult[]; answers: AnswerInput[]; messages: MachineInput[] } => {
    const stopped = inputs.flatMap(({ input_id }): InputResult[] => {
      const state = interrupted.get(input_id);
      return state === undefined ? [] : [{ input_id, state }];
    });
    // 読めていない間は、問いと会話の今の状態が分からないので、渡さずに待つ
    const readNow = ({ container_id }: MachineInput): boolean => (dev.relay.knows(container_id) ? !readings.devUnread.has(container_id) : readings.collectorOk);
    const known = inputs.filter(readNow);
    const answers = planAnswers(known, readings.questions);
    const messages = planMessages(known.filter(({ input_id }) => !cancelledMessages.has(input_id)), readings.messageStates, { ...relayed.view(now()), lost: (inputId) => lostMessages.has(inputId) });
    // 添えた画像を渡せないと決まった文は、文だけを渡さずに、届いていないと返す
    const imageless = messages.place.filter(({ input_id }) => messageImages.failed(input_id));
    const cancelled = inputs.filter(({ input_id }) => cancelledMessages.has(input_id)).map(({ input_id }): InputResult => ({ input_id, state: "withdrawn" }));
    const results = [...cancelled, ...answers.results, ...messages.results, ...imageless.map(({ input_id }): InputResult => ({ input_id, state: "failed", failure: "not_delivered" }))];
    // 許していない開発コンテナの会話へは、何も置かずに断る。許しを取り消す前に渡ったものは、渡したと返す
    const refused = inputs.flatMap((input): InputResult[] => {
      if (!isRefused(input) || input.interrupt === true || (input.state !== "pending" && !readNow(input))) return [];
      if (results.some((r) => r.input_id === input.input_id && r.state === "delivered")) return [{ input_id: input.input_id, state: "delivered" }];
      // 渡し始めた文は、hook が受け取ったかもしれない
      return [{ input_id: input.input_id, state: "failed", ...(input.question_id === null ? { failure: input.state === "pending" ? "not_delivered" : "unconfirmed" } : {}) }];
    });
    const refusedIds = new Set(inputs.filter(isRefused).map((input) => input.input_id));
    const allowed = (input: { input_id: string }): boolean => !refusedIds.has(input.input_id);
    // 命令の結果は、サーバーの今の状態と同じなら返さない（claimed を記せた後）
    const commanded = inputs.flatMap(({ input_id, state }): InputResult[] => {
      const result = commandReports.get(input_id);
      return result === undefined || result.state === state ? [] : [result];
    });
    return { results: [...stopped, ...commanded.filter(allowed), ...results.filter(allowed), ...refused], answers: answers.place.filter(allowed), messages: messages.place.filter((input) => allowed(input) && !imageless.includes(input)) };
  };
  /** 読み直した状態で、hook が受け取ったのに会話ログに載らないまま時間の過ぎた文を覚える。端末が選択画面で止まっている間は、答えると載るので数え直す */
  const noteHanded = async (): Promise<void> => {
    for (const { container_id, session_id, handed, landed } of readings.messageStates) {
      if (handed === null || landed === true || lostMessages.has(handed)) continue;
      const since = handedSince.get(handed) ?? now();
      handedSince.set(handed, since);
      if (now() - since < LANDING_WAIT_MS) continue;
      // 答えた直後でまだ載っていないことがあるので、最後のハートビートの前に止まっていたときも数え直す
      const role = terminalRoleOf(reportedAll().find((notice) => notice.containerId === container_id && notice.sessionId === session_id)?.role);
      const blocked = notices.waiting(role).has(container_id) || (isSessionContainer(container_id) && (await jobs.terminal_awaits_choice({ session_id: container_id, role })));
      if (blocked) handedSince.set(handed, now());
      else lostMessages.add(handed);
    }
  };
  const putAnswerAt = (input: AnswerInput, answer: QuestionAnswer | null): Promise<boolean> =>
    dev.relay.knows(input.container_id) ? dev.relay.answer(dev.added(), input, answer) : answerOnce(collector, input, answer);
  const noteMessageState = (container_id: string, state: MessageState): void => {
    readings.messageStates = [...readings.messageStates.filter((known) => known.container_id !== container_id || known.session_id !== state.session_id), { container_id, ...state }];
  };
  const putMessageAt = async (input: MachineInput, message: SessionMessage | null): Promise<boolean> => {
    const { container_id } = input;
    const state = await (dev.relay.knows(container_id) ? dev.relay.message(dev.added(), input, message) : messageOnce(collector, input, message));
    if (state === null) return false;
    noteMessageState(container_id, state);
    // 一覧を読んだ後に会話が閉じていたら、続きを待ち始める。次に読み直すまで待つと、その前に渡せなかったと返してしまう（#2043）
    if (state.phase === "closed") relayed.update(reportedAll(), readings.messageStates, now());
    return true;
  };
  /** 文に添えた画像の受け取り。取れなければ、入力を受け取り直して、新しい取り出し先で試す */
  const messageImages = createMessageImages({
    place: (input, image) => (dev.relay.knows(input.container_id) ? dev.relay.image(dev.added(), input, image) : imageOnce(collector, input, image)),
    onSettled: (result, input) => {
      if (result === "retry") inputsDue = true;
      if (result !== "ready") log("message_image_not_placed", { ...placeOf(input), reason: result });
      waker.wake();
    },
    signal,
  });
  /** claimed を記した答えと文を、待っている hook へ渡す。渡せなければ、次の繰り返しでもう一度試す */
  const placeInputs = async (): Promise<void> => {
    const plan = inputPlan();
    for (const input of plan.messages) {
      const paths = messageImages.pathsFor(input);
      if (paths === null) continue;
      // この 1 行の形は、フロントも会話ログから読み分ける。エージェントが組んだ文と別のセッションから届いた文には、人の印を付けない（packages/contracts/src/hook-notice.ts）
      const from = inputMark(ownerName, input.origin, input.from_short_id);
      if (!(await putMessageAt(input, { input_id: input.input_id, text: [from, ...input.answers, ...paths.map((path, i) => imageLineOf(i + 1, path))].join("\n") }))) log("message_not_placed", placeOf(input));
    }
    for (const input of plan.answers) {
      if (placedInputs.has(input.input_id)) continue;
      if (await putAnswerAt(input, { input_id: input.input_id, answers: input.answers })) placedInputs.add(input.input_id);
      else log("answer_not_placed", placeOf(input));
    }
  };

  /** 応答の停止が添えた文を、会話に渡る前なら外す。外せば withdrawn、会話に渡っていれば、渡った会話の ID。確かめられなければ null */
  const cancelMessageOf = async (stop: MachineInput, messageId: string): Promise<"withdrawn" | { readonly handedTo: string } | null> => {
    const message = inputs.find((i) => i.input_id === messageId);
    // もう結果を返し終えた文は、会話に渡っている
    if (message === undefined) return { handedTo: stop.session_id };
    if (cancelledMessages.has(messageId)) return "withdrawn";
    const { container_id } = message;
    if (message.command === true) {
      if (message.state === "claimed" && !claimedCommands.has(messageId)) return { handedTo: typedCommands.get(messageId)?.sessionId ?? stop.session_id };
      claimedCommands.delete(messageId);
      reportCommand(messageId, { state: "withdrawn" });
      return "withdrawn";
    }
    const holder = readings.messageStates.find((s) => s.container_id === container_id && (s.handed === messageId || s.message === messageId));
    const state = await cancelOnce(collector, { container_id, session_id: holder?.session_id ?? relayed.view(now()).currentOf(message) }, messageId);
    if (state === null) return null;
    noteMessageState(container_id, state);
    if (state.handed === messageId) return { handedTo: state.session_id };
    cancelledMessages.add(messageId);
    return "withdrawn";
  };
  /** 応答の停止 1 つを行い、返す結果を決める。文だけを外したときは、応答を止めない */
  const interruptOne = async (input: MachineInput): Promise<"delivered" | "failed" | null> => {
    if (status.paused || !isSessionContainer(input.container_id)) return null;
    const message = input.message_id === undefined ? undefined : await cancelMessageOf(input, input.message_id);
    if (message === null) return null;
    if (message === "withdrawn") return "delivered";
    const notice = reportedAll().find((n) => n.containerId === input.container_id && n.sessionId === (message?.handedTo ?? input.session_id));
    return notice === undefined ? null : await jobs.interrupt_response({ ...conversationOf(notice), starting: message !== undefined });
  };

  /** 受け取った応答の停止を、すぐに行う。行えなかったものは手元で捨てる（持ち続けると後の応答を止める。渡せる間は、サーバーがまた渡す） */
  const interruptResponses = async (): Promise<void> => {
    for (const input of inputs.filter((i) => i.interrupt === true && !interrupted.has(i.input_id))) {
      const state = await interruptOne(input);
      if (state !== null) interrupted.set(input.input_id, state);
      else {
        inputs = inputs.filter((i) => i !== input);
        log("response_not_interrupted", placeOf(input));
      }
    }
  };

  /** 命令の入力を打つ先の会話の、端末の様子。渡す先の会話が無ければ gone。切り替えの途中・停止の間・作業の途中・選択肢を出している間は待つ */
  const commandTerminalOf = async (notice: SessionNotice | undefined, awaited: boolean): Promise<CommandSituation["terminal"]> => {
    if (status.paused || !readings.collectorOk) return "wait";
    if (notice === undefined) return awaited ? "wait" : "gone";
    if (notice.role !== "organizer" || !isSessionContainer(notice.containerId) || notice.process === undefined) return "gone";
    if (notice.working === true || notices.waiting("organizer").has(notice.containerId)) return "wait";
    return await jobs.command_terminal({ session_id: notice.containerId });
  };
  const reportCommand = (input_id: string, result: Omit<InputResult, "input_id">): void => void commandReports.set(input_id, { input_id, ...result });
  /** claimed を記した命令を、もう一度端末を見てから 1 度だけ打つ。打てなければ渡す前に戻す */
  const typeClaimed = async (input: MachineInput, parsed: ParsedCommand, notice: SessionNotice | undefined): Promise<void> => {
    claimedCommands.delete(input.input_id);
    const again = await commandTerminalOf(notice, false);
    if (notice === undefined || again === "gone" || again === "draft") return reportCommand(input.input_id, { state: "failed", failure: "not_delivered" });
    const result = again === "ready" ? await jobs.type_command({ ...conversationOf(notice), line: commandLineOf(parsed) }) : "busy";
    if (result === "typed" || result === "half") typedCommands.set(input.input_id, { command: parsed.command, at: now(), sessionId: notice.sessionId });
    if (result === "typed") return;
    reportCommand(input.input_id, result === "half" ? { state: "failed", failure: "unconfirmed" } : { state: "pending" });
    log("command_not_typed", { ...placeOf(input), reason: result });
  };
  /** 受け取った許す命令を、端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」）。結果は次に返す */
  const typeCommands = async (): Promise<void> => {
    const view = relayed.view(now());
    // 返していない結果のある入力は、返すまで次へ進めない
    for (const input of inputs.filter((i) => i.command === true && (commandReports.get(i.input_id)?.state ?? i.state) === i.state)) {
      // 受けた文をそのまま打たず、許す命令の形に読めたものだけを組み直して打つ
      const parsed = input.answers.length === 1 ? parseBuiltinCommand(input.answers[0] ?? "") : null;
      if (parsed === null) {
        reportCommand(input.input_id, { state: "failed", failure: "not_delivered" });
        continue;
      }
      const typed = typedCommands.get(input.input_id);
      const target = { ...input, session_id: typed?.sessionId ?? view.currentOf(input) };
      const notice = reportedAll().find((n) => n.containerId === target.container_id && n.sessionId === target.session_id && !isGone(n));
      const step = commandStep(input, {
        terminal: input.state === "pending" ? await commandTerminalOf(notice, view.awaited(target)) : "wait",
        claimed: claimedCommands.has(input.input_id),
        typed,
        compactedAt: compactedAt.get(keyOf(target.container_id, target.session_id)),
        clearedAt: organizerStartedAfter(target.container_id, target.session_id),
        now: now(),
      });
      if (step.kind === "report") {
        reportCommand(input.input_id, step.result);
        if (step.result.state === "claimed") claimedCommands.add(input.input_id);
      } else if (step.kind === "type") await typeClaimed(input, parsed, notice);
    }
  };

  /** フロントからの入力を受け取る。前に受け取った分は、サーバーの今の値で置き換える（取り下げた入力は消える） */
  const doInputs = async (): Promise<Step> => {
    inputsDue = false;
    const { data, failed } = await exchange("inputs", "local_inputs/list", { messages: true, interrupts: true, origins: true, commands: true, session_messages: true, acceptance_tests: true }, inputsResponse);
    if (failed !== null) {
      // 拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      inputsDue = failed.kind !== "rejected";
      return handleFailure(failed);
    }
    inputs = data.inputs;
    ownerName = data.owner_name ?? null;
    onTouched(inputs.map((i) => i.container_id));
    return await finish(null);
  };

  /** 会話へ渡せなかった文を、診断のログに残す。文の中身は書かない */
  const logUndelivered = (input: MachineInput): void => {
    const fields = { ...placeOf(input), ...(input.origin === undefined ? {} : { origin: input.origin }) };
    if (lostMessages.has(input.input_id)) return log("message_not_landed", fields);
    const reason = isRefused(input) ? "input_off" : messageImages.failed(input.input_id) ? "image_not_placed" : "conversation_closed";
    log("message_not_delivered", { ...fields, reason });
  };

  /** 入力の結果を返す。claimed を記せた入力は手元へ渡し、確定した入力と、もう渡せない入力は片付ける */
  const doResults = async (): Promise<Step> => {
    const results: InputResult[] = inputPlan().results.slice(0, INPUT_BATCH_MAX);
    const sent = new Set<string>(results.map(({ input_id }) => input_id));
    const sessions = inputs.filter((i) => sent.has(i.input_id)).map((i) => i.container_id);
    const { data, failed } = await exchange("results", "local_input_results/create", { results }, inputResultsResponse, sessions);
    if (data?.results.length !== results.length) {
      if (failed?.kind === "rejected") inputs = [];
      return handleFailure(failed ?? UNREADABLE);
    }
    const ended = new Set<string>();
    const failedIds = new Set(results.flatMap(({ input_id, state }) => (state === "failed" ? [input_id] : [])));
    for (const [index, { input_id, state }] of results.entries()) {
      if ((state === "claimed" || state === "pending") && data.results[index] === "recorded") inputs = inputs.map((i) => (i.input_id === input_id ? { ...i, state } : i));
      else ended.add(input_id);
    }
    const closed = inputs.filter((i) => ended.has(i.input_id));
    inputs = inputs.filter((i) => !ended.has(i.input_id));
    for (const input of closed) {
      placedInputs.delete(input.input_id);
      if (interrupted.delete(input.input_id)) continue;
      if (input.command === true) {
        claimedCommands.delete(input.input_id);
        typedCommands.delete(input.input_id);
        commandReports.delete(input.input_id);
        // サーバーは会話の文と命令を 1 つずつ返すので、待っている次の文を受け取りに行く
        inputsDue = true;
        continue;
      }
      const { question_id } = input;
      if (question_id === null) {
        if (failedIds.has(input.input_id)) logUndelivered(input);
        lostMessages.delete(input.input_id);
        cancelledMessages.delete(input.input_id);
        handedSince.delete(input.input_id);
        messageImages.forget(input.input_id);
        // 中継が切り替えた会話への文は、続きの会話へ渡している
        const holder = readings.messageStates.find((s) => s.container_id === input.container_id && (s.handed === input.input_id || s.message === input.input_id));
        await putMessageAt({ ...input, session_id: holder?.session_id ?? input.session_id }, null);
        // サーバーは会話の文を 1 つずつ返すので、待っている次の文を受け取りに行く
        inputsDue = true;
        continue;
      }
      // 同じ問いに、結果をまだ返していない入力が残る間は、その判断に使うファイルを消さない
      if (!inputs.some((i) => i.container_id === input.container_id && i.session_id === input.session_id && i.question_id === question_id)) await putAnswerAt({ ...input, question_id }, null);
    }
    await afterOk();
    return {};
  };

  return {
    /** 会話の一覧を読み直した */
    scanned: (reported: readonly SessionNotice[]): void => relayed.update(reported, readings.messageStates, now()),
    noteHanded,
    /** 次の間隔を待たずに、入力を受け取りに行く */
    ask: (): void => {
      inputsDue = true;
    },
    /** 受け取ってある入力を、会話へ渡す */
    deliver: async (): Promise<void> => {
      await interruptResponses();
      if (muted || status.paused) return;
      await typeCommands();
      await placeInputs();
    },
    area: {
      steps: { inputs: doInputs, results: doResults },
      due: () => ({ inputsDue, resultsDue: inputPlan().results.length > 0 }),
      heard: (response) => {
        if (response.has_inputs === true) inputsDue = true;
      },
      woken: (type) => {
        if (type === "input") inputsDue = true;
      },
    } satisfies RunArea as RunArea,
  };
}
