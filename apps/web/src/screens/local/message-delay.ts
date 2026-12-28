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

/** 目安の時間を過ぎても渡っていないか */
export const isDelayed = (input: Pick<ListRow<"local_inputs.list">, "state" | "created_at">, now: number): boolean =>
  (input.state === "pending" || input.state === "claimed") && now - Date.parse(input.created_at) > DELIVERY_TARGET_MS;
