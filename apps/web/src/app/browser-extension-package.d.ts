// scripts/browser-extension-plugin.ts が、フロントと一緒に配る拡張機能の zip の URL とバージョンを返す
declare module "virtual:nd-browser-extension" {
  export const url: string;
  export const version: string;
}
