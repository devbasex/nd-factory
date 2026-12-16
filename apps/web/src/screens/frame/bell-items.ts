import { generatePath } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { routePath } from "../../routes/route-table.ts";
import { preparingPath } from "../local/new-session-dialog.tsx";
import { stateKindOf, timeOf } from "../local/group-sessions.ts";
import { type ListedSession, sortSessions } from "../local/session-list.ts";
import { isAtSession, sameRepository } from "../local/session-place.ts";
import { withPanel } from "../local/side-panel.tsx";

// ヘッダーのベルに並べる、自分の対応を待つもの（docs/nd-factory/detail/web-routes.md の「ベルの一覧」）。
// 枠のセッションの一覧と同じ値から決め、一覧の「要対応」と食い違わせない

type ApprovalRow = ListRow<"approvals.list">;
type ContainerRow = ListRow<"session_containers.list">;
type RunRow = ListRow<"local_runs.list">;
type MachineRow = Pick<ListRow<"machines.list">, "machine_id" | "name">;

/** 並べる種類。この 4 つだけを並べ、終わったことの知らせは並べない */
export type BellKind = "approval" | "question" | "failure" | "login";

export type BellItem = {
  kind: BellKind;
  // 一覧の中で 1 つに決まる鍵
  key: string;
  // 何を待っているか。承認は依頼の題、失敗は Issue（リポジトリと番号）。質問と再ログインは null（種類の名前だけを出す）
  title: string | null;
  // どのセッションか。セッションの名前が分からなければ（会話の無いコンテナ・会話の消えた承認）null
  session: string | null;
  // マシンの名前
  machine: string;
  // いつから待っているか。分からなければ null
  since: string | null;
  // 選んだときに開く画面（path と後ろの値）
  to: string;
  // 結び付いた一覧の行の鍵。一覧の「要対応」に数える行。会話に結び付かなければ null
  sessionKey: string | null;
};

export type BellSource = {
  rows: readonly ListedSession[];
  machines: readonly MachineRow[];
  containers: readonly ContainerRow[];
  runs: readonly RunRow[];
  // 待っている承認。読めていなければ null
  approvals: readonly ApprovalRow[] | null;
  // 席のあるチーム。読めていなければ null
  teams: readonly { team_id: string }[] | null;
  // 見えるプロジェクトとそのチーム
  projects: readonly { project_id: string; team_id: string }[];
};

// 再ログインに当たるコンテナの失敗。直し方はマシンでログインし直すことだけ
const LOGIN_PROBLEMS: ReadonlySet<string> = new Set(["claude_login_required", "github_login_required"]);

const sessionPath = (row: ListedSession["row"]): string =>
  generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });

// 答えを渡せる会話か。止まったコンテナの会話は、一覧でも停止中にする（local-conversation.md の「セッションの一覧」）
const live = (rows: readonly ListedSession[]): readonly ListedSession[] => rows.filter((row) => !row.containerStopped);

// 種類ごとの行を決めるのに使う、読み終えた値
type BellContext = {
  readonly machineName: ReadonlyMap<string, string>;
  // 見えるプロジェクトのうち、席のあるチームのものか
  readonly heldProject: (projectId: string) => boolean;
  // 答えを渡せる自分のマシンの会話（席の無いチームのコンテナの会話を除く）
  readonly answerable: readonly ListedSession[];
};

function approvalItems(approvals: readonly ApprovalRow[], { machineName, heldProject, answerable }: BellContext): BellItem[] {
  // プロジェクトごとに読んだ一覧を重ねるので、同じ依頼は 1 つにする
  return [...new Map(approvals.map((row) => [row.approval_id, row])).values()].flatMap((approval): BellItem[] => {
    const place = approval.place;
    // ほかの人のマシンの承認は、自分では答えられないので数えない
    if (approval.state !== "waiting" || place === null || !machineName.has(place.machine_id) || !heldProject(approval.project_id)) return [];
    const found = answerable.find(({ row }) => isAtSession(place, row)) ?? null;
    return [
      {
        kind: "approval",
        key: `approval:${approval.approval_id}`,
        title: approval.title,
        session: found?.name ?? null,
        machine: machineName.get(place.machine_id)!,
        since: approval.waiting_since,
        // 通知の URL（R6）と同じ場所。会話が残っていれば承認資料のパネル、無ければ承認資料だけの画面
        to:
          found === null
            ? generatePath(routePath("R6"), { projectId: approval.project_id, approvalId: approval.approval_id })
            : `${sessionPath(found.row)}${withPanel("", { panel: "approval", id: approval.approval_id })}`,
        sessionKey: found?.key ?? null,
      },
    ];
  });
}

function questionItems({ answerable }: BellContext): BellItem[] {
  return answerable
    .filter((row) => stateKindOf(row.row) === "asking")
    .map((row) => ({
      kind: "question",
      key: `question:${row.key}`,
      title: null,
      session: row.name,
      machine: row.machine.name,
      since: row.row.state?.at ?? row.row.last_chunk_at,
      // 質問のカードは会話の末尾に出る
      to: sessionPath(row.row),
      sessionKey: row.key,
    }));
}

function failureItems(runs: readonly RunRow[], { answerable }: BellContext): BellItem[] {
  return runs.flatMap((run): BellItem[] => {
    // 止まった実行。結び付く会話が無いと、実行の詳細のパネルを開けないので並べない
    if (run.state !== "stopped") return [];
    const found = answerable.find(({ row }) => row.machine_id === run.machine_id && sameRepository(row.status?.workspace?.repository, run.repo));
    if (found === undefined) return [];
    return [
      {
        kind: "failure",
        key: `failure:${run.machine_id}/${run.repo}#${run.issue}`,
        title: `${run.repo}#${run.issue}`,
        session: found.name,
        machine: found.machine.name,
        since: run.updated_at,
        to: `${sessionPath(found.row)}${withPanel("", { panel: "run", repo: run.repo, issue: String(run.issue) })}`,
        sessionKey: found.key,
      },
    ];
  });
}

function loginItems(containers: readonly ContainerRow[], { machineName, heldProject }: BellContext): BellItem[] {
  return containers.flatMap((container): BellItem[] => {
    const machine = machineName.get(container.machine_id);
    if (container.state !== "failed" || container.problem === null || !LOGIN_PROBLEMS.has(container.problem.code) || machine === undefined || !heldProject(container.project_id)) return [];
    // 準備の画面が、何をすればよいかとやり直しのボタンを出す。会話はまだ無いので一覧の行には結び付けない
    return [
      {
        kind: "login",
        key: `login:${container.machine_id}/${container.session_id}`,
        title: null,
        session: container.repository,
        machine,
        since: container.updated_at,
        to: preparingPath(container.machine_id, container.session_id),
        sessionKey: null,
      },
    ];
  });
}

/**
 * ベルの一覧。待ち始めた古い順に並べる。承認かチームが読めていなければ null（0 件と見せない）。
 * 数えるのは自分のマシンのものだけで、席の無いチームのもの（承認のプロジェクト・セッションのコンテナのチーム）は出さない
 */
export function bellItems({ rows, machines, containers, runs, approvals, teams, projects }: BellSource): readonly BellItem[] | null {
  if (approvals === null || teams === null) return null;
  const held = new Set(teams.map((team) => team.team_id));
  const projectTeam = new Map(projects.map((project) => [project.project_id, project.team_id]));
  const machineName = new Map(machines.map((machine) => [machine.machine_id, machine.name]));
  // 見えるプロジェクトのうち、席のあるチームのものか。見えないプロジェクト（席を失ったチームのもの）も外す
  const heldProject = (projectId: string): boolean => held.has(projectTeam.get(projectId) ?? "");
  // 画面から始めたセッションは、コンテナの行がプロジェクトを持つ。席の無いチームのコンテナの会話は出さない
  const lostContainers = new Set(containers.filter((c) => !heldProject(c.project_id)).map((c) => `${c.machine_id}/${c.session_id}`));
  const answerable = live(rows).filter((row) => machineName.has(row.machine.machine_id) && !lostContainers.has(`${row.row.machine_id}/${row.row.container_id}`));
  const context: BellContext = { machineName, heldProject, answerable };
  const items = [...approvalItems(approvals, context), ...questionItems(context), ...failureItems(runs, context), ...loginItems(containers, context)];
  return items.sort((a, b) => timeOf(a.since) - timeOf(b.since));
}

/** 一覧の行の状態に、ベルに並ぶものを重ねる。人を待つものがあれば、実行中でも要対応にする。答えられない問い（席の無いチームのもの）は要対応にしない */
export function withAttention(rows: readonly ListedSession[], items: readonly BellItem[] | null): readonly ListedSession[] {
  if (items === null) return rows;
  const waiting = new Set(items.flatMap((item) => (item.sessionKey === null ? [] : [item.sessionKey])));
  return sortSessions(
    rows.map((row) => {
      if (waiting.has(row.key)) return row.state === "attention" ? row : { ...row, state: "attention" as const };
      return row.state === "attention" ? { ...row, state: row.queueRunning ? ("running" as const) : ("idle" as const) } : row;
    }),
  );
}
