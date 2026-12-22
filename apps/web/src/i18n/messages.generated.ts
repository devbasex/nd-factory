// 翻訳のファイルから scripts/build-messages.ts が作る。手で直さない

import enRest from "./en.json";
import jaRest from "./ja.json";

export const en = {
  ...enRest,
};

export const ja = {
  ...jaRest,
};
