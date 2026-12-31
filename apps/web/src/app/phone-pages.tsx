import { lazy, Suspense, useContext, useRef } from "react";
import { Link, type Location, useNavigate } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { type RouteId, routePath } from "../routes/route-table.ts";
import { withPanel } from "../screens/local/side-panel.tsx";
import { useLastOpened } from "../screens/shared/last-opened.ts";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import { sessionNameOf, sessionPath } from "../screens/local/session-nav.tsx";
import { documentUrlOf, urlTextOf } from "../screens/documents/document-url.ts";
import type { ListPageProps } from "../screens/documents/side-documents.tsx";
import { bandKindOf, DOCUMENTS_PAGE_STATE, isBandDocuments, isBandSearch, type EntryKind, entryPageOf, PANEL_KINDS } from "../ui/panels.ts";
import { TopBar } from "../ui/top-bar.tsx";
import { Loading } from "../ui/loading.tsx";
import { DeviceOpeningContext } from "./device-context.ts";
import { SideDocumentsScreen } from "./document-screens.tsx";
import type { ScreenProps } from "./route-screen.tsx";
import { SideFilesScreen } from "./side-files-screen.tsx";

// 狭い幅で、下端の帯と人のマークのメニューから 1 つで開くページ（リポジトリ・文書の一覧・システムメッセージの履歴・ステータス）

const MessageHistoryPage = lazy(async () => ({ default: (await import("../screens/frame/message-history.tsx")).MessageHistoryPage }));

const StatusPage = lazy(async () => ({ default: (await import("../screens/frame/status-panel.tsx")).StatusPage }));

const DocumentListPage = lazy(async () => ({ default: (await import("../screens/documents/side-documents.tsx")).DocumentListPage }));

/**
 * スマートフォンの幅で、下端の帯から 1 つで開くリポジトリ。検索は、この上から開く。会話のページの外なので、最後に開いた会話のセッションに合わせる。
 * ファイルを押すと、会話のページのエディターを 1 つで出し、その「戻る」でここへ戻る
 */
function PhoneWorkspace({ deps, state, io, searching }: Pick<ScreenProps, "deps" | "state" | "io"> & { searching: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const navigate = useNavigate();
  const feed = useContext(SessionFeedContext);
  const last = useLastOpened(io.device, useContext(DeviceOpeningContext));
  const talk = last === null || last === undefined ? null : currentPlaceIn(feed, last);
  const name = talk === null ? null : sessionNameOf([...feed.rows, ...feed.movedAway], talk, i18n);
  const kind = searching ? "search" : "workspace";
  // 続けて 2 回押す（ダブルクリックで固定する）と、替わり終える前に 2 回呼ばれる。「戻る」1 回でリポジトリへ戻れるよう、履歴に積むのは 1 回だけにする
  const isLeaving = useRef(false);
  const openEditor = () => {
    if (talk === null) return;
    void navigate({ pathname: sessionPath(talk), search: withPanel("", { panel: "editor" }) }, { replace: isLeaving.current, state: { stay: true, fromFiles: true } });
    isLeaving.current = true;
  };
  return (
    <>
      <TopBar title={name === null || searching ? t(PANEL_KINDS[kind].title) : t("frame.panels.workspaceOf", { name })} />
      {searching ? null : (
        // URL は同じままなので、「戻る」でリポジトリへ戻れるよう、履歴に積む
        <div className="nd-files-links">
          {talk === null ? null : (
            <Link className="nd-link-block" to={routePath("R2")} replace={false} state={{ showList: true, side: "workspace", search: true }}>
              {t(PANEL_KINDS.search.title)}
            </Link>
          )}
          <Link className="nd-link-block" to={routePath("R2")} replace={false} state={DOCUMENTS_PAGE_STATE}>
            {t(PANEL_KINDS.documents.title)}
          </Link>
        </div>
      )}
      {last === undefined ? (
        <Loading />
      ) : (
        <SideFilesScreen
          deps={deps}
          state={state}
          io={io}
          kind={kind}
          talk={talk}
          onChoose={() => void navigate(routePath("R2"), { state: { showList: true } })}
          onOpenEditor={openEditor}
        />
      )}
    </>
  );
}

/** スマートフォンの幅の文書の一覧。会話のページの外なので、リポジトリと同じく、最後に開いた会話のプロジェクトに合わせる */
function PhoneDocuments({ url, choice, ...screen }: Pick<ScreenProps, "deps" | "state" | "io"> & Pick<ListPageProps, "url" | "choice">) {
  const { t } = useI18n();
  const last = useLastOpened(screen.io.device, useContext(DeviceOpeningContext));
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      {last === undefined ? (
        <Loading />
      ) : (
        <SideDocumentsScreen {...screen} talk={last}>
          {(read) => <DocumentListPage {...read} url={url} choice={choice} />}
        </SideDocumentsScreen>
      )}
    </>
  );
}

export type PhonePageAt = { kind: EntryKind } | { kind: "documents"; url: ListPageProps["url"] } | { kind: "workspace"; searching: boolean };

/** 今の URL と履歴の状態が指すページ。横に並べる幅ではパネルとサイドバーに出すので null */
export function phonePageOf({ paned, entries, route, here }: { paned: boolean; entries: readonly EntryKind[]; route: RouteId; here: Location }): PhonePageAt | null {
  if (paned) return null;
  const { state: visit } = here;
  const entry = route === "R2" ? entryPageOf(visit) : null;
  if (entry !== null && entries.includes(entry)) return { kind: entry };
  // 下端の帯の「リポジトリ」を、一覧の代わりに 1 つで開く
  const workspace = route === "R2" && bandKindOf(visit) === "workspace";
  // 文書の一覧も 1 つのページで開く。リポジトリの上の「文書」から来て、まだプロジェクトの決まっていない間は、url が null
  const url = documentUrlOf(urlTextOf(here));
  if ((workspace && isBandDocuments(visit)) || url?.names === false) return { kind: "documents", url };
  return workspace ? { kind: "workspace", searching: isBandSearch(visit) } : null;
}

export function PhonePage({ at, choice, ...screen }: Pick<ScreenProps, "deps" | "state" | "io"> & Pick<ListPageProps, "choice"> & { at: PhonePageAt }) {
  switch (at.kind) {
    case "messages":
      return (
        <Suspense fallback={<Loading />}>
          <MessageHistoryPage />
        </Suspense>
      );
    case "status":
      return (
        <Suspense fallback={<Loading />}>
          <StatusPage />
        </Suspense>
      );
    case "documents":
      return <PhoneDocuments {...screen} url={at.url} choice={choice} />;
    case "workspace":
      return <PhoneWorkspace {...screen} searching={at.searching} />;
  }
}
