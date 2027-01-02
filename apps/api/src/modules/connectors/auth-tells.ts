import type { Connector } from "@nd-factory/contracts/connectors";
import { type SessionContainerRow, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readContainers } from "../local/consultations.ts";
import { askConversationWrites, talkOf } from "../local/queue-asks.ts";
import { isMovedAway, readContainerSessions } from "../local/rows.ts";
import { isLive } from "../local/session-givable.ts";
import { type ConnectionApi, wakeMachines } from "../local/wake.ts";
import { readOwnerMachines } from "../machines/rows.ts";

// 認証の依頼に待っているセッションを引き、その会話へ結果を伝える（docs/nd-factory/connector-auth-requests.md の「知らせと片付け」）

/** 会話へ伝えた後に、PC を起こすための口。connections が無ければ起こさず、次の読み出しで届く */
export type TellDeps = { readonly connections?: ConnectionApi; readonly log: Logger };
/** 依頼を片付ける書き込みと、確定した後に PC を起こす続き */
type Told = Pick<HandlerOutput, "writes" | "afterCommit">;

/** 本人のどの PC にあるかによらない、本人のセッション。別の PC へ移した後の古い行は除く */
export async function ownSessions(db: Db, userId: Id<"usr">): Promise<SessionContainerRow[]> {
  const machines = await readOwnerMachines(db, userId);
  const rows = (await Promise.all(machines.map(({ machine_id }) => readContainers(db, machine_id)))).flat();
  return rows.filter((row) => !isMovedAway(row));
}

/** 終わっていないか。一時停止と、始め直す途中（止めている間を含む）は、同じ会話の続きへ戻るので、終わったと数えない */
export const isUnfinished = (session: SessionContainerRow): boolean => isLive(session) || !STOPPED_CONTAINER_STATES.includes(session.state);

export const authenticatedText = ({ ja }: Connector["name"]): string => `${ja} の認証が済みました。続きを進めてください。`;
export const declinedText = ({ ja }: Connector["name"]): string => `${ja} の認証の依頼について: 利用者が、今回は認証しないと答えました。この種類を使わずに進めるか、できないことを伝えてください`;

/** 待っているセッションの会話へ、同じ文を 1 つずつ送る書き込み。終わったセッションと、会話の無いセッションには送らない */
export async function tellWaiting({ connections, log }: TellDeps, { db, clock }: Pick<HandlerContext, "db" | "clock">, userId: Id<"usr">, waiting: readonly { readonly session_id: string }[], text: string): Promise<Told> {
  if (waiting.length === 0) return { writes: [] };
  const ids = new Set(waiting.map(({ session_id }) => session_id));
  const sessions = (await ownSessions(db, userId)).filter((session) => ids.has(session.session_id) && isUnfinished(session));
  const sent = (
    await Promise.all(
      sessions.map(async (session) => {
        const machineId = session.machine_id as Id<"mch">;
        const conversation = talkOf(session, await readContainerSessions(db, machineId, [session.session_id]), clock.epochMs());
        return conversation === null ? [] : [{ machineId, writes: askConversationWrites({ machineId, conversation, text, origin: "connector_auth", clock }) }];
      }),
    )
  ).flat();
  const wake = { log, ...(connections === undefined ? {} : { connections }) };
  return {
    writes: sent.flatMap(({ writes }) => writes),
    afterCommit: async () => {
      await Promise.all([...new Set(sent.map(({ machineId }) => machineId))].map((machineId) => wakeMachines(wake, db, userId, { type: "input", machineId })));
    },
  };
}
