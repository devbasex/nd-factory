import { useContext } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { SessionIds } from "../../ui/panels.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { ControlButtons, useSessionControl } from "./session-control.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { sessionPath } from "./session-nav.tsx";

type SideResumeProps = { client: RouteClient<"R17">; io: ScreenIo; machine: ListRow<"machines.list">; container: ListRow<"session_containers.list">; talk: SessionIds };

/** 停止中のセッションの「再開」と、押した後の確かめと結果。会話の外（サイドバーのリポジトリと検索・ファイルのタブ）に出す */
export function SideResume({ client, io, machine, container, talk }: SideResumeProps) {
  const feed = useContext(SessionFeedContext);
  const teamId = feed.projects.find((project) => project.project_id === container.project_id)?.team_id ?? null;
  const control = useSessionControl({ client, io, container, machine, teamId, returnTo: sessionPath(talk), reload: feed.reload, feed });
  if (control === null) return null;
  return (
    <>
      <ControlButtons control={control} only={["resume"]} />
      <ActionNotes action={control.action} online={control.online} />
      {control.resumeDialog}
      <AskDialog action={control.action} />
    </>
  );
}
