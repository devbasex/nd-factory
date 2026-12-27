import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { type DockPlaces, lastDetailTab } from "../../screens/frame/dock-places.ts";
import { type PanelDock, showSideKind } from "../../screens/frame/panel-dock.ts";
import type { PanelHosts } from "../../screens/frame/panel-hosts.tsx";
import { type FileLabel, useFileLabels } from "../../screens/local/editor-file-label.tsx";
import { lastSeenFile, type OpenFileRow, useOpenFiles } from "../../screens/local/editor-open-files.ts";
import { withoutPanel, withPanel } from "../../screens/local/side-panel.tsx";
import { containerOfFiles, type EditorPanelId, isSessionFilesId, type SessionIds } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";
import { FrameFile } from "./frame-file.tsx";
import type { FrameSideProps } from "./frame-side.tsx";

type FileTabsProps = {
  dock: PanelDock | null;
  sidePane: FrameSideProps["sidePane"];
  places: DockPlaces;
  // 開いているファイルが無いときに、サイドバーをリポジトリのツリーに替えてよいか
  ready: boolean;
  nameOf: (ids: SessionIds) => string | null;
};

/** 開いているファイルと、そのタブに出す値。openEditor は、今見ている会話のセッションのエディターの URL へ移る */
export function useFileTabs({ dock, sidePane, places, ready, nameOf }: FileTabsProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const { rows } = useOpenFiles();
  const labels = useFileLabels(rows, nameOf);
  // エディターの URL を開いたのに、そのセッションで開いているファイルが無ければ、リポジトリのツリーを出し、URL を会話にする
  const filesUrl = ready && places.url !== null && isSessionFilesId(places.url) ? places.url : null;
  useEffect(() => {
    if (filesUrl === null || lastSeenFile(rows, containerOfFiles(filesUrl)) !== undefined) return;
    showSideKind(dock, sidePane, "workspace");
    void navigate({ pathname: location.pathname, search: withoutPanel(location.search) }, { replace: true, state: { stay: true } });
  }, [filesUrl, location.key]);
  // どのファイルのタブを出すかは、開いているファイルの置き場が決める
  const openEditor = () => {
    const [pathname, search] = [places.talk, withPanel("", { panel: "editor" })];
    if (pathname !== null && (pathname !== location.pathname || search !== location.search)) void navigate({ pathname, search }, { state: { stay: true } });
  };
  return { rows, labels, openEditor };
}

type FrameFileTabsProps = {
  hosts: PanelHosts;
  rows: readonly OpenFileRow[];
  labels: ReadonlyMap<EditorPanelId, FileLabel>;
  shown: Readonly<Partial<Record<EditorPanelId, boolean>>>;
  sessions: FrameSessions | undefined;
  places: DockPlaces;
  // 会話も文書もページも開いていないか。詳細も無ければ、初めの見えているファイルが、読み飛ばしの行き先と帯を持つ
  alone: boolean;
  banner: ReactNode;
};

/** ファイルのタブを描き先へ描く。隠れたタブは描かない。読んでいた位置とカーソルは、置き場が持つ */
export function FrameFileTabs({ hosts, places, rows, labels, shown, sessions, alone, banner }: FrameFileTabsProps): ReactNode {
  const isMain = alone && lastDetailTab(places) === null;
  return rows
    .filter(({ id }) => shown[id] === true)
    .map(({ id }, index) =>
      createPortal(
        <FrameFile owner={isMain && index === 0} banner={banner}>
          {sessions?.file(id, labels.get(id)?.session ?? null)}
        </FrameFile>,
        hosts.dock(id),
        id,
      ),
    );
}
