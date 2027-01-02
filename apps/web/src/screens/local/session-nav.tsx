import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { memo, type MouseEvent, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatAgo, formatDate, formatDateTime, type FormatOpts, longestAgo } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath, routePath, titleKeyOf } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { StatusBadge, type StatusBadgeProps } from "../../ui/status-badge.tsx";
import { PanelDockContext } from "../frame/panel-dock.ts";
import { ReloadFailedNotice } from "../shared/reload-failed.tsx";
import { DiagnosisLink } from "../shared/pc-diagnosis-link.tsx";
import { MachineAlerts } from "../shared/runtime-update.tsx";
import { placementLabel } from "./group-sessions.ts";
import { pastCount, pastListOf } from "./past-list.ts";
import { MovingMark } from "./session-activity-view.tsx";
import { machineNotices } from "./machine-notices.ts";
import { isRestedSession } from "./machine-rest.ts";
import { MachineDot, MachineNotices } from "./machine-status.tsx";
import { NewSessionDialog, NewSessionWriterContext, preparingPath } from "./new-session-dialog.tsx";
import type { SessionFeed } from "./session-feed.ts";
import { ControlGroup, ControlItems, ControlNotices, ForceMode, useSessionControl } from "./session-control.tsx";
import { canRename, RenameItem, ShortIdCopy } from "./session-rename.tsx";
import { byMachine, byState, currentConversation, failedStateOf, inTeam, isMoving, type ListedSession, type ListState, type MachineSessions, sortSessions, startWaitingOf } from "./session-list.ts";
import { SessionMarksContext, unsavedOf } from "./session-marks.ts";
import { withoutPanel } from "./side-panel.tsx";

// 枠の左の列のセッションの一覧（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）。行から会話（R17）を開く

/** 並べ方。state は状態別、machine はマシン別 */
export type ListMode = "state" | "machine";

// サーバーが手元の会話を持つ期間（最後のチャンクから）
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** 一覧と会話の見出しの、状態のバッジ */
export const STATE_BADGES: Record<ListState, StatusBadgeProps> = {
  attention: { tone: "waiting", labelKey: "local.list.state.attention" },
  stopFailed: { tone: "failed", labelKey: "local.list.state.stopFailed" },
  startFailed: { tone: "failed", labelKey: "local.list.state.startFailed" },
  startWaiting: { tone: "pending", labelKey: "local.list.state.startWaiting" },
  running: { tone: "running", labelKey: "local.list.state.running" },
  idle: { tone: "pending", labelKey: "local.list.state.idle" },
  paused: { tone: "paused", labelKey: "local.list.state.paused" },
  unknown: { tone: "neutral", labelKey: "local.list.state.unknown" },
  stopped: { tone: "stopped", labelKey: "local.list.state.stopped" },
};

// 行の状態のバッジが取る幅の候補。状態が変わっても後ろの項目を動かさない。unknown は前の版の nd ランタイムだけなので、長い文言に合わせない
const STEADY_STATES: readonly ListState[] = ["attention", "stopFailed", "startFailed", "startWaiting", "running", "idle", "paused", "stopped"];

export type SessionNavProps = {
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  onAllTeams: () => void;
  mode: ListMode;
  onMode: (mode: ListMode) => void;
  // 持ち主のチーム（新しいセッションのダイアログからプロジェクトを作成できる）
  owned: readonly { team_id: string }[];
  // 一覧の上に出す「セットアップ」の残り。途中でなければ何も描かない
  setup?: ReactNode;
};

export function SessionNav({ feed, teamId, onAllTeams, mode, onMode, owned, setup }: SessionNavProps) {
  const { t, now } = useI18n();
  const { isListed } = useContext(SessionMarksContext);
  const everything = sortSessions([...feed.rows, ...feed.withoutSession]);
  const pastTotal = pastCount(pastListOf(inTeam(everything, teamId)));
  const all = everything.filter((row) => isListed(row, now()));
  const rows = inTeam(all, teamId);
  const others = teamId === null ? [] : all.filter((row) => row.teamId !== teamId);
  const otherAttention = others.filter((row) => row.state === "attention").length;
  const unassigned = others.filter((row) => row.teamId === null).length;
  return (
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
      {feed.kind === "ready" && rows.length === 0 && pastTotal === 0 ? <p className="nd-note">{t(teamId === null ? "local.list.empty" : "local.list.emptyTeam")}</p> : null}
      {mode === "state"
        ? byState(rows).map(({ state, sessions }) => <StateGroup key={state} state={state} sessions={sessions} feed={feed} />)
        : byMachine(feed.machines, rows).map((group) => <MachineGroup key={group.machine.machine_id} group={group} feed={feed} />)}
      {pastTotal === 0 ? null : (
        <Link className="nd-link-block" data-part="past-sessions" to={routePath("R25")}>
          {t("local.list.past", { title: t(titleKeyOf("R25")), count: pastTotal })}
        </Link>
      )}
      {feed.kind === "ready" ? <PastEdge watch={feed.watchPast} /> : null}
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
  );
}

// 一覧の下端。見えている間だけ、止まった置き場の会話を読む（#1267）。読み込み中は一覧が空で下端が見えてしまうので、一覧を描いてから置く。
// 見えるかを確かめられないブラウザーでは読まない（「過去のセッション」を開けば読む）
function PastEdge({ watch }: { watch: () => () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (node === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setSeen(entries.some((entry) => entry.isIntersecting)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => (seen ? watch() : undefined), [seen, watch]);
  return <div ref={ref} data-part="past-edge" aria-hidden="true" />;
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

// 停止中は増え続けるので、畳んで件数だけを出す。固定したものを先に並べ、未保存の変更があることは畳んでいても分かるようにする
function StoppedSessions({ sessions, feed }: Pick<GroupProps, "sessions" | "feed">) {
  const { t } = useI18n();
  const { isPinned } = useContext(SessionMarksContext);
  if (sessions.length === 0) return null;
  const ordered = [...sessions.filter(isPinned), ...sessions.filter((session) => !isPinned(session))];
  const unsaved = sessions.filter((session) => unsavedOf(session) !== null).length;
  return (
    <details className="nd-sessions-stopped" data-group="stopped">
      <summary>
        {t("local.list.stopped", { count: sessions.length })}
        {unsaved === 0 ? null : ` ・ ${t("local.list.unsaved", { count: unsaved })}`}
      </summary>
      <Rows sessions={ordered} feed={feed} badge={false} />
    </details>
  );
}

function MachineGroup({ group, feed }: { group: MachineSessions; feed: SessionFeed }) {
  const { t } = useI18n();
  const { machine, active, live, stopped } = group;
  const writer = useContext(NewSessionWriterContext);
  const steps = (
    <Link className="nd-link-block" to={machineSettingsPath(machine.machine_id)}>
      {t("local.notices.updateSteps")}
    </Link>
  );
  const diagnosis = <DiagnosisLink machine={machine} />;
  return (
    <section data-machine={machine.machine_id}>
      <h2>
        <MachineDot machine={machine} /> {machine.name} <span className="nd-note nd-steady" data-longest={t("local.list.activeOf", { active: "99", total: "99" })}>{t("local.list.activeOf", { active: String(active), total: String(live.length + stopped.length) })}</span>
      </h2>
      {writer === null ? (
        <MachineNotices notices={machineNotices(machine)} action={(notice) => (notice.kind === "offline" ? diagnosis : notice.steps === true ? steps : null)} />
      ) : (
        <MachineAlerts {...writer} machine={machine} returnTo="/" reload={feed.reload} steps={steps} offlineHelp={diagnosis} band />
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
        <SessionRow key={session.key} session={session} feed={feed} team={feed.teams?.find((team) => team.team_id === session.teamId)?.name ?? null} badge={badge} />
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
  pausing: "local.control.progress.pausing",
  unpausing: "local.control.progress.unpausing",
};

/** 行に添える、休止中か、コンテナの途中の状態か待機モードか、空くのを待っていることか、失敗したこと（バッジを出さない過去のセッションの行でも分かるように。#1602） */
function noteOf({ container, machine }: Pick<ListedSession, "container" | "machine">): MessageKey | undefined {
  const waiting = startWaitingOf(container);
  if (waiting !== null) return waiting.resumes ? "local.list.startWaiting.resumes" : "local.list.startWaiting.again";
  const failed = failedStateOf(container);
  if (failed !== null) return STATE_BADGES[failed].labelKey;
  if (container === null) return undefined;
  // PC を休ませる操作で止めたセッション。人が止めたものと分ける
  if (container.state === "stopped" && isRestedSession(machine, container.session_id)) return "local.machines.state.rested";
  // 待機モード（#1568）。動いているが、計画の見張りとバトラーを止めて休んでいる
  return container.state === "running" && container.standby_at !== undefined ? "local.control.state.standby" : CONTAINER_NOTES[container.state];
}

/** 一覧の 1 行。lead は行の頭に置くもの（過去のセッションの、選ぶ欄） */
export function SessionRow({ session, feed, team, badge, lead }: { session: ListedSession; feed: SessionFeed; team: string | null; badge: boolean; lead?: ReactNode }) {
  const i18n = useI18n();
  const writer = useContext(NewSessionWriterContext);
  const { isPinned } = useContext(SessionMarksContext);
  const { row, state, machine, asOf, container } = session;
  const ago = (iso: string | null) => (iso === null ? null : formatAgo(iso, i18n.now(), i18n));
  return (
    <li data-local-session={row.session_id} data-state={state}>
      {lead}
      <SessionLink session={session} team={team} badge={badge} pinned={isPinned(session)} lastAgo={ago(row.last_chunk_at)} asOfAgo={ago(asOf)} />
      <Menu className="nd-session-menu" label="⋯" name={i18n.t("local.control.menuOf", { name: nameOf(session, i18n) })}>
        {(close) => (
          <>
            {/* 押した結果を見せるので、閉じない */}
            {session.container?.short_id == null ? null : (
              <MenuGroup>
                <ShortIdCopy container={session.container} inMenu />
              </MenuGroup>
            )}
            <MarkItems session={session} close={close} />
            {container === null || writer === null ? null : <RowControl {...writer} container={container} machine={machine} feed={feed} shown={session.nameIsStartedAt ? "" : session.name} returnTo={sessionPath(row)} />}
          </>
        )}
      </Menu>
    </li>
  );
}

// サイドバーに固定する・外す。未保存の変更があるものは外せない
function MarkItems({ session, close }: { session: ListedSession; close: () => void }) {
  const { t, now } = useI18n();
  const marks = useContext(SessionMarksContext);
  const pinned = marks.isPinned(session);
  const press = (act: (session: ListedSession) => void) => () => {
    // 外すと行ごと消えるので、先に閉じる
    close();
    act(session);
  };
  return (
    <MenuGroup labelKey="local.control.group.view">
      <MenuItem icon="pin" onSelect={press(pinned ? marks.unpin : marks.pin)}>
        {t(pinned ? "local.list.unpin" : "local.list.pin")}
      </MenuItem>
      {session.state === "stopped" && unsavedOf(session) === null && marks.isListed(session, now()) ? (
        <MenuItem icon="hide" onSelect={press(marks.remove)}>
          {t("local.list.remove")}
        </MenuItem>
      ) : null}
    </MenuGroup>
  );
}

export const nameOf = (session: ListedSession, options: FormatOpts): string => (session.nameIsStartedAt ? formatDateTime(session.name, options) : session.name);

type SessionPlace = { machine_id: string; container_id: string; session_id: string };

/** 会話（R17 の 3 つの値）の、一覧と同じ名前。中継で切り替わる前の会話も、今の会話の名前にする。一覧に無ければ null */
/** 会話の URL へ移るときに履歴の値に付ける印。会話の入力欄へフォーカスを移す */
export const TO_COMPOSER = { toComposer: true } as const;
export const goesToComposer = (state: unknown): boolean => (state as Partial<typeof TO_COMPOSER> | null)?.toComposer === true;

export function sessionNameOf(rows: readonly ListedSession[], ids: SessionPlace, options: FormatOpts): string | null {
  const same = (one: SessionPlace) => one.machine_id === ids.machine_id && one.container_id === ids.container_id && one.session_id === ids.session_id;
  const listed = rows.find(({ row, earlier }) => same(row) || earlier.some(same));
  return listed === undefined ? null : nameOf(listed, options);
}

type SessionLinkProps = {
  session: ListedSession;
  team: string | null;
  badge: boolean;
  pinned: boolean;
  // 最後に届いた時刻と、状態を確かめた時刻の、今の表示。時刻が無ければ null
  lastAgo: string | null;
  asOfAgo: string | null;
};

// 行が描く値。マシンは受信のたびにハートビートの時刻が変わるので、描く名前と、動いている印と、行に添える状態だけを比べる
const drawnOf = ({ session: { machine, ...session }, ...props }: SessionLinkProps): string => JSON.stringify([machine.name, isMoving({ machine, ...session }), noteOf({ machine, ...session }), session, props]);

// 新しいタブやウィンドウで開く押し方でない、左のボタンだけの押下か
const isPlainClick = (event: MouseEvent): boolean => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

type StoppedByProps = { containerStopped: boolean; lastChunkAt: string | null };

// 停止中の行に添える、コンテナが止まったのか会話が終わったのか。コンテナが止まったものには、いつまで読めるかも書く
function StoppedBy({ containerStopped, lastChunkAt }: StoppedByProps) {
  const { t, locale, timeZone } = useI18n();
  return (
    <span data-part="stopped-by">
      {t(containerStopped ? "local.list.containerStopped" : "local.list.ended")}
      {containerStopped && lastChunkAt !== null
        ? ` ${t("local.list.readableUntil", { date: formatDate(new Date(Date.parse(lastChunkAt) + KEPT_MS).toISOString(), { locale, timeZone }) })}`
        : null}
    </span>
  );
}

// 行の補足のうち、今どうなっているか（状態の時刻・コンテナの途中の状態・未保存の変更・止まった訳）
function SessionCondition({ session, asOfAgo }: Pick<SessionLinkProps, "session" | "asOfAgo">) {
  const { t } = useI18n();
  const { asOf, container, containerStopped, row, state } = session;
  const note = noteOf(session);
  return (
    <>
      {asOf === null ? null : (
        <span data-part="state-as-of">
          {t("local.session.stateAsOf")} <Ago iso={asOf} text={asOfAgo} />
        </span>
      )}
      {note === undefined ? null : <span data-part="container-state">{t(note)}</span>}
      {(container?.unsaved ?? null) === null ? null : <span data-part="unsaved">{t("local.control.state.unsaved")}</span>}
      {state === "stopped" && note === undefined ? <StoppedBy containerStopped={containerStopped} lastChunkAt={row.last_chunk_at} /> : null}
    </>
  );
}

// 行の補足。どこの何の会話かと、今どうなっているか
function SessionMeta({ session, team, badge, pinned, asOfAgo }: Omit<SessionLinkProps, "lastAgo">) {
  const { t } = useI18n();
  const { row, state, machine, container, folder, branch } = session;
  const shortId = container?.short_id ?? null;
  return (
    <span className="nd-session-meta">
      {badge ? (
        <span className="nd-steady" data-longest={STEADY_STATES.map((value) => t(STATE_BADGES[value].labelKey)).join("\n")}>
          <StatusBadge {...STATE_BADGES[state]} />
        </span>
      ) : null}
      {/* 短いセッション ID は文字だけを出し、名前の幅を削らない。コピーは行の「⋯」から */}
      {shortId === null ? null : <span data-part="short-id">{shortSessionId(shortId)}</span>}
      {pinned ? <span data-part="pinned">{t("local.list.pinned")}</span> : null}
      <span>{`${machine.name} › ${placementLabel(row.container_id, row.place?.name ?? null)}`}</span>
      {folder === null ? null : <span data-part="folder">{folder}</span>}
      {branch === null ? null : <span data-part="branch">{branch}</span>}
      {team === null ? null : <span data-part="team">{team}</span>}
      {row.role === "conductor" ? <span>{t("local.session.roleConductor")}</span> : null}
      <SessionCondition session={session} asOfAgo={asOfAgo} />
    </span>
  );
}

// 行の中身。一覧は受信のたびに新しい値になるので、描く値が変わった行だけを描き直す
const SessionLink = memo(function SessionLink({ session, team, badge, pinned, lastAgo, asOfAgo }: SessionLinkProps) {
  const { t, locale, timeZone } = useI18n();
  const { pathname, search } = useLocation();
  const { row, earlier, lastHuman } = session;
  const name = nameOf(session, { locale, timeZone });
  const to = sessionPath(row);
  // パネルの配置で、そのチャットのタブが開いていれば、新しく開かずにそのタブへ移る（URL は置き換える。docs/nd-factory/panel-layout.md の「URL と戻る」）
  const dock = useContext(PanelDockContext);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isPlainClick(event) && dock?.focusSession(row) === true) event.preventDefault();
  };
  return (
    <Link className="nd-session" to={`${to}${withoutPanel(search)}`} onClick={onClick} aria-current={[row, ...earlier].some((one) => pathname === sessionPath(one)) ? "page" : undefined}>
      {isMoving(session) ? (
        <span data-part="moving" role="img" aria-label={t("local.activity.moving")}>
          <MovingMark />
        </span>
      ) : null}
      {/* 1 行に収まらない名前は、ポインターを載せるか、開いた会話の見出しで全文を読める */}
      <span className="nd-session-name" title={name}>
        {name}
      </span>
      {row.last_chunk_at === null ? null : (
        <span className="nd-session-time">
          <Ago iso={row.last_chunk_at} text={lastAgo} />
        </span>
      )}
      {lastHuman === null || lastHuman === session.name ? null : <span className="nd-session-last">{lastHuman}</span>}
      <SessionMeta session={session} team={team} badge={badge} pinned={pinned} asOfAgo={asOfAgo} />
    </Link>
  );
}, (before, after) => drawnOf(before) === drawnOf(after));

// 行の時刻。幅は一番長い表示に合わせて固定する。日付と時刻は、ポインターを載せると読める
function Ago({ iso, text }: { iso: string; text: string | null }) {
  const { locale, timeZone } = useI18n();
  return (
    <time className="nd-steady" dateTime={iso} title={formatDateTime(iso, { locale, timeZone })} data-longest={longestAgo(locale).join("\n")}>
      {text}
    </time>
  );
}

// 行の操作。開いたときだけ置く。確かめのダイアログと結果の文もここに出すので、押しても閉じない。shown は今出している名前
function RowControl({ client, io, container, machine, feed, shown, returnTo }: { client: RouteClient<"R2">; io: ScreenIo; container: ContainerRow; machine: ListedSession["machine"]; feed: SessionFeed; shown: string; returnTo: string }) {
  const teamId = feed.projects.find((project) => project.project_id === container.project_id)?.team_id ?? null;
  const control = useSessionControl({ client, io, container, machine, teamId, returnTo, reload: feed.reload });
  if (control === null) return null;
  // 再起動の途中は、待っている理由と強制への切り替えを、再起動をやめる「停止」より先に出す
  const noticesFirst = container.restarting === true;
  return (
    <>
      {noticesFirst ? <ControlNotices control={control} /> : null}
      <ForceMode control={control}>
        {(force, toggle) => (
          <>
            {canRename(container) ? (
              <MenuGroup labelKey="local.control.group.session">
                <RenameItem client={client} io={io} container={container} shown={shown} returnTo={returnTo} reload={feed.reload} />
                <ControlItems control={control} only={["restart", "pause", "unpause", "stop", "resume"]} force={force} />
                {toggle}
              </MenuGroup>
            ) : null}
            <ControlGroup control={control} only={["delete"]} force={force} />
          </>
        )}
      </ForceMode>
      {noticesFirst ? null : <ControlNotices control={control} />}
    </>
  );
}

type Listed = Pick<SessionFeed, "rows" | "withoutSession">;

// セッションのコンテナの行。1 つのコンテナに会話が複数あれば、今の会話のもの
function rowOfContainer({ rows, withoutSession }: Listed, container: ContainerRow): ListedSession | undefined {
  const listed = [...rows, ...withoutSession];
  const current = currentConversation(listed.map(({ row }) => row), { machine_id: container.machine_id, container_id: container.session_id });
  return listed.find(({ row }) => row === current);
}

/** 動いているセッションを開くパス。会話がまだ無ければ、準備の段階を出す場所 */
export function containerPath(feed: Listed, container: ContainerRow): string {
  const listed = rowOfContainer(feed, container);
  return listed === undefined ? preparingPath(container.machine_id, container.session_id) : sessionPath(listed.row);
}

/** セッションのコンテナの、一覧と同じ名前 */
export function useSessionName(feed: Listed): (container: ContainerRow) => string {
  const { locale, timeZone } = useI18n();
  return (container) => {
    const listed = rowOfContainer(feed, container);
    return listed === undefined ? (container.name ?? container.repository) : nameOf(listed, { locale, timeZone });
  };
}

/** 会話（R17）のパス */
export const sessionPath = (row: { machine_id: string; container_id: string; session_id: string }): string =>
  generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });
