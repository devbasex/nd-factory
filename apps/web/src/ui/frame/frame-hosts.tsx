import { lazy, Suspense, useLayoutEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot } from "../../screens/frame/panel-hosts.tsx";
import type { PanelLayoutProps } from "../../screens/frame/layout-state.ts";
import type { PanelLayout as PanelLayoutComponent } from "../../screens/frame/panel-layout.tsx";
import { keptPanelWidth } from "../../screens/local/panel-width.ts";
import { byRoutedKind, PANELS_MEDIA, type RoutedKind } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";
import type { RoutedPanels } from "./frame-routed.tsx";
import type { FrameSideProps } from "./frame-side.tsx";

// パネルの配置（Dockview、gzip で約 100 KiB）は、配置を使う幅でだけ遅れて読み込む。スマートフォンの幅の初めの読み込みに足さない
// （docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）。配置を使う幅で開いたときは、描くのを待たずに読み始める
// 読み始めた 1 つの読み込みを、描くときの lazy も使う
let panelLayoutModule: Promise<{ default: typeof PanelLayoutComponent }> | undefined;
const loadPanelLayout = () => (panelLayoutModule ??= import("../../screens/frame/panel-layout.tsx").then((m) => ({ default: m.PanelLayout })));
if (typeof window !== "undefined" && window.matchMedia?.(PANELS_MEDIA).matches) void loadPanelLayout();
const PanelLayout = lazy(loadPanelLayout);

type FrameHostsProps = Pick<PanelLayoutProps, "hosts" | "dock" | "panels" | "session" | "page" | "documentUrl" | "onDocumentClosed" | "bodies" | "onPlaced" | "onDetailShown" | "fileLabels" | "form"> & Pick<FrameSideProps, "sidePane"> & {
  paneled: boolean;
  sessions: FrameSessions | undefined;
  routed: RoutedPanels | null;
  onRoutedShown: (kind: RoutedKind, shown: boolean) => void;
};

/**
 * 1 つずつ出す幅の描き先。URL が指す中身の描き先だけを付ける。設定とヘルプも同じ描き先に描くので、幅を跨いでも入力の途中の欄を作り直さない。
 * 会話は、パネルの配置で描く幅との間を移るたびに作り直す。本文にあったフォーカスは、作り直した本文へ移す
 */
function SingleHosts({ hosts, dock, focus }: Pick<PanelLayoutProps, "hosts" | "dock" | "focus">) {
  useLayoutEffect(() => {
    if (dock.state.focused !== null && document.activeElement === document.body) document.querySelector<HTMLElement>("#main")?.focus({ preventScroll: true });
    dock.state.focused = null;
    return () => {
      const { activeElement } = document;
      dock.state.focused = activeElement?.closest("main") == null ? null : activeElement;
    };
  }, [dock]);
  return (
    <>
      <HostSlot host={hosts.side} />
      {focus === "talk" ? <HostSlot key="page" host={hosts.page} /> : <HostSlot key={focus} host={hosts[focus]} />}
    </>
  );
}

/**
 * パネルの配置が描き先を付け終えたか。付ける前の描き先は文書の外にあるので、それまで中身を描かない（drawn が偽）。
 * 会話・文書・承認待ちの詳細を開いている間はページのタブを外すので、ページの描き先は、ほかのルートへ移るたびに、付け直すまで描かない（pageDrawn が偽）
 */
export function usePlacedHosts(paneled: boolean, pageOpen: boolean): { drawn: boolean; pageDrawn: boolean } & Pick<PanelLayoutProps, "onPlaced"> {
  const [placed, setPlaced] = useState(false);
  const [pagePlaced, setPagePlaced] = useState(false);
  if (!pageOpen && pagePlaced) setPagePlaced(false);
  return {
    drawn: !paneled || placed,
    pageDrawn: pageOpen && (!paneled || pagePlaced),
    onPlaced(kind) {
      setPlaced(true);
      if (kind === "page") setPagePlaced(true);
    },
  };
}

// サイドバーと会話（と会話の横のパネル）の描き先を、幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）
export function FrameHosts({ paneled, form, hosts, dock, sidePane, sessions, routed, onRoutedShown, panels, session, page, documentUrl, onDocumentClosed, bodies, onPlaced, onDetailShown, fileLabels }: FrameHostsProps) {
  const { t } = useI18n();
  if (!paneled) return <SingleHosts hosts={hosts} dock={dock} focus={routed?.focus ?? "talk"} />;
  // 読み込むまでは描き先を付けないので、中身も描かない（drawn が偽のまま）
  return (
    <Suspense fallback={null}>
      <PanelLayout
        // 形が替わったら作り直し、その形で覚えた配置から始める。開いているパネルとフォーカスは引き継ぐ（screens/frame/carried-panels.ts）
        key={form}
        form={form}
        hosts={hosts}
        dock={dock}
        sideOpen={sidePane.open}
        sideKind={sidePane.kind}
        widths={{ session: sidePane.width, dock: keptPanelWidth() }}
        panels={panels}
        session={session}
        page={page}
        pageTitle={sessions?.pageTitle ?? t("local.session.flow")}
        documentUrl={documentUrl}
        onDocumentClosed={onDocumentClosed}
        bodies={bodies}
        routedOpen={byRoutedKind((kind) => routed?.bodies[kind] != null)}
        focus={routed?.focus ?? "talk"}
        onFocus={(target) => routed?.onFocus(target)}
        onCloseRouted={(kind, next) => routed?.onClose(kind, next)}
        onRoutedShown={onRoutedShown}
        onDetailShown={onDetailShown}
        fileLabels={fileLabels}
        onSideWidth={sidePane.setWidth}
        onPlaced={onPlaced}
      />
    </Suspense>
  );
}
