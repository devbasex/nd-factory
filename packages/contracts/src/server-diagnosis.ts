import { z } from "zod";

// 診断の関数（docs/nd-factory/server-diagnosis.md）の頼みの形と、集計に使うログの項目の名前。
// 項目の名前は、ログを出す側と診断の関数の両方のテストが照らす。どちらかだけを変えると集計が黙って空になるので、ここの 1 か所に置く

export const DIAGNOSIS_LOG_FIELDS = {
  level: "level",
  operation: "operation",
  job: "job",
  error: "error",
  cause: "cause",
  status: "status",
  access: "access",
  outcome: "outcome",
  readUnits: "read_units",
  writeUnits: "write_units",
  writeTables: "write_tables",
  reading: "reading",
  stateFrom: "state_from",
  stateTo: "state_to",
} as const;

/** どの PC からも送られ続けて並びを埋めるので、状態を変える操作の集計から除く操作 */
export const DIAGNOSIS_HEARTBEAT_OPERATION = "machine.heartbeats.create";

const at = z.iso.datetime();

/** 頼み。ほかの項目があれば断る。期間の長さと古さは、今の時刻を持つ診断の関数が照らす */
export const diagnosisRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["failures", "changes", "reads", "writes"]), from: at, to: at }),
  z.strictObject({ kind: z.literal("storage") }),
]);
