import { useContext } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";

/** 「PC 別」の一覧の、受信が途絶えた PC の文に添えるリンク。手順は「所有PC」の 1 か所に置く（docs/nd-factory/pc-diagnosis.md の決定 3） */
export function DiagnosisLink({ machine }: { machine: ListRow<"machines.list"> }) {
  const { t } = useI18n();
  if (useContext(FeatureFlagsContext).get("pc_diagnosis_guide") !== true) return null;
  return (
    <Link className="nd-link-block" to={machineSettingsPath(machine.machine_id)}>
      {t("pcDiagnosis.title")}
    </Link>
  );
}
