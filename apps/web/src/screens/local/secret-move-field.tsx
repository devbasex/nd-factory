import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { useMemo } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { groupsSpec, placesOf } from "../shared/account-groups.ts";
import { useScreenRead, valueOf } from "../shared/read.ts";

// 設定の案のカードの、シークレットを移す先を選ぶ欄（docs/nd-factory/work-teams.md の「今の 2 つの決まりとの両立」）。
// 案は移す先を持たず、アカウントグループの名前は本人のフロントだけが読む

/** from は案を書いたときに入っていたアカウントグループ、to は本人が選んだ移す先 */
export type MoveField = { readonly from: HeldAccountGroupRef | undefined; readonly to: HeldAccountGroupRef | undefined; readonly disabled: boolean; readonly onChange: (to: HeldAccountGroupRef) => void };
type Props = MoveField & { readonly client: RouteClient<"R17">; readonly io: ScreenIo; readonly returnTo: string };

export function SecretMoveField({ client, io, returnTo, from, to, disabled, onChange }: Props) {
  const { t } = useI18n();
  const read = useScreenRead(useMemo(() => groupsSpec(returnTo), [returnTo]), client, io);
  const groups = valueOf(read);
  if (read.kind === "loading") return <Loading />;
  if (groups === null) return <ErrorNotice code={(read.kind === "error" ? read.reason : null) ?? "unavailable"} onRetry={read.reload} />;
  const all = placesOf(groups, t);
  if (all.length === 0) return <p className="nd-note">{t("local.settingPlans.noMoveTo")}</p>;
  return (
    <>
      <p>{t("local.settingPlans.moveFrom", { group: all.find(({ value }) => value === from)?.label ?? t("local.settingPlans.unknown") })}</p>
      <SelectField
        label={t("local.settingPlans.moveTo")}
        value={to ?? ""}
        disabled={disabled}
        options={[{ value: "", label: t("local.settingPlans.chooseMoveTo"), disabled: true }, ...all.filter(({ value }) => value !== from)]}
        onChange={(value) => onChange(value as HeldAccountGroupRef)}
      />
      <p className="nd-note">{t("local.settingPlans.moveNote")}</p>
    </>
  );
}
