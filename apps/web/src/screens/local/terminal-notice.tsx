import type { TerminalExitReason } from "@nd-factory/core/terminal-relay";
import type { ReactNode } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { CapacityNote } from "../shared/capacity-note.tsx";
import { BlockNext } from "./editor-block.tsx";
import type { EditorNext } from "./editor-state.ts";
import type { TerminalBlock, TerminalStatus } from "./terminal-tabs.ts";

// ターミナルパネルに出す、開けない理由・つなぎ直し・シェルの終わりと、次にすること（docs/nd-factory/terminal-panel.md の「開けない理由」「切れたとき・閉じたとき」）

/** 理由ごとの、出す文と次の操作。offline は、つながったら自動で開き直す */
export const TERMINAL_BLOCKS: Readonly<Record<TerminalBlock, { readonly message: MessageKey; readonly next: EditorNext }>> = {
  others: { message: "local.terminal.blocks.others", next: null },
  stopped: { message: "local.terminal.blocks.stopped", next: "resume" },
  offline: { message: "local.terminal.blocks.offline", next: null },
  disconnected: { message: "local.terminal.blocks.disconnected", next: "machine" },
  outdated: { message: "local.terminal.blocks.outdated", next: "steps" },
  unregistered: { message: "errors.reason.repo_not_in_project", next: "register" },
  dropped: { message: "local.terminal.blocks.dropped", next: "reconnect" },
  limit: { message: "local.terminal.blocks.limit", next: "retry" },
  endpoint: { message: "local.terminal.blocks.endpoint", next: null },
  unavailable: { message: "local.terminal.blocks.unavailable", next: null },
  failed: { message: "local.terminal.blocks.failed", next: "retry" },
};

/** シェルの終わりの文。理由が分からない（つながっていない間に終わった）ときと、自分で終わったときは、同じ文にする */
const ENDED: Readonly<Partial<Record<TerminalExitReason, MessageKey>>> = {
  expired: "local.terminal.ended.expired",
  stopped: "local.terminal.ended.stopped",
  taken: "local.terminal.ended.taken",
};

type TerminalNoticeProps = {
  status: TerminalStatus;
  // 開けない理由。無ければ null
  block: TerminalBlock | null;
  // 8 つあって開けず、このタブを前に出したか
  isLimited: boolean;
  machine: ListRow<"machines.list"> | null;
  projectId: string | undefined;
  // セッションの「再開」のボタン
  resume: ReactNode;
  onReopen: () => void;
};

/** 何も知らせることが無ければ描かない */
export function TerminalNotice({ status, block, isLimited, machine, projectId, resume, onReopen }: TerminalNoticeProps) {
  const { t } = useI18n();
  if (status.kind === "ended") {
    const { reason, code } = status;
    const other = reason === null ? undefined : ENDED[reason];
    return (
      <div className="nd-terminal-notice" role="status" data-terminal-notice="ended">
        <p>{other !== undefined ? t(other) : code === null ? t("local.terminal.ended.unknown") : t("local.terminal.ended.exited", { code })}</p>
        <Button variant="primary" onClick={onReopen}>
          {t("local.terminal.newShell")}
        </Button>
      </div>
    );
  }
  if (block !== null) {
    const { message, next } = TERMINAL_BLOCKS[block];
    // つながらないなど、今の状態の理由を先に出すときは、前に断られた上限の値を添えない
    const capacity = status.kind === "blocked" && status.block === block ? status.capacity : undefined;
    return (
      <div className="nd-terminal-notice" role="status" data-terminal-notice={block}>
        <p>{t(message)}</p>
        {capacity === undefined ? null : <CapacityNote capacity={capacity} />}
        <BlockNext next={next} machine={machine} projectId={projectId} resume={resume} onRetry={onReopen} />
      </div>
    );
  }
  const note: MessageKey | null = status.kind === "reconnecting" ? "local.terminal.reconnecting" : status.kind === "opening" ? "local.terminal.opening" : isLimited ? TERMINAL_BLOCKS.limit.message : null;
  if (note === null) return null;
  return (
    <div className="nd-terminal-notice" role="status" data-terminal-notice={status.kind === "open" ? "limit" : status.kind}>
      <p>{t(note)}</p>
    </div>
  );
}
