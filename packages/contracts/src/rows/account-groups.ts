import { z } from "zod";
import { idOf } from "../ids.ts";
import { rowCodec, type RowCodec } from "../row-codec.ts";
import { overwriteRow, type RowKey } from "./common.ts";

// アカウントグループの行と、本人のシークレット・コネクタの接続・セッションの行が持つ account_group の列
// （docs/nd-factory/work-teams.md の「保存する形と操作」）

export const accountGroupId = idOf("acg");
// シークレットと接続の列。any は「どのグループでも使う」。列が無ければ、初めのアカウントグループのもの
export const heldAccountGroup = z.union([accountGroupId, z.literal("any")]);
// セッションの列。none は、選ばずに始めた印。列が無ければ、初めのアカウントグループを使う
export const sessionAccountGroup = z.union([accountGroupId, z.literal("none")]);
export type SessionAccountGroup = z.infer<typeof sessionAccountGroup>;

// 操作の入出力で、初めのアカウントグループを指す値。行には書かない（列が無いことが、初めのものを表す）
export const FIRST_ACCOUNT_GROUP = "default";
const firstAccountGroup = z.literal(FIRST_ACCOUNT_GROUP);
export const accountGroupRef = z.union([accountGroupId, firstAccountGroup]);
export type AccountGroupRef = z.infer<typeof accountGroupRef>;
// 一覧に返す、セッションが使っているもの。none は、選ばずに始めた印
export const sessionAccountGroupRef = z.union([accountGroupRef, z.literal("none")]);
export type SessionAccountGroupRef = z.infer<typeof sessionAccountGroupRef>;
export const heldAccountGroupRef = z.union([accountGroupId, firstAccountGroup, z.literal("any")]);
export type HeldAccountGroupRef = z.infer<typeof heldAccountGroupRef>;

// 初めのもののほかに、足せる数。1 行に収める
export const ACCOUNT_GROUPS_MAX = 20;
export const ACCOUNT_GROUP_NAME_MAX = 64;
export const accountGroupName = z.string().min(1).max(ACCOUNT_GROUP_NAME_MAX);

// アカウントグループ（USER#<利用者> / ACCOUNT_GROUPS）。1 人に 1 行で、2 つ目を足すまで無い
export const accountGroupsRow = overwriteRow(1, {
  user_id: idOf("usr"),
  // 初めのアカウントグループの名前。ID は持たず、列の無い行がこれに属する
  default_name: accountGroupName,
  groups: z.array(z.strictObject({ group_id: accountGroupId, name: accountGroupName })).max(ACCOUNT_GROUPS_MAX),
});
export const accountGroupsKey = (row: { readonly user_id: string }): RowKey => ({ pk: `USER#${row.user_id}`, sk: "ACCOUNT_GROUPS" });
export const accountGroupsCodec = rowCodec({ latest: { version: 1, schema: accountGroupsRow }, writeVersion: 1, keyOf: accountGroupsKey });

/**
 * account_group の列を足した版 2 の行の読み書き。列のある行だけを版 2 で書き、ほかは版 1 のまま書く。版 1 しか読めない API は列のある行を読めずに止まり、
 * 初めのアカウントグループのものとして渡さない。codec はどちらの版も読み、列のある行を書こうとすると value_lost で投げる。書くときは writerOf が返すものを使う
 */
export function groupedRowCodecs<L extends { readonly account_group?: string | undefined }>({ v1, v2, keyOf }: { readonly v1: z.ZodType; readonly v2: z.ZodType<L>; readonly keyOf: (row: L) => RowKey }) {
  const codec: RowCodec<L> = rowCodec<L, unknown>({
    latest: { version: 2, schema: v2 },
    previous: {
      version: 1,
      schema: v1,
      upgrade: (row) => ({ ...(row as L), schema_version: 2 }),
      downgrade: ({ account_group: _lost, ...row }) => ({ ...row, schema_version: 1 }),
    },
    writeVersion: 1,
    keyOf,
  });
  const grouped: RowCodec<L> = rowCodec<L, unknown>({ latest: { version: 2, schema: v2 }, writeVersion: 2, keyOf });
  return { codec, writerOf: (row: Pick<L, "account_group">): RowCodec<L> => (row.account_group === undefined ? codec : grouped) };
}
