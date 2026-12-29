import type { AccountGroupRef, HeldAccountGroupRef, SessionAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import type { ListRow } from "../../app/operations.ts";
import type { I18n } from "../../i18n/context.ts";
import { type ReadSpec, rowsOf } from "./read.ts";

// アカウントグループ（docs/nd-factory/work-teams.md）を読む所と、選ぶ欄に並べるもの。2 つ以上あるときだけ、選ばせる

export type AccountGroup = ListRow<"account_groups.list">;

/** 2 つ以上の人が選んでいるもの。places は、シークレットを移せる先 */
export type GroupScope = { readonly selected: AccountGroupRef; readonly name: string; readonly places: readonly GroupPlace[] };
export type GroupPlace = { readonly value: HeldAccountGroupRef; readonly label: string };

export const groupsSpec = (returnTo: string): ReadSpec<"R14" | "R17", AccountGroup[]> => ({
  reads: [{ op: "account_groups.list", item: {} }],
  offline: "unreadable",
  returnTo,
  select: (parts) => rowsOf<AccountGroup>(parts["account_groups.list"]),
});

/** シークレットを入れられる所。1 つだけの人は「どのグループでも使う」も選べない（サーバーが断る） */
export const placesOf = (groups: readonly AccountGroup[], t: I18n["t"]): GroupPlace[] =>
  groups.length < 2 ? [] : [...groups.map(({ account_group, name }) => ({ value: account_group, label: name })), { value: "any", label: t("screens.accountGroups.any") }];

/** 枠が 1 回だけ読む、本人のアカウントグループ。reload は、始める所を開いたときに読み直す */
export type AccountGroupsRead = { readonly read: "reading" | "failed" | "read"; readonly groups: readonly AccountGroup[]; readonly reload: () => void };
export const NO_GROUPS: AccountGroupsRead = { read: "reading", groups: [], reload: () => {} };

/** 使っているものの名前。1 つだけの人と、分からない間は null で、何も出さない */
export function groupNameOf({ groups }: Pick<AccountGroupsRead, "groups">, used: SessionAccountGroupRef | undefined, t: I18n["t"]): string | null {
  if (groups.length < 2 || used === undefined) return null;
  if (used === "none") return t("screens.accountGroups.notChosen");
  return groups.find(({ account_group }) => account_group === used)?.name ?? t("screens.accountGroups.gone");
}

/** セッションに渡せるシークレットの一覧で指すもの。選ばずに始めたセッションと、使っていたものを消したセッションでは指さない（「どのグループでも使う」ものだけが返る） */
export function groupToAsk({ read, groups }: AccountGroupsRead, used: SessionAccountGroupRef | undefined): AccountGroupRef | undefined {
  if (used === undefined || used === "none") return undefined;
  return read !== "read" || groups.some(({ account_group }) => account_group === used) ? used : undefined;
}
