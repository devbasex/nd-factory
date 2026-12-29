import { useContext, useId, useState } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { TabList } from "../../ui/tab-list.tsx";
import { OpenTerminalContext } from "../frame/open-terminal.ts";
import { CommandBlock, RunOnMachine } from "../shared/run-on-machine.tsx";
import { SESSION_CONTAINER } from "./session-list.ts";
import { TerminalEntry } from "./terminal-entry.tsx";

// 「⋯」の「ターミナルに接続」のダイアログ（docs/nd-factory/terminal-panel.md の「「ターミナルに接続」のダイアログ」）

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;

// セッションのコンテナのシェルから、会話の端末へ入るコマンド
const ATTACH = "tmux -L ndf-lanes attach -t session";

// セッションのコンテナでリポジトリのクローンを置く場所。会話の作業フォルダーでもある（nd ランタイムの session.sh の clone_dir）
const CLONE_ROOT = "/work";

// PC のターミナルから、セッションのコンテナの中でコマンドを打つ。`docker exec` の既定の `TERM` では 24 bit 色が出ないので渡す
const DOCKER_EXEC = "docker exec -it -e TERM=xterm-256color";

/** セッションのコンテナのシェルを、会話の作業フォルダーで開くコマンド（#1518）。リポジトリの名前が届いていなければ、作業フォルダーの指定だけを省く */
function shellCommand(containerId: string, container: Pick<ContainerRow, "repository"> | null): string {
  const folder = container === null ? "" : ` -w ${CLONE_ROOT}/${container.repository.slice(container.repository.indexOf("/") + 1)}`;
  return `${DOCKER_EXEC}${folder} nd-${containerId} bash`;
}

/** PC のターミナルから、1 つで会話につなぐコマンド。フロントが作ったコンテナでは動いている端末へ入り、ほかでは作業フォルダーで会話を続ける */
export const connectCommand = (row: Pick<SessionRow, "container_id" | "session_id">): string =>
  SESSION_CONTAINER.test(row.container_id) ? `${DOCKER_EXEC} nd-${row.container_id} ${ATTACH}` : `claude --resume ${row.session_id}`;

// シェルから会話に入るコマンドと、シェルへの戻り方・文字の選び方。どちらのタブでも同じ
function EnterConversation() {
  const { t } = useI18n();
  return (
    <>
      <CommandBlock command={ATTACH} copyKey="local.session.copyAttach" />
      <p className="nd-note">{t("local.session.terminalBack")}</p>
      <p className="nd-note">{t("local.session.terminalSelect")}</p>
    </>
  );
}

type PlaceProps = { machine: MachineRow | null; session: SessionRow; container: ContainerRow | null };

// PC のターミナルから入る道
function PcTerminal({ machine, session, container }: PlaceProps) {
  const { t } = useI18n();
  return (
    <>
      {machine === null ? null : <RunOnMachine machine={machine} />}
      <section data-part="terminal-shell">
        <h3>{t("local.session.terminalStepShell")}</h3>
        <p className="nd-note">{t("local.session.terminalSecrets")}</p>
        <CommandBlock command={shellCommand(session.container_id, container)} copyKey="local.session.copyShell" />
      </section>
      <section data-part="terminal-attach">
        <h3>{t("local.session.terminalStepEnter")}</h3>
        <EnterConversation />
      </section>
    </>
  );
}

type TabKind = "panel" | "pc";

// ターミナルパネルから入る道と、PC のターミナルから入る道
function TerminalTabs({ online, onClose, ...place }: PlaceProps & { online: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [tab, setTab] = useState<TabKind>("panel");
  const select = (kind: TabKind) => {
    setTab(kind);
    document.getElementById(`${id}-tab-${kind}`)?.focus();
  };
  return (
    <>
      <TabList
        id={id}
        label={t("local.session.terminal")}
        tabs={[
          { kind: "panel", label: t("local.session.terminalTabPanel") },
          { kind: "pc", label: t("local.session.terminalTabPc") },
        ]}
        selected={tab}
        onSelect={select}
      />
      <div id={`${id}-body`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`}>
        {tab === "panel" ? (
          <>
            <TerminalEntry session={place.session} online={online} onOpen={onClose} />
            <section data-part="terminal-attach">
              <h3>{t("local.session.terminalEnter")}</h3>
              <p className="nd-note">{t("local.session.terminalEnterNote")}</p>
              <EnterConversation />
            </section>
          </>
        ) : (
          <PcTerminal {...place} />
        )}
      </div>
    </>
  );
}

/** フロントが作ったコンテナでは会話の端末に入る道を、ほかでは作業フォルダーで会話を続けるコマンドを出す。ターミナルパネルの入口が無い会話では、タブを出さない */
export function TerminalDialog({ online, onClose, ...place }: PlaceProps & { online: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const hasPanel = useContext(OpenTerminalContext) !== null;
  const { machine, session } = place;
  const dialog = { open: true, title: t("local.session.terminal"), closeLabel: t("common.close"), onClose };
  if (!SESSION_CONTAINER.test(session.container_id)) {
    return (
      <FormDialog {...dialog} body={t("local.session.terminalResume")}>
        {machine === null ? null : <RunOnMachine machine={machine} />}
        <CommandBlock command={connectCommand(session)} />
      </FormDialog>
    );
  }
  return <FormDialog {...dialog}>{hasPanel ? <TerminalTabs {...place} online={online} onClose={onClose} /> : <PcTerminal {...place} />}</FormDialog>;
}
