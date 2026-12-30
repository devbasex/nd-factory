import { inputMark } from "@nd-factory/contracts/hook-notice";
import { imageLineOf } from "@nd-factory/contracts/image-lines";
import type { InputResult, MachineInput, MessageState, SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { cancelOnce, type CollectorContext, imageOnce, messageOnce } from "../collect.ts";
import { createMessageImages } from "../message-images.ts";
import { planMessages } from "../messages.ts";
import type { RelayedSessions } from "../relay-switch.ts";
import { terminalRoleOf } from "../terminal.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import { createInputWakes } from "./input-wakes.ts";
import type { Notices } from "./notices.ts";
import type { Readings } from "./readings.ts";
import { type Cancelled, placeOf, type ReceivedInputs } from "./received-inputs.ts";

// 会話へ送る文の入力を、待っている hook へ渡し、会話ログに載ったかを見る

/** hook が受け取った文が、会話ログに載るのを待つ長さ。載るのはふつう 1 秒のうちで、過ぎたら渡せなかったとする */
const LANDING_WAIT_MS = 60_000;

export type InputMessagesDeps = {
  readonly received: ReceivedInputs;
  readonly relayed: RelayedSessions;
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly notices: Notices;
  readonly jobs: Pick<SessionJobs, "terminal_awaits_choice" | "wake_conversation">;
  /** 持ち主が PC で許していない、開発コンテナの会話への入力か */
  readonly isRefused: (input: MachineInput) => boolean;
};

/** hook が受け取ったのに、会話ログに載らないまま待つ長さを過ぎた文を覚える */
function createLandingWatch({ now }: RunBase, { readings, notices, jobs }: Pick<InputMessagesDeps, "readings" | "notices" | "jobs">) {
  /** hook が受け取り、まだ会話ログに載っていない文を、初めて見た時刻と、待つ長さを過ぎたもの（入力の ID） */
  const handedSince = new Map<string, number>();
  const lost = new Set<string>();
  return {
    isLost: (inputId: string): boolean => lost.has(inputId),
    /** 読み直した状態から数える。端末が選択画面で止まっている間は、答えると載るので数え直す */
    note: async (): Promise<void> => {
      for (const { container_id, session_id, handed, landed } of readings.messageStates) {
        if (handed === null || landed === true || lost.has(handed)) continue;
        const since = handedSince.get(handed) ?? now();
        handedSince.set(handed, since);
        if (now() - since < LANDING_WAIT_MS) continue;
        // 答えた直後でまだ載っていないことがあるので、最後のハートビートの前に止まっていたときも数え直す
        const role = terminalRoleOf(readings.reportedAll().find((notice) => notice.containerId === container_id && notice.sessionId === session_id)?.role);
        const blocked = notices.waiting(role).has(container_id) || (isSessionContainer(container_id) && (await jobs.terminal_awaits_choice({ session_id: container_id, role })));
        if (blocked) handedSince.set(handed, now());
        else lost.add(handed);
      }
    },
    forget: (inputId: string): void => {
      lost.delete(inputId);
      handedSince.delete(inputId);
    },
  };
}

export function createInputMessages(base: RunBase, { received, relayed, collector, readings, dev, notices, jobs, isRefused }: InputMessagesDeps) {
  const { log, signal, waker } = base;
  const landing = createLandingWatch(base, { readings, notices, jobs });
  const wakes = createInputWakes(base, { received, relayed, readings, notices, jobs, isRefused });
  /** 渡す前の文を待たせている理由のうち、サービスへ最後に知らせたもの（入力の ID ごと。メモリ） */
  const toldHeld = new Map<string, InputResult["held"]>();
  /** 会話に渡る前に外した文（入力の ID。メモリ）。結果を返すまでの間に、もう一度置かない */
  const cancelled = new Set<string>();
  /** 文に添えた画像の受け取り。取れなければ、入力を受け取り直して、新しい取り出し先で試す */
  const images = createMessageImages({
    place: (input, image) => (dev.relay.knows(input.container_id) ? dev.relay.image(dev.added(), input, image) : imageOnce(collector, input, image)),
    onSettled: (result, input) => {
      if (result === "retry") received.due = true;
      if (result !== "ready") log("message_image_not_placed", { ...placeOf(input), reason: result });
      waker.wake();
    },
    signal,
  });

  /** 会話の切り替えを追う。プロセスの消えた会話はセッションファイルが残っていても数えず、セッションのコンテナなら再開するまで文を待たせる（machine-messages.md の「切り替えと停止の間の文」） */
  const followConversations = async (): Promise<void> => await relayed.update(readings.reportedAll().filter((notice) => !notices.isGone(notice)), readings.messageStates);

  const holderOf = (container_id: string, inputId: string) => readings.messageStates.find((s) => s.container_id === container_id && (s.handed === inputId || s.message === inputId));
  const noteState = (container_id: string, state: MessageState): void => {
    readings.messageStates = [...readings.messageStates.filter((known) => known.container_id !== container_id || known.session_id !== state.session_id), { container_id, ...state }];
  };
  const putAt = async (input: MachineInput, message: SessionMessage | null): Promise<boolean> => {
    const { container_id } = input;
    const state = await (dev.relay.knows(container_id) ? dev.relay.message(dev.added(), input, message) : messageOnce(collector, input, message));
    if (state === null) return false;
    noteState(container_id, state);
    // 一覧を読んだ後に会話が閉じていたら、続きを待ち始める。次に読み直すまで待つと、その前に渡せなかったと返してしまう（#2043）
    if (state.phase === "closed") await followConversations();
    return true;
  };
  /** 会話へ渡せなかった文を、診断のログに残す。文の中身は書かない */
  const logUndelivered = (input: MachineInput, cause: InputResult["cause"]): void => {
    const fields = { ...placeOf(input), ...(input.origin === undefined ? {} : { origin: input.origin }) };
    if (landing.isLost(input.input_id)) return log("message_not_landed", fields);
    const reason = isRefused(input) ? "input_off" : images.failed(input.input_id) ? "image_not_placed" : cause;
    log("message_not_delivered", { ...fields, ...(reason === undefined ? {} : { reason }) });
  };

  return {
    /** 会話の一覧を読み直した */
    followConversations,
    noteHanded: landing.note,
    /** 今の状態を読めた入力 `known` の文のうち、渡すものと、返す結果。添えた画像を渡せないと決まった文は、文だけを渡さずに、届いていないと返す */
    plan: (known: readonly MachineInput[]): { results: InputResult[]; place: MachineInput[] } => {
      const { results, place } = planMessages(known.filter(({ input_id }) => !cancelled.has(input_id)), readings.messageStates, { currentOf: relayed.view().currentOf, closed: wakes.stepOf, toldHeld: (inputId) => toldHeld.get(inputId), lost: landing.isLost });
      const imageless = place.filter(({ input_id }) => images.failed(input_id));
      return { results: [...results, ...imageless.map(({ input_id }): InputResult => ({ input_id, state: "failed", failure: "not_delivered" }))], place: place.filter((input) => !imageless.includes(input)) };
    },
    /** 文を待っている会話のうち、受け取れないものを起こす */
    wake: wakes.run,
    nextAtMs: wakes.nextAtMs,
    /** 渡す前か渡し始めたと、サービスに記した */
    told: ({ input_id, held }: InputResult): void => void toldHeld.set(input_id, held),
    /** 会話に渡る前に外した文の結果 */
    withdrawn: (): InputResult[] => received.list.filter(({ input_id }) => cancelled.has(input_id)).map(({ input_id }) => ({ input_id, state: "withdrawn" })),
    /** claimed を記した文を、待っている hook へ渡す。渡せなければ、次の繰り返しでもう一度試す */
    place: async (messages: readonly MachineInput[]): Promise<void> => {
      for (const input of messages) {
        const paths = images.pathsFor(input);
        if (paths === null) continue;
        // この 1 行の形は、フロントも会話ログから読み分ける。エージェントが組んだ文と別のセッションから届いた文には、人の印を付けない（packages/contracts/src/hook-notice.ts）
        const from = inputMark(received.ownerName, input.origin, input.from_short_id);
        if (!(await putAt(input, { input_id: input.input_id, text: [from, ...input.answers, ...paths.map((path, i) => imageLineOf(i + 1, path))].join("\n") }))) log("message_not_placed", placeOf(input));
      }
    },
    /** 会話に渡る前の文なら外す。確かめられなければ null */
    cancel: async (message: MachineInput): Promise<Cancelled | null> => {
      const { container_id, input_id } = message;
      if (cancelled.has(input_id)) return "withdrawn";
      const state = await cancelOnce(collector, { container_id, session_id: holderOf(container_id, input_id)?.session_id ?? relayed.view().currentOf(message) }, input_id);
      if (state === null) return null;
      noteState(container_id, state);
      if (state.handed === input_id) return { handedTo: state.session_id };
      cancelled.add(input_id);
      return "withdrawn";
    },
    /** 結果を返し終えた文を片付ける */
    close: async (input: MachineInput, result: InputResult | undefined): Promise<void> => {
      if (result?.state === "failed") logUndelivered(input, result.cause);
      toldHeld.delete(input.input_id);
      landing.forget(input.input_id);
      cancelled.delete(input.input_id);
      images.forget(input.input_id);
      // 中継が切り替えた会話への文は、続きの会話へ渡している
      await putAt({ ...input, session_id: holderOf(input.container_id, input.input_id)?.session_id ?? input.session_id }, null);
    },
  };
}
