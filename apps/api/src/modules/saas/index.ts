import { FEATURE_DISABLED, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { Handler } from "@nd-factory/core/dispatch";
import { personOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import type { FeatureFlags } from "./flags.ts";

// SaaS 管理のモジュール（docs/nd-factory/detail/saas-admin.md）。今はフィーチャートグルの読み出しと、Off の機能の操作を断る部品だけ

export { featureFlagsOf, type FeatureFlags } from "./flags.ts";

// トグルが Off の機能の操作を、呼んだ人（委任なら委任した人）に効く値で 404 feature_disabled で断る。On ならそのまま handler へ渡す
export function whenFlagOn(flags: FeatureFlags, name: FeatureFlagName, handler: Handler): Handler {
  return async (item, ctx) => ((await flags.isOn(name, personOf(ctx))) ? handler(item, ctx) : { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] });
}

export function createSaasHandlers(flags: FeatureFlags): Readonly<Record<string, Handler>> {
  return {
    "feature_flags.get": async (_item, ctx) => ({ result: { ok: true, item: { flags: await flags.valuesFor(personOf(ctx)) } }, writes: [] }),
  };
}
