import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import type { SessionNotice } from "../sessions.ts";

// 受け取ったフロントからの入力の今の値と、その指し方。種類ごとの扱い（input-commands.ts・input-messages.ts・input-interrupts.ts）が共に使う

/** 書き換えるのは、受け取り・結果の送信（inputs.ts）と、行えなかった応答の停止の片付け（input-interrupts.ts）だけ */
export type ReceivedInputs = {
  list: readonly MachineInput[];
  /** 文の頭に添える持ち主の呼び名 */
  ownerName: string | null;
  /** 次の間隔を待たずに、入力を受け取りに行くか */
  due: boolean;
};

/** 取り消しを頼まれた文か命令の扱い。会話に渡る前に外せば withdrawn、渡っていれば、渡った会話の ID */
export type Cancelled = "withdrawn" | { readonly handedTo: string };

/** 端末の仕事に渡す、会話の指し方 */
export const conversationOf = ({ containerId, sessionId, process }: SessionNotice) => ({ session_id: containerId, conversation_id: sessionId, process: process ?? null });

/** ログに書く、入力の先のセッションと会話 */
export const placeOf = ({ container_id, session_id }: MachineInput): { session_id: string; conversation_id: string } => ({ session_id: container_id, conversation_id: session_id });
