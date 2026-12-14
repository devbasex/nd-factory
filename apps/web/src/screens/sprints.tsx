import { useMemo } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import { type ReadSpec, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R3 スプリントの一覧。プロジェクトのスプリントの行と「始める」へのリンクを出し、行を押すと R5 を開く（web-routes.md の画面一覧）

type SprintRow = ListRow<"sprints.list">;
type Project = { name: string };

// スプリントの状態のバッジ（web-foundation.md の「共通の部品」）
export const SPRINT_STATES: Record<SprintRow["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  running: { tone: "running", key: "screens.sprints.states.running" },
  stopped: { tone: "stopped", key: "screens.sprints.states.stopped" },
  finished: { tone: "done", key: "screens.sprints.states.finished" },
  canceled: { tone: "neutral", key: "screens.sprints.states.canceled" },
};

// 「始める」へのリンク。見出しのリンクだけに data-start を付ける
function StartLink({ to, dataStart }: { to: string; dataStart?: string }) {
  const { t } = useI18n();
  return (
    <Link className="nd-link-block" to={to} data-start={dataStart}>
      {t("screens.sprints.actions.start")}
    </Link>
  );
}

type SprintsBodyArgs = {
  project: ScreenReadView<Project | null>;
  read: ScreenReadView<SprintRow[]>;
  projectId: string;
  startTo: string;
  t: ReturnType<typeof useI18n>["t"];
};

// 一覧の本文。読み出しの状態で出し分ける
function sprintsBody({ project, read, projectId, startTo, t }: SprintsBodyArgs) {
  if (project.kind === "notFound" || read.kind === "notFound" || read.kind === "held" || project.kind === "held") {
    return <EmptyState kind="notFound" nextTo="/" />;
  }
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  const sprints = valueOf(read);
  if (sprints === null) return <EmptyState kind="offlineNotCached" nextTo="/" />;
  if (sprints.length === 0) {
    return (
      <section className="nd-empty" data-state="empty">
        <p>{t("screens.sprints.empty")}</p>
        <StartLink to={startTo} />
      </section>
    );
  }
  return (
    <div data-state="rows">
      <ul className="nd-queue">
        {sprints.map((s) => (
          <li key={s.sprint_id} data-row={s.sprint_id}>
            <Link className="nd-queue-row" to={generatePath(routePath("R5"), { projectId, sprintId: s.sprint_id })}>
              <StatusBadge tone={SPRINT_STATES[s.state].tone} labelKey={SPRINT_STATES[s.state].key} />
              <span>{s.title}</span>
              <span className="nd-note">{t("screens.approvals.items.lanes", { finished: s.lanes.finished, total: s.lanes.total })}</span>
              {s.lanes.failed === 0 ? null : <span className="nd-note">{t("screens.sprints.items.failed", { count: s.lanes.failed })}</span>}
              <span className="nd-note">
                <TimeText iso={s.ended_at ?? s.started_at} mode="relative" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SprintsScreen({ client, io, frame, params }: RouteScreenProps<"R3">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const projectId = params["projectId"] ?? "";

  // プロジェクトの 1 件。見つからなければ画面ごと「見つからない」にする。写しは持たず、オフラインでは場所の一覧の名前を出す
  const projectSpec = useMemo(
    (): ReadSpec<"R3", Project | null> => ({
      reads: [{ op: "projects.get", item: { project_id: projectId } }],
      projectId,
      offline: "readable",
      returnTo,
      select: (parts) => (parts["projects.get"] ?? null) as Project | null,
    }),
    [projectId, returnTo],
  );
  // プロジェクトの中を全件確かめる一覧。返らなかったスプリントの詳細の写しに削除の印を付ける
  const spec = useMemo(
    (): ReadSpec<"R3", SprintRow[]> => ({
      reads: [{ op: "sprints.list", item: { project_ids: [projectId] }, pages: "all" }],
      snapshot: { kind: "sprint-list", targetId: `project:${projectId}` },
      listScope: { kind: "sprint", projectId, idOf: (row) => (row as SprintRow).sprint_id },
      projectId,
      offline: "readable",
      returnTo,
      // ダミーは行を絞らないので、このプロジェクトの行だけを出す
      select: (parts) => ((parts["sprints.list"] ?? []) as SprintRow[]).filter((s) => s.project_id === projectId),
    }),
    [projectId, returnTo],
  );
  const project = useScreenRead(projectSpec, client, io);
  const read = useScreenRead(spec, client, io);
  useVisibleReload(project.reload, io);
  useVisibleReload(read.reload, io);

  const name = (project.kind === "rows" ? project.value?.name : undefined) ?? projectNameOf(frame, projectId);
  const startTo = generatePath(routePath("R4"), { projectId });

  return (
    <>
      <TopBar title={t("routes.sprints.title")} description={name} action={<StartLink to={startTo} dataStart="" />} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {sprintsBody({ project, read, projectId, startTo, t })}
    </>
  );
}
