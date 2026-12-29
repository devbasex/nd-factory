import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { useMemo } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";

// 設定の案のカードの、シークレットを移す先を選ぶ欄（docs/nd-factory/work-teams.md の「今の 2 つの決まりとの両立」）。
// 案は移す先を持たず、アカウントグループの名前は本人のフロントだけが読む

type Group = ListRow<"account_groups.list">;

/** from は案を書いたときに入っていたアカウントグループ、to は本人が選んだ移す先 */
export type MoveField = { readonly from: HeldAccountGroupRef | undefined; readonly to: HeldAccountGroupRef | undefined; readonly disabled: boolean; readonly onChange: (to: HeldAccountGroupRef) => void };
type Props = MoveField & { readonly client: RouteClient<"R17">; readonly io: ScreenIo; readonly returnTo: string };

export function SecretMoveField({ client, io, returnTo, from, to, disabled, onChange }: Props) {
  const { t } = useI18n();
  const spec = useMemo((): ReadSpec<"R17", Group[]> => ({ reads: [{ op: "account_groups.list", item: {} }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Group>(parts["account_groups.list"]) }), [returnTo]);
  const read = useScreenRead(spec, client, io);
  const groups = valueOf(read);
  if (read.kind === "loading") return <Loading />;
  if (groups === null) return <ErrorNotice code={(read.kind === "error" ? read.reason : null) ?? "unavailable"} onRetry={read.reload} />;
  // 1 つだけの人は「どのグループでも使う」も選べない（サーバーが断る）
  if (groups.length < 2) return <p className="nd-note">{t("local.settingPlans.noMoveTo")}</p>;
  const all: { readonly value: HeldAccountGroupRef; readonly label: string }[] = [...groups.map(({ account_group, name }) => ({ value: account_group, label: name })), { value: "any", label: t("local.settingPlans.anyGroup") }];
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
