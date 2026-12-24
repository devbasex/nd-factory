import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EDITOR_BLOCKS, type EditorBlock } from "./editor-state.ts";

type MachineRow = ListRow<"machines.list">;

/** エディターのパネルと、サイドバーの作業場所と検索に出す、開けない理由と次の操作 */
export function EditorBlockNotice({ block, machine, resume, onForce, onRetry }: { block: EditorBlock; machine: MachineRow | null; resume: ReactNode; onForce: () => void; onRetry: () => void }) {
  const { t } = useI18n();
  const { message, next } = EDITOR_BLOCKS[block];
  const settings = machineSettingsPath(machine?.machine_id);
  return (
    <div className="nd-editor-block" role="status" data-editor-block={block}>
      <p>{t(message)}</p>
      {next === "resume" ? resume : null}
      {next === "machine" ? <Link to={settings}>{t("local.editor.machineSettings")}</Link> : null}
      {next === "steps" ? <Link to={settings}>{t("local.notices.updateSteps")}</Link> : null}
      {next === "force" ? <Button onClick={onForce}>{t("local.editor.openAnyway")}</Button> : null}
      {next === "reconnect" ? <Button onClick={onRetry}>{t("local.editor.reconnect")}</Button> : null}
      {next === "retry" ? <Button onClick={onRetry}>{t("common.retry")}</Button> : null}
    </div>
  );
}
