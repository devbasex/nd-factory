import type { MessageState } from "@nd-factory/contracts/machine-endpoint";
import type { ConversationView } from "./messages.ts";
import type { SessionNotice } from "./sessions.ts";

// 中継（ndf relay）が会話を切り替えている間と、その後の、画面の文の渡し先を決める部分。
// 前の会話が閉じてから続きの会話が文を受けられるまでには間がある。その間の文を、渡せなかったことにしない

/** 中継の子の会話が文を受けられなくなってから、続きを待つ長さ（ミリ秒）。切り替えの間にプラグインの更新が入ると、数分かかる */
export const SWITCH_WAIT_MS = 300_000;

type Relayed = Pick<SessionNotice, "containerId" | "sessionId" | "startedAt"> & { continues: readonly string[]; present: boolean; closedAtMs: number | null };

export type RelayedSessions = {
  /** 読めた会話と、文の受け渡しの状態を取り込む */
  update: (notices: readonly SessionNotice[], states: readonly (MessageState & { container_id: string })[], nowMs: number) => void;
  view: (nowMs: number) => Pick<ConversationView, "currentOf" | "switching">;
};

/** 中継の子の会話だけを覚える（メモリ）。消えた会話は、続きを待つ間だけ残す */
export function createRelayedSessions(): RelayedSessions {
  let known: readonly Relayed[] = [];
  const isSame = (a: Pick<Relayed, "containerId" | "sessionId">, b: Pick<Relayed, "containerId" | "sessionId">): boolean => a.containerId === b.containerId && a.sessionId === b.sessionId;
  const waits = ({ closedAtMs }: Relayed, nowMs: number): boolean => closedAtMs !== null && nowMs - closedAtMs < SWITCH_WAIT_MS;
  return {
    update: (notices, states, nowMs) => {
      const present = notices.flatMap(({ containerId, sessionId, startedAt, continues }) => (continues === undefined ? [] : [{ containerId, sessionId, startedAt, continues, present: true, closedAtMs: null }]));
      const gone = known.filter((one) => !present.some((now) => isSame(one, now))).map((one) => ({ ...one, present: false }));
      known = [...gone, ...present]
        .map((one): Relayed => {
          const open = one.present && states.some((s) => s.container_id === one.containerId && s.session_id === one.sessionId && s.phase !== "closed");
          return { ...one, closedAtMs: open ? null : (known.find((before) => isSame(before, one))?.closedAtMs ?? nowMs) };
        })
        .filter((one) => one.present || waits(one, nowMs));
    },
    view: (nowMs) => ({
      currentOf: ({ container_id, session_id }) =>
        known.filter((one) => one.containerId === container_id && one.continues.includes(session_id)).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.sessionId ?? session_id,
      switching: ({ container_id, session_id }) => known.some((one) => one.containerId === container_id && one.sessionId === session_id && waits(one, nowMs)),
    }),
  };
}
