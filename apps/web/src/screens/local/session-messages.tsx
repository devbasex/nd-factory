import { isPausedContainer } from "@nd-factory/contracts/rows/local";
import { useContext, useMemo } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeNote } from "../../ui/time-text.tsx";
import { useMarkedReload } from "../shared/change-marks.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { sessionLabel } from "./from-session.tsx";
import { blockReasonOf, causeReasonOf, heldReasonOf } from "./message-delay.ts";
import { type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";

// 別のセッションへ送った指示（docs/nd-factory/detail/session-messages.md）。送り元の会話の末尾に、全文・送り先・状態を出し、渡す前なら取り下げられ、渡せなかったなら閉じられる。
// 渡し終えた文・取り下げた文・閉じた文は、人がすることが残っていないので出さない。出す文が 1 つも無ければ、枠ごと出さない

type Message = ListRow<"session_messages.list">;

/** 状態を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

type ShownMessage = Message & { state: "pending" | "claimed" | "failed" };

const STATES: Record<ShownMessage["state"], { tone: Tone; labelKey: MessageKey }> = {
  pending: { tone: "pending", labelKey: "local.sessionMessage.states.pending" },
  claimed: { tone: "running", labelKey: "local.sessionMessage.states.claimed" },
  failed: { tone: "failed", labelKey: "local.sessionMessage.states.failed" },
};
// 届いていないと確かでなければ、渡せたか分からないとする
const badgeOf = ({ state, failure }: ShownMessage) => (state === "failed" && failure !== "not_delivered" ? { ...STATES.failed, labelKey: "local.sessionMessage.states.unconfirmed" as const } : STATES[state]);

/** 人が見て行うことの残る文か */
const isShown = (message: Message): message is ShownMessage => message.state === "pending" || message.state === "claimed" || (message.state === "failed" && !message.dismissed);

/** 送った文の下に添える、待っている理由か、渡せなかった理由。どちらも無ければ null */
function reasonOf(message: ShownMessage, { machines, containers }: SessionFeed): MessageKey | null {
  if (message.state === "failed") return causeReasonOf(message);
  if (message.state !== "pending") return null;
  const container = containerOfRow(message, containers);
  const block = blockReasonOf({ machine: machines.find((machine) => machine.machine_id === message.machine_id) ?? null, held: container !== null && isPausedContainer(container) });
  return heldReasonOf(message, { block, refusal: null }) ?? block;
}

type Props = { client: RouteClient<"R17">; io: ScreenIo; machineId: string; sessionId: string; returnTo: string };

export function SessionMessages({ client, io, machineId, sessionId, returnTo }: Props) {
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
  const feed = useContext(SessionFeedContext);
  // 文の状態は、送り先のセッションの番号が進む
  const others = (valueOf(read) ?? []).filter((message) => message.state === "pending" || message.state === "claimed");
  useMarkedReload(read, { machineId, containerId: sessionId, number: "inputs", others }, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.sessionMessage.failed", reload: read.reload });
  const messages = read.kind === "rows" || read.kind === "empty" ? read.value.filter(isShown) : [];
  // 取り下げが間に合わずに渡し終えた文は一覧から消えるので、断られた知らせと確かめ直しは、文が無くても出す
  if (messages.length === 0 && action.note?.alert !== true && action.left === null && action.asked === null) return null;
  const online = io.online();
  const idsOf = ({ machine_id, input_id }: Message) => ({ ids: { machine_id, input_id } });
  const withdraw = (message: Message) => action.run("local_inputs.withdraw", {}, idsOf(message), "local.sessionMessage.withdrawnNote");
  const dismiss = (message: Message) => action.run("session_messages.dismiss", {}, idsOf(message), "local.sessionMessage.dismissedNote");
  return (
    <div data-part="session-messages">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {messages.map((message) => (
        <SentMessage key={message.input_id} message={message} reason={reasonOf(message, feed)} withdraw={() => withdraw(message)} dismiss={() => dismiss(message)} online={online} disabled={action.busy} />
      ))}
    </div>
  );
}

type SentProps = { message: ShownMessage; reason: MessageKey | null; withdraw: () => void; dismiss: () => void; online: boolean; disabled: boolean };

function SentMessage({ message, reason, withdraw, dismiss, online, disabled }: SentProps) {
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
      {reason === null ? null : (
        <p className="nd-note" data-part="reason">
          {t(reason)}
        </p>
      )}
      {message.state === "pending" ? (
        <Button needsConnection={!online} disabled={disabled} onClick={withdraw}>
          {t("local.sessionMessage.withdraw")}
        </Button>
      ) : null}
      {message.state === "failed" ? (
        <Button needsConnection={!online} disabled={disabled} aria-label={t("local.sessionMessage.dismissLabel", { title })} onClick={dismiss}>
          {t("common.close")}
        </Button>
      ) : null}
    </section>
  );
}
