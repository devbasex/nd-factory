import { useMemo } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeNote } from "../../ui/time-text.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { sessionLabel } from "./from-session.tsx";
import { sessionPath } from "./session-nav.tsx";

// ミッションのセッションから別のセッションへ送った指示（docs/nd-factory/detail/session-messages.md）。送り元の会話の末尾に、全文・送り先・状態を出し、渡す前なら取り下げられる。
// 1 つも無ければ何も出さない

type Message = ListRow<"session_messages.list">;

/** 状態を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

const STATES: Record<Message["state"], { tone: Tone; labelKey: MessageKey }> = {
  pending: { tone: "pending", labelKey: "local.sessionMessage.states.pending" },
  claimed: { tone: "running", labelKey: "local.sessionMessage.states.claimed" },
  delivered: { tone: "done", labelKey: "local.sessionMessage.states.delivered" },
  failed: { tone: "failed", labelKey: "local.sessionMessage.states.failed" },
  withdrawn: { tone: "stopped", labelKey: "local.sessionMessage.states.withdrawn" },
};
// 届いていないと確かでなければ、渡せたか分からないとする
const badgeOf = ({ state, failure }: Message) => (state === "failed" && failure !== "not_delivered" ? { ...STATES.failed, labelKey: "local.sessionMessage.states.unconfirmed" as const } : STATES[state]);

/** 渡し終えたか取り下げて、もう見なくてよい文か */
const isSettled = ({ state }: Message): boolean => state === "delivered" || state === "withdrawn";

type Props = { client: RouteClient<"R17">; io: ScreenIo; machineId: string; sessionId: string; returnTo: string };

export function SessionMessages({ client, io, machineId, sessionId, returnTo }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R17", Message[]> => ({
      reads: [{ op: "session_messages.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Message>(parts["session_messages.list"]),
    }),
    [machineId, sessionId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, true, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.sessionMessage.failed", reload: read.reload });
  const messages = read.kind === "rows" || read.kind === "empty" ? read.value : [];
  if (messages.length === 0) return null;
  const online = io.online();
  const settled = messages.filter(isSettled);
  const withdrawOf = (message: Message) =>
    message.state !== "pending" ? null : () => action.run("local_inputs.withdraw", {}, { ids: { machine_id: message.machine_id, input_id: message.input_id } }, "local.sessionMessage.withdrawnNote");
  return (
    <div data-part="session-messages">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {settled.length === 0 ? null : (
        <details className="nd-session-message" data-part="session-messages-settled">
          <summary>{t("local.sessionMessage.settled", { count: settled.length })}</summary>
          {settled.map((message) => (
            <SentMessage key={message.input_id} message={message} withdraw={null} disabled />
          ))}
        </details>
      )}
      {messages
        .filter((message) => !isSettled(message))
        .map((message) => (
          <SentMessage key={message.input_id} message={message} withdraw={withdrawOf(message)} online={online} disabled={action.busy} />
        ))}
    </div>
  );
}

type SentProps = { message: Message; withdraw: (() => void) | null; online?: boolean; disabled: boolean };

function SentMessage({ message, withdraw, online = true, disabled }: SentProps) {
  const { t } = useI18n();
  const { to, text, created_at } = message;
  const title = to === null ? t("local.sessionMessage.toGone") : t("local.sessionMessage.to", { session: sessionLabel(t, to.short_id, to.name) });
  return (
    <section className="nd-session-message" data-state={message.state} aria-label={title}>
      <p className="nd-note">
        {title} {to === null ? null : <Link to={sessionPath(message)}>{t("local.sessionMessage.openTo")}</Link>}
      </p>
      <p className="nd-plain">{text}</p>
      <p>
        <StatusBadge {...badgeOf(message)} /> <TimeNote iso={created_at} />
      </p>
      {withdraw === null ? null : (
        <Button needsConnection={!online} disabled={disabled} onClick={withdraw}>
          {t("local.sessionMessage.withdraw")}
        </Button>
      )}
    </section>
  );
}
