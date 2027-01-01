import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";

type FrontNotices = NonNullable<ListRow<"session_containers.list">["front_notices"]>;

/** フロントとの食い違い・PC の途絶え・nd ランタイムが古いことを持ち主へ知らせたことの、何が出ていないかと次にすること（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」、#3991） */
export function SessionFrontNotices({ notices }: { notices: FrontNotices }) {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <div role="status" data-part="control-front-notices">
      <ul>
        {notices.map(({ kind, noticed_at }) => (
          <li key={kind} data-kind={kind}>
            <p>{t("local.control.frontNotices.at", { time: formatShortDateTime(noticed_at, i18n.now(), i18n), what: t(`local.control.frontNotices.what.${kind}`) })}</p>
            <p>{t(`local.control.frontNotices.next.${kind === "offline" || kind === "outdated" ? kind : "ask"}`)}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
