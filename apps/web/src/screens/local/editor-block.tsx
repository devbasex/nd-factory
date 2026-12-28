import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EDITOR_BLOCKS, type EditorBlock, type EditorNext } from "./editor-state.ts";

type MachineRow = ListRow<"machines.list">;

/** 開けない理由に添える、次の操作。ターミナルパネルも使う */
export function BlockNext({ next, machine, resume, onRetry }: { next: EditorNext; machine: MachineRow | null; resume: ReactNode; onRetry: () => void }) {
  const { t } = useI18n();
  const settings = machineSettingsPath(machine?.machine_id);
  switch (next) {
    case "resume":
      return resume;
    case "machine":
      return <Link to={settings}>{t("local.editor.machineSettings")}</Link>;
    case "steps":
      return <Link to={settings}>{t("local.notices.updateSteps")}</Link>;
    case "reconnect":
      return <Button onClick={onRetry}>{t("local.editor.reconnect")}</Button>;
    case "retry":
      return <Button onClick={onRetry}>{t("common.retry")}</Button>;
    case null:
      return null;
  }
}

/** エディターのパネルと、サイドバーのリポジトリと検索に出す、開けない理由と次の操作 */
export function EditorBlockNotice({ block, machine, resume, onRetry }: { block: EditorBlock; machine: MachineRow | null; resume: ReactNode; onRetry: () => void }) {
  const { t } = useI18n();
  const { message, next } = EDITOR_BLOCKS[block];
  return (
    <div className="nd-editor-block" role="status" data-editor-block={block}>
      <p>{t(message)}</p>
      <BlockNext next={next} machine={machine} resume={resume} onRetry={onRetry} />
    </div>
  );
}
