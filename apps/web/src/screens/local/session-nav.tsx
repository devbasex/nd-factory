import { type ReactNode, useContext, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { Menu } from "../../ui/menu.tsx";
import { StatusBadge, type StatusBadgeProps } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { ReloadFailedNotice } from "../shared/reload-failed.tsx";
import { placementLabel } from "./group-sessions.ts";
import { machineNotices } from "./machine-notices.ts";
import { MachineDot, MachineNotices } from "./machine-status.tsx";
import { NewSessionDialog, NewSessionWriterContext } from "./new-session-dialog.tsx";
import { RunList } from "./run-list.tsx";
import type { SessionFeed } from "./session-feed.ts";
import { ControlButtons, ControlNotices, useSessionControl } from "./session-control.tsx";
import { byMachine, byState, inTeam, type ListedSession, type ListState, type MachineSessions, sortSessions } from "./session-list.ts";
import { withoutPanel } from "./side-panel.tsx";

// 枠の左の列のセッションの一覧（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）。行から会話（R17）を開く

/** 並べ方。state は状態別、machine はマシン別 */
export type ListMode = "state" | "machine";

// サーバーが手元の会話を持つ期間（最後のチャンクから）
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** 一覧と会話の見出しの、状態のバッジ */
export const STATE_BADGES: Record<ListState, StatusBadgeProps> = {
  attention: { tone: "waiting", labelKey: "local.list.state.attention" },
  running: { tone: "running", labelKey: "local.list.state.running" },
  idle: { tone: "pending", labelKey: "local.list.state.idle" },
  unknown: { tone: "neutral", labelKey: "local.list.state.unknown" },
  stopped: { tone: "stopped", labelKey: "local.list.state.stopped" },
};

export type SessionNavProps = {
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  onAllTeams: () => void;
  mode: ListMode;
  onMode: (mode: ListMode) => void;
  // 持ち主のチーム（新しいセッションのダイアログからプロジェクトを作成できる）
  owned: readonly { team_id: string }[];
  // 左下のアカウント欄
  account: ReactNode;
  // 一覧の上に出す「セットアップ」の残り。途中でなければ何も描かない
  setup?: ReactNode;
};

export function SessionNav({ feed, teamId, onAllTeams, mode, onMode, owned, account, setup }: SessionNavProps) {
  const { t } = useI18n();
  const all = sortSessions([...feed.rows, ...feed.withoutSession]);
  const rows = inTeam(all, teamId);
  const others = teamId === null ? [] : all.filter((row) => row.teamId !== teamId);
  const otherAttention = others.filter((row) => row.state === "attention").length;
  const unassigned = others.filter((row) => row.teamId === null).length;
  return (
    <>
      <nav className="nd-sessions" aria-label={t("local.list.title")}>
        {setup}
        <NewSession feed={feed} teamId={teamId} owned={owned} />
        <div className="nd-modes" role="group" aria-label={t("local.list.mode.label")}>
          {(["state", "machine"] as const).map((value) => (
            <button key={value} type="button" aria-pressed={mode === value} onClick={() => onMode(value)}>
              {t(`local.list.mode.${value}`)}
            </button>
          ))}
        </div>
        {feed.failedAt === null ? null : <ReloadFailedNotice at={feed.failedAt} />}
        {feed.kind === "ready" ? null : <FeedNotice feed={feed} />}
        {feed.kind === "ready" && rows.length === 0 ? <p className="nd-note">{t(teamId === null ? "local.list.empty" : "local.list.emptyTeam")}</p> : null}
        {mode === "state"
          ? byState(rows).map(({ state, sessions }) => <StateGroup key={state} state={state} sessions={sessions} feed={feed} />)
          : byMachine(feed.machines, rows).map((group) => <MachineGroup key={group.machine.machine_id} group={group} feed={feed} filtered={teamId !== null} />)}
        {otherAttention === 0 && unassigned === 0 ? null : (
          <div className="nd-sessions-others">
            {otherAttention === 0 ? null : <p data-part="other-attention">{t("local.list.otherAttention", { count: otherAttention })}</p>}
            {unassigned === 0 ? null : (
              <p className="nd-note" data-part="unassigned">
                {t("local.list.unassigned", { count: unassigned })}
              </p>
            )}
            <Button onClick={onAllTeams}>{t("local.list.showAll")}</Button>
          </div>
        )}
      </nav>
      {account}
    </>
  );
}

// 読み込み中と、読めなかったとき。下の一覧が空なのを「セッションが無い」と取り違えさせない
function FeedNotice({ feed }: { feed: SessionFeed }) {
  const { t } = useI18n();
  if (feed.kind === "loading") return <p className="nd-note">{t("common.loading")}</p>;
  if (feed.kind === "uncached") return <p className="nd-note">{t("state.offlineNotCached")}</p>;
  return (
    <div role="alert">
      <p>{t("local.list.failed")}</p>
      <Button onClick={feed.reload}>{t("common.retry")}</Button>
    </div>
  );
}

function NewSession({ feed, teamId, owned }: Pick<SessionNavProps, "feed" | "teamId" | "owned">) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        {t("local.list.new.action")}
      </Button>
      <NewSessionDialog open={open} onClose={() => setOpen(false)} feed={feed} teamId={teamId} owned={owned} />
    </>
  );
}

type GroupProps = { state: ListState; sessions: readonly ListedSession[]; feed: SessionFeed };

function StateGroup({ state, sessions, feed }: GroupProps) {
  const { t } = useI18n();
  if (state === "stopped") return <StoppedSessions sessions={sessions} feed={feed} />;
  return (
    <section data-group={state}>
      <h2>
        <StatusBadge {...STATE_BADGES[state]} /> <span className="nd-note">{sessions.length}</span>
      </h2>
      {state === "unknown" ? <p className="nd-note">{t("local.list.unknownNote")}</p> : null}
      <Rows sessions={sessions} feed={feed} badge={false} />
    </section>
  );
}

// 停止中は増え続けるので、畳んで件数だけを出す
function StoppedSessions({ sessions, feed }: Pick<GroupProps, "sessions" | "feed">) {
  const { t } = useI18n();
  if (sessions.length === 0) return null;
  return (
    <details className="nd-sessions-stopped" data-group="stopped">
      <summary>{t("local.list.stopped", { count: sessions.length })}</summary>
      <Rows sessions={sessions} feed={feed} badge={false} />
    </details>
  );
}

function MachineGroup({ group, feed, filtered }: { group: MachineSessions; feed: SessionFeed; filtered: boolean }) {
  const { t } = useI18n();
  const { machine, active, live, stopped } = group;
  const runs = feed.runs.filter((run) => run.machine_id === machine.machine_id);
  return (
    <section data-machine={machine.machine_id}>
      <h2>
        <MachineDot machine={machine} /> {machine.name} <span className="nd-note">{t("local.list.activeOf", { active: String(active), total: String(live.length + stopped.length) })}</span>
      </h2>
      <MachineNotices
        notices={machineNotices(machine)}
        action={(notice) =>
          notice.kind === "outdated" ? (
            <Link className="nd-link-block" to={machineSettingsPath(machine.machine_id)}>
              {t("local.notices.updateSteps")}
            </Link>
          ) : null
        }
      />
      {/* ndf run の進み具合はチームを持たないので、絞っている間は出さない */}
      {runs.length === 0 || filtered ? null : (
        <details className="nd-sessions-stopped">
          <summary>{t("local.list.runs", { count: runs.length })}</summary>
          <RunList runs={runs} />
        </details>
      )}
      <Rows sessions={live} feed={feed} badge />
      <StoppedSessions sessions={stopped} feed={feed} />
    </section>
  );
}

function Rows({ sessions, feed, badge }: { sessions: readonly ListedSession[]; feed: SessionFeed; badge: boolean }) {
  return sessions.length === 0 ? null : (
    <ul>
      {sessions.map((session) => (
        <Row key={session.key} session={session} feed={feed} team={feed.teams?.find((team) => team.team_id === session.teamId)?.name ?? null} badge={badge} />
      ))}
    </ul>
  );
}

type ContainerRow = ListRow<"session_containers.list">;

// 行に添える、セッションのコンテナの途中の状態
const CONTAINER_NOTES: Partial<Record<ContainerRow["state"], MessageKey>> = {
  preparing: "local.control.state.preparing",
  resuming: "local.control.state.preparing",
  stopping: "local.control.state.stopping",
  deleting: "local.control.state.deleting",
  failed: "local.control.state.failed",
};

function Row({ session, feed, team, badge }: { session: ListedSession; feed: SessionFeed; team: string | null; badge: boolean }) {
  const { t, locale, timeZone } = useI18n();
  const { pathname, search } = useLocation();
  const writer = useContext(NewSessionWriterContext);
  const { row, state, machine, asOf, lastHuman, container } = session;
  const note = container === null ? undefined : CONTAINER_NOTES[container.state];
  const name = session.nameIsStartedAt ? formatDateTime(session.name, { locale, timeZone }) : session.name;
  const to = sessionPath(row);
  const place = row.place?.kind === "container" ? placementLabel({ kind: "container", id: row.container_id, name: row.place.name }).text : null;
  return (
    <li data-local-session={row.session_id} data-state={state}>
      <Link className="nd-session" to={`${to}${withoutPanel(search)}`} aria-current={pathname === to ? "page" : undefined}>
        {/* 1 行に収まらない名前は、ポインターを載せるか、開いた会話の見出しで全文を読める */}
        <span className="nd-session-name" title={name}>
          {name}
        </span>
        {row.last_chunk_at === null ? null : (
          <span className="nd-session-time">
            <TimeText iso={row.last_chunk_at} mode="relative" />
          </span>
        )}
        {lastHuman === null || lastHuman === session.name ? null : <span className="nd-session-last">{lastHuman}</span>}
        <span className="nd-session-meta">
          {badge ? <StatusBadge {...STATE_BADGES[state]} /> : null}
          <span>{place === null ? machine.name : `${machine.name} › ${place}`}</span>
          {session.folder === null ? null : <span data-part="folder">{session.folder}</span>}
          {session.branch === null ? null : <span data-part="branch">{session.branch}</span>}
          {team === null ? null : <span data-part="team">{team}</span>}
          {row.role === "conductor" ? <span>{t("local.session.roleConductor")}</span> : null}
          {asOf === null ? null : (
            <span data-part="state-as-of">
              {t("local.session.stateAsOf")} <TimeText iso={asOf} mode="relative" />
            </span>
          )}
          {note === undefined ? null : <span data-part="container-state">{t(note)}</span>}
          {(container?.unsaved ?? null) === null ? null : <span data-part="unsaved">{t("local.control.state.unsaved")}</span>}
          {state === "stopped" && note === undefined ? (
            <span data-part="stopped-by">
              {t(session.containerStopped ? "local.list.containerStopped" : "local.list.ended")}
              {session.containerStopped && row.last_chunk_at !== null
                ? ` ${t("local.list.readableUntil", { date: formatDate(new Date(Date.parse(row.last_chunk_at) + KEPT_MS).toISOString(), { locale, timeZone }) })}`
                : null}
            </span>
          ) : null}
        </span>
      </Link>
      {container === null || writer === null ? null : (
        <Menu className="nd-session-menu" label="⋯" name={t("local.control.menuOf", { name })}>
          {() => <RowControl {...writer} container={container} machine={machine} feed={feed} returnTo={to} />}
        </Menu>
      )}
    </li>
  );
}

// 行の操作。開いたときだけ置く
function RowControl({ client, io, container, machine, feed, returnTo }: { client: RouteClient<"R2">; io: ScreenIo; container: ContainerRow; machine: ListedSession["machine"]; feed: SessionFeed; returnTo: string }) {
  const teamId = feed.projects.find((project) => project.project_id === container.project_id)?.team_id ?? null;
  const control = useSessionControl({ client, io, container, machine, teamId, returnTo, reload: feed.reload });
  return control === null ? null : (
    <>
      <ControlButtons control={control} only={["stop", "resume", "delete"]} />
      <ControlNotices control={control} />
    </>
  );
}

/** 会話（R17）のパス */
export const sessionPath = (row: { machine_id: string; container_id: string; session_id: string }): string =>
  generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });
