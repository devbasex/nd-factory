import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import { type OperationName, UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";

// サーバーの側に受けるコードがまだ無い操作を呼ぶ、設定の項目（?item= の値）と、呼ぶ操作。
// 設定の項目の行・検索・セットアップの入口が、どれもここで出すかを決める。フィーチャートグルで隠す項目もここで決める

/** @internal */
export const ITEM_OPERATIONS: Readonly<Partial<Record<string, readonly OperationName[]>>> = {
  delegations: ["delegations.list", "delegations.create", "delegations.revoke"],
  usage: ["usage.get", "usage_records.list", "spend_caps.update"],
};

const UNSERVED: ReadonlySet<string> = new Set(UNSERVED_OPERATIONS);

/** 設定の項目を出すか。呼ぶ操作が UNSERVED_OPERATIONS に残る間は出さず、一覧から外すと出る */
export const itemServed = (id: string): boolean => !(ITEM_OPERATIONS[id] ?? []).some((name) => UNSERVED.has(name));

// フィーチャートグルが On の人にだけ出す、設定の項目
const ITEM_FLAGS: Readonly<Partial<Record<string, FeatureFlagName>>> = { browsers: "local_browser", "child-mode": "guide.kids_mode", children: "guide.kids_mode", "session-carry": "session_move", connectors: "connectors", developer: "local_browser", "local-env": "local_environment", plugins: "plugins" };

/** フィーチャートグルで隠れていない項目か。flags は自分に効く値（FeatureFlagsContext）で、まだ読めていないフラグは Off と数える */
export function itemOn(id: string, flags: ReadonlyMap<string, boolean>): boolean {
  const flag = ITEM_FLAGS[id];
  return flag === undefined || flags.get(flag) === true;
}
