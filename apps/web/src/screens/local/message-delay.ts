import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// 送った文が PC の Claude Code に届かないときに出す理由（docs/nd-factory/detail/local-conversation.md の「届かない理由」）

/** 届くまでの時間の目安（ミリ秒）。会話が待機中なら、この間に届く */
export const DELIVERY_TARGET_MS = 10_000;

/** 会話に文が届いていない理由。当てはまるもののうち、先に片付けないと届かないものを先に出す */
export function delayReasonOf(machine: Pick<ListRow<"machines.list">, "state" | "paused"> | null, state: ListRow<"local_sessions.list">["state"]): MessageKey {
  if (machine !== null && machine.state !== "online") return "local.message.delay.offline";
  if (machine?.paused === true) return "local.message.delay.paused";
  if (state?.kind === "asking") return "local.message.delay.asking";
  if (state?.terminal_waiting === true) return "local.message.delay.terminal";
  if (state?.kind === "working") return "local.message.delay.working";
  return state?.kind === "waiting" ? "local.message.delay.waiting" : "local.message.delay.unknown";
}

/** 目安の時間を過ぎても渡っていないか */
export const isDelayed = (input: Pick<ListRow<"local_inputs.list">, "state" | "created_at">, now: number): boolean =>
  (input.state === "pending" || input.state === "claimed") && now - Date.parse(input.created_at) > DELIVERY_TARGET_MS;
