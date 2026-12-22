import { z } from "zod";
import { flagName } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { overwriteRow, versionlessRow, type RowKey } from "./common.ts";

// db-saas の行（docs/nd-factory/detail/saas-admin.md の「db-saas の行」）。環境ごとのフィーチャートグルの値と SaaS オーナーを置く。
// フラグの値はどれも 1 つの区切り FLAGS に置き、API の提供者が 1 回の強整合の読みで全部を引く

export const FLAGS_PK = "FLAGS";

// 全体の値（FLAGS / GLOBAL#<名前>）。上書き。その環境のすべての利用者への On か Off
export const globalFlagRow = overwriteRow(1, { name: flagName, on: z.boolean(), updated_at: utcDateTime });
export type GlobalFlagRow = z.infer<typeof globalFlagRow>;
export const globalFlagKey = (row: GlobalFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `GLOBAL#${row.name}` });

// 利用者の値（FLAGS / USER#<利用者>#<名前>）。上書き。その利用者だけの On か Off。チームの段の行は作らない
export const userFlagRow = overwriteRow(1, { name: flagName, user_id: idOf("usr"), on: z.boolean(), updated_at: utcDateTime });
export type UserFlagRow = z.infer<typeof userFlagRow>;
export const userFlagKey = (row: UserFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `USER#${row.user_id}#${row.name}` });

// 新しく足した行で、前の版の行が無いため旧形式の補いを持たない
export const globalFlagCodec = rowCodec({ latest: { version: 1, schema: globalFlagRow }, writeVersion: 1, keyOf: globalFlagKey });
export const userFlagCodec = rowCodec({ latest: { version: 1, schema: userFlagRow }, writeVersion: 1, keyOf: userFlagKey });

// 通知のトグルの導入を終えた印（FLAGS / MARK#notice）。作るだけ。導入の時の移行の終わりか、移行が開けた環境の初めてのサインイン（印がまだ無いとき）で書く。
// 無い環境は導入の前から通知を送っていて移行がまだなので、値の無い通知のフラグを On とみなし、反映から移行までの間に通知を止めない。
// 移行は印があれば何もしないので、2 回流しても SaaS オーナーが外した値を戻さない
export const FLAG_MARK_SK_PREFIX = "MARK#";
export const noticeFlagMarkRow = versionlessRow(1, { introduced_at: utcDateTime });
export type NoticeFlagMarkRow = z.infer<typeof noticeFlagMarkRow>;
export const noticeFlagMarkKey = (_row?: NoticeFlagMarkRow): RowKey => ({ pk: FLAGS_PK, sk: `${FLAG_MARK_SK_PREFIX}notice` });
export const noticeFlagMarkCodec = rowCodec({ latest: { version: 1, schema: noticeFlagMarkRow }, writeVersion: 1, keyOf: noticeFlagMarkKey });

// SaaS オーナーの行はどれも 1 つの区切り OWNERS に置き、一覧を 1 回の強整合の読みで引く
export const OWNERS_PK = "OWNERS";
export const SAAS_OWNER_MARK_SK = "MARK";

// 「SaaS オーナーを付けた」印（OWNERS / MARK）。上書き。最初の SaaS オーナーを付けるときに「まだ無い」を条件に 1 回だけ作り、
// 足す・外すたびに版を条件に owners を変える。並んだ足し・外しはこの行の版で取り合い、数えた後に 0 人になることが無い
export const saasOwnerMarkRow = overwriteRow(1, { owners: z.int().min(0), assigned_at: utcDateTime });
export type SaasOwnerMarkRow = z.infer<typeof saasOwnerMarkRow>;
export const saasOwnerMarkKey = (_row: SaasOwnerMarkRow): RowKey => ({ pk: OWNERS_PK, sk: SAAS_OWNER_MARK_SK });

// SaaS オーナー（OWNERS / OWNER#<利用者>）。作ると消すだけ。利用者の行には写さない
export const saasOwnerRow = versionlessRow(1, { user_id: idOf("usr"), added_at: utcDateTime });
export type SaasOwnerRow = z.infer<typeof saasOwnerRow>;
export const saasOwnerKey = (row: Pick<SaasOwnerRow, "user_id">): RowKey => ({ pk: OWNERS_PK, sk: `OWNER#${row.user_id}` });

export const saasOwnerMarkCodec = rowCodec({ latest: { version: 1, schema: saasOwnerMarkRow }, writeVersion: 1, keyOf: saasOwnerMarkKey });
export const saasOwnerCodec = rowCodec({ latest: { version: 1, schema: saasOwnerRow }, writeVersion: 1, keyOf: saasOwnerKey });
