import type { AccountGroupRef, HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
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
