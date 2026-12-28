import { useLocation } from "react-router";
import type { DocumentUrl, OpenDocumentUrl } from "../../screens/documents/document-url.ts";
import { type DockPanels, type DockPlaces, idsOfPath, isWaitingList, lastDetail, useDockPanels } from "../../screens/frame/dock-places.ts";
import type { PanelDock } from "../../screens/frame/panel-dock.ts";
import type { SessionIds } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";
import type { FrameDocuments } from "./frame-documents.tsx";
import type { RoutedPanels } from "./frame-routed.tsx";
import { openUrlOf, type SeenDocument, useSeenDocument } from "./frame-seen-document.ts";

type OpenedPlaces = { places: DockPlaces; here: DocumentUrl | null; seen: OpenDocumentUrl | null; waitingList: boolean };

/**
 * パネルの配置で、ページのタブに中身を描くか。承認待ちと文書の一覧の URL は、覚えた配置のままサイドバーに出す。会話も承認待ちの詳細も文書も開いていなければ、ページに一覧から選ぶ案内を出す。
 * 読んでから文書を決める URL は、決まるまでページに出す
 */
function opensPage(sessions: FrameSessions, { places, here, seen, waitingList }: OpenedPlaces): boolean {
  if (sessions.page || here?.settles === true) return true;
  const isList = waitingList || here?.names === false;
  return isList && places.talk === null && lastDetail(places) === null && seen === null;
}

type FramePlacesProps = {
  // パネルの配置で描く幅か
  paneled: boolean;
  dock: PanelDock;
  sessions: FrameSessions | undefined;
  documents: FrameDocuments | undefined;
  routed: RoutedPanels | null;
};

type FramePlaces = SeenDocument & {
  // 会話・文書・詳細を、パネルの配置のタブで開くか
  tabbed: boolean;
  panels: DockPanels;
  // 今見ている会話
  talk: SessionIds | null;
  // パネルの配置で描く、文書のタブの URL
  documentUrl: OpenDocumentUrl | null;
  // ページのタブに中身を描くか
  page: boolean;
  // URL が設定かヘルプのパネルを指すか
  routedFocused: boolean;
  // ページのタブを置くか。設定かヘルプのパネルにフォーカスがある間は、会話のペインも文書のパネルも空なら案内のページを置くので、付いていれば描く
  pageOpen: boolean;
  // 会話も文書もページも開いていないか。詳細かファイルのタブが、読み飛ばしの行き先と帯を持つ
  alone: boolean;
};

/**
 * URL と覚えた配置から、枠が今どこに何を開いているかを決める。パネルの配置では、会話はチャットのタブが、文書は文書のパネルが、
 * 承認待ち・問い合わせは承認待ちの詳細のパネルが描くので、ページにはほかのルートだけを描く
 */
export function useFramePlaces({ paneled, dock, sessions, documents, routed }: FramePlacesProps): FramePlaces {
  const waitingList = isWaitingList(useLocation());
  const tabbed = paneled && sessions !== undefined;
  const panels = useDockPanels(tabbed, sessions?.hasScenarios);
  const { places } = panels;
  const document = useSeenDocument(tabbed, dock);
  const current = paneled ? (documents?.current ?? null) : null;
  const documentUrl = current === null ? null : openUrlOf(current);
  const talk = places.talk === null ? null : idsOfPath(places.talk);
  const page = !tabbed || opensPage(sessions, { places, here: document.here, seen: document.seen, waitingList });
  const routedFocused = routed !== null && routed.focus !== "talk";
  const pageOpen = page || routedFocused;
  return { ...document, tabbed, panels, talk, documentUrl, page, routedFocused, pageOpen, alone: !pageOpen && documentUrl === null && talk === null };
}
