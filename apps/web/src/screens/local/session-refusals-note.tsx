import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";
import { reasonKey } from "../../i18n/translate.ts";

type Refusals = NonNullable<ListRow<"session_containers.list">["refusals"]>;

/** API が断り、会話へ知らせたことの、理由と次にすること（docs/nd-factory/refusal-rules.md の「理由を出す相手」、#3830） */
export function SessionRefusalsNote({ refusals }: { refusals: Refusals }) {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <div role="status" data-part="control-refusals">
      <p>{t("local.control.refusals.title")}</p>
      <ul>
        {refusals.map(({ reason, next, told_at }) => (
          <li key={`${reason} ${next}`} data-reason={reason} data-next={next}>
            <p>{t("local.control.refusals.at", { time: formatShortDateTime(told_at, i18n.now(), i18n), reason: t(reasonKey(reason)) })}</p>
            <p>{t(`local.control.refusals.next.${next}`)}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
