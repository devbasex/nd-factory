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
