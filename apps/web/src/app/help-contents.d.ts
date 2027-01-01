// scripts/help-plugin.ts が、ヘルプの目次（help.json・help-page.json）と、文書の id から引く本文の Markdown（default）と検索で見る文字（texts）を読む関数（文書ごとの塊）と、helpKey（リポジトリとパス）から引く画像の URL を返す
declare module "virtual:nd-help" {
  import type { HelpCatalog, HelpPage } from "@nd-factory/contracts/help";
  import type { HelpText } from "../screens/help/texts.ts";

  export const catalog: HelpCatalog;
  export const page: HelpPage;
  export const bodies: Readonly<Record<string, () => Promise<{ default: string; texts: readonly HelpText[] }>>>;
  export const images: Readonly<Record<string, string>>;
}
