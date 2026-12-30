import type { MessageKey } from "../../i18n/translate.ts";
import { waitingPath } from "../frame/bell-items.ts";
import { answerablesOf } from "./approval-panel.tsx";
import { isAsked } from "./chunks.ts";
import { isExtending } from "./context-extension.tsx";
import { isContextFull } from "./context-limit.tsx";
import { sentTextOf } from "./local-session-inputs.ts";
import { isMidTurn } from "./local-session-sending.ts";
import type { Talk } from "./local-session-talk.ts";
import type { SessionRow } from "./local-session-types.ts";
import { handedStopOf } from "./response-stop.ts";
import { hasMoving, queueCounts } from "./queue-view.ts";
import { type Activity, activityOf, type ActivitySource } from "./session-activity.ts";
import { isSessionStopped } from "./session-head.tsx";
import { currentConversation, isContainerStopped, isFrozen, isHalted, listStateOf } from "./session-list.ts";

// 読み終えた会話の、見出し・入力欄の上の 1 行・答える所に出す状態

/** 見出しの状態と、同じセッションで動いている別の会話。枠の一覧と同じ決め方にする */
function headStateOf(talk: Talk, session: SessionRow) {
  const { container, refused, stopped, isSession, ids, queue } = talk;
  const { machine } = talk.read;
  // 同じコンテナの前の会話には、コンテナとキューの動きを当てない
  const current = currentConversation(talk.place.feed.rows.map(({ row }) => row), session);
  const isCurrent = current === null || current.session_id === ids.session_id;
  const containerStopped = isContainerStopped({ places: machine?.places ?? [] }, session, container);
  // 会話が終わっていても、コンテナが動いていれば、中の実行は進んでいる
  const halted = container === null ? containerStopped : isHalted(container);
  const listed = listStateOf(session, {
    containerStopped,
    container: isCurrent ? container : null,
    queueRunning: hasMoving(queueCounts(queue.queue, halted || queue.beforeResume)),
    refused,
  });
  // つながりを見分けられなかった切り替えの、前の会話。同じセッションで別の会話が動いているので、止まったものとして再開を勧めない
  const isReplaced = isSession && stopped && session.role === "organizer" && !isCurrent;
  const running = isReplaced && current !== null && !isSessionStopped(machine, current, container) ? current : null;
  return { isCurrent, halted, listed, running };
}

/** この会話で人を待っているもの。承認はこのページが読んだもの、ほかの種類は枠の一覧と同じ値を使う */
const waitingItemsOf = ({ place, ids }: Talk) =>
  (place.feed.bell ?? []).filter(
    ({ place: at, about }) => about.type !== "approval" && at !== null && at.machine_id === ids.machine_id && at.container_id === ids.container_id && at.session_id === ids.session_id,
  );

/** この会話の答える所。フロントから送信も回答もできない会話では、ここへ進んでも答えられないので出さない */
function answerPlaces({ refused, approvals }: Talk, session: SessionRow, waitingItems: ReturnType<typeof waitingItemsOf>, activity: Activity | null): ReturnType<typeof answerablesOf> {
  if (refused) return [];
  const listed = answerablesOf(approvals.waiting, waitingItems);
  // 枠の一覧をまだ読めていなくても、会話の状態で待っていると分かれば、一覧を開けるようにする
  return listed.length === 0 && activity?.kind === "asking" ? [{ path: waitingPath(), approval: session.state?.terminal_waiting === true }] : listed;
}

/** 入力欄から止められるもの。渡し始めた後の文があれば、その文の止め方を先にする */
function stopsOf(talk: Talk, session: SessionRow, activity: Activity | null, now: number) {
  const { inputs, landedAt, cancelsHanded, cancelHanded, stopResponse } = talk.writing;
  const kind = activity?.kind;
  // 応答を止められるのは、nd ランタイムが端末を動かしている会話だけ
  const stop = talk.isSession && (kind === "thinking" || kind === "tool") ? stopResponse : null;
  const handed = cancelsHanded ? handedStopOf(inputs, landedAt, session.state, now) : null;
  if (handed === null) return { cancelHanded: null, stop };
  const cancelLast = () => cancelHanded(handed.input.input_id, sentTextOf(handed.input) ?? { text: "", images: 0 });
  if (handed.kind === "cancel") return { cancelHanded: cancelLast, stop };
  // 回答を待っている間と、つながっていない間は、応答を止めない
  return { cancelHanded: null, stop: kind === "asking" || kind === "disconnected" ? stop : cancelLast };
}

/** コンテキストの上限に達し、ここから続けられないか。延長の答えを待つ間は、引継ぎのほかの操作は止まっていない */
function isFull({ isSession, container, stopped }: Talk, session: SessionRow, isCurrent: boolean, now: number): boolean {
  const extending = isSession && container !== null && isExtending(container, now);
  return !stopped && !extending && isCurrent && session.state?.kind !== "ended" && isContextFull(session);
}

/** 人がまだ何も頼んでいない会話か。前の部分があれば、そこに人の発言があるので偽にする */
function isUnasked({ read, place, refused, stopped }: Talk, session: SessionRow): boolean {
  const { transcript } = read;
  // 読み込んだ範囲より前に、まだ読んでいないか期限で消えた部分があるか。1 行も受け取っていない会話の transcript.hasOlder は、頭から読めていないだけなので数えない
  const hidesEarlier = read.olderMore || (transcript.oldestSeq !== null && transcript.hasOlder) || place.expired;
  return session.role === "organizer" && !refused && !stopped && !transcript.failed && !hidesEarlier && !isAsked(transcript.units);
}

/** シナリオを今は始められない理由 */
export function scenariosBlockedOf({ stopped, refused, online }: Talk, session: SessionRow): MessageKey | null {
  if (stopped || refused) return "screens.mission.blocked.stopped";
  if (!online) return "screens.mission.blocked.offline";
  return isMidTurn(session) ? "screens.mission.blocked.working" : null;
}

export type TalkState = ReturnType<typeof talkStateOf>;

export function talkStateOf(talk: Talk, session: SessionRow) {
  const { online, queue, approvals } = talk;
  const { machine, transcript } = talk.read;
  const now = talk.io.clock.epochMs();
  const { isCurrent, halted, listed, running } = headStateOf(talk, session);
  const waitingItems = waitingItemsOf(talk);
  const behind = transcript.trimmedAfter !== null;
  const activitySource: ActivitySource = {
    online,
    machine,
    session,
    // 凍った会話は、動いているとも、つながっていないとも言わない
    stopped: halted || (talk.container !== null && isFrozen(talk.container)),
    queue: isCurrent && !queue.beforeResume ? queue.queue : null,
    approvalsWaiting: approvals.waiting.length > 0,
    units: behind ? [] : transcript.units,
  };
  const activity = activityOf(activitySource, now);
  const full = isFull(talk, session, isCurrent, now);
  return {
    session,
    // 同じコンテナの今の会話か。前の会話へは送らせない
    isCurrent,
    running,
    // キューを、止まったときのまま（中断）出すか
    queueHalted: halted || queue.beforeResume,
    halted,
    state: waitingItems.length > 0 && listed !== "paused" ? ("attention" as const) : listed,
    behind,
    activitySource,
    answerables: answerPlaces(talk, session, waitingItems, activity),
    stops: stopsOf(talk, session, activity, now),
    full,
    // PC がオフラインになれば、入力欄の上の 1 行がそう言うか。言うなら、同じことをトーストにしない
    saysOffline: !full && machine !== null && activityOf({ ...activitySource, machine: { ...machine, state: "offline" } }, now)?.kind === "disconnected",
    fresh: isUnasked(talk, session),
  };
}
