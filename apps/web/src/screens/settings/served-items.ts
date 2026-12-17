import { type OperationName, UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";

// サーバーの側に受けるコードがまだ無い操作を呼ぶ、設定の項目（?item= の値）と、呼ぶ操作。
// 設定の項目の行・検索・セットアップの入口が、どれもここで出すかを決める

/** @internal */
export const ITEM_OPERATIONS: Readonly<Partial<Record<string, readonly OperationName[]>>> = {
  delegations: ["delegations.list", "delegations.create", "delegations.revoke"],
  usage: ["usage.get", "usage_records.list", "spend_caps.update"],
};

const UNSERVED: ReadonlySet<string> = new Set(UNSERVED_OPERATIONS);

/** 設定の項目を出すか。呼ぶ操作が UNSERVED_OPERATIONS に残る間は出さず、一覧から外すと出る */
export const itemServed = (id: string): boolean => !(ITEM_OPERATIONS[id] ?? []).some((name) => UNSERVED.has(name));
