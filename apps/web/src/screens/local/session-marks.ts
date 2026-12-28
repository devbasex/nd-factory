import { createContext, useEffect, useMemo, useState } from "react";
import { STATE_TARGET } from "../../app/device-copies.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { sessionKey, timeOf } from "./group-sessions.ts";
import { containerKey, type ListedSession } from "./session-list.ts";

// サイドバーに残す停止中のセッションの決め方と、固定したもの・外したものの記憶
// （docs/nd-factory/detail/local-conversation.md の「サイドバーに残す停止中のセッション」）

/** 最近使ったとみなす長さ */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

// removed の値は、外したときの最後に使った時刻。その後にまた使えば、外したことにしない
type Marks = { readonly pinned: readonly string[]; readonly removed: Readonly<Record<string, number>> };
const NO_MARKS: Marks = { pinned: [], removed: {} };

// 会話は中継で切り替わると ID が変わるので、コンテナの今の会話はコンテナで、ほかは前の会話の ID でも引く
const keysOf = (session: ListedSession): readonly [string, ...string[]] =>
  session.isCurrent && session.container !== null ? [containerKey(session.container)] : [sessionKey(session.row), ...session.earlier.map(sessionKey)];

/** 最後に使った時刻。削除の指示は使ったことに数えない */
const lastUsedAt = ({ row, container, isCurrent }: ListedSession): number =>
  Math.max(timeOf(row.last_chunk_at ?? row.started_at), isCurrent && container !== null && container.state !== "deleting" ? timeOf(container.updated_at) : 0);

/** セッションのコンテナに残る、未保存の変更。無いか、まだ数えていなければ null */
export const unsavedOf = ({ isCurrent, container }: ListedSession) => (isCurrent ? (container?.unsaved ?? null) : null);

export type SessionMarks = {
  isPinned: (session: ListedSession) => boolean;
  /** サイドバーに出すか。停止中のほかは、いつも出す */
  isListed: (session: ListedSession, now: number) => boolean;
  pin: (session: ListedSession) => void;
  unpin: (session: ListedSession) => void;
  remove: (session: ListedSession) => void;
};

const without = (removed: Marks["removed"], keys: readonly string[]): Marks["removed"] => Object.fromEntries(Object.entries(removed).filter(([key]) => !keys.includes(key)));

function marksOf(marks: Marks, change: (next: (before: Marks) => Marks) => void): SessionMarks {
  const isPinned = (session: ListedSession) => keysOf(session).some((key) => marks.pinned.includes(key));
  const isRemoved = (session: ListedSession) => keysOf(session).some((key) => lastUsedAt(session) <= (marks.removed[key] ?? -1));
  const unpinned = (before: Marks, session: ListedSession) => before.pinned.filter((key) => !keysOf(session).includes(key));
  return {
    isPinned,
    isListed: (session, now) => {
      if (session.state !== "stopped" || unsavedOf(session) !== null || isPinned(session)) return true;
      return session.isCurrent && !isRemoved(session) && now - lastUsedAt(session) <= RECENT_MS;
    },
    pin: (session) => change((before) => ({ pinned: [...unpinned(before, session), keysOf(session)[0]], removed: without(before.removed, keysOf(session)) })),
    unpin: (session) => change((before) => ({ ...before, pinned: unpinned(before, session) })),
    remove: (session) => change((before) => ({ pinned: unpinned(before, session), removed: { ...before.removed, [keysOf(session)[0]]: lastUsedAt(session) } })),
  };
}

export const SessionMarksContext = createContext<SessionMarks>(marksOf(NO_MARKS, () => {}));

/** 固定したものと外したもの。見え方だけの選びなので端末に残す。端末のデータを使えないときは、開いている間だけ覚える */
export function useSessionMarks(device: ScreenDevice | null): SessionMarks {
  const [marks, setMarks] = useState(NO_MARKS);
  // 読み終えた端末のデータ。読む前に書くと、前に残したものを消す
  const [read, setRead] = useState<ScreenDevice | null>(null);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.readSnapshot("session-marks", STATE_TARGET).then(
      (found) => {
        // 今は読めないだけなら、残したものを上書きしない
        if (!alive || (found.kind !== "value" && found.kind !== "none")) return;
        const stored = found.kind === "value" ? (found.value as Marks) : NO_MARKS;
        setMarks((before) => ({ pinned: [...new Set([...stored.pinned, ...before.pinned])], removed: { ...stored.removed, ...before.removed } }));
        setRead(device);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device]);
  // 変えなくても、開くたびに書き直す。端末の写しは、受け取ってから 14 日で消える
  useEffect(() => {
    if (device !== null && read === device) void device.remember("session-marks", marks);
  }, [device, read, marks]);
  return useMemo(() => marksOf(marks, setMarks), [marks]);
}
