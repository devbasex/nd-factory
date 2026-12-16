import type { MessageKey } from "../../i18n/translate.ts";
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
  return now - Date.parse(last.created_at) < RESULT_SHOWN_MS ? RESULTS[last.state] : null;
}
