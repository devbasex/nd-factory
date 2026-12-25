import type { TablePurpose } from "../../src/tables.ts";

// マシンの API の関数が触ってよいテーブルと操作（#939）。infra のテストがスタックの権限と同じことを確かめ、
// apps/api のテストがこの外を触ると拒む Db（packages/core/test/fakes/granted-db.ts）を使う。QueryIndex は索引を引くこと

type TableAction = "GetItem" | "BatchGetItem" | "Query" | "QueryIndex" | "PutItem" | "UpdateItem" | "DeleteItem" | "ConditionCheckItem";
export type TableGrants = Readonly<Partial<Record<TablePurpose | "connectors", readonly TableAction[]>>>;

const READ_WRITE: readonly TableAction[] = ["GetItem", "BatchGetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"];

export const MACHINE_API_GRANTS: TableGrants = {
  local: [...READ_WRITE, "QueryIndex"],
  sprints: [...READ_WRITE, "QueryIndex"],
  events: READ_WRITE,
  decisions: [...READ_WRITE, "QueryIndex"],
  audit: ["PutItem"],
  // 引くのは、設定の控えに書く通知の受け取り方（#2119）
  notices: ["PutItem", "Query"],
  teams: ["GetItem", "Query", "QueryIndex"],
  projects: ["GetItem", "Query", "QueryIndex", "UpdateItem", "ConditionCheckItem"],
  secrets: ["GetItem", "Query"],
  // 始める指示に載せる持ち主の対話の言語（#1265）と、確定なしで変えるアカウントの表示の好み（#1935）
  users: ["GetItem", "PutItem"],
  // ハートビートの応答に載せる、持ち主に効くフィーチャートグル（#1750）
  saas: ["Query"],
  // コネクタの証明の発行（#2537）。表はまだスタックに無く、足す Issue（#2539）が同じ許可を渡す
  connectors: ["PutItem"],
};

// PC から転送の値を受ける関数（secret-intake-fn。#1505）が触ってよいテーブルと操作。マシンの要求の照合（表 local と記録）と、
// 確定した本人として登録するための席・プロジェクトの読み出しと照らし、表 secrets の書き込みだけ。復号の権限は KMS の側で持たない
export const SECRET_INTAKE_GRANTS: TableGrants = {
  local: READ_WRITE,
  audit: ["PutItem"],
  teams: ["GetItem", "Query", "QueryIndex", "ConditionCheckItem"],
  projects: ["GetItem", "Query", "QueryIndex", "ConditionCheckItem"],
  secrets: ["GetItem", "Query", "PutItem", "UpdateItem", "ConditionCheckItem"],
};
