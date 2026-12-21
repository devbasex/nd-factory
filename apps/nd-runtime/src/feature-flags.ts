import { FEATURE_FLAGS, type EvaluatedFlag, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";

// ハートビートの応答で受けた、マシンの持ち主に効くフィーチャートグル（#1750。docs/nd-factory/detail/saas-admin.md の「評価する所」）。
// 評価は API だけが行い、ここは受けた名前と真偽を引くだけ。応答に値が無い（この項目を知らない前の API）ときと、受けていない名前は定義の既定値（Off）

export type FeatureFlagHolder = {
  // 次のハートビートの応答の値。載っていなければ既定値に戻す
  readonly accept: (received: readonly EvaluatedFlag[] | undefined) => void;
  readonly isOn: (name: FeatureFlagName) => boolean;
};

export function createFeatureFlagHolder(): FeatureFlagHolder {
  let values: ReadonlyMap<string, boolean> = new Map();
  return {
    accept: (received) => {
      values = new Map((received ?? []).map((flag) => [flag.name, flag.on]));
    },
    isOn: (name) => values.get(name) ?? FEATURE_FLAGS[name].defaultValue,
  };
}
