import { MACHINE_API_GRANTS, type TableGrants } from "../../../contracts/test/fixtures/machine-tables.ts";
import type { Db, TableName } from "../../src/db.ts";

const WRITE_ACTIONS = { put: "PutItem", update: "UpdateItem", delete: "DeleteItem", check: "ConditionCheckItem" } as const;

/** 許していないテーブルと操作を、DynamoDB と同じ名前の例外（AccessDeniedException）で拒む Db */
export function grantedDb(db: Db, grants: TableGrants = MACHINE_API_GRANTS): Db {
  const allow = (table: TableName, action: NonNullable<TableGrants[TableName]>[number]): void => {
    if (grants[table]?.includes(action) !== true) throw Object.assign(new Error(`権限が無い: ${action} ${table}`), { name: "AccessDeniedException" });
  };
  return {
    async get(table, ...rest) {
      allow(table, "GetItem");
      return db.get(table, ...rest);
    },
    async getMany(table, ...rest) {
      allow(table, "BatchGetItem");
      return db.getMany(table, ...rest);
    },
    async query(table, ...rest) {
      allow(table, "Query");
      return db.query(table, ...rest);
    },
    async queryIndex(table, ...rest) {
      allow(table, "QueryIndex");
      return db.queryIndex(table, ...rest);
    },
    async queryNewIndex(table, ...rest) {
      allow(table, "QueryIndex");
      return db.queryNewIndex(table, ...rest);
    },
    // 表の移しと定期の片付けが使う。要求の処理だけをする関数には許していない
    async scan(table, ...rest) {
      allow(table, "Scan");
      return db.scan(table, ...rest);
    },
    async transactWrite(items) {
      for (const item of items) allow(item.table, WRITE_ACTIONS[item.op]);
      return db.transactWrite(items);
    },
    async update(table, ...rest) {
      allow(table, "UpdateItem");
      return db.update(table, ...rest);
    },
  };
}
