import { createClock } from "@nd-factory/core/clock";
import { newId } from "@nd-factory/core/ids";
import { type CollectorContext, messageOnce } from "../collect.ts";
import type { Notices } from "./notices.ts";

/** セッションのオーガナイザーの会話へ文を置く。置けなければ偽。置いた文の ID はサーバーの入力に無いので、フロントの文の受け渡しに混ざらない */
export function createOrganizerSender(collector: CollectorContext, notices: Pick<Notices, "lastOrganizerOf">): (sessionId: string, text: string) => Promise<boolean> {
  const ids = createClock();
  return async (sessionId, text) => {
    const organizer = notices.lastOrganizerOf(sessionId);
    if (organizer === undefined) return false;
    const inputId = newId("inp", ids);
    const state = await messageOnce(collector, { container_id: sessionId, session_id: organizer.session.session_id }, { input_id: inputId, text });
    return state !== null && (state.message === inputId || state.handed === inputId);
  };
}
