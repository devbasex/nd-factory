import { FEATURE_DISABLED, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { personOf } from "../projects/rows.ts";
import { displayNameOf } from "../teams/seats.ts";
import { failed } from "../teams/rules.ts";
import { listSaasAuditRecords } from "./audit-records.ts";
import { listDeveloperModes, updateDeveloperMode } from "./developer-modes.ts";
import { readFeatureUsage } from "./feature-usage.ts";
import { listFlagValues, updateFlagValue } from "./flag-values.ts";
import type { FeatureFlags } from "./flags.ts";
import { addSaasOwner, getSaasUser, readOwners, removeSaasOwner, requireSaasOwner, type SaasOwnerCheck } from "./owners.ts";

// SaaS 管理のモジュール（docs/nd-factory/detail/saas-admin.md）。フィーチャートグルの評価と読み出し、Off の機能の操作を断る部品、
// SaaS オーナーだけが呼べる SaaS 管理の操作（フラグの値・SaaS オーナー・開発者モード・操作の記録）

export { developerModeChecks } from "./developer-mode-check.ts";
export { hasDeveloperMode } from "./developer-mode-rows.ts";
export { featureFlagsOf, type FeatureFlags } from "./flags.ts";
export { firstSaasOwnerAtSignin, readOwners, releaseSaasOwnerOf, saasAdminOf } from "./owners.ts";

// トグルが Off の機能の操作を、呼んだ人（委任なら委任した人）に効く値で 404 feature_disabled で断る。On ならそのまま handler へ渡す
export function whenFlagOn(flags: Pick<FeatureFlags, "isOn">, name: FeatureFlagName, handler: Handler): Handler {
  return async (item, ctx) => ((await flags.isOn(name, personOf(ctx))) ? handler(item, ctx) : { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] });
}

// SaaS オーナー（委任なら委任した人）だけが通る操作。ほかの人には 404 not_found
type OwnerHandler = (item: unknown, ctx: HandlerContext, me: Extract<SaasOwnerCheck, { ok: true }>) => Promise<HandlerOutput>;
const ownersOnly =
  (handle: OwnerHandler): Handler =>
  async (item, ctx) => {
    const me = await requireSaasOwner(ctx);
    return me.ok ? handle(item, ctx, me) : me.refused;
  };

const userIdOf = (item: unknown): Id<"usr"> => (item as { readonly user_id: Id<"usr"> }).user_id;

export function createSaasHandlers(flags: FeatureFlags, visibleProjects: ProjectModuleDeps["visibleProjects"]): Readonly<Record<string, Handler>> {
  // SaaS オーナーかを先に見る。ほかの人には、トグルの値によらず 404 not_found
  const developer = (handle: OwnerHandler): Handler => ownersOnly((item, ctx, me) => whenFlagOn(flags, "local_browser", (i, c) => handle(i, c, me))(item, ctx));
  return {
    "feature_flags.get": async (_item, ctx) => ({ result: { ok: true, item: { flags: await flags.valuesFor(personOf(ctx)) } }, writes: [] }),
    "saas_users.get": ownersOnly((item, ctx) => getSaasUser(ctx.db, item as Parameters<typeof getSaasUser>[1])),
    "saas_flags.list": ownersOnly((_item, ctx) => listFlagValues(ctx)),
    "saas_flags.update": ownersOnly((item, ctx, me) => updateFlagValue(ctx, me, item as Parameters<typeof updateFlagValue>[2])),
    "saas_owners.list": ownersOnly(async (_item, ctx) => {
      const owners = await readOwners(ctx.db);
      const items = await Promise.all(owners.map(async ({ row }) => ({ user_id: row.user_id, display_name: await displayNameOf(ctx.db, row.user_id as Id<"usr">), added_at: row.added_at })));
      return { result: { ok: true, items, next_cursor: null }, writes: [] };
    }),
    "saas_owners.add": ownersOnly((item, ctx, me) => addSaasOwner(ctx, me, userIdOf(item))),
    "saas_owners.remove": ownersOnly((item, ctx, me) => removeSaasOwner(ctx, me, userIdOf(item))),
    "saas_developer_modes.list": developer(async (item, ctx, me) => listDeveloperModes(ctx, me, await visibleProjects(ctx.principal), item as Parameters<typeof listDeveloperModes>[3])),
    "saas_developer_modes.update": developer(async (item, ctx, me) => updateDeveloperMode(ctx, me, await visibleProjects(ctx.principal), item as Parameters<typeof updateDeveloperMode>[3])),
    "saas_audit_records.list": ownersOnly((item, ctx, me) => listSaasAuditRecords(ctx.db, item as Parameters<typeof listSaasAuditRecords>[1], me.person, () => visibleProjects(ctx.principal))),
    "saas_feature_usage.get": ownersOnly(async (_item, ctx) => ({ result: { ok: true, item: await readFeatureUsage(ctx.db) }, writes: [] })),
  };
}
