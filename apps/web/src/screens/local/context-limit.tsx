import { contextUsage } from "@nd-factory/contracts/local-session-status";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { DockLine } from "./dock-line.tsx";
import { movingEntries, queueView, type SessionQueue } from "./queue-view.ts";

// 会話の量が NDF の運用上限に達したことの知らせ（docs/nd-factory/detail/local-conversation.md の「会話の量の上限」）

type ContextLimitNoticeProps = {
  session: Pick<ListRow<"local_sessions.list">, "status" | "state">;
  queue: SessionQueue | null;
  // フロントから始めたセッションの会話。いつも中継（ndf relay）の中で動く
  relayed: boolean;
};

/** 運用上限に達した会話か */
export const isContextFull = (session: ContextLimitNoticeProps["session"]): boolean => contextUsage(session.status?.context)?.level === "reached";

/** 上限に達していなければ描かない */
export function ContextLimitNotice({ session, queue, relayed }: ContextLimitNoticeProps) {
  const { t } = useI18n();
  const usage = contextUsage(session.status?.context);
  if (usage?.level !== "reached") return null;
  // 中継が待つのは、会話に残る裏の作業だけ。会話と分離して動く ndf run は待たない
  const background = session.state?.kind === "waiting" ? session.state.background : undefined;
  const runs = queue === null ? [] : movingEntries(queueView(queue).groups).map(({ name }) => name);
  return (
    <DockLine
      part="context-limit"
      className="nd-context-limit"
      role="status"
      more={
        <>
          <p>{t(relayed ? "local.contextLimit.relayed" : "local.contextLimit.other")}</p>
          {background === undefined ? null : (
            <p>
              {t("local.contextLimit.waiting", { count: background.count })}
              {runs.length === 0 ? null : t("local.contextLimit.runs", { runs: runs.join(t("local.activity.separator")) })}
            </p>
          )}
        </>
      }
    >
      <strong>{t("local.contextLimit.title", { used: usage.text })}</strong>
    </DockLine>
  );
}
