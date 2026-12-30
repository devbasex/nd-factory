import type { MessageState } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { RelayedMemory } from "@nd-factory/contracts/runtime-channel/sessions";
import type { Conversation, ConversationView } from "./messages.ts";
import type { SessionNotice } from "./sessions.ts";

// 中継（ndf relay）が会話を切り替えている間と、セッションが止まっている間と、その後の、フロントの文の渡し先を決める部分。
// 前の会話が閉じてから続きの会話が文を受けられるまでには間がある。その間の文を、渡せなかったことにしない。
// 続きの見分け（followSwitches）はセッションの仕事で、コンテナの部分が行う。覚えている並びは本体が持って毎回渡すので、行う側が替わっても続きから見分けられる

/** 中継の子の会話が文を受けられなくなってから、起こさずに続きを待つ長さ（ミリ秒）。切り替えの間にプラグインの更新が入ると、数分かかる */
export const SWITCH_WAIT_MS = 300_000;

type Relayed = RelayedMemory["known"][number];

type RelayedView = Pick<ConversationView, "currentOf"> & {
  /** 中継が切り替えている途中で、続きの会話がこれから始まるか */
  readonly switching: (conversation: Conversation) => boolean;
  /** セッションのコンテナに、人が話す会話が 1 つも無いか */
  readonly resting: (containerId: string) => boolean;
  /** 上のどちらかで、文を受ける会話がこれから始まるか */
  readonly awaited: (conversation: Conversation) => boolean;
};

export type RelayedSessions = {
  /** 読めた会話と、文の受け渡しの状態を取り込む */
  update: (notices: readonly SessionNotice[], states: readonly (MessageState & { container_id: string })[]) => Promise<void>;
  view: () => RelayedView;
};

const isSame = (a: Pick<Relayed, "container_id" | "session_id">, b: Pick<Relayed, "container_id" | "session_id">): boolean => a.container_id === b.container_id && a.session_id === b.session_id;
const waits = ({ closed_at }: Relayed, nowMs: number): boolean => closed_at !== null && nowMs - closed_at < SWITCH_WAIT_MS;
/** セッションのコンテナは、人が話す会話が 1 つも無ければ、止まっているか再開の途中とみなし、次の会話が始まるまで待つ */
const isResting = (occupied: readonly string[], containerId: string): boolean => isSessionContainer(containerId) && !occupied.includes(containerId);

/** 覚えている並びに、読めた会話を取り込む。中継の子の会話だけを覚え、消えた会話は、続きを待つ間だけ残す */
export function followSwitches({ now, memory: { known }, notices, states }: SessionJobParams<"follow_switches">): RelayedMemory {
  const occupied = [...new Set(notices.flatMap(({ container_id, role }) => (role === "organizer" ? [container_id] : [])))];
  /** 再開した中継は、止まる前の会話とのつながりを持たないので、覚えている並びを前に足す */
  const chainOf = (container_id: string, session_id: string, continues: readonly string[]): string[] => {
    const first = continues[0] ?? session_id;
    const earlier = known.find((one) => isSame(one, { container_id, session_id: first }))?.continues ?? [];
    return [...earlier.filter((id) => !continues.includes(id)), ...continues];
  };
  const present = notices.flatMap(({ container_id, session_id, started_at, continues }) => (continues === undefined ? [] : [{ container_id, session_id, started_at, continues: chainOf(container_id, session_id, continues), present: true }]));
  const gone = known.filter((one) => !present.some((current) => isSame(one, current))).map((one) => ({ ...one, present: false }));
  const next = [...gone, ...present]
    .map((one): Relayed => {
      const open = one.present && states.some((s) => isSame(s, one) && s.phase !== "closed");
      // 再開して現れた会話は、文を待つ hook が始まるまでを、現れた時から数え直す
      const before = known.find((last) => isSame(last, one) && (last.present || !one.present));
      return { ...one, closed_at: open ? null : (before?.closed_at ?? now) };
    })
    .filter((one) => one.present || waits(one, now) || isResting(occupied, one.container_id));
  return { known: next, occupied };
}

/** 覚えている並び（メモリ）を持ち、続きの見分けを仕事に頼む */
export function createRelayedSessions(jobs: Pick<SessionJobs, "follow_switches">, now: () => number): RelayedSessions {
  let memory: RelayedMemory = { known: [], occupied: [] };
  return {
    update: async (notices, states) => {
      const askedAt = now();
      const { known, occupied } = await jobs.follow_switches({
        now: askedAt,
        memory,
        notices: notices.map(({ containerId, sessionId, startedAt, role, continues }) => ({ container_id: containerId, session_id: sessionId, started_at: startedAt, role, ...(continues === undefined ? {} : { continues: [...continues] }) })),
        states: states.map(({ container_id, session_id, phase }) => ({ container_id, session_id, phase })),
      });
      // 答えないコンテナの部分を待つ間は、会話を読み直せない。その間を、続きを待つ長さに数えない
      const askedFor = Math.max(now() - askedAt, 0);
      memory = { known: known.map((one) => ({ ...one, closed_at: one.closed_at === null ? null : one.closed_at + askedFor })), occupied };
    },
    view: () => {
      const { known, occupied } = memory;
      const nowMs = now();
      const switching = (conversation: Conversation): boolean => known.some((one) => isSame(one, conversation) && waits(one, nowMs));
      const resting = (containerId: string): boolean => isResting(occupied, containerId);
      return {
        currentOf: ({ container_id, session_id }) =>
          known.filter((one) => one.container_id === container_id && one.continues.includes(session_id)).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0]?.session_id ?? session_id,
        switching,
        resting,
        awaited: (conversation) => resting(conversation.container_id) || switching(conversation),
      };
    },
  };
}
