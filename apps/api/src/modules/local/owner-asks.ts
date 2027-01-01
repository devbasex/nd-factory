import type { MarkChange } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";

/**
 * 利用者の区切りに置き、PC が受け取る行（ユーザーの設定・シークレットの確かめ・設定の控え・利用者の行の進め方）の書き込みが進める印。
 * 行からは渡る PC が決まらないので、持ち主のつながったことのある PC の asks をどれも進め、ハートビートの短い道に受け取りを遅らせない
 */
export const ownerAsks = async (db: Db, userId: Id<"usr">): Promise<readonly MarkChange[]> =>
  (await readOwnerMachines(db, userId)).filter(({ state }) => state === "online").map(({ machine_id }) => ({ machine_id, machine: ["asks"] }));
