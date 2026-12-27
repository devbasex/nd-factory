import { createContext, useCallback, useEffect, useMemo, useState } from "react";
import type { RouteId } from "../routes/route-table.ts";
import { onStaleReads } from "../screens/shared/stale-reads.ts";
import { type FrameState, type ListRow, readAllPages, roleFor, type RouteClient, type RouteParams } from "./operations.ts";

type TeamRows = ListRow<"teams.list">[];

const FRAME_READS = ["teams.list", "projects.list"] as const;

type ProjectRows = ListRow<"projects.list">[];

// 場所の一覧の元になる teams.list と projects.list の全ページ。読み終わるまでと読めないときは null。
// 読む契機は枠の件数と同じ（サインインのページの外を初めて表示したときと、つながりが戻ったとき）と、フロントが読み直しを求めたとき（reload）。
// 読み直しに失敗したら前に読めた行を残す
function useFrameLists(client: RouteClient<"frame">, skip: boolean, online: boolean): Required<FrameSource> {
  const [teams, setTeams] = useState<TeamRows | null>(null);
  const [projects, setProjects] = useState<ProjectRows | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => {
    setFailed(false);
    setAsked((n) => n + 1);
  }, []);
  // 書く操作が済み、書いた後の読み直しの表（stale-reads.ts）で枠の一覧が当たったら読み直す
  useEffect(() => onStaleReads(FRAME_READS, reload), [reload]);
  useEffect(() => {
    if (skip || !online) return;
    let live = true;
    const unread = () => {
      if (live) setFailed(true);
    };
    // 読めなければ場所の一覧と役割を出さない
    void readAllPages(client, "teams.list").then((read) => {
      if (!live) return;
      if (read.kind === "ok") setTeams(read.items);
      else setFailed(true);
    }, unread);
    void readAllPages(client, "projects.list").then((read) => {
      if (!live) return;
      if (read.kind === "ok") setProjects(read.items);
      else setFailed(true);
    }, unread);
    return () => {
      live = false;
    };
  }, [client, skip, online, asked]);
  return { teams, projects, failed, reload };
}

export type FrameSource = { teams: TeamRows | null; projects: ProjectRows | null; failed?: boolean; reload?: () => void };

const NO_FRAME_SOURCE: FrameSource = { teams: null, projects: null };

// 枠の操作の読み出し（場所の一覧の元）。ルートごとのページは移るたびに作り直されるので、ログインの間に 1 度だけ置く Ready が呼ぶ。
// skip はサインインのページを開いているあいだ真にする
export function useFrameData(client: RouteClient<"frame">, skip: boolean, online: boolean): FrameSource {
  const { teams, projects, failed, reload } = useFrameLists(client, skip, online);
  return useMemo(() => ({ teams, projects, failed, reload }), [teams, projects, failed, reload]);
}

// 枠の操作の読み出しと今のルートから、プロジェクトとチームの対応と、対象のチームの役割を作る
export function frameStateOf(source: FrameSource, route: RouteId, params: RouteParams): FrameState {
  const { teams, projects, failed = false, reload = () => {} } = source;
  return {
    failed,
    reload,
    projectNames: new Map((projects ?? []).map((p) => [p.project_id, p.name])),
    projectTeams: projects === null ? null : new Map(projects.map((p) => [p.project_id, p.team_id])),
    teams: teams === null ? null : teams.map((t) => ({ team_id: t.team_id, name: t.name, my_role: t.my_role, ...(t.solo === true ? { solo: t.solo } : {}) })),
    role: (project) => roleFor(route, params, teams, project),
  };
}

// Ready が読んだ枠の操作の結果を、ルートごとのページへ渡す
export const FrameSourceContext = createContext<FrameSource>(NO_FRAME_SOURCE);
