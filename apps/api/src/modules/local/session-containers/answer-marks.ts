import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { isRestarting } from "../session-restarts.ts";
import { patched } from "./rows.ts";

/**
 * 停止の指示の後に人の回答が渡ったとき、止まった後に再開する印を付ける書き込み（#3834。docs/nd-factory/detail/machine-messages.md の「止まっているセッションへの文」）。
 * 支度の間の会話は、受け取った回答を引継ぎ文書に書くだけで止まるので、再開しないと答えた作業が始まらない。answeredAt は回答した時刻で、もう一度「停止」を押す前の回答では付けない。
 * 停止の指示の後でないか、再起動の途中（自分で再開する）か、別の PC へ移す準備の途中か、もう付いていれば空
 */
export function passedAnswerWrites(row: SessionContainerRow, answeredAt: string, now: string): TransactItem[] {
  const isStopRequested = (row.state === "stopping" && !isRestarting(row)) || (row.state === "stopped" && row.instruction === null);
  if (!isStopRequested || row.moving_to !== undefined || row.resume_answered_at !== undefined || answeredAt <= (row.resume_declined_at ?? "")) return [];
  return [patched(row, { resume_answered_at: now }, now)];
}
