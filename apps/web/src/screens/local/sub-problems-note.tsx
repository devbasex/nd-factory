import { useI18n } from "../../i18n/context.ts";
import type { SessionQueue } from "./queue-view.ts";

/** サブリポジトリを取得か計画へ加えられない理由と、次にすること（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」、#3684） */
export function SubProblemsNote({ problems }: { problems: NonNullable<SessionQueue["sub_problems"]> }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="control-sub-problems">
      <p>{t("local.control.subProblems.title")}</p>
      <ul>
        {problems.map(({ repository, code }) => (
          <li key={repository} data-repository={repository} data-code={code}>
            <p>{t(`local.control.subProblems.reason.${code}`, { repository })}</p>
            <p>{t(`local.control.subProblems.next.${code}`)}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
