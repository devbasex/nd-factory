import { useContext } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { OpenTerminalContext } from "../frame/open-terminal.ts";
import { BlockNext } from "./editor-block.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { TERMINAL_BLOCKS } from "./terminal-notice.tsx";
import { terminalBlockOf } from "./terminal-tabs.ts";

type TerminalEntryProps = { session: ListRow<"local_sessions.list">; online: boolean; onOpen: () => void };

/**
 * 「ターミナルに接続」のダイアログの「ターミナルパネル」のタブに出す、「ターミナルパネルで開く」とその説明（docs/nd-factory/terminal-panel.md の「「ターミナルに接続」のダイアログ」）。開けないときは、代わりに理由を出す。
 * 8 つ開いているときもボタンを出す。押すと、開いているターミナルへ移り、上限を知らせる。入口を出さない会話では描かない
 */
export function TerminalEntry({ session, online, onOpen }: TerminalEntryProps) {
  const { t } = useI18n();
  const openTerminal = useContext(OpenTerminalContext);
  const feed = useContext(SessionFeedContext);
  if (openTerminal === null) return null;
  // 別の PC で再開したセッションは、再開した先で開く
  const place = currentPlaceIn(feed, session);
  const machine = feed.machines.find(({ machine_id }) => machine_id === place.machine_id) ?? null;
  const block = terminalBlockOf({ online, container: containerOfRow(place, feed.containers), machine });
  return (
    <section data-part="terminal-panel">
      {block === null ? (
        <>
          <p>{t("local.session.terminalPanelLead")}</p>
          <p className="nd-note">{t("local.session.terminalSecrets")}</p>
          <Button
            variant="primary"
            onClick={() => {
              onOpen();
              openTerminal();
            }}
          >
            {t("local.session.terminalPanel")}
          </Button>
          <p className="nd-note">{t("local.session.terminalCopyFirst")}</p>
        </>
      ) : (
        <>
          <p role="note">{t(TERMINAL_BLOCKS[block].message)}</p>
          <BlockNext next={TERMINAL_BLOCKS[block].next} machine={machine} projectId={undefined} resume={null} onRetry={() => {}} />
        </>
      )}
    </section>
  );
}
