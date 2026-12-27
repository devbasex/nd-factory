import { useContext, useEffect, useMemo } from "react";
import { Navigate, useLocation } from "react-router";
import { movedPath } from "../routes/route-table.ts";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { Loading } from "../ui/loading.tsx";
import { FrameChoiceContext } from "./frame-choice.ts";
import { FrameSourceContext } from "./frame-data.ts";

// 表に無い path。やめたルートの古い URL は、履歴を置き換えて新しい場所へ移す（web-routes.md の「やめるルート」）。
// プロジェクトの古い URL は、枠の projects.list か端末の写しでチームを引くので、読めるまで待つ。ほかは / へ移す
export function MovedRoute() {
  const { pathname, search } = useLocation();
  const { projects } = useContext(FrameSourceContext);
  const stored = useContext(SessionFeedContext).projects;
  const { setTeam } = useContext(FrameChoiceContext);
  const projectTeams = useMemo(() => {
    const listed = projects ?? (stored.length === 0 ? null : stored);
    return listed === null ? null : new Map(listed.map((p) => [p.project_id, p.team_id]));
  }, [projects, stored]);
  const moved = movedPath(pathname, search, projectTeams);
  const teamId = moved === null || moved === "waiting" ? undefined : moved.teamId;
  useEffect(() => {
    if (teamId !== undefined) setTeam(teamId);
  }, [teamId, setTeam]);
  if (moved === "waiting") return <Loading />;
  // チームを選び直したときは、最後に開いた会話でなく、そのチームのセッションの一覧を見せる
  return <Navigate to={moved?.to ?? "/"} replace state={teamId === undefined ? undefined : { showList: true }} />;
}
