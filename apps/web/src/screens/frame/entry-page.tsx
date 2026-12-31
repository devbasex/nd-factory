import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { type EntryKind, PANEL_KINDS } from "../../ui/panels.ts";
import { TopBar } from "../../ui/top-bar.tsx";

/** 自分の入口から開く種類（ui/panels.ts の ENTRY_PANELS）を、640 px 未満で 1 つのページで開くときの枠。上に「戻る」と題を置く */
export function EntryPage({ kind, children }: { kind: EntryKind; children?: ReactNode }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <div className="nd-entry-page" data-page={kind}>
      <div className="nd-entry-head">
        <Button aria-label={t("common.back")} onClick={() => void navigate(-1)} data-part="page-back">
          <Icon>
            <path d="M15 5l-7 7 7 7" />
          </Icon>
        </Button>
        <TopBar title={t(PANEL_KINDS[kind].title)} />
      </div>
      {children}
    </div>
  );
}
