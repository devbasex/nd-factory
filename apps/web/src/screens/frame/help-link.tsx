import type { MouseEvent } from "react";
import { Link, useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { helpPath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";

/** ヘッダーの「ヘルプ」。focusHelp は、もう開いているヘルプへ、読んでいた文書のまま移る。開いていなければ null で、目次を開く */
export function HelpLink({ focusHelp }: { focusHelp: (() => void) | null }) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const home = helpPath();
  const current = pathname === home || pathname.startsWith(`${home}/`);
  const onClick = (event: MouseEvent) => {
    // 別のタブで開く押し方は、リンクに任せる
    if (focusHelp === null || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    focusHelp();
  };
  return (
    <Link className="nd-header-item nd-help-link" to={home} title={t("routes.help.title")} aria-current={current ? "page" : undefined} onClick={onClick} data-nav="help">
      <Icon>
        <circle cx="12" cy="12" r="9" />
        <path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1.9-1.1 1.8M12 16.6v.1" />
      </Icon>
      <span className="nd-help-name">{t("routes.help.title")}</span>
    </Link>
  );
}
