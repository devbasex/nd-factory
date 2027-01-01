import { FRONT_TARGETS, type FrontSeen, type FrontView } from "@nd-factory/contracts/front-check";
import { FRONT_UNSETTLED_MAX, type HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer, type LocalInputRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import { isFrontAsk } from "./front-asks.ts";
import { isWaitingNotice, readInputs } from "./inputs.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、会話の文と問いへの答えの側の読み手。行は書かない

const talkOf = ({ container_id, session_id }: LocalInputRow): string => `${container_id}#${session_id}`;
const isMessage = (row: LocalInputRow): boolean => row.question_id === null;
const isOpen = (row: LocalInputRow): boolean => row.state === "pending" || row.state === "claimed";

/** nd ランタイムが受け取って結果を返していない文の ID と、行の状態を比べる。応答の停止は、渡す長さが短く文でもないので照らさない */
export async function frontInputs(db: Db, machineId: string, unsettled: HeartbeatRequest["front_unsettled"], nowMs: number): Promise<FrontView> {
  const { talk: target } = FRONT_TARGETS;
  if (unsettled === undefined) return { target, seen: [], isUnread: () => true };
  const held = new Set<string>(unsettled.inputs);
  // 上限まで載っていれば、載っていない文も持っているかもしれない
  const isCut = unsettled.inputs.length >= FRONT_UNSETTLED_MAX;
  // 会話の文は 1 つずつ渡すので、同じ会話の前の文が終わるまでは待つのが正しい
  const busy = new Set<string>();
  const reasonOf = (row: LocalInputRow): string | null => {
    const isHeld = held.has(row.input_id);
    if (row.state === "pending") return row.held !== undefined || isWaitingNotice(row) || (isMessage(row) && busy.has(talkOf(row))) ? "talk_held" : "undelivered";
    // 両側とも渡している途中とする間は、会話が受け取るのを待っている
    if (row.state === "claimed") return isHeld || isCut ? "talk_held" : "result_missing";
    return isHeld ? "result_missing" : null;
  };
  const seen: FrontSeen[] = [];
  for (const row of await readInputs(db, machineId, nowMs)) {
    if (row.interrupt === true || !isSessionContainer(row.container_id)) continue;
    const reason = reasonOf(row);
    // 照らしが自分で頼んだ文は、期限で持ち主への知らせに進む。数えると、頼みについての頼みが続く
    if (reason !== null && !isFrontAsk(row)) seen.push({ ref: row.input_id, session_id: row.container_id as FrontSeen["session_id"], reason });
    if (isMessage(row) && isOpen(row) && !isWaitingNotice(row)) busy.add(talkOf(row));
  }
  return { target, seen, isUnread: () => false };
}
