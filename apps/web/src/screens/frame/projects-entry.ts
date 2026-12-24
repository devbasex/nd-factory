import { useEffect, useState } from "react";
import type { FrameState, ListRow, RouteClient } from "../../app/operations.ts";
import { projectSettingsPath, projectsPath } from "../../routes/route-table.ts";
import { onStaleReads } from "../shared/stale-reads.ts";

// 設定の区分「プロジェクト」とアカウントのメニューの「プロジェクト」の行き先（docs/nd-factory/project-settings.md の「入口」）。
// 1 件だけなら一覧を飛ばしてその設定を開く。移管の受け入れ待ちがあるか、まだ分からなければ一覧を開く

type Teams = FrameState["teams"];
type Projects = readonly Pick<ListRow<"projects.list">, "project_id" | "team_id">[] | null;

/** 1 件だけのプロジェクト。席のあるチームのものだけを数え、1 人だけのチームのもの（ndf-home）は数えない。1 件でないか、読めていなければ null @internal */
export function onlyProject(teams: Teams, projects: Projects): string | null {
  const counted = new Set((teams ?? []).filter((team) => team.solo !== true).map((team) => team.team_id));
  const found = (projects ?? []).filter((project) => counted.has(project.team_id));
  return found.length === 1 ? found[0]!.project_id : null;
}

/** 「プロジェクト」で開く path。一覧を飛ばせるのが 1 件のときだけなので、受け入れ待ちもそのときだけ読む */
export function useProjectsEntry(client: RouteClient<"R27">, teams: Teams, projects: Projects, online: boolean): string {
  const only = onlyProject(teams, projects);
  // 受け入れ待ちを読めるのは、受け取るチームのオーナーだけ。1 人だけのチームへは移せない
  const owned = (teams ?? []).filter((team) => team.my_role === "owner" && team.solo !== true).map((team) => team.team_id);
  const asked = only === null ? null : owned.join(" ");
  // 受け入れ待ちが無いと確かめた、チームの組
  const [clear, setClear] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => onStaleReads(["project_transfers.list"], () => setTurn((n) => n + 1)), []);
  useEffect(() => {
    if (asked === null || !online) return;
    let live = true;
    void noTransfers(client, asked === "" ? [] : asked.split(" ")).then((none) => {
      if (live) setClear(none ? asked : null);
    });
    return () => {
      live = false;
    };
  }, [client, asked, online, turn, projects]);
  return only !== null && clear === asked ? projectSettingsPath(only) : projectsPath();
}

// どのチームにも受け入れ待ちが無いか。1 件あるかだけを見るので、先頭のページだけを読む。読めなければ偽
async function noTransfers(client: RouteClient<"R27">, teamIds: readonly string[]): Promise<boolean> {
  const replies = await Promise.all(teamIds.map((team_id) => client.call("project_transfers.list", [{ team_id }]).catch(() => null)));
  return replies.every((reply, i) => {
    if (reply?.kind !== "response" || !reply.result.ok) return false;
    const first = reply.result.results[0];
    // ダミーは行を絞らないので、このチームへの移管だけを見る
    return first?.ok === true && !first.items.some((row) => row.to_team_id === teamIds[i]);
  });
}
