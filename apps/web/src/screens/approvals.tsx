import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import type { ListRow, PagesRead, RouteClient, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import type { PlacesSnapshot } from "../offline/sync.ts";
import { routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import type { ProjectsCheck, ReadSpec } from "./shared/read.ts";
import { useScreenRead, valueOf } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useWriter } from "./shared/use-writer.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R16 承認待ちの一覧。止まったオーガナイザー・人を待つもの・止まった課題・動いているスプリントの順に節を出す
// （web-screens.md の「承認の流れ」）。節の読み出しはプロジェクトごとで、読めなかったプロジェクトは数だけを出す

// 見られるプロジェクトの読み出し（projects.list の全ページ）。枠の操作なので、組み立てが渡す
export type ProjectsSource = () => Promise<PagesRead<ListRow<"projects.list">>>;

export type ApprovalsScreenProps = RouteScreenProps<"R16"> & { projects: ProjectsSource };

// 行の型と値の並びは、操作の定義（packages/contracts）から引く
type ApprovalRow = ListRow<"approvals.list">;
type StoppedIssueRow = ListRow<"stopped_issues.list">;
type SprintRow = ListRow<"sprints.list">;
type StoppedRow = ListRow<"organizers.list">;
type NoticeRow = ListRow<"notices.list">;

// 読めた結果は操作の名前を鍵にした値で届く。行の型は鍵の操作で決める
function rowsOf<N extends "approvals.list" | "stopped_issues.list" | "sprints.list" | "organizers.list" | "notices.list">(
  parts: Readonly<Record<string, unknown>>,
  op: N,
): ListRow<N>[] {
  return (parts[op] ?? []) as ListRow<N>[];
}

const GATE_KEYS: Record<ApprovalRow["gate"], MessageKey> = {
  design: "screens.approvals.kinds.design",
  merge: "screens.approvals.kinds.merge",
  other: "screens.approvals.kinds.other",
  issue_request: "screens.approvals.kinds.issueRequest",
};

const sinceOf = (iso: string | null) => (iso === null ? Number.POSITIVE_INFINITY : Date.parse(iso));

// 待っている承認の依頼を、待ち始めた古い順に並べる
const waitingOf = (approvals: readonly ApprovalRow[]): ApprovalRow[] =>
  approvals.filter((r) => r.state === "waiting").sort((a, b) => sinceOf(a.waiting_since) - sinceOf(b.waiting_since));

const SPRINT_BADGES: Record<"running" | "stopped", { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  running: { tone: "running", key: "screens.approvals.states.running" },
  stopped: { tone: "stopped", key: "screens.approvals.states.stopped" },
};

type Names = ReadonlyMap<string, string>;

// 見られるプロジェクトが無いものとして読む。何も送らない
const noProjects = async (): Promise<ProjectsCheck> => ({ kind: "ok", projectIds: [] });

function ProjectName({ names, id }: { names: Names; id: string }) {
  const name = names.get(id);
  return name === undefined ? null : <span className="nd-note">{name}</span>;
}

// 行の全体をリンクにする。行のどこを押しても詳細の画面へ移る
function Row({ id, to, onOpen, children }: { id: string; to: string; onOpen: (id: string) => void; children: ReactNode }) {
  return (
    <li data-row={id}>
      <Link className="nd-queue-row" to={to} onClick={() => onOpen(id)}>
        {children}
      </Link>
    </li>
  );
}

// 見られるプロジェクトを読み、名前を覚える。読めるまで names は null。404（denied）は「見つからない」を出すために覚える
function useProjects(projects: ProjectsSource) {
  const [names, setNames] = useState<Names | null>(null);
  const [denied, setDenied] = useState(false);
  const check = useCallback(async (): Promise<ProjectsCheck> => {
    const read = await projects();
    setDenied(read.kind === "denied");
    if (read.kind !== "ok") return { kind: "failed" };
    setNames(new Map(read.items.map((p) => [p.project_id, p.name])));
    return { kind: "ok", projectIds: read.items.map((p) => p.project_id) };
  }, [projects]);
  return { names, denied, check };
}

const NO_NAMES: Names = new Map();

// 場所の一覧の写しのプロジェクトの名前。projects.list を読めていない間（オフラインを含む）に使う。
// 出している行が変わるたびに読み直す
function useStoredNames(device: ApprovalsScreenProps["io"]["device"], rows: string): Names {
  const [names, setNames] = useState<Names>(NO_NAMES);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.readSnapshot("places", "places").then(
      (found) => {
        if (!alive) return;
        const listed = found.kind === "value" ? (found.value as PlacesSnapshot).projects : [];
        setNames(new Map(listed.flatMap((p) => (p.name === undefined ? [] : [[p.project_id, p.name] as const]))));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device, rows]);
  return names;
}

// 確定待ちの対象の ID。端末のデータを使えないときは無い。出している行が変わるたびに読み直す
function usePendingTargets(device: ApprovalsScreenProps["io"]["device"], rows: string): ReadonlySet<string> {
  const [targets, setTargets] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.pending().then(
      (found) => {
        if (alive) setTargets(new Set(found));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device, rows]);
  return targets;
}

export function ApprovalsScreen({ client, io, self, projects }: ApprovalsScreenProps) {
  const { t, locale, timeZone } = useI18n();
  const { names: listedNames, denied, check } = useProjects(projects);
  const [only, setOnly] = useState("");

  const spec = useMemo(
    (): ReadSpec<"R16", { approvals: ApprovalRow[]; stoppedIssues: StoppedIssueRow[]; sprints: SprintRow[] }> => ({
      reads: [
        { op: "approvals.list", item: { state: "waiting" }, perProject: { kind: "approvals-list", prefix: "waiting" } },
        { op: "stopped_issues.list", item: {}, perProject: { kind: "approvals-list", prefix: "waiting" } },
        { op: "sprints.list", item: { states: ["running", "stopped"] }, perProject: { kind: "sprint-list", prefix: "running" } },
      ],
      perProject: { projects: check },
      offline: "readable",
      returnTo: "/approvals",
      select: (parts) => ({
        approvals: rowsOf(parts, "approvals.list"),
        stoppedIssues: rowsOf(parts, "stopped_issues.list"),
        sprints: rowsOf(parts, "sprints.list"),
      }),
    }),
    [check],
  );
  // 止まったオーガナイザーは補助の読み出しで、読めなくてもほかの節を出す。
  // 自分の利用者の ID が無ければ、他人のものを読んで写しに置かないように、どのプロジェクトも読まない
  const stoppedSpec = useMemo(
    (): ReadSpec<"R16", StoppedRow[]> => ({
      reads: [
        {
          op: "organizers.list",
          item: { state: "stopped", ...(self === null ? {} : { created_by: self }) },
          perProject: { kind: "organizers", prefix: "stopped-mine" },
        },
      ],
      perProject: { projects: self === null ? noProjects : check },
      offline: "readable",
      returnTo: "/approvals",
      select: (parts) => rowsOf(parts, "organizers.list"),
    }),
    [check, self],
  );
  const noticeSpec = useMemo(
    (): ReadSpec<"R16", NoticeRow[]> => ({
      reads: [{ op: "notices.list", item: { limit: 100 }, pages: "first" }],
      snapshot: { kind: "notices", targetId: "all" },
      offline: "readable",
      returnTo: "/approvals",
      select: (parts) => rowsOf(parts, "notices.list"),
    }),
    [],
  );

  const read = useScreenRead(spec, client as RouteClient<"R16">, io);
  const stoppedRead = useScreenRead(stoppedSpec, client, io);
  const noticeRead = useScreenRead(noticeSpec, client, io);
  useVisibleReload(read.reload, io);
  useVisibleReload(stoppedRead.reload, io);
  useVisibleReload(noticeRead.reload, io);
  const writer = useWriter(client, io, { returnTo: "/approvals" });

  const notices: readonly NoticeRow[] = valueOf(noticeRead) ?? [];
  const unread = new Map<string, string[]>();
  for (const n of notices) if (n.read_at === null) unread.set(n.target_id, [...(unread.get(n.target_id) ?? []), n.notice_id]);
  // 既読にした通知。同じ行を押し直しても送り直さない
  const marked = useRef(new Set<string>());
  const open = (targetId: string) => {
    for (const noticeId of unread.get(targetId) ?? []) {
      if (marked.current.has(noticeId)) continue;
      marked.current.add(noticeId);
      void writer.submit("notices.mark_read", undefined, { ids: { notice_id: noticeId } });
    }
  };

  const value = valueOf(read);
  const waiting = value === null ? [] : waitingOf(value.approvals);
  const stoppedIssues = value === null ? [] : [...value.stoppedIssues].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const sprints =
    value === null
      ? []
      : value.sprints
          .filter((s): s is SprintRow & { state: "running" | "stopped" } => s.state === "running" || s.state === "stopped")
          .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const pending = usePendingTargets(io.device, waiting.map((w) => w.approval_id).join());
  // 止まったオーガナイザーは、自分が立てたものだけを出す（ダミーは行を絞らない）
  const stopped = (valueOf(stoppedRead) ?? []).filter((o) => o.state === "stopped" && o.created_by === self);
  // 自分の利用者の ID が無いと自分のものを選べないので、読めなかったことにする
  const stoppedFailed =
    self === null || stoppedRead.kind === "error" || (stoppedRead.kind === "rows" && (stoppedRead.unreadProjects ?? 0) > 0);
  const unreadProjects = read.kind === "rows" ? (read.unreadProjects ?? 0) : 0;

  const storedNames = useStoredNames(io.device, [...stopped, ...waiting, ...stoppedIssues, ...sprints].map((r) => r.project_id).join());
  const names = listedNames ?? storedNames;

  // 絞り込みの選択肢は、行のあるプロジェクトだけにする。読めなかったプロジェクトの名前を出さない
  const shownIds = [...new Set([...stopped, ...waiting, ...stoppedIssues, ...sprints].map((r) => r.project_id))].filter((id) => names.has(id));
  const filter = shownIds.includes(only) ? only : "";
  const within = <T extends { project_id: string }>(rows: readonly T[]) => (filter === "" ? rows : rows.filter((r) => r.project_id === filter));

  let body;
  if (denied) body = <EmptyState kind="notFound" nextTo="/" />;
  else if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (value === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (waiting.length === 0 && stoppedIssues.length === 0 && sprints.length === 0 && stopped.length === 0 && unreadProjects === 0 && !stoppedFailed) {
    body = stoppedRead.kind === "loading" ? <Loading /> : <EmptyState kind="empty" nextTo="/" />;
  } else {
    const shownStopped = within(stopped);
    const shownWaiting = within(waiting);
    const shownIssues = within(stoppedIssues);
    const shownSprints = within(sprints);
    body = (
      <div data-state="rows">
        {shownIds.length > 1 ? (
          <SelectField
            label={t("screens.approvals.actions.filter")}
            value={filter}
            options={[
              { value: "", label: t("screens.approvals.items.allProjects") },
              ...shownIds.map((id) => ({ value: id, label: names.get(id)! })),
            ]}
            onChange={setOnly}
          />
        ) : null}
        {shownStopped.length === 0 && !stoppedFailed ? null : (
          <section aria-label={t("screens.approvals.items.stopped")} data-section="stopped">
            <h2>{t("screens.approvals.items.stopped")}</h2>
            {stoppedFailed ? <p className="nd-note">{t("screens.approvals.states.stoppedUnread")}</p> : null}
            <ul className="nd-queue">
              {shownStopped.map((o) => (
                <Row
                  key={o.organizer_id}
                  id={o.organizer_id}
                  to={generatePath(routePath("R15"), { projectId: o.project_id, organizerId: o.organizer_id })}
                  onOpen={open}
                >
                  <span>{o.title}</span>
                  <ProjectName names={names} id={o.project_id} />
                  {o.stop_reason === null ? null : <span className="nd-note">{t(reasonKey(o.stop_reason))}</span>}
                  {o.stopped_at === null ? null : (
                    <span className="nd-note">
                      <TimeText iso={o.stopped_at} mode="relative" />
                    </span>
                  )}
                </Row>
              ))}
            </ul>
          </section>
        )}
        <section aria-label={t("screens.approvals.items.waiting")} data-section="waiting">
          <h2>{t("screens.approvals.items.waiting")}</h2>
          {shownWaiting.length === 0 ? (
            <p>{t("screens.approvals.empty.waiting")}</p>
          ) : (
            <ul className="nd-queue">
              {shownWaiting.map((w) => (
                <Row
                  key={w.approval_id}
                  id={w.approval_id}
                  to={generatePath(routePath("R6"), { projectId: w.project_id, approvalId: w.approval_id })}
                  onOpen={open}
                >
                  {unread.has(w.approval_id) ? (
                    <span className="nd-unread" data-unread="">
                      <span aria-hidden="true">●</span>
                      {t("screens.approvals.items.unread")}
                    </span>
                  ) : null}
                  <StatusBadge tone="waiting" labelKey={GATE_KEYS[w.gate]} />
                  <span>{w.title}</span>
                  <ProjectName names={names} id={w.project_id} />
                  {w.issues.length === 0 ? null : <span className="nd-note">{w.issues.join(" ")}</span>}
                  {w.waiting_since === null ? null : (
                    <span className="nd-note">
                      <time dateTime={w.waiting_since}>
                        {t("screens.approvals.items.waitingFor", {
                          time: formatElapsed(w.waiting_since, io.clock.epochMs(), { locale, timeZone }),
                        })}
                      </time>
                    </span>
                  )}
                  {pending.has(w.approval_id) ? <StatusBadge tone="pending" labelKey="pending.waiting" /> : null}
                  {w.organizer_title === null ? null : (
                    <span className="nd-note">{t("screens.approvals.items.organizer", { title: w.organizer_title })}</span>
                  )}
                </Row>
              ))}
            </ul>
          )}
        </section>
        {shownIssues.length === 0 ? null : (
          <section aria-label={t("screens.approvals.items.stoppedIssues")} data-section="stopped-issues">
            <h2>{t("screens.approvals.items.stoppedIssues")}</h2>
            <ul className="nd-queue">
              {shownIssues.map((i) => (
                <Row key={`${i.lane_id} ${i.issue}`} id={i.issue} to={generatePath(routePath("R5"), { projectId: i.project_id, sprintId: i.sprint_id })} onOpen={open}>
                  <StatusBadge tone="stopped" labelKey="screens.approvals.states.stopped" />
                  <span>{i.issue}</span>
                  <ProjectName names={names} id={i.project_id} />
                  {i.stop_reason === null ? null : <span className="nd-note">{t(reasonKey(i.stop_reason))}</span>}
                  {i.stop_text === null ? null : <span className="nd-note">{i.stop_text}</span>}
                  <span className="nd-note">
                    <TimeText iso={i.updated_at} mode="relative" />
                  </span>
                </Row>
              ))}
            </ul>
          </section>
        )}
        {shownSprints.length === 0 ? null : (
          <section aria-label={t("screens.approvals.items.sprints")} data-section="sprints">
            <h2>{t("screens.approvals.items.sprints")}</h2>
            <ul className="nd-queue">
              {shownSprints.map((s) => (
                <Row
                  key={s.sprint_id}
                  id={s.sprint_id}
                  to={generatePath(routePath("R5"), { projectId: s.project_id, sprintId: s.sprint_id })}
                  onOpen={open}
                >
                  <StatusBadge tone={SPRINT_BADGES[s.state].tone} labelKey={SPRINT_BADGES[s.state].key} />
                  <span>{s.title}</span>
                  <ProjectName names={names} id={s.project_id} />
                  <span className="nd-note">{t("screens.approvals.items.lanes", { finished: s.lanes.finished, total: s.lanes.total })}</span>
                  {s.phase === null ? null : <span className="nd-note">{t("screens.approvals.items.phase", { phase: s.phase })}</span>}
                  <span className="nd-note">
                    <TimeText iso={s.updated_at} mode="relative" />
                  </span>
                </Row>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.approvals.title")} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {unreadProjects > 0 ? (
        <p className="nd-note" role="status" data-unread-projects="">
          {t("screens.approvals.states.unreadProjects", { count: unreadProjects })}
        </p>
      ) : null}
      {body}
    </>
  );
}
