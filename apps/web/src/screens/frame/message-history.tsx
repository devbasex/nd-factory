import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { formatDate, formatShortDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { Loading } from "../../ui/loading.tsx";
import { type HistoryRow, historyRowId, isClearable, SystemMessageHistoryContext, useHistoryValue } from "../../ui/system-message-history.ts";
import { lineText, messageId, type MessageStyle, type MessageTarget, type SettledRequestTarget, SystemMessagesContext, useKnownMessages } from "../../ui/system-messages.ts";
import { TopBar } from "../../ui/top-bar.tsx";
import { type SessionFeed, SessionFeedContext } from "../local/session-feed.ts";
import { containerPath, useSessionName } from "../local/session-nav.tsx";
import { approvalKey, waitingPath } from "./bell-items.ts";

// システムメッセージの履歴の一覧（docs/nd-factory/detail/system-messages.md の「システムメッセージの履歴」）。640 px 以上のパネルと、640 px 未満のページが同じ中身を描く

/** まとめて消した後に「元に戻す」を出しておく長さ @internal */
export const UNDO_MS = 8_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 絞り込みに並べる順と、種類ごとの名前と絵 */
const KINDS: Readonly<Record<MessageStyle, { name: MessageKey; icon: string }>> = {
  action: { name: "systemMessages.history.kinds.action", icon: "M12 3l10 18H2zM12 10v5M12 18v.01" },
  progress: { name: "systemMessages.history.kinds.progress", icon: "M21 12a9 9 0 1 1-6-8.5" },
  notice: { name: "systemMessages.history.kinds.notice", icon: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5M12 8v.01" },
};
const FILTERS = ["all", ...(Object.keys(KINDS) as MessageStyle[])] as const;
type Filter = (typeof FILTERS)[number];

type Cleared = { count: number; left: number; undo: () => void };

const isoOf = (ms: number): string => new Date(ms).toISOString();

/** shown は、履歴が見えているか。見えている間の行は、見たことにする */
export function MessageHistory({ shown }: { shown: boolean }) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("message_history") === true;
  const history = useContext(SystemMessageHistoryContext);
  const { rows, storage } = useHistoryValue(history);
  const [filter, setFilter] = useState<Filter>("all");
  const [cleared, setCleared] = useState<Cleared | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown && isOn) history?.markSeen();
  }, [shown, isOn, history, rows]);
  useEffect(() => {
    if (cleared === null) return;
    const timer = setTimeout(() => setCleared(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [cleared]);
  // トグルを読み終えるまでは、開いていた履歴の場所だけを保つ
  if (!isOn || history === null) return <Loading />;

  const visible = rows.filter(({ style }) => filter === "all" || style === filter);
  const clearable = visible.filter(isClearable);
  const isReading = storage === "reading";
  const clear = () => setCleared({ count: clearable.length, left: visible.length - clearable.length, undo: history.clear(new Set(clearable.map(historyRowId))) });
  const undo = () => {
    cleared?.undo();
    setCleared(null);
    // 「元に戻す」は消えるので、フォーカスを隣の操作へ移す
    root.current?.querySelector<HTMLElement>('[data-part="history-clear"]')?.focus();
  };
  return (
    <div ref={root} className="nd-history">
      <div className="nd-history-top">
        {rows.length === 0 && cleared === null ? null : (
          <div className="nd-history-bar">
            <div role="group" aria-label={t("systemMessages.history.filter")}>
              {FILTERS.map((kind) => (
                <Button key={kind} aria-pressed={filter === kind} onClick={() => setFilter(kind)} data-filter={kind}>
                  {t(kind === "all" ? "systemMessages.history.all" : KINDS[kind].name)}
                </Button>
              ))}
            </div>
            <Button busy={clearable.length === 0} title={clearable.length === 0 ? t("systemMessages.history.clearNone") : undefined} onClick={clear} data-part="history-clear">
              {clearable.length === 0 ? t("systemMessages.history.clear") : t("systemMessages.history.clearCount", { count: clearable.length })}
            </Button>
          </div>
        )}
        <div className="nd-history-undo">
          <p role="status">
            {cleared === null ? null : `${t("systemMessages.history.cleared", { count: cleared.count })}${cleared.left === 0 ? "" : ` ${t("systemMessages.history.left", { count: cleared.left })}`}`}
          </p>
          {cleared === null ? null : (
            <Button onClick={undo} data-part="history-undo">
              {t("systemMessages.history.undo")}
            </Button>
          )}
        </div>
      </div>
      {!isReading && storage === "unsaved" ? <p className="nd-note nd-history-note">{t("systemMessages.history.unsaved")}</p> : null}
      {rows.length === 0 ? (
        isReading ? (
          <Loading />
        ) : (
          <div className="nd-history-empty" data-state="empty">
            <strong>{t("systemMessages.history.empty")}</strong>
            <p>{t("systemMessages.history.emptyNote")}</p>
          </div>
        )
      ) : visible.length === 0 ? (
        <div className="nd-history-empty" data-state="none">
          <strong>{t("systemMessages.history.none")}</strong>
          <Button onClick={() => setFilter("all")}>{t("systemMessages.history.showAll")}</Button>
        </div>
      ) : (
        <Days rows={visible} />
      )}
    </div>
  );
}

/** 日付で区切った行。rows は新しい順に並んでいる */
function Days({ rows }: { rows: readonly HistoryRow[] }) {
  const i18n = useI18n();
  const { t, now } = i18n;
  const dayOf = (ms: number) => formatDate(isoOf(ms), i18n);
  const names = new Map([
    [dayOf(now() - DAY_MS), t("systemMessages.history.yesterday")],
    [dayOf(now()), t("systemMessages.history.today")],
  ]);
  const days = [...new Set(rows.map(({ lastAt }) => dayOf(lastAt)))].map((day) => ({ day, group: rows.filter(({ lastAt }) => dayOf(lastAt) === day) }));
  return days.map(({ day, group }) => (
    <div key={day}>
      <h2>{names.get(day) ?? day}</h2>
      <ul>
        {group.map((row) => (
          <Row key={historyRowId(row)} row={row} />
        ))}
      </ul>
    </div>
  ));
}

function Row({ row }: { row: HistoryRow }) {
  const i18n = useI18n();
  const { t } = i18n;
  const feed = useContext(SessionFeedContext);
  const { style, record, firstAt, lastAt, count, resolvedAt } = row;
  const who = useTargetNames(feed, record.targets);
  // 行の日と同じ日なら時刻だけにする
  const timeOf = (ms: number) => formatShortDateTime(isoOf(ms), lastAt, i18n);
  // 見えなくなったプロジェクトの依頼では、依頼から来た値（選んだ選択肢など）を差し込む行も出さない
  const isHidden = record.targets.some((target) => isSettledRequest(target) && !isVisible(feed, target));
  const lines = [...(record.title === undefined ? [] : [record.title]), ...record.lines].filter(({ values }) => !isHidden || values === undefined);
  return (
    <li className="nd-history-row" data-message={row.kind} data-style={style} data-open={style === "action" && resolvedAt === null}>
      <time dateTime={isoOf(lastAt)}>{timeOf(lastAt)}</time>
      <div>
        <div className="nd-history-meta">
          <span data-part="history-kind">
            <Icon>
              <path d={KINDS[style].icon} />
            </Icon>
            {t(KINDS[style].name)}
          </span>
          {who === "" ? null : <strong>{who}</strong>}
          {resolvedAt === null ? null : (
            <span data-part="history-resolved">
              <Icon>
                <path d="M5 12l5 5 9-10" />
              </Icon>
              {t("systemMessages.history.resolved", { at: timeOf(resolvedAt) })}
            </span>
          )}
        </div>
        {lines.map((line) => (
          <p key={line.key}>{lineText(line, i18n)}</p>
        ))}
        {count < 2 ? null : <p className="nd-note">{t("systemMessages.history.times", { count, first: timeOf(firstAt), last: timeOf(lastAt) })}</p>}
        {resolvedAt === null ? <RowAction row={row} feed={feed} /> : null}
      </div>
    </li>
  );
}

/** 手順とボタン。端末に残らないので、今届いているメッセージのものを使い、届いていなければ宛先の ID からリンクを作る */
function RowAction({ row, feed }: { row: HistoryRow; feed: SessionFeed }): ReactNode {
  const { t } = useI18n();
  const known = useKnownMessages(useContext(SystemMessagesContext)).find((message) => messageId(message) === messageId(row) && message.mark === row.mark);
  const content = known === undefined || known.detail === undefined ? linkOf(row, feed, t) : known.detail;
  return content === null ? null : <div className="nd-history-action">{content}</div>;
}

function linkOf({ style, record: { targets } }: HistoryRow, feed: SessionFeed, t: I18n["t"]): ReactNode {
  const target = targets[0];
  if (target === undefined) return null;
  if (!("machine_id" in target)) return isSettledRequest(target) && isVisible(feed, target) ? <Link to={waitingPath(approvalKey(target.approval_id))}>{t("systemMessages.history.openRequest")}</Link> : null;
  const container = containerOf(feed, target);
  if (container !== undefined) return <Link to={containerPath(feed, container)}>{t("systemMessages.extension.open")}</Link>;
  const isMachineHere = feed.machines.some(({ machine_id }) => machine_id === target.machine_id);
  return style === "notice" || !isMachineHere ? null : <Link to={machineSettingsPath(target.machine_id)}>{t("systemMessages.openEnvironment")}</Link>;
}

const isSettledRequest = (target: MessageTarget): target is SettledRequestTarget => "title" in target;

/** 依頼のプロジェクトがまだ見えるか。プロジェクトの一覧を読めるまでは、見えないものとして扱う */
const isVisible = (feed: SessionFeed, { project_id }: SettledRequestTarget): boolean => feed.projects.some((project) => project.project_id === project_id);

const containerOf = (feed: SessionFeed, target: Extract<MessageTarget, { machine_id: string }>) =>
  target.session_id === undefined ? undefined : feed.containers.find(({ machine_id, session_id }) => machine_id === target.machine_id && session_id === target.session_id);

/** 宛先の名前。消したセッションは PC の名前で、外した PC は「一覧に無い PC」と出す */
function useTargetNames(feed: SessionFeed, targets: readonly MessageTarget[]): string {
  const { t, locale } = useI18n();
  const sessionName = useSessionName(feed);
  const nameOf = (target: MessageTarget): string => {
    if (!("machine_id" in target)) {
      const listed = feed.bell?.find(({ key }) => key === approvalKey(target.approval_id))?.title;
      return listed ?? (isSettledRequest(target) && isVisible(feed, target) ? target.title : t("systemMessages.history.request"));
    }
    const container = containerOf(feed, target);
    if (container !== undefined) return sessionName(container);
    return feed.machines.find(({ machine_id }) => machine_id === target.machine_id)?.name ?? t("systemMessages.history.unknownMachine");
  };
  return new Intl.ListFormat(locale, { type: "unit", style: "short" }).format(targets.map(nameOf));
}

/** 640 px 未満で、同じ中身を 1 つで開くページ */
export function MessageHistoryPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <div className="nd-history-page">
      <div className="nd-history-head">
        <Button aria-label={t("common.back")} onClick={() => void navigate(-1)} data-part="history-back">
          <Icon>
            <path d="M15 5l-7 7 7 7" />
          </Icon>
        </Button>
        <TopBar title={t("systemMessages.history.title")} />
      </div>
      <MessageHistory shown />
    </div>
  );
}
