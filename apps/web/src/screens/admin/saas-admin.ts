import type { EnvironmentKind } from "@nd-factory/contracts/values";
import { createContext } from "react";
import type { MessageKey } from "../../i18n/translate.ts";

// 設定の「SaaS 管理」（R26。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」）を出すかと、そこに出す環境の種類。
// 起動が読んだ users.get の saas_admin から決め、SaaS オーナーでなければ null（区分のタブを出さず、R26 を開くと R2 へ移す）

export type SaasAdmin = {
  // 設定のファイルの environment_kind。書いていない設置では null
  environmentKind: EnvironmentKind | null;
  // 自分を SaaS オーナーから外した後に呼ぶ。区分を消し、設定の「アカウント」へ移す
  leave: () => void;
};

export const SaasAdminContext = createContext<SaasAdmin | null>(null);

/** 一覧の上に出す「この環境: 開発」の文のキー。環境の名前は出さない（Value 7）。種類が分からなければ、その旨を出す */
export function environmentKey(kind: EnvironmentKind | null): MessageKey {
  return kind === null ? "settings.saas.environment.unknown" : ENVIRONMENT_KEYS[kind];
}

const ENVIRONMENT_KEYS: Readonly<Record<EnvironmentKind, MessageKey>> = {
  development: "settings.saas.environment.development",
  production: "settings.saas.environment.production",
};
