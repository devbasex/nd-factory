import { useContext } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";
import { SystemMessageHistoryContext, useHistoryValue } from "../../ui/system-message-history.ts";
import { countText } from "./bell-items.ts";
import { useOpenMessages } from "./open-messages.ts";

/** 下端の帯の右端の、システムメッセージの履歴の入口。最後に開いた後に増えた件数を、色も動きも付けずに添える */
export function MessagesButton() {
  const { t } = useI18n();
  const open = useOpenMessages();
  const { unseen } = useHistoryValue(useContext(SystemMessageHistoryContext));
  if (open === null) return null;
  const name = unseen === 0 ? t("systemMessages.history.title") : t("systemMessages.history.unseen", { count: unseen });
  return (
    <button type="button" className="nd-bar-messages" aria-label={name} title={name} onClick={open} data-part="open-messages">
      <Icon>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" />
      </Icon>
      {unseen === 0 ? null : <span aria-hidden="true">{countText(unseen)}</span>}
    </button>
  );
}
