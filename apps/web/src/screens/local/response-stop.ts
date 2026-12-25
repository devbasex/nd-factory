import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { isMessage } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";

// 応答の停止の、今の様子（docs/nd-factory/detail/local-conversation.md の「送信の取り下げと応答の停止」）

/** 停止の結果を出しておく時間（ミリ秒）。停止を渡せる長さ（90 秒）の後も、読む時間を残す */
const RESULT_SHOWN_MS = 120_000;

const RESULTS = { delivered: "local.message.responseStopped", failed: "local.message.responseEnded", withdrawn: "local.message.notStopped" } as const;

/** 最後に送ったものが応答の停止なら、止めている途中か、その結果。後から文か答えを送ったか、時間がたてば null */
export function responseStopOf(inputs: readonly LocalInput[], now: number): "stopping" | MessageKey | null {
  const last = inputs.at(-1);
  if (last?.interrupt !== true) return null;
  if (last.state === "pending" || last.state === "claimed") return "stopping";
  if (now - Date.parse(last.created_at) >= RESULT_SHOWN_MS) return null;
  if (last.message_id !== undefined && last.state === "failed") return "local.message.alreadyAnswered";
  return inputs.some((input) => input.input_id === last.message_id && input.state === "withdrawn") ? "local.message.withdrawn" : RESULTS[last.state];
}

/** 文が会話に載ってから、作業の印が付くまでの、時刻のずれ（ミリ秒）。どちらも PC の時計で付く */
const START_MARGIN_MS = 5_000;
/** 渡った文の応答が始まったと、フロントに届くのを待つ長さ（ミリ秒） */
const START_SHOWN_MS = 30_000;

/** 渡し始めた後の文の止め方。cancel は会話に渡る前なら文だけを取り消し、stop はその文を読んだ応答を止める */
export type HandedStop = { input: LocalInput; kind: "cancel" | "stop" };

/**
 * 最後に送った文が PC へ渡し始めた後なら、その止め方。渡っていないか、その文を読んだ応答が終わったか止めた後なら null。
 * landedAt は、会話に載った文の、会話ログの時刻（時刻の無い行は null）。会話にまだ見えない文は引けない。
 * 応答が始まったとフロントに届くまでの間も止められるよう、会話の状態がその文より前に確かめたものなら、これから始まるとみなす
 */
export function handedStopOf(inputs: readonly LocalInput[], landedAt: ReadonlyMap<string, string | null>, state: ListRow<"local_sessions.list">["state"], now: number): HandedStop | null {
  const input = inputs.findLast((one) => isMessage(one) && one.origin !== "secrets_given" && one.state !== "withdrawn");
  if (input === undefined || (input.state !== "claimed" && input.state !== "delivered")) return null;
  const at = landedAt.get(input.input_id);
  if (at === undefined && input.state === "claimed") return { input, kind: "cancel" };
  if (state === null || inputs.some((one) => one.message_id === input.input_id && (one.state === "delivered" || one.state === "failed"))) return null;
  const stop = { input, kind: "stop" } as const;
  const landed = Date.parse(at ?? input.created_at);
  const recent = now - landed < START_SHOWN_MS;
  // 会話のどこに載ったかが分からない間は、送った時刻だけで決める
  const isBefore = (time: string): boolean => at == null || Date.parse(time) <= landed + START_MARGIN_MS;
  if (state.kind === "waiting") return recent && isBefore(state.at) ? stop : null;
  if (state.kind !== "working" || state.since === undefined) return null;
  return isBefore(state.since) && (at != null || recent) ? stop : null;
}
