import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { useContext } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { currentConversation } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";

// 別のセッションとやり取りした指示（docs/nd-factory/detail/session-messages.md）に添える、相手のセッションの呼び名と、届いた文の見出し

/** 相手のセッションの呼び名。短いセッション ID に、名前があれば添える */
export function sessionLabel(t: ReturnType<typeof useI18n>["t"], shortId: number, name: string | null): string {
  const session = shortSessionId(shortId);
  return name === null ? session : t("local.sessionMessage.named", { session, name });
}

/** 別のセッションから届いた文の見出し。送り元の名前と行き先は枠の一覧から引き、一覧に無ければ番号だけを出す */
export function FromSession({ shortId }: { shortId: number | null }) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  if (shortId === null) return <p className="nd-note">{t("local.sessionMessage.fromUnknown")}</p>;
  const container = feed.containers.find((row) => row.short_id === shortId);
  const conversation = container === undefined ? null : currentConversation(feed.rows.map(({ row }) => row), { machine_id: container.machine_id, container_id: container.session_id });
  return (
    <p className="nd-note" data-part="from-session">
      {t("local.sessionMessage.from", { session: sessionLabel(t, shortId, container?.name ?? null) })}{" "}
      {conversation === null ? null : <Link to={sessionPath(conversation)}>{t("local.sessionMessage.openFrom")}</Link>}
    </p>
  );
}
