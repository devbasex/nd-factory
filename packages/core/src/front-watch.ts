import { type MachineRow, PURGE_PENDING } from "@nd-factory/contracts/rows/local";
import { frontWatchCodec, frontWatchKey } from "@nd-factory/contracts/rows/local/front-watches";
import { v4 } from "uuid";
import { cond, type TransactItem } from "./conditional-write.ts";

/**
 * 見張りの行を置く書き込み（docs/nd-factory/detail/decisions.md の「見張りの行」）。依頼を作る書き込みと同じトランザクションに足す。
 * 行があれば中の食い違いを残し、版だけを進める。照らす側が「待っているものが無い」と読んで行を消すのと並んでも、消す側の条件が外れる。
 * フィーチャートグル front_check は見ない。On にした回から、前に作った依頼も照らすためである
 */
export const frontWatchWrite = ({ machine_id, user_id }: Pick<MachineRow, "machine_id" | "user_id">): TransactItem => ({
  table: "local",
  op: "update",
  key: frontWatchKey({ machine_id }),
  update: [
    { kind: "set", path: "schema_version", value: frontWatchCodec.writeVersion },
    { kind: "set", path: "machine_id", value: machine_id },
    { kind: "set", path: "user_id", value: user_id },
    { kind: "set", path: "purge_pending", value: PURGE_PENDING },
    { kind: "set", path: "incarnation", value: v4(), ifAbsent: true },
    { kind: "increment", path: "version", by: 1, from: 0 },
  ],
  condition: cond.or(cond.exists("pk"), cond.notExists("pk")),
  onConflict: "fail",
});
