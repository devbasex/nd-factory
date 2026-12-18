import type { TablePurpose } from "../../src/tables.ts";

// マシンの API の関数が触ってよいテーブルと操作（#939）。infra のテストがスタックの権限と同じことを確かめ、
// apps/api のテストがこの外を触ると拒む Db（packages/core/test/fakes/granted-db.ts）を使う。QueryIndex は索引を引くこと

type TableAction = "GetItem" | "Query" | "QueryIndex" | "PutItem" | "UpdateItem" | "DeleteItem" | "ConditionCheckItem";
export type TableGrants = Readonly<Partial<Record<TablePurpose, readonly TableAction[]>>>;

const READ_WRITE: readonly TableAction[] = ["GetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"];

export const MACHINE_API_GRANTS: TableGrants = {
  local: [...READ_WRITE, "QueryIndex"],
  sprints: [...READ_WRITE, "QueryIndex"],
  events: READ_WRITE,
  decisions: [...READ_WRITE, "QueryIndex"],
  audit: ["PutItem"],
  notices: ["PutItem"],
  teams: ["GetItem", "Query", "QueryIndex"],
  projects: ["GetItem", "Query", "QueryIndex", "UpdateItem", "ConditionCheckItem"],
  secrets: ["GetItem", "Query"],
  // 始める指示に載せる持ち主の対話の言語（#1265）
  users: ["GetItem"],
};
