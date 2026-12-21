import "dockview-react/dist/styles/dockview.css";
import { DockviewReact, type DockviewReadyEvent, type DockviewTheme, type IDockviewPanelProps } from "dockview-react";
import { createContext, type FunctionComponent, useContext, useRef } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { INITIAL_LAYOUT, PANEL_KINDS, type PanelKindId } from "../../ui/panels.ts";

// パネルの配置（docs/nd-factory/panel-layout.md）。1024 px 以上で、左ペイン・会話・補助パネルを初めの配置の 3 つのパネルに描く。
// ドラッグ・境目・タブの列はまだ使わず、並べ方と幅は今の CSS が決める（ui/ui.css の .nd-panels-root）

// 色は ui/ui.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void } | null>(null);

function Slot({ api }: IDockviewPanelProps) {
  const { hosts, placed } = useContext(HostsContext)!;
  const kind = api.id as PanelKindId;
  return <HostSlot host={hosts[kind]} onPlaced={() => placed(kind)} />;
}

const COMPONENTS: Record<PanelKindId, FunctionComponent<IDockviewPanelProps>> = { session: Slot, chat: Slot, side: Slot };

/**
 * パネルの配置。onPlaced は、どの描き先もパネルへ付けた後に 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、
 * 描いた直後に大きさを測る部品（分割線・会話の読む位置など）が、文書の外で測らないようにする
 */
export function PanelLayout({ hosts, onPlaced }: { hosts: PanelHosts; onPlaced: () => void }) {
  const { t } = useI18n();
  const placedKinds = useRef(new Set<PanelKindId>());
  const placed = (kind: PanelKindId) => {
    placedKinds.current.add(kind);
    if (placedKinds.current.size === INITIAL_LAYOUT.length) onPlaced();
  };
  const onReady = ({ api }: DockviewReadyEvent) => {
    for (const panel of INITIAL_LAYOUT) {
      const added = api.addPanel({ ...panel, title: t(PANEL_KINDS[panel.id].title) });
      // 組ごとに 1 つのパネルなので、タブの列はまだ出さない（セッションのタブで出す）
      added.group.header.hidden = true;
    }
  };
  return (
    <HostsContext value={{ hosts, placed }}>
      <div className="nd-panels-root">
        <DockviewReact theme={THEME} disableDnd disableAutoResizing onReady={onReady} components={COMPONENTS} />
      </div>
    </HostsContext>
  );
}
