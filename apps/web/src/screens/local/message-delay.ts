import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { isResting } from "./machine-rest.ts";

// 送った文が PC の Claude Code に届かないときに出す理由（docs/nd-factory/detail/local-conversation.md の「届かない理由」）

/** 届くまでの時間の目安（ミリ秒）。会話が指示待ちなら、この間に届く */
const DELIVERY_TARGET_MS = 10_000;

type Reasoned = {
  machine: Pick<ListRow<"machines.list">, "state" | "paused" | "stop"> | null;
  session: Pick<ListRow<"local_sessions.list">, "state" | "open_questions"> | null;
  // セッションの一時停止で、再開まで待たせているか
  held: boolean;
};

/** 会話に文が届いていない理由。当てはまるもののうち、先に片付けないと届かないものを先に出す */
export function delayReasonOf({ machine, session, held }: Reasoned): MessageKey {
  const state = session?.state ?? null;
  if (machine !== null && isResting(machine)) return "local.message.delay.resting";
  if (machine !== null && machine.state !== "online") return "local.message.delay.offline";
  if (machine?.paused === true) return "local.message.delay.paused";
  if (held) return "local.control.paused.held";
  // `ndf ask` の質問（答えられる問いの ID が無い）を待つ間は、会話が続く。質問への回答を待たずに渡る
  if (state?.kind === "asking") return (session?.open_questions ?? []).length > 0 ? "local.message.delay.asking" : "local.message.delay.asked";
  if (state?.terminal_waiting === true) return "local.message.delay.terminal";
  if (state?.kind === "working") return "local.message.delay.working";
  return state?.kind === "waiting" ? "local.message.delay.waiting" : "local.message.delay.unknown";
}

// PC につながらないか、人が止めている間の理由。これらを片付けるまで、端末の様子は変わっても分からない
const BLOCKED_FIRST: ReadonlySet<MessageKey> = new Set(["local.message.delay.resting", "local.message.delay.offline", "local.message.delay.paused", "local.control.paused.held"]);

type Input = Pick<ListRow<"local_inputs.list">, "state" | "held" | "cause">;

/** 端末に書きかけの文があるので待たせている入力か（docs/nd-factory/detail/machine-messages.md の「文を待たせる理由」） */
export const isHeldByDraft = ({ state, held }: Input): boolean => state === "pending" && held?.reason === "terminal_draft";

/** nd ランタイムか API が知らせた、その文だけの理由と次にすること。待っている間は書きかけの文、渡せなかった後は待つ上限。無ければ null */
export function ownReasonOf(input: Input, delayReason: MessageKey): MessageKey | null {
  if (input.state === "failed" && input.cause === "wait_expired") return "local.message.expired";
  return isHeldByDraft(input) && !BLOCKED_FIRST.has(delayReason) ? "local.message.delay.draft" : null;
}

/** 目安の時間を過ぎても渡っていないか */
export const isDelayed = (input: Pick<ListRow<"local_inputs.list">, "state" | "created_at">, now: number): boolean =>
  (input.state === "pending" || input.state === "claimed") && now - Date.parse(input.created_at) > DELIVERY_TARGET_MS;
