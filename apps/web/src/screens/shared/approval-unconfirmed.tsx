import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// 確かめられない依頼（出した側が今も待っているかを確かめられない依頼）の理由（#3610）。一覧の行と詳細が同じものを使う

export type Unconfirmed = NonNullable<ListRow<"approvals.list">["unconfirmed"]>;

const REASON_KEYS = {
  origin_unreadable: "screens.approvals.unconfirmed.originUnreadable",
  tracker_unreadable: "screens.approvals.unconfirmed.trackerUnreadable",
  output_broken: "screens.approvals.unconfirmed.outputBroken",
  item_unknown: "screens.approvals.unconfirmed.itemUnknown",
  limit_exceeded: "screens.approvals.unconfirmed.limitExceeded",
} as const satisfies Record<Unconfirmed[number]["reason"], MessageKey>;

/** 確かめられない理由と件数。理由が届いていなければ、そう書く */
export function UnconfirmedReasons({ unconfirmed }: { unconfirmed: Unconfirmed }) {
  const { t } = useI18n();
  if (unconfirmed.length === 0) return <span data-part="unconfirmed">{t("screens.approvals.unconfirmed.noReason")}</span>;
  return unconfirmed.map(({ reason, count }) => (
    <span key={reason} data-part="unconfirmed" data-reason={reason}>
      {t(REASON_KEYS[reason], { count })}{" "}
    </span>
  ));
}
