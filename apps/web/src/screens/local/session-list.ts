import { currentConversationOf, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import { byNameOrder, dataOf, isPlaceStopped, type NamedSessionRow, type SessionData, stateAsOf, stateKindOf, timeOf } from "./group-sessions.ts";
import { type Conversation, conversationsOf, withEarlier } from "./session-chain.ts";
import { joinMoved } from "./session-move-chain.ts";
import { isStale } from "./session-status.ts";
import { isInputRefused } from "../shared/dev-container-input.tsx";

// 枠のセッションの一覧と、チームの切り替え・下端の帯の中身の決め方（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）。
// 描く側（session-list-view.tsx など）は、ここで決めた行と数を出すだけにする

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;

/**
 * 一覧の状態。unknown は、状態の届いていない会話（前の版の nd ランタイム）。stopFailed は止める指示が失敗したセッション（コンテナが動いたままのことがある）、
 * startFailed は始めるか再開する指示が失敗したセッションで、どちらも停止中と分けて出す（#1602）。startWaiting は、始めるか再開するのに PC のストレージが空くのを待っているセッション。paused は一時停止中（docs/nd-factory/session-pause.md）
 */
export type ListState = "attention" | "stopFailed" | "startFailed" | "startWaiting" | "running" | "idle" | "paused" | "unknown" | "stopped";

const STATE_OF = { asking: "attention", working: "running", waiting: "idle", ended: "stopped", unknown: "unknown" } as const;
/** 上から並べる順。失敗は次にすることがあるので、要対応の次に並べる */
const ORDER: readonly ListState[] = ["attention", "stopFailed", "startFailed", "startWaiting", "running", "idle", "paused", "unknown", "stopped"];

// セッションのコンテナの状態の分け方。止まったものは、local_sessions.list の state の絞り込みと同じ値で分ける
const STOPPED_STATES = STOPPED_CONTAINER_STATES;
const STARTING_STATES: readonly ContainerRow["state"][] = ["preparing", "resuming"];

/** フロントから始めたセッションのコンテナの ID（セッションの ID と同じ）。キューもエディターも、このコンテナだけにある */
export const SESSION_CONTAINER = /^ses_/;

/** 会話のあるセッションのコンテナ。フロントから始めたものでなければ null */
export const containerOfRow = (row: Pick<SessionRow, "machine_id" | "container_id">, containers: readonly ContainerRow[]): ContainerRow | null =>
  containers.find((c) => c.machine_id === row.machine_id && c.session_id === row.container_id) ?? null;

/** 会話の置き場が止まっているか消えたか。セッションのコンテナでは、その状態だけで決める */
export const isContainerStopped = (machine: Pick<MachineRow, "places">, row: SessionRow, container: ContainerRow | null): boolean =>
  container === null ? isPlaceStopped(machine, row.container_id, [row]) : STOPPED_STATES.includes(container.state);

/** 失敗したセッションのコンテナの一覧の状態。止める指示の失敗は、理由の stop_failed で見分ける（削除の途中に止められなかったときも含む）。失敗でなければ null */
export const failedStateOf = (container: Pick<ContainerRow, "state" | "problem"> | null): ListState | null =>
  container?.state !== "failed" ? null : container.problem?.code === "stop_failed" ? "stopFailed" : "startFailed";

/** 始めるか再開するのに PC のストレージが空くのを待っていれば、その待ち。別の PC での再開を待つ元の行は、停止中のまま待ちを持つ。待っていなければ null */
export const startWaitingOf = (container: Pick<ContainerRow, "state" | "problem"> | null): { readonly resumes: boolean } | null =>
  container?.state === "failed" || container?.state === "stopped" ? (container.problem?.waiting ?? null) : null;

/** 準備の途中か（始めるときと、再開するとき） */
export const isStarting = (container: Pick<ContainerRow, "state"> | null): boolean => container !== null && STARTING_STATES.includes(container.state);

/** 一時停止で凍っているか。凍らせている途中（pausing）は、まだ動いている */
export const isFrozen = (container: Pick<ContainerRow, "state">): boolean => container.state === "paused" || container.state === "unpausing";

/** 一時停止中のセッションの、キューの値が止まった時刻。止めた時刻が無ければ、最後に値を受けた時刻。一時停止中でなければ null */
export const frozenAtOf = (container: Pick<ContainerRow, "state" | "paused_at"> | null, receivedAt: string | null): string | null =>
  container !== null && isFrozen(container) ? (container.paused_at ?? receivedAt) : null;

/** セッションのコンテナの中で、何も進んでいないか。キューの最後の値が実行中でも、動いているとみなさない。停止の途中は、区切りまで進むので含めない */
export const isHalted = (container: Pick<ContainerRow, "state">): boolean => STOPPED_STATES.includes(container.state) || STARTING_STATES.includes(container.state);

/** 届いたキューが、最後に再開を指示するより前の値か。止まる前に実行中と届いた実行を、再開の後の値が届くまで動いているとみなさない */
export const isBeforeResume = ({ resumed_at }: Pick<ContainerRow, "resumed_at">, receivedAt: string | null): boolean => resumed_at !== undefined && receivedAt !== null && Date.parse(receivedAt) < Date.parse(resumed_at);

/** 置き場の今の会話。1 つのコンテナで会話を始め直すことがあるので、終わっていない会話のうち最後に始まったものにする（決め方は currentConversationOf）。オーガナイザーでない会話とサブエージェントは含めない */
export function currentConversation(rows: readonly SessionRow[], place: { machine_id: string; container_id: string }): SessionRow | null {
  return currentConversationOf(rows.filter((row) => row.machine_id === place.machine_id && row.container_id === place.container_id && (row.agent_id ?? null) === null && row.role === "organizer"));
}

export type StateFacts = {
  containerStopped: boolean;
  // 今の会話のセッションのコンテナ。ほかの置き場の会話と、同じコンテナの前の会話では null
  container: ContainerRow | null;
  // そのコンテナのキューに実行中の Issue があるか
  queueRunning: boolean;
  // PC でフロントからの回答を許していない開発コンテナの会話か
  refused: boolean;
};

/** 一覧と会話の見出しの状態。止まったコンテナの会話には答えられないので、最後の状態によらず停止中にする。一時停止中も、会話もキューも進まないので、最後の状態によらない。失敗したコンテナと、空くのを待つコンテナは停止中と分ける。フロントから答えられない問いは要対応にしない */
export function listStateOf(row: SessionRow, { containerStopped, container, queueRunning, refused }: StateFacts): ListState {
  if (containerStopped) return startWaitingOf(container) === null ? (failedStateOf(container) ?? "stopped") : "startWaiting";
  if (container !== null && isFrozen(container)) return "paused";
  const known = STATE_OF[stateKindOf(row)];
  // 次の指示を待っていても、裏の作業が残っていれば動いている
  const state = known === "idle" && row.state?.background !== undefined ? "running" : known;
  if (state === "attention" && refused) return "idle";
  if (container === null || state === "attention") return state;
  if (queueRunning || isStarting(container)) return "running";
  // コンテナは動いているので、会話が終わっていても停止中にしない
  return state === "stopped" ? "idle" : state;
}

/** 動いている印を出すか。今の状態だと確かめられている（asOf が null の）間だけ出す */
export const isMoving = ({ state, asOf, machine }: Pick<ListedSession, "state" | "asOf" | "machine">): boolean => state === "running" && asOf === null && machine.state === "online" && !machine.paused;

export type ListedSession = SessionData & {
  machine: MachineRow;
  state: ListState;
  // コンテナが止まっているか消えた。会話が終わっただけのものと分ける
  containerStopped: boolean;
  // セッションのコンテナ。停止・再開・削除の対象。フロントから始めたものでなければ null
  container: ContainerRow | null;
  // そのコンテナの今の会話か（会話のまだ無いセッションを含む）。停止中なら、再開できるセッションである
  isCurrent: boolean;
  // キューに実行中の Issue があるか
  queueRunning: boolean;
  // 状態がいつのものかを添える時刻。今の状態なら null
  asOf: string | null;
  // 席のあるチームの ID。どのチームのものか分からなければ null
  teamId: string | null;
} & Pick<Conversation, "earlier" | "expired">;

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
  sessions: readonly NamedSessionRow[];
  names?: ReadonlyMap<string, string>;
  branches?: ReadonlyMap<string, string>;
  teamOf?: (repository: string | undefined) => string | null;
  containers?: readonly ContainerRow[];
  // キューに実行中の Issue があるセッションの鍵（containerKey）
  queueRunning?: ReadonlySet<string>;
  // 別の PC で再開したセッションの会話を、元の PC の会話とつなぐか
  followsMoves?: boolean;
  now: number;
};

/** セッションのコンテナ 1 つを指す鍵 */
export const containerKey = (c: { readonly machine_id: string; readonly session_id: string }): string => `${c.machine_id}/${c.session_id}`;

/** 一覧の行。中継が切り替えた会話は 1 行にまとめる。状態の順に、同じ状態の中は最後に受けた時刻の新しい順に並べる */
export function listSessions({ machines, sessions, names = new Map(), branches = new Map(), teamOf = () => null, containers = [], queueRunning = new Set(), followsMoves = false, now }: ListSource): readonly ListedSession[] {
  const byId = new Map(machines.map((machine) => [machine.machine_id, machine]));
  // サブエージェントの会話は行にしない（R17 の本体の会話の中に出す。決定 20）
  const talks = conversationsOf(sessions);
  const rows = (followsMoves ? joinMoved(talks, containers) : talks).flatMap(({ row: current, earlier, expired }): ListedSession[] => {
    const row = withEarlier(current, earlier);
    const machine = byId.get(row.machine_id);
    if (machine === undefined) return [];
    const data = dataOf(row, names, branches);
    const container = containerOfRow(data.row, containers);
    const containerStopped = isContainerStopped(machine, data.row, container);
    // 中継が切り替えた 1 本の会話は、どの会話が今の会話でも 1 行で今の会話にする
    const currentRow = currentConversation(sessions, data.row);
    const isCurrent = container !== null && currentRow !== null && [row, ...earlier].some((r) => r.session_id === currentRow.session_id);
    const queueIsRunning = isCurrent && queueRunning.has(containerKey(container));
    return [
      {
        ...data,
        machine,
        containerStopped,
        container,
        isCurrent,
        queueRunning: queueIsRunning,
        state: listStateOf(row, { containerStopped, container: isCurrent ? container : null, queueRunning: queueIsRunning, refused: isInputRefused(machine, row.container_id) }),
        // 一時停止中の会話の状態は届かないが、一時停止中であることは PC から届いている
        asOf: containerStopped || (container !== null && isFrozen(container) && machine.state === "online") ? null : stateAsOf(machine, row, now),
        teamId: teamOf(row.status?.workspace?.repository),
        earlier,
        expired,
      },
    ];
  });
  return sortSessions(rows);
}

/**
 * 会話のまだ無いセッションの行。準備の途中のものと、準備に失敗したものが当たる。
 * 置き場と会話の ID の両方にコンテナの ID を入れるので、行を押すと準備のページが開く
 */
export function containersWithoutSession({ machines, sessions, containers = [], queueRunning = new Set(), teamOf = () => null }: Omit<ListSource, "now">): readonly ListedSession[] {
  const byId = new Map(machines.map((machine) => [machine.machine_id, machine]));
  return containers.flatMap((container): ListedSession[] => {
    const { machine_id, session_id, repository, branch, name, created_at, updated_at } = container;
    const machine = byId.get(machine_id);
    if (machine === undefined || currentConversation(sessions, { machine_id, container_id: session_id }) !== null) return [];
    const row: SessionRow = {
      machine_id,
      container_id: session_id,
      place: { name: null },
      place_state: "running",
      session_id,
      agent_id: null,
      parent_file_id: null,
      tool_use_id: null,
      // name は、この項目ができる前に端末へ置いた写しには無い
      name: name ?? repository,
      role: "organizer",
      started_at: created_at,
      last_chunk_at: null,
      status: null,
      status_received_at: null,
      open_questions: [],
      state: { kind: "waiting", at: updated_at },
      continues: null,
      ndf_version: null,
      commands: null,
    };
    const facts = { containerStopped: STOPPED_STATES.includes(container.state), container, queueRunning: queueRunning.has(containerKey(container)), refused: false };
    return [{ ...dataOf(row, new Map(), new Map()), branch, machine, containerStopped: facts.containerStopped, container, isCurrent: true, queueRunning: facts.queueRunning, state: listStateOf(row, facts), asOf: null, teamId: teamOf(repository), earlier: [], expired: false }];
  });
}

/** セッションのコンテナのキューに実行中の Issue があるか */
export const hasQueueRunning = ({ rows, withoutSession }: { rows: readonly ListedSession[]; withoutSession: readonly ListedSession[] }, place: Pick<ContainerRow, "machine_id" | "session_id">): boolean =>
  [...rows, ...withoutSession].some(({ container, queueRunning }) => queueRunning && container !== null && containerKey(container) === containerKey(place));

/** 状態の順に、同じ状態の中は最後に受けた時刻の新しい順に並べ直す */
export const sortSessions = (rows: readonly ListedSession[]): ListedSession[] =>
  [...rows].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || timeOf(b.row.last_chunk_at) - timeOf(a.row.last_chunk_at));

/** チームで絞る。null は「すべてのチーム」で、チームの分からない会話は「すべてのチーム」のときだけ出す */
export const inTeam = (rows: readonly ListedSession[], teamId: string | null): readonly ListedSession[] =>
  teamId === null ? rows : rows.filter((row) => row.teamId === teamId);

/** 状態別。会話の無い状態は出さない */
export const byState = (rows: readonly ListedSession[]): readonly { state: ListState; sessions: readonly ListedSession[] }[] =>
  ORDER.map((state) => ({ state, sessions: rows.filter((row) => row.state === state) })).filter((group) => group.sessions.length > 0);

/** 起動中（要対応・実行中・指示待ち）の会話の状態。状態の届いていない会話と、失敗したセッションと、空くのを待つセッションと、一時停止中のセッションは数えない */
const ACTIVE_STATES: readonly ListState[] = ["attention", "running", "idle"];
const activeCount = (rows: readonly ListedSession[]): number => rows.filter((row) => ACTIVE_STATES.includes(row.state)).length;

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
};

/** 下端の帯に出す値。今の値だと分からないものは入れない（0 と取り違えさせない） */
export function barFacts(source: { machines: readonly MachineRow[]; rows: readonly ListedSession[]; now: number }): BarFacts {
  const { machines, rows, now } = source;
  const accounts = new Map<string | null, NonNullable<SessionRow["status"]>>();
  for (const { row } of rows) {
    const status = row.status;
    if (status?.rate_limits === undefined || isStale(status, now)) continue;
    const label = status.account_label ?? null;
    const held = accounts.get(label);
    if (held === undefined || timeOf(status.updated_at ?? null) > timeOf(held.updated_at ?? null)) accounts.set(label, status);
  }
  return {
    machines: byMachine(machines, rows)
      .filter(({ machine }) => machine.state === "online" && !machine.paused)
      .map(({ machine, active }) => ({ id: machine.machine_id, name: machine.name, active })),
    accounts: [...accounts].map(([label, status]) => ({
      label,
      fiveHour: status.rate_limits?.five_hour_used_percentage ?? null,
      sevenDay: status.rate_limits?.seven_day_used_percentage ?? null,
    })),
  };
}
