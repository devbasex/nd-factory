import { type InputHeld, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { isResting } from "./machine-rest.ts";
import { failedStateOf, isStarting } from "./session-list.ts";

// 送った文が PC の Claude Code に届かないときに出す理由（docs/nd-factory/detail/local-conversation.md の「届かない理由」）と、停止中の会話で欄に添える案内

/** 届くまでの時間の目安（ミリ秒）。会話が指示待ちなら、この間に届く */
const DELIVERY_TARGET_MS = 10_000;

type Reasoned = {
  machine: Pick<ListRow<"machines.list">, "state" | "paused" | "stop"> | null;
  session: Pick<ListRow<"local_sessions.list">, "state" | "open_questions"> | null;
  // セッションの一時停止で、再開まで待たせているか
  held: boolean;
};

/** PC の不在か一時停止で、どの文も渡らない理由。無ければ null */
export function blockReasonOf({ machine, held }: Pick<Reasoned, "machine" | "held">): MessageKey | null {
  if (machine !== null && isResting(machine)) return "local.message.delay.resting";
  if (machine !== null && machine.state !== "online") return "local.message.delay.offline";
  if (machine?.paused === true) return "local.message.delay.paused";
  return held ? "local.control.paused.held" : null;
}

/** 会話に文が届いていない理由。当てはまるもののうち、先に片付けないと届かないものを先に出す */
export function delayReasonOf({ machine, session, held }: Reasoned): MessageKey {
  const block = blockReasonOf({ machine, held });
  if (block !== null) return block;
  const state = session?.state ?? null;
  // `ndf ask` の質問（答えられる問いの ID が無い）を待つ間は、会話が続く。質問への回答を待たずに渡る
  if (state?.kind === "asking") return (session?.open_questions ?? []).length > 0 ? "local.message.delay.asking" : "local.message.delay.asked";
  if (state?.terminal_waiting === true) return "local.message.delay.terminal";
  if (state?.kind === "working") return "local.message.delay.working";
  return state?.kind === "waiting" ? "local.message.delay.waiting" : "local.message.delay.unknown";
}

/** 目安の時間を過ぎても渡っていないか */
export const isDelayed = (input: Pick<ListRow<"local_inputs.list">, "state" | "created_at">, now: number): boolean =>
  (input.state === "pending" || input.state === "claimed") && now - Date.parse(input.created_at) > DELIVERY_TARGET_MS;

type Input = Pick<ListRow<"local_inputs.list">, "state" | "held" | "failure" | "cause">;
type Container = Pick<ListRow<"session_containers.list">, "state" | "problem">;

/** 端末に書きかけの文があるので待たせている入力か（docs/nd-factory/detail/machine-messages.md の「文を待たせる理由」） */
export const isHeldByDraft = ({ state, held }: Pick<Input, "state" | "held">): boolean => state === "pending" && held?.reason === "terminal_draft";

/** 待たせている理由を決めるときに、文のほかに見るもの。block は blockReasonOf の、refusal は refusalOf の結果 */
export type WaitFacts = { block: MessageKey | null; refusal: MessageKey | null };

const HELD_KEYS: Record<InputHeld["reason"], MessageKey> = {
  conversation_waking: "local.message.held.conversation_waking",
  terminal_draft: "local.message.held.terminal_draft",
  terminal_choice: "local.message.held.terminal_choice",
  session_resuming: "local.message.held.session_resuming",
  session_stopped: "local.message.held.session_stopped",
  resume_refused: "local.message.held.resume_refused",
};

/** API が返した、文を待たせている理由（held）。返していなければ null。PC の不在と一時停止は、片付けないとほかの理由が無くなっても渡らないので先に出す */
export function heldReasonOf({ state, held }: Input, { block, refusal }: WaitFacts): MessageKey | null {
  if (state !== "pending" || held === undefined) return null;
  return block ?? (held.reason === "resume_refused" ? refusal : null) ?? HELD_KEYS[held.reason];
}

/** 自動の再開が断られた、詳しい理由。断られていないか、理由の文が無ければ null */
export function refusalOf(container: Container | null): MessageKey | null {
  if (container?.problem?.code !== "resume_refused") return null;
  const { text } = container.problem;
  // 再開の照らしでは、渡していたシークレットかクラウドの証明を渡せないこと
  if (text === "state_mismatch") return "local.message.held.secrets_missing";
  const key = reasonKey(text);
  return key === "errors.reason.unknown" ? null : key;
}

/** 渡せなかった文の、何で止まったか（cause）。届いていないと確かで、理由が分かるときだけ返し、ほかは null。question_closed は質問への回答だけに付き、質問のカードが出す */
export const causeReasonOf = ({ state, failure, cause }: Input): MessageKey | null =>
  state === "failed" && failure === "not_delivered" && cause !== undefined && cause !== "question_closed" ? `local.message.cause.${cause}` : null;

/** コンテナは動いているが Claude Code だけが終わったと、文を待たせている理由から分かるか。フロントから再開できる */
export const isClaudeEnded = (container: Container | null, inputs: readonly Input[]): boolean =>
  container?.state === "running" && inputs.some(({ state, held }) => state === "pending" && (held?.reason === "session_stopped" || held?.reason === "resume_refused"));

/** 停止中の会話で、入力欄に添える案内。欄から送っても渡らないセッション（消えた・削除している・移した・止めるのに失敗した）なら null で、欄を出さない */
export function stoppedNoteOf(container: Container | null, inputs: readonly Input[]): MessageKey | null {
  if (container === null || container.state === "deleting" || container.state === "moved" || failedStateOf(container) === "stopFailed") return null;
  if (isStarting(container)) return "local.message.held.session_resuming";
  // 再開を断られた後は、送るだけでは再開しない。コンテナが動いている間も、再開するかは nd ランタイムの版で違う
  const refused = inputs.some(({ state, held }) => state === "pending" && held?.reason === "resume_refused");
  return refused || !STOPPED_CONTAINER_STATES.includes(container.state) ? "local.message.stopped" : "local.message.stoppedSend";
}
