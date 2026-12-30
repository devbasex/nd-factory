import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// プラグイン（チームではコネクタ）とシークレットの違いの 1 文と、同じ設定の中のもう一方を開くリンク（docs/nd-factory/connectors.md の「メニューの構成」）

const GUIDES = {
  plugins: { text: "screens.plugins.guide", link: "screens.plugins.secrets", item: "secrets" },
  secrets: { text: "screens.plugins.secretGuide", link: "screens.plugins.open", item: "plugins" },
  connectors: { text: "screens.connectors.team.difference", link: "screens.plugins.secrets", item: "secrets" },
  teamSecrets: { text: "screens.connectors.team.secretDifference", link: "screens.connectors.team.open", item: "connectors" },
} as const satisfies Record<string, { text: MessageKey; link: MessageKey; item: string }>;

export function DifferenceGuide({ at }: { at: keyof typeof GUIDES }) {
  const { t } = useI18n();
  const { text, link, item } = GUIDES[at];
  // 一覧から開いたページの戻り先を見分ける履歴の state を残す
  const state: unknown = useLocation().state;
  return (
    <p data-part="guide">
      {t(text)}{" "}
      <Link to={`?item=${item}`} replace state={state}>
        {t(link)}
      </Link>
    </p>
  );
}
