import { useContext, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { myWorkPath, themePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { bellLabelOf } from "../approvals.tsx";
import type { BellItem } from "../frame/bell-items.ts";
import { NewSessionDialog } from "../local/new-session-dialog.tsx";
import { type SessionFeed, SessionFeedContext } from "../local/session-feed.ts";
import { containerKey, currentConversation } from "../local/session-list.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { withPanel } from "../local/side-panel.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import type { ThemeSet } from "../work/theme-list.tsx";
import { Unread } from "../work/work-notes.tsx";
import { Anomalies } from "./anomalies.tsx";
import { MaterialLine } from "./material-line.tsx";
import { type MissionStatus, missionStatus, visibleQueues } from "./summary.ts";

// ミッションモードの最初の画面（R2。docs/nd-factory/mission-mode.md の「最初の画面」）。主は前回の仕事の続き、従は動いているもの。
// 従に出すのは答えを待つもの・異常と、任せているものの 1 行の要約だけで、会話の流れ・ログ・Issue ごとの行は出さない。
// 値はチャットモードと同じ枠の読み出し（承認待ち・問い合わせの一覧と同じ値）から決め、ここでは並べるだけにする

/** 前回の続きの下に並べるテーマの数 */
const OTHER_THEMES = 5;

type Theme = ThemeSet["themes"][number];
type SelfRow = { work_project_id?: string };

export type MissionHomeProps = { client: RouteClient<"R2">; io: ScreenIo; frame: FrameState };

export function MissionHome({ client, io, frame }: MissionHomeProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const status = useMissionStatus(feed, io.clock.epochMs());
  return (
    <>
      <TopBar title={t("screens.mission.title")} />
      <div className="nd-mission" data-state={status.state}>
        <section className="nd-mission-work" aria-label={t("screens.mission.title")} data-section="work">
          <MyWorkLead client={client} io={io} feed={feed} />
          <NewThinking feed={feed} frame={frame} online={io.online()} />
        </section>
        <aside className="nd-mission-side" aria-label={t("screens.mission.side")} data-section="moving">
          <Moving status={status} feed={feed} client={client} io={io} />
        </aside>
      </div>
    </>
  );
}

/** 動いているものの状態。見えるチームのキューだけを数える */
export function useMissionStatus(feed: SessionFeed, now: number): MissionStatus {
  return useMemo(
    () => missionStatus({ bell: feed.bell, queues: visibleQueues(feed.queues, feed.containers, feed.teams, feed.projects), machines: feed.machines, rows: feed.rows, now }),
    [feed, now],
  );
}

type WorkProps = { client: RouteClient<"R2">; io: ScreenIo; feed: SessionFeed };

// 前回の仕事の続きと考える材料。ndf-home のリポジトリが無ければ、選ぶか作る案内を出す
function MyWorkLead({ client, io, feed }: WorkProps) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R2", SelfRow | null> => ({
      reads: [{ op: "users.get", item: {} }],
      snapshot: { kind: "self", targetId: "self" },
      offline: "readable",
      returnTo: "/",
      select: (parts) => (parts["users.get"] ?? null) as SelfRow | null,
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const self = valueOf(read);
  if (self === null) return <Unread read={read} />;
  if (self.work_project_id === undefined) {
    return (
      <div data-part="work-guide">
        <p>{t("screens.mission.noRepository")}</p>
        <Link className="nd-link-block" to={myWorkPath}>
          {t("screens.mission.chooseRepository")}
        </Link>
        <MaterialLine feed={feed} themes={[]} workProjectId={null} now={io.clock.epochMs()} />
      </div>
    );
  }
  return <Themes client={client} io={io} feed={feed} projectId={self.work_project_id} />;
}

// 最後に触った新しい順。中身を読めないテーマ（problem のあるもの）は後ろに置く
const byTouched = (a: Theme, b: Theme): number => Number(a.problem !== null) - Number(b.problem !== null) || (b.updated_at ?? "").localeCompare(a.updated_at ?? "");

function Themes({ client, io, feed, projectId }: WorkProps & { projectId: string }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R2", ThemeSet | null> => ({
      reads: [{ op: "themes.list", item: { project_id: projectId } }],
      snapshot: { kind: "themes", targetId: projectId },
      projectId,
      offline: "readable",
      returnTo: "/",
      select: (parts) => ((parts["themes.list"] ?? []) as ThemeSet[])[0] ?? null,
    }),
    [projectId],
  );
  const read = useScreenRead(spec, client, io);
  const set = valueOf(read);
  if (set === null) return <Unread read={read} />;
  const [first, ...rest] = set.themes.filter((theme) => theme.status !== "done").sort(byTouched);
  const material = <MaterialLine feed={feed} themes={set.themes} workProjectId={projectId} now={io.clock.epochMs()} />;
  if (first === undefined) {
    return (
      <>
        <p data-part="no-themes">{t("screens.work.noThemes")}</p>
        {material}
      </>
    );
  }
  return (
    <>
      <article className="nd-mission-continue" data-part="continue" data-theme={first.path}>
        <p className="nd-note">{t("screens.mission.continue")}</p>
        <h2>{first.name}</h2>
        {first.latest_decision === null ? null : <p>{t("screens.work.latest", { text: first.latest_decision })}</p>}
        {first.next === null ? null : <p>{t("screens.work.next", { text: first.next })}</p>}
        {first.problem !== null ? (
          <p role="note">{t(`screens.work.problem.${first.problem}`)}</p>
        ) : first.theme_id === null ? null : (
          <Link className="nd-button" data-variant="primary" to={themePath(projectId, first.theme_id)}>
            {t("screens.mission.open")}
          </Link>
        )}
      </article>
      {rest.length === 0 ? null : (
        <section aria-label={t("screens.mission.others")} data-part="other-themes">
          <h2>{t("screens.mission.others")}</h2>
          <ul className="nd-queue">
            {rest.slice(0, OTHER_THEMES).map((theme) => (
              <li key={theme.path} className="nd-queue-row" data-theme={theme.path}>
                {theme.problem === null && theme.theme_id !== null ? <Link to={themePath(projectId, theme.theme_id)}>{theme.name}</Link> : <span>{theme.name}</span>}
                {theme.next === null ? null : <span className="nd-note">{t("screens.work.next", { text: theme.next })}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <p>
        <Link to={myWorkPath}>{t("screens.mission.allThemes")}</Link>
      </p>
      {material}
    </>
  );
}

// 新しく考えはじめる所。テーマの相談ができるまでは、新しいセッションを始める所へつなぐ
function NewThinking({ feed, frame, online }: { feed: SessionFeed; frame: FrameState; online: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const owned = (frame.teams ?? []).filter((team) => team.my_role === "owner");
  return (
    <section aria-label={t("screens.mission.newTitle")} data-part="new-thinking">
      <h2>{t("screens.mission.newTitle")}</h2>
      <p className="nd-note">{t("screens.mission.newLead")}</p>
      <Button needsConnection={!online} onClick={() => setOpen(true)}>
        {t("screens.mission.newAction")}
      </Button>
      <NewSessionDialog open={open} onClose={() => setOpen(false)} feed={feed} teamId={null} owned={owned} />
    </section>
  );
}

// 動いているもの。異常・急ぎ・まとめて答えればよいもの・任せているもの・最後に通信した時刻の順
function Moving({ status, feed, client, io }: { status: MissionStatus; feed: SessionFeed; client: RouteClient<"R2">; io: ScreenIo }) {
  const { t, locale, timeZone } = useI18n();
  const urgent = new Set(status.urgent.map((item) => item.key));
  const later = status.waiting.filter((item) => !urgent.has(item.key));
  const urgentWaiting = status.waiting.filter((item) => urgent.has(item.key));
  return (
    <>
      <p className="nd-mission-state" role="status" data-part="state">
        {status.state === "calm" ? t("screens.mission.calm") : status.state === "unknown" ? t("screens.mission.unknown") : null}
        {status.state === "calm" && !status.moving ? <span className="nd-note">{t("screens.mission.nothing")}</span> : null}
      </p>
      <Anomalies status={status} client={client} io={io} />
      <ItemGroup part="urgent" title={t("screens.mission.urgent")} items={urgentWaiting} />
      <ItemGroup part="later" title={t("screens.mission.later")} items={later} />
      <Runs feed={feed} status={status} />
      <p className="nd-note" data-part="last-at">
        {status.lastAt === null
          ? t("screens.mission.neverReceived")
          : t(status.state === "unknown" ? "screens.mission.lastReceived" : "screens.mission.lastContact", { time: formatDateTime(status.lastAt, { locale, timeZone }) })}
      </p>
    </>
  );
}

function ItemGroup({ part, title, items }: { part: string; title: string; items: readonly BellItem[] }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <section aria-label={title} data-part={part}>
      <h2>{title}</h2>
      <ul className="nd-queue">
        {items.map((item) => {
          const { badge, blocks } = bellLabelOf(item);
          return (
            <li key={item.key} data-row={item.key}>
              {/* 行から、その会話の該当する所（承認資料のパネル・実行の詳細・質問）へ 1 回で移る */}
              <Link className="nd-queue-row" to={item.to}>
                <StatusBadge {...badge} />
                <span data-part="question">{item.title ?? t(`screens.approvals.titles.${item.kind}`)}</span>
                <span className="nd-note">{item.session === null ? item.machine : t("frame.bell.where", { session: item.session, machine: item.machine })}</span>
                <span className="nd-note" data-part="blocks">
                  {t(blocks)}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type ContainerRow = ListRow<"session_containers.list">;

// 任せているもの。最初は「順調 N 件」の 1 行と入口だけを出し、開いたときだけセッションごとの進み具合への入口を並べる
function Runs({ feed, status }: { feed: SessionFeed; status: MissionStatus }) {
  const { t } = useI18n();
  const [search, setSearch] = useSearchParams();
  const opened = search.get("open") === "runs";
  const toggle = () => {
    const next = new URLSearchParams(search);
    if (opened) next.delete("open");
    else next.set("open", "runs");
    setSearch(next);
  };
  const queues = visibleQueues(feed.queues, feed.containers, feed.teams, feed.projects) ?? [];
  const sessions = opened
    ? queues.flatMap((queue) => {
        if (queue.steady === 0) return [];
        const container = feed.containers.find((c: ContainerRow) => containerKey(c) === queue.key);
        if (container === undefined) return [];
        const row = currentConversation(feed.rows.map((listed) => listed.row), { machine_id: container.machine_id, container_id: container.session_id });
        if (row === null) return [];
        const name = feed.rows.find((listed) => listed.row === row)?.name ?? container.repository;
        return [{ key: queue.key, name, steady: queue.steady, to: `${sessionPath(row)}${withPanel("", { panel: "queue" })}` }];
      })
    : [];
  return (
    <section aria-label={t("screens.mission.runs")} data-part="runs">
      <p className="nd-mission-runs">
        <span>{t("screens.mission.runs")}</span>
        <span data-part="steady">{t("screens.mission.steady", { count: status.steady })}</span>
        <Button onClick={toggle} aria-expanded={opened}>
          {t(opened ? "screens.mission.closeRuns" : "screens.mission.openRuns")}
        </Button>
      </p>
      {opened ? (
        sessions.length === 0 ? (
          <p className="nd-note">{t("screens.mission.noRuns")}</p>
        ) : (
          <ul className="nd-queue" data-part="run-sessions">
            {sessions.map((session) => (
              <li key={session.key}>
                <Link className="nd-queue-row" to={session.to}>
                  <span>{session.name}</span>
                  <span className="nd-note">{t("screens.mission.steady", { count: session.steady })}</span>
                </Link>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}
