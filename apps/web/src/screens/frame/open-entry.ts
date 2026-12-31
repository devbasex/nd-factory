import { useContext, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { routePath } from "../../routes/route-table.ts";
import { ENTRY_PANELS, type EntryKind, entryPageState } from "../../ui/panels.ts";
import { PanelDockContext } from "./panel-dock.ts";

/**
 * 自分の入口から開く種類（ui/panels.ts の ENTRY_PANELS）を開く操作。
 * パネルの配置を描く幅ではパネルを、描かない幅では 1 つのページを開く。トグルが Off なら null で、入口を出さない
 */
export function useOpenEntry(kind: EntryKind): (() => void) | null {
  const isOn = useContext(FeatureFlagsContext).get(ENTRY_PANELS[kind]) === true;
  const dock = useContext(PanelDockContext);
  const navigate = useNavigate();
  if (!isOn) return null;
  return () => (dock === null ? void navigate(routePath("R2"), { state: entryPageState(kind) }) : dock.openEntry(kind));
}

const NEVER = () => () => {};

/** 自分の入口から開く種類のパネルが開いているか。パネルの配置を描かない幅では偽 */
export function useEntryOpen(kind: EntryKind): boolean {
  const dock = useContext(PanelDockContext);
  return useSyncExternalStore(dock?.subscribe ?? NEVER, () => dock?.isEntryOpen(kind) ?? false);
}
