import { type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { idsOfPath } from "../../screens/frame/dock-places.ts";
import type { PanelHosts } from "../../screens/frame/panel-hosts.tsx";
import { SessionFeedContext } from "../../screens/local/session-feed.ts";
import { containerOfRow } from "../../screens/local/session-list.ts";
import { panelOf, withPanel } from "../../screens/local/side-panel.tsx";
import { openTerminalPanel, useTerminalPanels } from "../../screens/local/terminal-panels.ts";
import type { SessionIds, TerminalPanelId } from "../panels.ts";
import type { FrameSessions } from "./frame-chat.tsx";

/**
 * 今見ている会話のセッションで、ターミナルを開く操作。トグルが Off・自分の PC のセッションでない会話では null。
 * パネルの配置で描かない幅（640 px 未満）では、URL が指す会話で開き、?panel=terminal で会話を覆って出す（docs/nd-factory/panel-layout.md の「URL と戻る」）
 */
export function useOpenTerminal(paneled: boolean, focused: SessionIds | null, sessions: FrameSessions | undefined): (() => void) | null {
  const isOn = useContext(FeatureFlagsContext).get("terminal_panel") === true;
  const { containers, machines } = useContext(SessionFeedContext);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const talk = paneled ? focused : idsOfPath(pathname);
  if (!isOn || talk === null || sessions === undefined) return null;
  // 別の PC で再開したセッションは、再開した先で開く
  const ids = sessions.currentOf(talk);
  if (containerOfRow(ids, containers) === null || !machines.some(({ machine_id }) => machine_id === ids.machine_id)) return null;
  return () => {
    openTerminalPanel(ids);
    // 開いているターミナルから次を開いても、「戻る」は会話へ戻る
    if (!paneled) void navigate({ pathname, search: withPanel(search, { panel: "terminal" }) }, { replace: panelOf(search) === "terminal", state: { focus: true } });
  };
}

type FrameTerminalsProps = { hosts: PanelHosts; shown: Readonly<Partial<Record<TerminalPanelId, boolean>>>; sessions: FrameSessions | undefined };

/**
 * ターミナルのタブを描き先へ描く。端末は大きさを測って作るので、初めて見えてから描く。その後は、タブを替えても、動かしても、パネルの配置で描かない幅へ狭めても、
 * 描いたまま残す（表示とシェルを保つ）
 */
export function FrameTerminals({ hosts, shown, sessions }: FrameTerminalsProps): ReactNode {
  const { t } = useI18n();
  const { rows } = useTerminalPanels();
  return rows
    .filter(({ id }) => shown[id] !== undefined)
    .map((row) =>
      createPortal(
        <section className="nd-panel" aria-label={t("local.terminal.title", { number: row.number })} data-panel="terminal" data-terminal={row.id}>
          {sessions?.terminal(row)}
        </section>,
        hosts.dock(row.id),
        row.id,
      ),
    );
}
