import type { ListRow } from "../../app/operations.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { RegisterStep } from "./refusal-next-step.tsx";

// 待たせている依頼（リポジトリの登録などが済むまで回答できない承認）の印・理由・次の一手（#3493）。一覧の行と詳細が同じものを使う

export type Hold = NonNullable<ListRow<"approvals.list">["hold"]>;

export const holdReasonKey = (hold: Hold): MessageKey => reasonKey(hold.reason);

/** 「登録を待っています」の印。登録で進まない待たせ方には付けない */
export const HoldBadge = ({ hold }: { hold: Hold }) => (hold.next === "register" ? <StatusBadge tone="pending" labelKey="screens.approvals.hold.waiting" /> : null);

/** 次の一手 */
export function HoldNext({ hold, projectId }: { hold: Hold; projectId: string }) {
  if (hold.next !== "register") return null;
  return (
    <p className="nd-note" data-part="hold-next">
      <RegisterStep projectId={projectId} />
    </p>
  );
}
