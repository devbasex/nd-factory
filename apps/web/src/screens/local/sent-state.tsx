import { useI18n } from "../../i18n/context.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import type { SentMark } from "./sent-rows.ts";

/** 送った文の行に添える、状態と小さな注記（sent-rows.ts が決める） */
export function SentState({ mark }: { mark: SentMark }) {
  const { t } = useI18n();
  return (
    <p className="nd-sent-state" data-part="sent-state">
      <StatusBadge {...mark.badge} />
      {mark.note === null ? null : <span className="nd-note">{t(mark.note)}</span>}
    </p>
  );
}
