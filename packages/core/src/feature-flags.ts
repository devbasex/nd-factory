import { FEATURE_FLAGS, isFeatureFlagName, requiredFlagOf } from "@nd-factory/contracts/feature-flags";

// フィーチャートグルの判定（docs/nd-factory/detail/saas-admin.md の「判定の順」）。API の提供者と SaaS 管理ページの「この人に効く値」が同じ関数を使う。
// 1 つのフラグの値は、段を上から順に見て最初に見つかった値で決まる。どの段にも無ければ定義の既定値

// 段。チームの段は、データの形だけ空けて作らない（値を入れる書き手が無い）
export type FlagStep = "user" | "team" | "global";

// 上から順に見る段
const STEPS: readonly FlagStep[] = ["user", "team", "global"];

// 1 人の評価に使う段ごとの値。鍵はフラグの名前。無い段は値が無いのと同じ
export type FlagSettings = Readonly<Partial<Record<FlagStep, ReadonlyMap<string, unknown>>>>;

// 段で決めた値。どの段にも無ければ undefined（決めていない）。真偽でない値は、その段に値が無いのと同じに扱う
export function decidedValue(name: string, settings: FlagSettings | null): boolean | undefined {
  return STEPS.map((step) => settings?.[step]?.get(name)).find((value) => typeof value === "boolean");
}

// フラグの値。定義に無い名前・読めなかった（settings が null）ときは、既定値が On でも Off（SaaS オーナーが止めた機能を、読めない間だけ動かさない）。
// 先に On でなければならないトグル（定義の requires）が Off の間も Off
export function decideFlag(name: string, settings: FlagSettings | null): boolean {
  if (settings === null || !isFeatureFlagName(name)) return false;
  const required = requiredFlagOf(name);
  if (required !== undefined && !decideFlag(required, settings)) return false;
  return decidedValue(name, settings) ?? FEATURE_FLAGS[name].defaultValue;
}
