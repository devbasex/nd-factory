import { isListedConversation, isPausedContainer } from "@nd-factory/contracts/rows/local";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import { STATE_TARGET } from "../../app/device-copies.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type BellItem, bellItems, withAttention } from "../frame/bell-items.ts";
import { progressOf, type QueueProgress } from "../mission/summary.ts";
import { type ChangeMarks, ChangeMarksContext, createMarkGate, STATUS_GAP_MS, WHOLE } from "../shared/change-marks.ts";
import { startForegroundPolling, useForegroundPolling } from "../shared/foreground-polling.ts";
import { type AccountGroup, type AccountGroupsRead, NO_GROUPS } from "../shared/account-groups.ts";
import { type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "../shared/read.ts";
import { useReloadOnChange, useReloadOnMark, useVisibleReload } from "../shared/visible-reload.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { lastBranchOf, lastHumanOf } from "./chunks.ts";
import { forgetSessionFiles, restSessionFiles } from "./editor-connection.ts";
import { type PastKind, usePastSessions, withPast } from "./past-feed.ts";
import { sessionKey, withGivenName } from "./group-sessions.ts";
import { CONVERSATION, createListParts } from "./list-parts.ts";
import { withMarkedBeats } from "./marked-machines.ts";
import { failuresOf, hasMoving, isInterrupted, queueCounts, type QueueFailure, type QueueRow } from "./queue-view.ts";
import { useForgetRemovedMachines } from "./session-cache.ts";
import { type BarFacts, barFacts, containerKey, containerOfRow, containersWithoutSession, isBeforeResume, isHalted, type ListedSession, listSessions, teamFinder } from "./session-list.ts";
import { isMovedRow } from "./session-move-chain.ts";
import { useStatusTick } from "./session-status-view.tsx";

// 枠のセッションの一覧と下端の帯が使うデータの読み出し。ページを移っても読み直さないよう、ログインの間に 1 つだけ置く

/** 読み出しの間隔。会話（R17）は 2 秒で、一覧は 5 秒以内に変わればよい（local-conversation.md の決定 205）。読み直すのは動いている置き場の会話だけ（#1267） */
const POLL_MS = 5000;
/** セッションのキューを読む間隔。会話（R17）の進捗の帯と同じ */
const QUEUE_POLL_MS = 10_000;

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
// my_role は、端末に残した写しには無い
type TeamRow = Pick<ListRow<"teams.list">, "team_id" | "name"> & { my_role?: string };
// name は、前の版が端末に残した写しには無い
type ProjectRow = Pick<ListRow<"projects.list">, "project_id" | "team_id"> & { name?: string };
// primary は、前の版が端末に残した写しには無い
type RepositoryRow = Pick<ListRow<"repositories.list">, "project_id" | "github_repo"> & { primary?: boolean };
type ContainerRow = ListRow<"session_containers.list">;
type ApprovalRow = ListRow<"approvals.list">;
type Listed = { machines: MachineRow[]; sessions: SessionRow[]; containers: ContainerRow[] };

export type SessionFeed = {
  // loading は 1 度も読めていない間、error は読めなかったとき、uncached はつながらず写しも無いとき
  kind: "loading" | "error" | "uncached" | "ready";
  machines: readonly MachineRow[];
  rows: readonly ListedSession[];
  // 別の PC へ移したセッションの、元の PC に残る会話。一覧に並べず、移した先に会話ができるまで、その URL を開いている会話のページだけが使う
  movedAway: readonly ListedSession[];
  // 別の PC で再開したセッションを 1 つに見せるか（フィーチャートグル session_move）
  followsMoves: boolean;
  // 会話のまだ無いセッション（準備の途中と、準備の失敗）。枠の一覧だけが並べる
  withoutSession: readonly ListedSession[];
  // 席のあるチーム。読めていなければ null
  teams: readonly TeamRow[] | null;
  // プロジェクトの一覧を読み終えたか。failed は読めなかったときと、つながらず読めないとき。read でない間も、projects に端末の写しが入ることがある
  projectsRead: "reading" | "failed" | "read";
  // 見えるプロジェクトと、そのリポジトリ
  projects: readonly ProjectRow[];
  repositories: readonly RepositoryRow[];
  // 自分のマシンのセッションのコンテナ
  containers: readonly ContainerRow[];
  // 本人のアカウントグループ（docs/nd-factory/work-teams.md）。端末には置かない
  accountGroups: AccountGroupsRead;
  // 中断したキューか実行のある、止まったセッションの鍵（containerKey）。まだ読めていないセッションは入らない
  interrupted: ReadonlySet<string>;
  // 読み直せなかった時刻
  failedAt: number | null;
  // 下端の帯に出す今の値。今の値が分からなければ null
  facts: BarFacts | null;
  // 「承認待ち・問い合わせ」に並べ、入口の件数にする、自分の対応を待つもの。読めていなければ null
  bell: readonly BellItem[] | null;
  // 待っている承認の行。bell と違い、ほかの人の PC で待つものと、確かめられないものも入る。読めていなければ null
  approvals: readonly ApprovalRow[] | null;
  // この値が、今の値を読めた回のものか。読み直す間に先に出す端末の写しと、読めなかった回では偽
  isFresh: boolean;
  // 承認待ちが変わると変わる値（API の approvals_mark をつないだもの）。読めていないか、値を返さない版の API なら null
  approvalsMark: string | null;
  // 止まった置き場の会話（過去のセッション）の読み出しの状態。最初の描画と 5 秒ごとの読み直しでは読まない
  past: PastKind;
  // 止まった置き場の会話を読みたい間だけ呼び、返す関数で止める（過去のセッション・左の列の下端・一覧に無い会話）
  watchPast: () => () => void;
  // セッションのキューの進み（ミッションモードの「任せているもの」）。読めていないか、直近の読み出しに失敗していれば null
  queues: readonly QueueProgress[] | null;
  reload: () => void;
  // 待っている承認だけを、ページが見えていなくても 1 回読み直す（通知が届いたとき）
  reloadApprovals: () => void;
};

export const NO_FEED: SessionFeed = { kind: "loading", machines: [], rows: [], movedAway: [], followsMoves: false, withoutSession: [], teams: null, projectsRead: "reading", projects: [], repositories: [], containers: [], accountGroups: NO_GROUPS, interrupted: new Set(), failedAt: null, facts: null, bell: null, approvals: null, isFresh: false, approvalsMark: null, past: "idle", watchPast: () => () => {}, queues: null, reload: () => {}, reloadApprovals: () => {} };

/** Ready が読んだ一覧を、枠と最初のページ（R2）へ渡す */
export const SessionFeedContext = createContext<SessionFeed>(NO_FEED);

/** その置き場のセッションが一時停止で、文と答えを再開まで待たせているか。凍らせる途中と再開の途中も、API は渡さない */
export function useIsHeld(place: { machine_id: string; container_id: string } | null): boolean {
  const { containers } = useContext(SessionFeedContext);
  const container = place === null ? null : containerOfRow(place, containers);
  return container !== null && isPausedContainer(container);
}

type LastSeen = { names: ReadonlyMap<string, string>; branches: ReadonlyMap<string, string> };

// 端末のキャッシュのチャンク（R17 が書く）から、行ごとの最後の人の発言とブランチを出す。行ごとに 1 回だけ読む
function useLastSeen(device: ScreenDevice | null, sessions: readonly SessionRow[]): LastSeen {
  const [seen, setSeen] = useState<LastSeen>(() => ({ names: new Map(), branches: new Map() }));
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (device === null) return;
    for (const row of sessions) {
      const key = sessionKey(row);
      if (row.agent_id !== null || asked.current.has(key)) continue;
      asked.current.add(key);
      // 読めなくても行は出せるので、失敗は起動の時刻の名前のままにする
      void device
        .readSnapshot("local-messages", key)
        .then((found) => {
          if (found.kind !== "value") return;
          const { items } = found.value as { items: ListRow<"local_messages.list">[] };
          const [text, branch] = [lastHumanOf(items), lastBranchOf(items)];
          setSeen((prev) => ({
            names: text === null ? prev.names : new Map(prev.names).set(key, text),
            branches: branch === null ? prev.branches : new Map(prev.branches).set(key, branch),
          }));
        })
        .catch(() => {});
    }
  }, [device, sessions]);
  return seen;
}

type TeamPlaces = { teams: readonly TeamRow[]; projects: readonly ProjectRow[]; repositories: readonly RepositoryRow[] };

// 見えるプロジェクトのリポジトリ。1 つでも読めなければ、足りないまま結び付けないよう null を返す。もう見えないプロジェクトは飛ばす
async function readRepositories(client: RouteClient<"R2">, projects: readonly ProjectRow[]): Promise<readonly RepositoryRow[] | null> {
  const found: RepositoryRow[] = [];
  for (let from = 0; from < projects.length; from += MAX_ITEMS) {
    const [first, ...rest] = projects.slice(from, from + MAX_ITEMS).map(({ project_id }) => ({ project_id }));
    if (first === undefined) break;
    const reply = await client.call("repositories.list", [first, ...rest]);
    if (reply.kind !== "response" || !reply.result.ok) return null;
    for (const result of reply.result.results) {
      if (result.ok) found.push(...result.items);
      else if (result.status !== 403 && result.status !== 404) return null;
    }
  }
  return found;
}

type FeedSource = {
  client: RouteClient<"R2">;
  io: ScreenIo;
  online: boolean;
  teams: readonly TeamRow[] | null;
  projects: readonly ProjectRow[] | null;
  // teams か projects を読めなかった
  failed?: boolean;
  followsMoves?: boolean;
  // コネクタの使える種類があるか（フィーチャートグル connectors と種類のトグル）
  hasConnectors?: boolean;
};

// チームと、その下のリポジトリ。つながらないときは、最後に読めたものを端末から出す
function useTeamPlaces({ client, io, online, teams, projects }: Omit<FeedSource, "followsMoves" | "hasConnectors" | "failed">, tick: number): TeamPlaces | null {
  const { device } = io;
  const [repositories, setRepositories] = useState<readonly RepositoryRow[] | null>(null);
  const [stored, setStored] = useState<TeamPlaces | null>(null);
  // 読めるまでは、時刻の描き直しに合わせて読み直す
  const attempt = repositories === null ? tick : 0;
  useEffect(() => {
    if (projects === null || !online) return;
    return untilCleanup(readRepositories(client, projects), (read) => {
      if (read !== null) setRepositories(read);
    });
    // 端末のデータを開くと途中の送信が止まるので、開いた後にも読み直す
  }, [client, projects, online, device, attempt]);
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(device.readSnapshot("team-places", STATE_TARGET), (found) => {
      if (found.kind === "value") setStored(found.value as TeamPlaces);
    });
  }, [device]);
  useEffect(() => {
    if (device === null || teams === null || projects === null || repositories === null) return;
    void device.remember("team-places", {
      teams: teams.map(({ team_id, name }) => ({ team_id, name })),
      projects: projects.map(({ project_id, team_id, name }) => ({ project_id, team_id, name })),
      repositories: repositories.map(({ project_id, github_repo, primary }) => ({ project_id, github_repo, primary })),
    });
  }, [device, teams, projects, repositories]);
  return useMemo(() => {
    if (teams === null) return stored;
    return { teams, projects: projects ?? stored?.projects ?? [], repositories: repositories ?? stored?.repositories ?? [] };
  }, [teams, projects, repositories, stored]);
}

type Parts = Readonly<Record<string, unknown>>;

// select は読んだ値をそのまま返す。描くたびに作り直すと、枠へ渡すたびに描き直しが続くため、行への変換は useMemo で行う。
// 会話は動いている置き場のものだけを読む。止まった置き場の会話は、数が多くても最初の描画を待たせないよう usePastSessions が求められたときだけ読む（#1267）
const SPEC: ReadSpec<"R2", Parts> = {
  reads: [
    { op: "machines.list", item: {}, pages: "all" },
    { op: "local_sessions.list", item: { state: "active" }, pages: "all" },
    { op: "session_containers.list", item: {}, pages: "all" },
  ],
  snapshot: { kind: "local-sessions", targetId: "list" },
  offline: "readable",
  returnTo: "/",
  select: (parts) => parts,
};

const GROUPS_SPEC: ReadSpec<"R2", Parts> = { reads: [{ op: "account_groups.list", item: {} }], offline: "unreadable", returnTo: "/", select: (parts) => parts };

// 本人のアカウントグループ。足す・名前を変える・消す操作の後は、useScreenRead が読み直す
function useAccountGroups(client: RouteClient<"R2">, io: ScreenIo): AccountGroupsRead {
  const view = useScreenRead(GROUPS_SPEC, client, io);
  const { reload, kind } = view;
  const parts = valueOf(view);
  return useMemo(
    () => ({ read: parts !== null ? "read" : kind === "loading" ? "reading" : "failed", groups: rowsOf<AccountGroup>(parts?.["account_groups.list"]), reload }),
    [parts, kind, reload],
  );
}

// 待っている承認。承認の一覧はプロジェクトごとなので、見えるプロジェクトの分を読む。読めていなければ null。
// ほかの端末で答えたものも消えるよう、ページが見えている間は読み直す。mark（approvalsMark）が変わったら、間隔を待たずに読み直す
function useWaitingApprovals(client: RouteClient<"R2">, io: ScreenIo, projects: readonly ProjectRow[] | null, mark: string | null): { approvals: readonly ApprovalRow[] | null; reload: () => void } {
  const ids = projects === null ? null : projects.map((p) => p.project_id).sort().join(" ");
  const read = useCallback(async () => (ids === null ? { kind: "failed" as const } : { kind: "ok" as const, projectIds: ids === "" ? [] : ids.split(" ") }), [ids]);
  const spec = useMemo(
    (): ReadSpec<"R2", ApprovalRow[]> => ({
      reads: [{ op: "approvals.list", item: { state: "waiting" }, perProject: { kind: "approvals-list", prefix: "bell" } }],
      perProject: { projects: read },
      offline: "readable",
      returnTo: "/",
      select: (parts) => rowsOf<ApprovalRow>(parts["approvals.list"]),
    }),
    [read],
  );
  const view = useScreenRead(spec, client, io);
  const { reload } = view;
  useVisibleReload(reload, io);
  useReloadOnChange(ids, reload);
  useReloadOnMark(mark, reload);
  // 読み直すたびに中身の同じ新しい配列が来るので、中身が変わったときだけ値を替える（枠を描き直し続けないため）
  const rows = ids === null ? null : valueOf(view);
  const key = rows === null ? null : JSON.stringify(rows);
  const [held, setHeld] = useState<{ key: string | null; rows: readonly ApprovalRow[] | null }>({ key: null, rows: null });
  if (held.key !== key) setHeld({ key, rows });
  return { approvals: held.key === key ? held.rows : rows, reload };
}

type WaitingOp = "connector_confirmations.list" | "connector_auth_requests.list";

// 待っているコネクタの書き込みの確認か、認証の依頼。使える種類があるとき（isOn）だけ読む。読めなければ、前に読めた値のままにする（コネクタの不具合で、ほかの承認待ちまで隠さない）
function useWaitingRows<N extends WaitingOp>(client: RouteClient<"R2">, op: N, isOn: boolean): { rows: readonly ListRow<N>[]; reload: () => void } {
  // 読み直すたびに枠を描き直さないよう、中身の文字で比べる
  const [held, setHeld] = useState("[]");
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!isOn) return;
    let alive = true;
    const read = async (_resumed: boolean, signal: AbortSignal) => {
      const reply = await client.call<WaitingOp>(op, [{}]);
      const page = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      if (page?.ok !== true) throw new Error("read");
      if (alive && !signal.aborted) setHeld(JSON.stringify(page.items));
    };
    const stop = startForegroundPolling(read, QUEUE_POLL_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [client, op, isOn, asked]);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  return { rows: useMemo(() => (isOn ? (JSON.parse(held) as ListRow<N>[]) : []), [isOn, held]), reload };
}

type Queues = { running: ReadonlySet<string>; interrupted: ReadonlySet<string>; failures: readonly QueueFailure[]; progress: readonly QueueProgress[] | null };

// キューに実行中の Issue があるセッションの鍵と、中断したキューか実行のある止まったセッションの鍵と、失敗したか中断した Issue。止まったコンテナのキューは、最後に届いた値が残っている。読めなければ、前に読めた値のままにする
function useQueues(client: RouteClient<"R2">, marks: ChangeMarks, containers: readonly ContainerRow[], online: boolean, clock: ScreenIo["clock"]): Queues {
  // 読み直すたびに枠を描き直さないよう、中身の文字で比べる
  const [held, setHeld] = useState("");
  // 直近の読み出しが成功したか。失敗している間は、キューの進みを分からないものにする
  const [readOk, setReadOk] = useState(true);
  const live = containers
    .filter((c) => c.state !== "preparing" && c.state !== "deleting")
    .map(({ machine_id, session_id, state, resumed_at }) => ({ place: { machine_id, session_id }, halted: isHalted({ state }), resumed_at }));
  // 一覧は読み直すたびに新しい配列になるので、対象が変わったときだけ読み始め直す
  const targets = JSON.stringify(live);
  useEffect(() => {
    const items = JSON.parse(targets) as typeof live;
    if (items.length === 0 || !online) return;
    let alive = true;
    const machineIds = [...new Set(items.map(({ place }) => place.machine_id))];
    // 変化の印で番号 queues の進んだ PC と、印を使えない PC の分だけを読む
    const gate = createMarkGate(marks, clock, () => machineIds.filter((id) => marks.isInterval(id)));
    let rows: readonly QueueRow[] = [];
    const read = async (names: ReadonlySet<string>, _resumed: boolean, signal: AbortSignal) => {
      const isAsked = ({ machine_id }: { readonly machine_id: string }): boolean => names.has(WHOLE) || names.has(machine_id);
      const asked = items.filter(({ place }) => isAsked(place));
      const fresh: QueueRow[] = [];
      for (let from = 0; from < asked.length; from += MAX_ITEMS) {
        const [first, ...rest] = asked.slice(from, from + MAX_ITEMS).map(({ place }) => place);
        if (first === undefined) break;
        const reply = await client.call("session_queues.list", [first, ...rest]);
        if (reply.kind !== "response" || !reply.result.ok) throw new Error("read");
        fresh.push(...reply.result.results.flatMap((result) => (result.ok ? result.items : [])));
      }
      signal.throwIfAborted();
      const found = [...rows.filter((row) => !isAsked(row)), ...fresh];
      rows = found;
      const places = new Map(items.map((item) => [containerKey(item.place), item]));
      const isRowHalted = (row: QueueRow): boolean => {
        const place = places.get(containerKey(row));
        return place !== undefined && (place.halted || isBeforeResume(place, row.received_at));
      };
      const running = [...new Set(found.filter((row) => hasMoving(queueCounts(row.queue, isRowHalted(row)))).map(containerKey))].sort();
      const interrupted = found.filter((row) => isRowHalted(row) && isInterrupted(row.queue)).map(containerKey).sort();
      const failures = found.flatMap((row) => failuresOf(row, isRowHalted(row), clock.epochMs()));
      const progress = found.map((row) => progressOf(row, isRowHalted(row)));
      if (alive && !signal.aborted) setHeld(JSON.stringify({ running, interrupted, failures, progress }));
    };
    const stop = startForegroundPolling(gate.wrap(read), QUEUE_POLL_MS, setReadOk);
    const wake = (id: string) => {
      gate.ask([id]);
      stop.now();
    };
    const unfollows = machineIds.map((id) => marks.follow({ machineId: id, numbersOf: ({ numbers }) => (numbers === undefined ? null : { queues: String(numbers.queues) }), wake: () => wake(id) }));
    return () => {
      alive = false;
      unfollows.forEach((unfollow) => unfollow());
      stop();
    };
  }, [client, marks, targets, online, clock]);
  // キューを持ちうるコンテナが無ければ、読まずに 0 件と分かる
  const none = live.length === 0;
  return useMemo(() => {
    const { running, interrupted, failures, progress } = (held === "" ? { running: [], interrupted: [], failures: [], progress: null } : JSON.parse(held)) as {
      running: string[];
      interrupted: string[];
      failures: QueueFailure[];
      progress: QueueProgress[] | null;
    };
    return { running: new Set(running), interrupted: new Set(interrupted), failures, progress: none ? [] : online && readOk ? progress : null };
  }, [held, none, online, readOk]);
}

const NOTHING: Listed = { machines: [], sessions: [], containers: [] };

const listedOf = (parts: Parts): Listed => ({
  machines: rowsOf<MachineRow>(parts["machines.list"]),
  // バトラーの会話は一覧に出さない（API も返さないが、API が絞る前に端末に残した写しにはありうる）
  sessions: rowsOf<SessionRow>(parts["local_sessions.list"]).filter(isListedConversation),
  // 前の版が端末に残した写しには無い
  containers: rowsOf<ContainerRow>(parts["session_containers.list"]),
});

// 承認待ちが変わると変わる値。どのコンテナの行にも無ければ null。変化の印を読める PC の分は、印の番号（useApprovalsMark）で見る
function approvalsMarkOf(containers: readonly ContainerRow[], changes: ChangeMarks): string | null {
  const marks = containers.flatMap(({ machine_id, session_id, approvals_mark }) => (approvals_mark === undefined || !changes.isInterval(machine_id) ? [] : [`${session_id}:${approvals_mark}`]));
  return marks.length === 0 ? null : marks.sort().join();
}

/** 席のあるチームのプロジェクトのコンテナ */
export function seatedContainers(containers: readonly ContainerRow[], teams: readonly Pick<TeamRow, "team_id">[], projects: readonly ProjectRow[]): readonly ContainerRow[] {
  const teamIds = new Set(teams.map(({ team_id }) => team_id));
  const projectIds = new Set(projects.filter(({ team_id }) => teamIds.has(team_id)).map(({ project_id }) => project_id));
  return containers.filter(({ project_id }) => projectIds.has(project_id));
}

/**
 * セッションを削除したか、そのチームの席を失ったら、開いているファイルと書きかけを聞かずに消す。止まったら、前に読んだツリーと残した接続だけを消す。containers は今の値を読めた回だけ渡し、ほかは null。
 * 前に見えていて今は見えないものだけを消すので、読めていない一覧や古い写しで書きかけを失わない @internal
 */
export function useForgetGoneFiles(containers: readonly ContainerRow[] | null, teams: readonly TeamRow[] | null, projects: readonly ProjectRow[] | null): void {
  const last = useRef<{ listed: ReadonlySet<string>; seated: ReadonlySet<string> }>({ listed: new Set(), seated: new Set() });
  useEffect(() => {
    if (containers === null) return;
    const before = last.current;
    const listed = new Set(containers.map(containerKey));
    const seated = teams === null || projects === null ? before.seated : new Set(seatedContainers(containers, teams, projects).map(containerKey));
    last.current = { listed, seated };
    const stopped = new Set(containers.filter(({ state }) => state !== "running").map(containerKey));
    restSessionFiles((key) => stopped.has(key));
    forgetSessionFiles((key) => (before.listed.has(key) && !listed.has(key)) || (before.seated.has(key) && !seated.has(key)));
  }, [containers, teams, projects]);
}

// 一覧の読み出し。見えている間は POLL_MS ごとに、見える状態へ戻ったときとつながりが変わったときはすぐに読み直す
function useListRead(client: RouteClient<"R2">, io: ScreenIo, online: boolean, marks: ChangeMarks): ScreenReadView<Parts> {
  // 読み出しの最中は読み直さない（読み直しは前の読み出しの結果を捨てるので、遅い回線で出なくなる）
  const inflight = useRef(0);
  const counted = useMemo(
    (): RouteClient<"R2"> => ({
      call: async (name, items, options) => {
        inflight.current += 1;
        try {
          return await client.call(name, items, options);
        } finally {
          inflight.current -= 1;
        }
      },
    }),
    [client],
  );
  // 変化の印を使う間は、変わった分だけを送って重ねる
  const { auth } = io;
  const parts = useMemo(() => createListParts(counted, marks, auth), [counted, marks, auth]);
  useEffect(() => parts.listen(), [parts]);
  const read = useScreenRead(SPEC, parts.client, io);
  const { reload, reloading } = read;
  // 読み出しの途中でページが見える状態へ戻ったら、終わった後にもう 1 回読む。捨てると、戻る前の値が次の間隔まで残る
  const isReading = useRef(reloading);
  const resumedWhileReading = useRef(false);
  useEffect(() => {
    isReading.current = reloading;
    if (reloading || !resumedWhileReading.current) return;
    resumedWhileReading.current = false;
    reload();
  }, [reloading, reload]);
  useForegroundPolling(async (resumed) => {
    if (!io.online() || !parts.isDue()) return;
    if (resumed && isReading.current) resumedWhileReading.current = true;
    else if (resumed || inflight.current === 0) reload();
  }, POLL_MS);
  const listed = valueOf(read);
  const ids = listed === null ? "" : rowsOf<MachineRow>(listed["machines.list"]).map(({ machine_id }) => machine_id).sort().join(" ");
  useEffect(() => {
    const machineIds = ids === "" ? [] : ids.split(" ");
    marks.setMachines(machineIds);
    const unfollows = machineIds.map((machineId) =>
      marks.follow({
        machineId,
        numbersOf: ({ numbers, conversations }) =>
          numbers === undefined
            ? null
            : { machines: String(numbers.machines), containers: String(numbers.containers), status: String(numbers.status), ...Object.fromEntries(conversations.map(({ container_id, number }) => [`${CONVERSATION}${container_id}`, String(number)])) },
        rules: { status: { gapMs: STATUS_GAP_MS } },
        wake(names) {
          parts.touch(machineId, names);
          if (isReading.current) resumedWhileReading.current = true;
          else reload();
        },
      }),
    );
    return () => unfollows.forEach((unfollow) => unfollow());
  }, [marks, parts, ids, reload]);
  // つながりが変わったら、写しの表示と読み直しを切り替える
  const wasOnline = useRef(online);
  useEffect(() => {
    if (wasOnline.current === online) return;
    wasOnline.current = online;
    reload();
  }, [online, reload]);
  const reloadAll = useCallback(() => {
    parts.touchAll();
    reload();
  }, [parts, reload]);
  return { ...read, reload: reloadAll };
}

type Steady = { isFresh: boolean; live: boolean; failedAt: number | null };

// 読み直すたびに写しを先に出しても、出したり消したりしない判定。isFresh は今の値を読めた回だけ真になる
function useSteady(read: ScreenReadView<Parts>, online: boolean): Steady {
  // 読み直すたびに写しを先に出すので、その間は前の判定を残す
  const current = useRef(false);
  const failedNow = read.kind === "rows" ? read.failedAt : null;
  const isFresh = read.kind === "empty" || (read.kind === "rows" && !read.stale && failedNow === null);
  if (isFresh) current.current = true;
  else if (read.kind !== "rows" || failedNow !== null) current.current = false;
  // 読み直せなかった知らせも、読み直す間に消さない。消すと、読み直すたびに一覧が上下に動く
  const failed = useRef<number | null>(null);
  if (read.kind !== "rows" || !read.stale || failedNow !== null) failed.current = failedNow;
  return { isFresh, live: online && current.current, failedAt: failed.current };
}

// 今の承認待ちの値
function useApprovalsMark(read: ScreenReadView<Parts>, containers: readonly ContainerRow[], marks: ChangeMarks): string | null {
  // 読み直すたびに写しを先に出すので、今の値を読めた回だけ替える
  const mark = useRef<string | null>(null);
  if (read.kind === "rows" && !read.stale) mark.current = approvalsMarkOf(containers, marks);
  const marked = useSyncExternalStore(marks.subscribe, marks.approvals);
  return marked === null || mark.current === null ? (marked ?? mark.current) : `${marked} ${mark.current}`;
}

// 止まったセッションのコンテナのキューが人を待つ（中断・失敗）とき、その会話は動いている置き場の会話に無い。
// 「承認待ち・問い合わせ」に並べ、入口の件数に数えるため、その間は止まった置き場の会話も読む
function useWatchPastForQueues(activeSessions: readonly SessionRow[] | null, failures: readonly QueueFailure[], watchPast: () => () => void): void {
  const pastNeeded = useMemo(() => {
    if (activeSessions === null) return false;
    const known = new Set(activeSessions.map((row) => `${row.machine_id}/${row.container_id}`));
    return failures.some(({ machine_id, session_id }) => !known.has(`${machine_id}/${session_id}`));
  }, [activeSessions, failures]);
  useEffect(() => (pastNeeded ? watchPast() : undefined), [pastNeeded, watchPast]);
}

function kindOf(hasValue: boolean, read: ScreenReadView<Parts>): SessionFeed["kind"] {
  if (hasValue) return "ready";
  if (read.kind === "offline") return "uncached";
  return read.kind === "loading" ? "loading" : "error";
}

// チームを読めていない間は、読めたプロジェクトも places に入らない
function projectsReadOf({ teams, projects, online, failed }: Pick<FeedSource, "teams" | "projects" | "online" | "failed">): SessionFeed["projectsRead"] {
  if (teams !== null && projects !== null) return "read";
  return failed || !online ? "failed" : "reading";
}

export function useSessionFeed({ client, io, online, teams, projects, failed = false, followsMoves = false, hasConnectors = false }: FeedSource): SessionFeed {
  const marks = useContext(ChangeMarksContext);
  const read = useListRead(client, io, online, marks);
  const { reload } = read;
  const { isFresh, live, failedAt } = useSteady(read, online);
  const parts = valueOf(read);
  const activeOnly = useMemo(() => (parts === null ? null : listedOf(parts)), [parts]);
  const past = usePastSessions(client, io.device, online, isFresh ? (activeOnly?.sessions ?? null) : null);
  const approvalsMark = useApprovalsMark(read, activeOnly?.containers ?? NOTHING.containers, marks);
  // 止まった置き場の会話は、読めていれば足す
  const value = useMemo(() => (activeOnly === null ? null : { ...activeOnly, sessions: withPast(activeOnly.sessions, past.rows) }), [activeOnly, past.rows]);
  useForgetRemovedMachines(io.device, value);
  useForgetGoneFiles(isFresh ? (activeOnly?.containers ?? null) : null, teams, projects);
  const { machines: listed, sessions, containers } = value ?? NOTHING;
  // 移動済みの行を除いたもの。元の PC に残る行は、一覧にも「承認待ち・問い合わせ」にも出さない
  const held = useMemo(() => (followsMoves ? containers.filter((c) => !isMovedRow(c)) : containers), [followsMoves, containers]);
  const { names, branches } = useLastSeen(io.device, sessions);
  const tick = useStatusTick();
  const beats = useSyncExternalStore(marks.subscribe, marks.beats);
  const machines = useMemo(() => {
    void [beats, tick];
    return withMarkedBeats(listed, marks);
  }, [listed, marks, beats, tick]);
  const places = useTeamPlaces({ client, io, online, teams, projects }, tick);
  const projectsRead = projectsReadOf({ teams, projects, online, failed });
  const teamOf = useMemo(() => (places === null ? () => null : teamFinder(places.teams, places.projects, places.repositories)), [places]);
  // つながらず枠の一覧が読めない間は、端末に残したプロジェクトで写しを読む
  const { approvals, reload: reloadApprovals } = useWaitingApprovals(client, io, projects ?? (teams === null ? (places?.projects ?? null) : null), approvalsMark);
  const { rows: confirmations, reload: reloadConfirmations } = useWaitingRows(client, "connector_confirmations.list", hasConnectors && online);
  const { rows: authRequests, reload: reloadAuthRequests } = useWaitingRows(client, "connector_auth_requests.list", hasConnectors && online);
  const { running: queueRunning, interrupted, failures, progress } = useQueues(client, marks, held, online, io.clock);
  useWatchPastForQueues(activeOnly?.sessions ?? null, failures, past.watch);
  // 答えた後に、一覧・入口の件数・会話から一度に消えるよう、待っている承認も読み直す
  const reloadAll = useCallback(() => {
    reload();
    reloadApprovals();
    reloadConfirmations();
    reloadAuthRequests();
  }, [reload, reloadApprovals, reloadConfirmations, reloadAuthRequests]);
  const accountGroups = useAccountGroups(client, io);
  const clock = io.clock;
  const kind = kindOf(value !== null, read);

  return useMemo(() => {
    void tick;
    const now = clock.epochMs();
    const source = { machines, sessions: sessions.map((row) => withGivenName(row, containers)), names, branches, teamOf, containers, queueRunning, followsMoves, now };
    const all = listSessions(source);
    const isHeld = ({ container }: ListedSession) => container === null || held.includes(container);
    const listed = all.filter(isHeld);
    const withoutSession = containersWithoutSession({ ...source, containers: held });
    const bell =
      value === null ? null : bellItems({ rows: listed, machines, containers: held, failures, approvals, confirmations, authRequests, teams: places?.teams ?? null, projects: places?.projects ?? [], now });
    // 一覧の要対応は、「承認待ち・問い合わせ」に並ぶものと同じ値で決める
    const rows = withAttention(listed, bell);
    return {
      kind,
      machines,
      rows,
      movedAway: all.filter((row) => !isHeld(row)),
      followsMoves,
      withoutSession,
      teams: places?.teams ?? null,
      projectsRead,
      projects: places?.projects ?? [],
      repositories: places?.repositories ?? [],
      containers,
      accountGroups,
      interrupted,
      failedAt,
      facts: live ? barFacts({ machines, rows: [...rows, ...withoutSession], now }) : null,
      bell,
      approvals,
      isFresh,
      approvalsMark,
      past: past.kind,
      watchPast: past.watch,
      queues: value === null ? null : progress,
      reload: reloadAll,
      reloadApprovals,
    };
  }, [kind, value, machines, sessions, containers, accountGroups, held, followsMoves, names, branches, teamOf, places, projectsRead, approvals, confirmations, authRequests, queueRunning, interrupted, failures, progress, clock, tick, failedAt, live, isFresh, past.kind, past.watch, reloadAll, reloadApprovals, approvalsMark]);
}
