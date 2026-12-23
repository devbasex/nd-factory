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

type FrameHostsProps = Pick<PanelLayoutProps, "hosts" | "dock" | "onCloseSession" | "panels" | "session" | "page" | "documentUrl" | "bodies" | "onPlaced"> & Pick<FrameSideProps, "sidePane"> & {
  paneled: boolean;
  sessions: FrameSessions | undefined;
  settings: SettingsPanel | null;
  onSettingsShown: (shown: boolean) => void;
};

// 左ペインと会話（と会話の横のパネル）の描き先を、幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）。
// パネルの配置では、左ペインを閉じている間は、開くボタンだけの細い列を配置の外に置く
export function FrameHosts({ paneled, hosts, dock, sidePane, sessions, settings, onSettingsShown, onCloseSession, panels, session, page, documentUrl, bodies, onPlaced }: FrameHostsProps) {
  const { t } = useI18n();
  if (!paneled) {
    return (
      <>
        <HostSlot host={hosts.session} />
        {/* 並べない幅では、URL が指す中身の描き先だけを付ける。設定も同じ描き先に描くので、幅が 1024 px を跨いでも入力の途中の欄を作り直さない */}
        {settings?.focus === "settings" ? <HostSlot key="settings" host={hosts.settings} /> : <HostSlot key="page" host={hosts.page} />}
      </>
    );
  }
  return (
    <>
      {sidePane.open ? null : <HostSlot host={hosts.session} />}
      {/* 読み込むまでは描き先を付けないので、中身も描かない（drawn が偽のまま） */}
      <Suspense fallback={null}>
        <PanelLayout
          hosts={hosts}
          dock={dock}
          sessionOpen={sidePane.open}
          widths={{ session: sidePane.width, dock: keptPanelWidth("queue") }}
          onCloseSession={onCloseSession}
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
          onSessionWidth={sidePane.setWidth}
          onPlaced={onPlaced}
        />
      </Suspense>
    </>
  );
}
