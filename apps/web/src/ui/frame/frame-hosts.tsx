import { lazy, Suspense } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot } from "../../screens/frame/panel-hosts.tsx";
import type { PanelLayout as PanelLayoutComponent, PanelLayoutProps } from "../../screens/frame/panel-layout.tsx";
import { keptPanelWidth } from "../../screens/local/panel-width.ts";
import { PANELS_MEDIA } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";
import type { SettingsPanel } from "./frame-settings.tsx";
import type { FrameSideProps } from "./frame-side.tsx";

// パネルの配置（Dockview、gzip で約 100 KiB）は、配置を使う幅でだけ遅れて読み込む。スマートフォンの幅の初めの読み込みに足さない
// （docs/nd-factory/panel-layout-build.md の「束ねた JS の量」）。配置を使う幅で開いたときは、描くのを待たずに読み始める
// 読み始めた 1 つの読み込みを、描くときの lazy も使う
let panelLayoutModule: Promise<{ default: typeof PanelLayoutComponent }> | undefined;
const loadPanelLayout = () => (panelLayoutModule ??= import("../../screens/frame/panel-layout.tsx").then((m) => ({ default: m.PanelLayout })));
if (typeof window !== "undefined" && window.matchMedia?.(PANELS_MEDIA).matches) void loadPanelLayout();
const PanelLayout = lazy(loadPanelLayout);

type FrameHostsProps = Pick<PanelLayoutProps, "hosts" | "dock" | "onCloseSide" | "onReturnSide" | "onMovedSide" | "sideKind" | "panels" | "session" | "page" | "documentUrl" | "bodies" | "onPlaced" | "form"> & Pick<FrameSideProps, "sidePane"> & {
  paneled: boolean;
  sessions: FrameSessions | undefined;
  settings: SettingsPanel | null;
  onSettingsShown: (shown: boolean) => void;
};

// サイドバーと会話（と会話の横のパネル）の描き先を、幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）
export function FrameHosts({ paneled, form, hosts, dock, sidePane, sideKind, sessions, settings, onSettingsShown, onCloseSide, onReturnSide, onMovedSide, panels, session, page, documentUrl, bodies, onPlaced }: FrameHostsProps) {
  const { t } = useI18n();
  if (!paneled) {
    return (
      <>
        <HostSlot host={hosts.side} />
        {/* 並べない幅では、URL が指す中身の描き先だけを付ける。設定も同じ描き先に描くので、幅を跨いでも入力の途中の欄を作り直さない */}
        {settings?.focus === "settings" ? <HostSlot key="settings" host={hosts.settings} /> : <HostSlot key="page" host={hosts.page} />}
      </>
    );
  }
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
        sideKind={sideKind}
        widths={{ session: sidePane.width, dock: keptPanelWidth("queue") }}
        onCloseSide={onCloseSide}
        onReturnSide={onReturnSide}
        onMovedSide={onMovedSide}
        panels={panels}
        session={session}
        page={page}
        pageTitle={sessions?.pageTitle ?? t("local.session.flow")}
        documentUrl={documentUrl}
        bodies={bodies}
        settingsOpen={settings?.body != null}
        focus={settings?.focus ?? "talk"}
        onFocus={(target) => settings?.onFocus(target)}
        onCloseSettings={(next) => settings?.onClose(next)}
        onSettingsShown={onSettingsShown}
        onSideWidth={sidePane.setWidth}
        onPlaced={onPlaced}
      />
    </Suspense>
  );
}
