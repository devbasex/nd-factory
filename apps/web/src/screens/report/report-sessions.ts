import type { ListRow } from "../../app/operations.ts";
import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import type { SessionFeed } from "../local/session-feed.ts";
import type { ListedSession } from "../local/session-list.ts";
import type { ReportPlace } from "./report-message.ts";
import { reportKey } from "./told-session.ts";

// 問題を伝える先に並べるセッションと、開いているページのプロジェクト

type Params = Readonly<Record<string, string | undefined>>;
type ContainerRow = ListRow<"session_containers.list">;

const isOnline = ({ state, paused }: ListedSession["machine"]) => state === "online" && !paused;

/** 今すぐ読める会話か。止まったセッションに送ると、再開するまで結果が返らない */
const canHear = ({ row, machine, container, isCurrent, state }: ListedSession): boolean =>
  row.role === "organizer" && isOnline(machine) && !isInputRefused(machine, row.container_id) && (container === null ? state !== "stopped" : isCurrent && container.state === "running");

export type ReportTarget = { key: string; session: ListedSession; projectId: string | null; project: string | null };

/** 伝える先に選べる、本人の動いているセッション。1 つの置き場からは、一覧で先に並ぶ会話だけを出す */
export function reportTargets({ rows, projects }: Pick<SessionFeed, "rows" | "projects">): readonly ReportTarget[] {
  const targets = rows.filter(canHear).map((session): ReportTarget => {
    const projectId = session.container?.project_id ?? null;
    return { key: reportKey(session.row), session, projectId, project: projects.find((project) => project.project_id === projectId)?.name ?? null };
  });
  return targets.filter(({ key }, index) => targets.findIndex((other) => other.key === key) === index);
}

/** 開いているページのプロジェクト。プロジェクトのページでないか、名前が分からなければ null */
export function pagePlaceOf(params: Params, { containers, projects, repositories }: Pick<SessionFeed, "containers" | "projects" | "repositories">): { projectId: string; place: ReportPlace } | null {
  const container: ContainerRow | undefined = containers.find((one) => one.machine_id === params["machineId"] && one.session_id === params["containerId"]);
  const project = projects.find(({ project_id }) => project_id === (params["projectId"] ?? container?.project_id));
  if (project?.name === undefined) return null;
  const repository = container?.repository ?? repositories.find(({ project_id, primary }) => project_id === project.project_id && primary === true)?.github_repo;
  return {
    projectId: project.project_id,
    place: {
      project: project.name,
      ...(repository === undefined ? {} : { repository }),
      ...(container?.short_id == null ? {} : { session: shortSessionId(container.short_id) }),
    },
  };
}

/** 初めに選んでおくセッション。前に伝えた先・今見ている会話の順で、どちらも無ければ、同じプロジェクトのものが 1 つのときだけ選ぶ */
export function firstTarget(targets: readonly ReportTarget[], told: string | null, { machineId, containerId }: Params, projectId: string | null): string | null {
  const here = machineId === undefined || containerId === undefined ? null : reportKey({ machine_id: machineId, container_id: containerId });
  const known = [told, here].find((key) => targets.some((target) => target.key === key));
  if (known !== undefined) return known;
  const same = projectId === null ? [] : targets.filter((target) => target.projectId === projectId);
  return same.length === 1 ? same[0]!.key : null;
}
