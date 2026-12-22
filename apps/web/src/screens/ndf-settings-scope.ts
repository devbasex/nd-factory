import type { MessageKey, Translator } from "../i18n/translate.ts";

const SCOPE_KEYS: Readonly<Record<string, MessageKey>> = {
  default: "settings.ndf.scopes.default",
  user: "settings.ndf.scopes.user",
  pc: "settings.ndf.scopes.pc",
  container: "settings.ndf.scopes.container",
  repo: "settings.ndf.scopes.repo",
  local: "settings.ndf.scopes.local",
  launch: "settings.ndf.scopes.launch",
};

/** スコープの名前。NDF が足した知らないスコープは、その語のまま出す */
export const scopeName = (t: Translator, scope: string): string => {
  const key = SCOPE_KEYS[scope];
  return key === undefined ? scope : t(key);
};

const REASON_KEYS: Readonly<Record<string, MessageKey>> = {
  overridden: "settings.ndf.reasons.overridden",
  larger: "settings.ndf.reasons.larger",
  smaller: "settings.ndf.reasons.smaller",
  scope_not_allowed: "settings.ndf.reasons.scope_not_allowed",
  invalid: "settings.ndf.reasons.invalid",
  removed: "settings.ndf.reasons.removed",
};

/** 値を使わなかった理由。NDF が足した知らない理由は、その語のまま出す */
export const reasonText = (t: Translator, code: string): string => {
  const key = REASON_KEYS[code];
  return key === undefined ? t("settings.ndf.reasons.other", { reason: code }) : t(key);
};
