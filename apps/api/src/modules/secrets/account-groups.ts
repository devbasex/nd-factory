import { accountGroupsCodec, accountGroupsKey, type SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import type { Db } from "@nd-factory/core/db";
import { load } from "../projects/rows.ts";

// アカウントグループを取り違えない判定（docs/nd-factory/work-teams.md の「取り違えない守り」）。本人のシークレットが使う。コネクタの接続は、アカウントグループでなくチームで分ける（modules/connectors/connection-teams.ts）。
// フィーチャートグル account_groups は見ない。Off にしても守りを消さない

/** 本人のアカウントグループの行。2 つ目を足したことの無い人には無い */
export const loadAccountGroups = (db: Db, userId: string) => load(db, accountGroupsCodec, accountGroupsKey({ user_id: userId }), "users");
/** 本人が追加したアカウントグループ。初めのものは含まない */
export const addedGroupsOf = async (db: Db, userId: string): Promise<readonly { readonly group_id: string }[]> => (await loadAccountGroups(db, userId))?.row.groups ?? [];

type Usable = <T extends { readonly account_group?: string | undefined }>(held: readonly T[]) => { readonly own: T[]; readonly shared: T[] };

/**
 * セッションのアカウントグループで使えるものだけを、同じグループのもの（own）と「どのグループでも使う」もの（shared）に分ける関数を返す。
 * 列の無いものとセッションは、初めのアカウントグループに属する。none のセッションと、消したアカウントグループのセッションには own が無い。
 * 行を読むのは追加したアカウントグループのセッションだけである。呼ぶ側は、分けるものと並べて読む
 */
export async function usableInGroup(db: Db, userId: string, group: SessionAccountGroup | undefined): Promise<Usable> {
  const hasOwn = group === undefined || (group !== "none" && (await addedGroupsOf(db, userId)).some(({ group_id }) => group_id === group));
  return (held) => ({
    own: hasOwn ? held.filter((row) => row.account_group === group) : [],
    shared: held.filter((row) => row.account_group === "any"),
  });
}

/** アカウントグループを指さずに始めるセッションの列。2 つ以上の人には、選ばずに始めた印を付けて渡しすぎない。1 つの人には無い */
export const groupOfNewSession = async (db: Db, userId: string): Promise<"none" | undefined> => ((await addedGroupsOf(db, userId)).length > 0 ? "none" : undefined);
