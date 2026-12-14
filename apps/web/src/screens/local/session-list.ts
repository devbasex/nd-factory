import type { ListRow } from "../../app/operations.ts";
import { byNameOrder, dataOf, isPlaceStopped, type SessionData, stateAsOf, stateKindOf, timeOf } from "./group-sessions.ts";
import { isStale } from "./session-status.ts";

// 枠のセッションの一覧と、チームの切り替え・下端の帯の中身の決め方（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）。
// 描く側（session-list-view.tsx など）は、ここで決めた行と数を出すだけにする

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type RunRow = ListRow<"local_runs.list">;

/** 一覧の状態。unknown は、状態の届いていない会話（前の版の nd ランタイム） */
export type ListState = "attention" | "running" | "idle" | "unknown" | "stopped";

const STATE_OF = { asking: "attention", working: "running", waiting: "idle", ended: "stopped", unknown: "unknown" } as const;
/** 上から並べる順 */
const ORDER: readonly ListState[] = ["attention", "running", "idle", "unknown", "stopped"];

/** 一覧と会話の見出しの状態。止まったコンテナの会話には答えられないので、最後の状態によらず停止中にする */
export const listStateOf = (row: SessionRow, containerStopped: boolean): ListState => (containerStopped ? "stopped" : STATE_OF[stateKindOf(row)]);

export type ListedSession = SessionData & {
  machine: MachineRow;
  state: ListState;
  // コンテナが止まっているか消えた。会話が終わっただけのものと分ける
  containerStopped: boolean;
  // 状態がいつのものかを添える時刻。今の状態なら null
  asOf: string | null;
  // 席のあるチームの ID。どのチームのものか分からなければ null
  teamId: string | null;
};

type TeamRow = { readonly team_id: string };
type ProjectRow = { readonly project_id: string; readonly team_id: string };
type RepositoryRow = { readonly project_id: string; readonly github_repo: string };

/**
 * リポジトリの名前から、席のあるチームを引く。マシンが届ける名前には持ち主が付かないことがあるので、名前だけでも照らし合わせる。
 * 当たるチームが 1 つに決まらないときと、席の無いチームのときは null にする。誤って別のチームに混ぜないためである
 */
export function teamFinder(
  teams: readonly TeamRow[],
  projects: readonly ProjectRow[],
  repositories: readonly RepositoryRow[],
): (repository: string | undefined) => string | null {
  const held = new Set(teams.map((team) => team.team_id));
  const teamOf = new Map(projects.map((project) => [project.project_id, project.team_id]));
  const byName = new Map<string, Set<string>>();
  for (const { project_id, github_repo } of repositories) {
    const team = teamOf.get(project_id);
    if (team === undefined) continue;
    const full = github_repo.toLowerCase();
    for (const name of [full, full.slice(full.indexOf("/") + 1)]) byName.set(name, (byName.get(name) ?? new Set()).add(team));
  }
  return (repository) => {
    const [team, ...others] = byName.get((repository ?? "").toLowerCase()) ?? [];
    return team !== undefined && others.length === 0 && held.has(team) ? team : null;
  };
}

export type ListSource = {
  machines: readonly MachineRow[];
  sessions: readonly SessionRow[];
  names?: ReadonlyMap<string, string>;
  branches?: ReadonlyMap<string, string>;
  teamOf?: (repository: string | undefined) => string | null;
  now: number;
};

/** 一覧の行。状態の順に、同じ状態の中は最後に受けた時刻の新しい順に並べる */
export function listSessions({ machines, sessions, names = new Map(), branches = new Map(), teamOf = () => null, now }: ListSource): readonly ListedSession[] {
  const byId = new Map(machines.map((machine) => [machine.machine_id, machine]));
  const rows = sessions.flatMap((row): ListedSession[] => {
    const machine = byId.get(row.machine_id);
    // サブエージェントの会話は行にしない（R17 の本体の会話の中に出す。決定 20）
    if (machine === undefined || (row.agent_id ?? null) !== null) return [];
    const data = dataOf(row, names, branches);
    const containerStopped = isPlaceStopped(machine, data.row.container_id, [row]);
    return [
      {
        ...data,
        machine,
        containerStopped,
        state: listStateOf(row, containerStopped),
        asOf: containerStopped ? null : stateAsOf(machine, row, now),
        teamId: teamOf(row.status?.workspace?.repository),
      },
    ];
  });
  return sortSessions(rows);
}

/** 状態の順に、同じ状態の中は最後に受けた時刻の新しい順に並べ直す */
export const sortSessions = (rows: readonly ListedSession[]): ListedSession[] =>
  [...rows].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || timeOf(b.row.last_chunk_at) - timeOf(a.row.last_chunk_at));

/** チームで絞る。null は「すべてのチーム」で、チームの分からない会話は「すべてのチーム」のときだけ出す */
export const inTeam = (rows: readonly ListedSession[], teamId: string | null): readonly ListedSession[] =>
  teamId === null ? rows : rows.filter((row) => row.teamId === teamId);

/** 状態別。会話の無い状態は出さない */
export const byState = (rows: readonly ListedSession[]): readonly { state: ListState; sessions: readonly ListedSession[] }[] =>
  ORDER.map((state) => ({ state, sessions: rows.filter((row) => row.state === state) })).filter((group) => group.sessions.length > 0);

/** 起動中（要対応・実行中・アイドル）の会話の数。状態の届いていない会話は数えない */
const activeCount = (rows: readonly ListedSession[]): number => rows.filter((row) => row.state !== "stopped" && row.state !== "unknown").length;

export type MachineSessions = { machine: MachineRow; active: number; live: readonly ListedSession[]; stopped: readonly ListedSession[] };

/** マシン別。マシンは名前の順で、会話の無いマシンも出す */
export const byMachine = (machines: readonly MachineRow[], rows: readonly ListedSession[]): readonly MachineSessions[] =>
  [...machines].sort(byNameOrder).map((machine) => {
    const own = rows.filter((row) => row.machine.machine_id === machine.machine_id);
    return { machine, active: activeCount(own), live: own.filter((row) => row.state !== "stopped"), stopped: own.filter((row) => row.state === "stopped") };
  });

export type TeamChoice = { teamId: string; name: string; attention: number };

/** 切り替えに出すチーム。席のあるチーム（teams.list の行）だけを名前の順に、要対応の件数を添えて並べる */
export const teamChoices = (teams: readonly { team_id: string; name: string }[], rows: readonly ListedSession[]): readonly TeamChoice[] =>
  [...teams].sort(byNameOrder).map(({ team_id, name }) => ({
    teamId: team_id,
    name,
    attention: rows.filter((row) => row.state === "attention" && row.teamId === team_id).length,
  }));

export type BarFacts = {
  machines: readonly { id: string; name: string; active: number }[];
  accounts: readonly { label: string | null; fiveHour: number | null; sevenDay: number | null }[];
  merged: { count: number; usd: number } | null;
};

/** 下端の帯に出す値。今の値だと分からないものは入れない（0 と取り違えさせない） */
export function barFacts(source: { machines: readonly MachineRow[]; rows: readonly ListedSession[]; runs: readonly RunRow[]; now: number; timeZone: string }): BarFacts {
  const { machines, rows, runs, now, timeZone } = source;
  const accounts = new Map<string | null, NonNullable<SessionRow["status"]>>();
  for (const { row } of rows) {
    const status = row.status;
    if (status?.rate_limits === undefined || isStale(status, now)) continue;
    const label = status.account_label ?? null;
    const held = accounts.get(label);
    if (held === undefined || timeOf(status.updated_at ?? null) > timeOf(held.updated_at ?? null)) accounts.set(label, status);
  }
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const today = day.format(now);
  const merged = runs.filter((run) => run.state === "done" && run.pr !== null && day.format(Date.parse(run.updated_at)) === today);
  return {
    machines: byMachine(machines, rows)
      .filter(({ machine }) => machine.state === "online" && !machine.paused)
      .map(({ machine, active }) => ({ id: machine.machine_id, name: machine.name, active })),
    accounts: [...accounts].map(([label, status]) => ({
      label,
      fiveHour: status.rate_limits?.five_hour_used_percentage ?? null,
      sevenDay: status.rate_limits?.seven_day_used_percentage ?? null,
    })),
    // ndf run の届いたものが 1 件も無ければ、マージが無いのか届いていないのかが分からない
    merged: runs.length === 0 ? null : { count: merged.length, usd: merged.reduce((sum, run) => sum + run.usd, 0) },
  };
}
