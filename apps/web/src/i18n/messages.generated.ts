// 翻訳のファイルから scripts/build-messages.ts が作る。手で直さない

import enRest from "./en.json";
import jaRest from "./ja.json";
import jaSettingsAuthSetup from "./messages/ja/settings/auth-setup.json";
import jaSettingsCommon from "./messages/ja/settings/common.json";
import jaSettingsMachines from "./messages/ja/settings/machines.json";
import jaSettingsMe from "./messages/ja/settings/me.json";
import jaSettingsNdf from "./messages/ja/settings/ndf.json";
import jaSettingsSaas from "./messages/ja/settings/saas.json";
import jaSettingsTabs from "./messages/ja/settings/tabs.json";
import jaSettingsTeam from "./messages/ja/settings/team.json";

export const en = {
  ...enRest,
};

export const ja = {
  ...jaRest,
  ...jaSettingsAuthSetup,
  ...jaSettingsCommon,
  ...jaSettingsMachines,
  ...jaSettingsMe,
  ...jaSettingsNdf,
  ...jaSettingsSaas,
  ...jaSettingsTabs,
  ...jaSettingsTeam,
  "settings": {
    ...jaSettingsAuthSetup["settings"],
    ...jaSettingsCommon["settings"],
    ...jaSettingsMachines["settings"],
    ...jaSettingsMe["settings"],
    ...jaSettingsNdf["settings"],
    ...jaSettingsSaas["settings"],
    ...jaSettingsTabs["settings"],
    ...jaSettingsTeam["settings"],
  },
};
