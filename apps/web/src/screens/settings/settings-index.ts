import type { MessageKey } from "../../i18n/translate.ts";
import { itemOn, itemServed } from "./served-items.ts";

// 設定の項目の一覧。検索・コマンドと、設定のパネルの探す欄が、開いていない区分の項目を見つけるのに使う。
// フィーチャートグルで隠す項目も並べ、使う側が itemOn で絞る

const servedOnly = (items: readonly { id: string; title: MessageKey }[]) => items.filter(({ id }) => itemServed(id));

/** 設定の「アカウント」（R14）の項目。id は ?item= の値 */
export const ME_ITEMS = servedOnly([
  { id: "profile", title: "settings.me.profile" },
  { id: "logins", title: "settings.me.logins" },
  { id: "mfa", title: "settings.me.mfa" },
  { id: "auth", title: "settings.machines.auth.title" },
  { id: "notifications", title: "settings.me.notifications" },
  { id: "domains", title: "settings.me.domains" },
  { id: "browsers", title: "settings.me.browsers" },
  { id: "plugins", title: "settings.me.plugins" },
  { id: "secrets", title: "settings.secrets.title" },
  { id: "delegations", title: "settings.me.delegations" },
  { id: "teams", title: "settings.me.teams" },
  { id: "work", title: "settings.me.work" },
]);

/** プラグインを使える人にだけ、アカウントの「プラグイン」と「シークレット」をまとめる項目の名前。どちらの ?item= も、この項目のそれぞれの表示を開く */
export function mergedTitle(id: string, flags: ReadonlyMap<string, boolean>): MessageKey | null {
  return (id === "plugins" || id === "secrets") && itemOn("plugins", flags) ? "settings.me.pluginsAndSecrets" : null;
}

/** 設定の「自分のマシン」（R19）の項目。どのマシンにもある項目だけを並べる */
export const MACHINE_ITEMS = servedOnly([
  { id: "environment", title: "settings.machines.environment" },
  { id: "local-env", title: "local.env.title" },
  { id: "auth", title: "settings.machines.auth.title" },
  { id: "containers", title: "settings.machines.containers" },
  { id: "dev-containers", title: "settings.machines.devContainers.title" },
  { id: "limits", title: "settings.machines.limits" },
  { id: "session-carry", title: "settings.machines.sessionCarry" },
  { id: "removal", title: "settings.machines.removal" },
]);

/** 設定の「チーム」（R9）の項目。メンバーにも見られる項目だけを出すので、どのチームにも出す */
export const TEAM_ITEMS = servedOnly([
  { id: "name", title: "settings.team.name" },
  { id: "members", title: "settings.team.members" },
  { id: "github", title: "settings.team.github" },
  { id: "projects", title: "settings.team.projects" },
  { id: "connectors", title: "settings.team.connectors" },
  { id: "secrets", title: "settings.secrets.title" },
  { id: "usage", title: "settings.team.usage" },
  { id: "audit", title: "settings.team.audit" },
]);
