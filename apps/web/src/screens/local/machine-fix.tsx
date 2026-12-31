import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { NEW_TAB } from "../shared/refusal-next-step.tsx";
import { BLOCK_FIXES, type MachineBlock } from "./new-session.ts";

type Machine = Pick<ListRow<"machines.list">, "machine_id" | "name">;

/** PC の状態で押せないときの次の一手。新しいタブで開き、このページに入力した内容を残す。machine の null は、一覧に無い PC */
export function MachineFix({ block, machine }: { block: MachineBlock | null; machine: Machine | null }) {
  const { t } = useI18n();
  const fix = block === null ? null : BLOCK_FIXES[block];
  if (fix === null) return null;
  return (
    <Link className="nd-link-block" data-machine-fix={block} to={machineSettingsPath(machine?.machine_id, fix.item)} {...NEW_TAB}>
      {machine === null ? t("local.start.machines") : t(fix.labelKey, { name: machine.name })}
    </Link>
  );
}
