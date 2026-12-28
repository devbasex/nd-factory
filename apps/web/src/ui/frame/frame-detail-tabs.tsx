import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { type DockPanels, lastDetailTab, openDetailTabs } from "../../screens/frame/dock-places.ts";
import type { PanelDock } from "../../screens/frame/panel-dock.ts";
import type { PanelHosts } from "../../screens/frame/panel-hosts.tsx";
import { type DetailTabId, type EditorPanelId, isTalkDetailId, isTestPanelId, type TerminalPanelId } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";
import { FrameRun } from "./frame-run.tsx";
import { FrameWaiting } from "./frame-waiting.tsx";

type TabId = DetailTabId | EditorPanelId | TerminalPanelId;

/** 詳細のタブの題（中身が読めたもの）と、ファイルのタブも含めて見えているか。見えたことの無いタブは shown に無い */
export function useTabStates() {
  const [titles, setTitles] = useState<Readonly<Partial<Record<DetailTabId, string | null>>>>({});
  const [shown, setShown] = useState<Readonly<Partial<Record<TabId, boolean>>>>({});
  return {
    titles,
    shown,
    onTitle: (id: DetailTabId, title: string | null) => setTitles((before) => ({ ...before, [id]: title })),
    onShown: (id: TabId, isShown: boolean) => setShown((before) => (isShown || before[id] !== undefined ? { ...before, [id]: isShown } : before)),
  };
}

type FrameDetailTabsProps = Pick<ReturnType<typeof useTabStates>, "shown" | "onTitle"> & {
  hosts: PanelHosts;
  dock: PanelDock;
  panels: DockPanels;
  sessions: FrameSessions | undefined;
  // 会話も文書もページも開いていないか。最後に見た詳細が、読み飛ばしの行き先と帯を持つ
  alone: boolean;
  titleFree: boolean;
  banner: ReactNode;
};

/** 詳細のタブ（承認待ちの詳細・実行の詳細・受け入れテストの詳細）を描き先へ描く。見えたことの無いタブは中身を描かず、依頼も読まない */
export function FrameDetailTabs({ shown, onTitle, hosts, dock, panels, sessions, alone, titleFree, banner }: FrameDetailTabsProps): ReactNode {
  const { places } = panels;
  const last = alone ? lastDetailTab(places)?.id : undefined;
  return openDetailTabs(places).map(({ id, place }) => {
    const isShown = shown[id];
    if (isShown === undefined) return null;
    const tab = {
      place,
      owner: last === id,
      pointed: places.url === id,
      titleFree,
      shown: isShown,
      banner,
      onTitle: (title: string | null) => onTitle(id, title),
      onGone: () => panels.close(id),
    };
    const detail = isTalkDetailId(id) ? (
      <FrameRun {...tab}>{isTestPanelId(id) ? sessions?.test(place.pathname) : sessions?.run(place.pathname)}</FrameRun>
    ) : (
      <FrameWaiting {...tab} onEdit={() => dock.pinPanel(id)}>
        {sessions?.waiting()}
      </FrameWaiting>
    );
    return createPortal(detail, hosts.dock(id), id);
  });
}
