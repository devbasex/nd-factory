import { ndfListsQueuedRuns, supervisorStatusUnreadable } from "@nd-factory/contracts/ndf-run";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { RefusalNextStep } from "../shared/refusal-next-step.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { OrderAskDialog, type QueueOrdering } from "./queue-order.tsx";
import { idleReasons, movingEntries, type QueueEntry, type QueueView, type SessionQueue, type StateLabel } from "./queue-view.ts";

// 進捗のパネル（queue-panel.tsx）の、カードの外と着手前のカードに出す知らせ

/** 案内するコマンドの名前。そのコンテナの NDF が受ける名前にする */
export const commandOf = (queue: SessionQueue | null): string => queue?.command ?? "supervisor";

/** 計画の形の版を読めないときの知らせ。承認と問い合わせが無いとは言わず、更新が要ると出す（#1608） */
export function ApprovalsUnreadable() {
  const { t } = useI18n();
  return (
    <p className="nd-note" role="alert" data-part="approvals-unreadable">
      {t("local.queue.approvalsUnreadable")}
    </p>
  );
}

/** 動いている実行が無いことと、その理由の 1 行（#1968）。理由を言い切れなければ出さない */
function IdleNote({ reasons }: { reasons: readonly StateLabel[] }) {
  const { t } = useI18n();
  if (reasons.length === 0) return null;
  return (
    <p className="nd-note" data-part="queue-idle">
      {t("local.queue.idle", { reasons: reasons.map((reason) => ("key" in reason ? t(reason.key) : reason.text)).join("・") })}
    </p>
  );
}

/** セッションの一時停止中であることと、値が止めた時点のものであること（docs/nd-factory/session-pause.md の「フロント」） */
export function FrozenNote() {
  const { t } = useI18n();
  return (
    <>
      <StatusBadge tone="paused" labelKey="local.list.state.paused" /> <span className="nd-note">{t("local.queue.frozen")}</span>
    </>
  );
}

/** 上の知らせの、進捗のパネルと実行の詳細の頭に置く 1 行 */
export const FrozenLine = () => (
  <p role="status" data-part="queue-frozen">
    <FrozenNote />
  </p>
);

/** 知らせを決める、キューとコンテナの様子。beforeResume は、再開した後の値がまだ届いていないか */
type QueueState = { queue: SessionQueue; halted: boolean; beforeResume: boolean };

/** 中断と停止の知らせの文。どちらでもなければ null */
function usePausedNote({ queue, halted, beforeResume }: QueueState, paused: boolean): string | null {
  const { t } = useI18n();
  if (halted && (paused || queue.state !== null)) return t("local.queue.pausedStopped");
  if (!halted && beforeResume) return t("local.queue.beforeResume");
  return paused ? t("local.queue.pausedRunning", { command: commandOf(queue) }) : null;
}

/** 上限で切ったキューの一覧ごとの、届かなかった数と全部を見る方法（#3687）。計画の判断の会話の分は、その会話のカードが出す */
export function QueueRests({ queue: { command = "supervisor", omitted = [], rest = {} } }: { queue: SessionQueue }) {
  const { t } = useI18n();
  const counts = { items: omitted.reduce((sum, { count }) => sum + count, rest.items ?? 0), runs: rest.runs, repositories: rest.repositories, sub_patrols: rest.sub_patrols };
  return (["items", "runs", "repositories", "sub_patrols"] as const).map((name) => <RemainingNote key={name} remaining={counts[name]} all={t(`local.queue.rest.${name}`, { command })} />);
}

/** 上限で切った、項目 1 件の中の並びの、届かなかった数と全部を見る方法（#3687） */
export function EntryRests({ entry: { rest }, command }: { entry: Pick<QueueEntry, "rest">; command: string }) {
  const { t } = useI18n();
  return (["verifies", "waits", "waitIssues", "together"] as const).map((name) => <RemainingNote key={name} remaining={rest[name]} all={t(`local.queue.rest.${name}`, { command })} />);
}

/** 計画の全体についての知らせ。asked は、パネルに出す行に、承認と質問の今を合わせたもの */
export function QueueNotes({ view, asked, ...state }: QueueState & { view: QueueView; asked: () => readonly QueueEntry[] }) {
  const { t } = useI18n();
  const { queue } = state;
  const note = usePausedNote(state, view.paused);
  // 担当者のために計画から外れた Issue の数（#2235）。知らせない前の NDF では出さない
  const outside = queue.outside_assignee;
  // 中断と停止は上の知らせが理由を言い、読めなかった回は動いていないと言い切れない
  const idle = note !== null || queue.unread === true || movingEntries(view.groups).length > 0 ? [] : idleReasons(queue, asked());
  return (
    <>
      {supervisorStatusUnreadable(queue.status_version) ? <ApprovalsUnreadable /> : null}
      <IdleNote reasons={idle} />
      {view.slots.over ? <p className="nd-note" data-part="queue-over">{t("local.queue.over")}</p> : null}
      {outside === undefined ? null : (
        <p className="nd-note" data-part="queue-outside-assignee">
          {t("local.queue.outsideAssignee", { none: outside.none, others: outside.others })}
        </p>
      )}
      {note === null ? null : <p className="nd-note" data-part="queue-paused">{note}</p>}
      {queue.unread === true ? <p className="nd-note" data-part="queue-unread">{t("local.queue.unread")}</p> : ndfListsQueuedRuns(queue.command) ? null : <p className="nd-note" data-part="queue-no-waiting">{t("local.queue.noWaiting")}</p>}
      <QueueRests queue={queue} />
    </>
  );
}

/** 断られて残してある並びの、理由と次の一手 */
function HeldOrderNote({ held: { reason, next, again, restore }, busy }: { held: NonNullable<QueueOrdering["held"]>; busy: boolean }) {
  const { t } = useI18n();
  return (
    <div data-part="order-held">
      <p className="nd-error" role="alert">
        {t("local.queue.order.held", { reason })}
      </p>
      {next === null ? (
        <>
          <p>{t("local.queue.order.updateNdf")}</p>
          <Button busy={busy} onClick={again}>
            {t("write.refused.again")}
          </Button>
        </>
      ) : (
        <RefusalNextStep next={next} busy={busy} onAgain={again} />
      )}
      <Button onClick={restore}>{t("local.queue.order.restore")}</Button>
    </div>
  );
}

/** 着手前のカードの、並び順についての知らせと、照合できない間の押下で人に聞くダイアログ */
export function OrderNotes({ ordering, queued }: { ordering: QueueOrdering; queued: readonly QueueEntry[] }) {
  const { t } = useI18n();
  return (
    <>
      {ordering.problem === null ? null : (
        <p className="nd-note" role="alert" data-part="order-problem">
          {ordering.problem}
        </p>
      )}
      {ordering.held === null ? null : <HeldOrderNote held={ordering.held} busy={ordering.action.busy} />}
      {new Set(queued.map((entry) => entry.repo)).size < 2 ? null : (
        <p className="nd-note" data-part="order-scope">
          {t("local.queue.order.scope")}
        </p>
      )}
      <OrderAskDialog ordering={ordering} />
    </>
  );
}
