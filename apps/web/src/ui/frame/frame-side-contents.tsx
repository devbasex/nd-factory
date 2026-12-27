import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { type DocumentUrl, documentUrlOf } from "../../screens/documents/document-url.ts";
import { type DockPlaces, isWaitingList, sideListPlace } from "../../screens/frame/dock-places.ts";
import { type PanelDock, showSideKind } from "../../screens/frame/panel-dock.ts";
import type { PanelHosts } from "../../screens/frame/panel-hosts.tsx";
import { PlaceContext } from "../../screens/shared/place.tsx";
import { PageTitleContext } from "../top-bar.tsx";
import type { FrameSessions } from "./frame-chat.tsx";
import type { FrameDocuments } from "./frame-documents.tsx";
import { FrameSide, type FrameSideProps } from "./frame-side.tsx";

type SideListsProps = {
  dock: PanelDock | null;
  sidePane: FrameSideProps["sidePane"];
  // 一覧の URL を開いたときに、サイドバーを替えてよいか。配置を描く幅では、最大化したペインの後ろのサイドバーを見せられるよう、配置を結んでから替える
  ready: boolean;
  // 今の URL が文書のルートなら、その読み方。文書を指さない URL は、サイドバーの文書の一覧を開く
  here: DocumentUrl | null;
  choice: FrameDocuments["choice"] | undefined;
};

/** 承認待ちか文書の一覧の URL を開くたびに、サイドバーをその一覧に替える。返すのは、文書の一覧を URL を変えずに開く口（DocumentListContext） */
export function useSideLists({ dock, sidePane, ready, here, choice }: SideListsProps): (to: string) => boolean {
  const location = useLocation();
  const opensWaiting = ready && isWaitingList(location);
  useEffect(() => {
    if (opensWaiting) showSideKind(dock, sidePane, "approvals");
  }, [opensWaiting, location.key]);
  const showDocuments = (url: DocumentUrl) => {
    choice?.open(url);
    showSideKind(dock, sidePane, "documents");
  };
  const openDocumentList = (to: string): boolean => {
    const url = documentUrlOf(to);
    // Pull Request の版は、その文書も開くので、URL を開く
    if (url === null || url.names || url.settles) return false;
    showDocuments(url);
    return true;
  };
  const listOpener = useRef(openDocumentList);
  listOpener.current = openDocumentList;
  const [openList] = useState(() => (to: string) => listOpener.current(to));
  const opened = ready && here?.names === false ? here : null;
  useEffect(() => {
    if (opened !== null) showDocuments(opened);
  }, [opened !== null, location.key]);
  return openList;
}

type FrameSideContentsProps = Pick<FrameSideProps, "side" | "sidePane"> & Parameters<FrameDocuments["list"]>[0] & {
  hosts: PanelHosts;
  paneled: boolean;
  // 選んだ中身を使うか。アクティビティバーの無い幅では使わない
  chosen: boolean;
  places: DockPlaces;
  sessions: FrameSessions | undefined;
  documents: FrameDocuments | undefined;
  openEditor: () => void;
};

/** サイドバーと、その中身を描き先へ描く。セッションの一覧のほかは、サイドバーに出している間だけ描いて読む */
export function FrameSideContents({ side, sidePane, hosts, paneled, chosen, places, sessions, documents, openEditor, talk, ...list }: FrameSideContentsProps): ReactNode {
  const shown = chosen && sidePane.open ? sidePane.kind : null;
  const files = shown === "workspace" || shown === "search" ? sessions?.files({ kind: shown, talk, openEditor }) : null;
  return (
    <>
      {createPortal(<FrameSide sidePane={sidePane} sessions={hosts.session} approvals={hosts.approvals} documents={hosts.documents} files={files} paneled={paneled} />, hosts.side)}
      {createPortal(side, hosts.session)}
      {shown === "approvals"
        ? createPortal(
            <PlaceContext value={sideListPlace(places)}>
              <PageTitleContext value={false}>{sessions?.waitingList()}</PageTitleContext>
            </PlaceContext>,
            hosts.approvals,
          )
        : null}
      {shown === "documents" ? createPortal(<PageTitleContext value={false}>{documents?.list({ talk, ...list })}</PageTitleContext>, hosts.documents) : null}
    </>
  );
}
