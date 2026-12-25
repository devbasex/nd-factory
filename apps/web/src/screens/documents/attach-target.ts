import { createContext, useContext } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { SessionIds } from "../../ui/panels.ts";
import { type ElementStore, useAttachedElements } from "../local/attached-elements.ts";
import { conversationWith } from "../local/session-chain.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { isSessionStopped } from "../local/session-head.tsx";
import { isHalted } from "../local/session-list.ts";
import { currentPlaceIn } from "../local/session-move-chain.ts";
import { sessionNameOf, sessionPath } from "../local/session-nav.tsx";
import { useLastOpened } from "../shared/last-opened.ts";

// 共有文書で選んだ要素を添える先（docs/nd-factory/element-pick.md の「決めたこと」）。今見ている会話で、文書と同じプロジェクトのものだけにする

/** 今見ている会話。開いていなければ null。パネルの配置で描かない幅では渡さず（undefined）、端末に残した最後に開いた会話を使う */
export const CurrentTalkContext = createContext<SessionIds | null | undefined>(undefined);

/** 要素を選べる文書。url は開いている版の URL、self は自分の利用者の ID */
export type PickSource = { projectId: string; url: string; self: string | null; device: ScreenDevice | null; deviceOpening: boolean };

export type AttachTarget = ElementStore & {
  /** 添える先の会話。添えられないか、まだ分からなければ null */
  talk: { path: string; name: string } | null;
  /** 添えられない理由。添えられるか、まだ分からなければ null */
  refusal: MessageKey | null;
};

/** source が null の文書（要素を選べない文書）では、どこにも添えられない */
export function useAttachTarget(source: PickSource | null): AttachTarget {
  const i18n = useI18n();
  const feed = useContext(SessionFeedContext);
  const shown = useContext(CurrentTalkContext);
  const last = useLastOpened(source?.device ?? null, source?.deviceOpening ?? false);
  const seen = shown === undefined ? last : shown;
  const isKnown = seen === null || (seen !== undefined && feed.kind !== "loading");
  // 別の PC で再開したか、中継が切り替えた会話は、その先の会話に添える
  const place = isKnown && seen !== null ? currentPlaceIn(feed, seen) : null;
  const container = place === null ? undefined : feed.containers.find((c) => c.machine_id === place.machine_id && c.session_id === place.container_id);
  const listed = place === null ? undefined : conversationWith(feed.rows, place);
  const machine = feed.machines.find((m) => m.machine_id === place?.machine_id) ?? null;
  const reach = (): Pick<AttachTarget, "talk" | "refusal"> => {
    if (source === null || !isKnown) return { talk: null, refusal: null };
    const none = { talk: null, refusal: "screens.documents.pick.noSession" } as const;
    if (place === null || container === undefined || container.project_id !== source.projectId || listed?.row.role === "conductor") return none;
    if (listed === undefined ? isHalted(container) : isSessionStopped(machine, listed.row, container)) return { talk: null, refusal: "screens.documents.pick.stopped" };
    if (listed === undefined) return none;
    return { talk: { path: sessionPath(place), name: sessionNameOf([listed], place, i18n) ?? i18n.t("local.session.flow") }, refusal: null };
  };
  const { talk, refusal } = reach();
  return { ...useAttachedElements(source?.self ?? null, talk === null ? null : place!.container_id), talk, refusal };
}
