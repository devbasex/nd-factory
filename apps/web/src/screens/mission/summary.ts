import type { ListRow } from "../../app/operations.ts";
import { type BellItem, type BellKind } from "../frame/bell-items.ts";
import { STATE_FRESH_MS } from "../local/group-sessions.ts";
import { GROUPS, movingEntries, queuedOf, type QueueRow, queueView } from "../local/queue-view.ts";
import { containerKey, type ListedSession } from "../local/session-list.ts";

// ミッションモードの最初の画面の「動いているもの」の値（docs/nd-factory/mission-mode.md の「状態ごとの見せ方」と「急ぎの判断を見落とさない見せ方」）。
// モードを知らない関数だけを置く。何を待つかは「承認待ち・問い合わせ」と同じ bellItems の値で決め、ここでは分けて数えるだけにする

const latest = (times: readonly string[]): string | null => times.reduce<string | null>((a, b) => (a === null || b > a ? b : a), null);

/**
 * キュー 1 つの進み。steady は順調に数える Issue（実行中・順番待ち・前工程待ち・計画の中断で止めたもの）、movable はそのうち今進められるもの（実行中と順番待ち）。
 * open はキューにある終わっていない Issue の数、movedAt はキューの項目と実行が最後に動いた時刻（考える材料の「7 日動いていない」に使う）。
 * 終わっていない Issue のどれかの時刻が分からなければ、動いていないとは言えないので null
 */
export type QueueProgress = { key: string; steady: number; movable: number; open: number; movedAt: string | null };

/** セッションのキューの進み。halted は queueView と同じ（コンテナが止まっているか、再開した後の値がまだ届いていない） */
export function progressOf(row: QueueRow, halted: boolean): QueueProgress {
  const { groups, hidden } = queueView(row.queue, halted);
  const paused = groups.paused.filter((entry) => entry.interrupted === null).length;
  const waiting = queuedOf(groups, "waiting").length;
  const open = [...GROUPS.filter((group) => group !== "done").flatMap((group) => groups[group]), ...hidden].filter((entry) => entry.planned && entry.issue !== null);
  const movedAt = open.some((entry) => entry.since === null) ? null : latest([...open.flatMap((entry) => entry.since ?? []), ...row.queue.runs.map((run) => run.updated_at)]);
  return {
    key: containerKey(row),
    steady: movingEntries(groups).length + waiting + queuedOf(groups, "blocked").length + paused,
    movable: movingEntries(groups).length + waiting,
    open: open.length,
    movedAt,
  };
}

type ContainerRow = Pick<ListRow<"session_containers.list">, "machine_id" | "session_id" | "project_id">;

/**
 * 見えるチームのキューだけ。席のあるチームのプロジェクトのコンテナのものに絞り、席を失ったチームと見えないプロジェクトのものは、件数にも数えない。
 * チームかキューを読めていなければ null（0 件と見せない）
 */
export function visibleQueues(
  queues: readonly QueueProgress[] | null,
  containers: readonly ContainerRow[],
  teams: readonly { team_id: string }[] | null,
  projects: readonly { project_id: string; team_id: string }[],
): readonly QueueProgress[] | null {
  if (queues === null || teams === null) return null;
  const held = new Set(teams.map((team) => team.team_id));
  const seen = new Set(projects.filter((project) => held.has(project.team_id)).map((project) => project.project_id));
  const visible = new Set(containers.filter((c) => seen.has(c.project_id)).map(containerKey));
  return queues.filter((queue) => visible.has(queue.key));
}

/** 異常に数える種類。失敗・中断と、PC でログインし直さないと始まらない準備の失敗 */
const ABNORMAL: ReadonlySet<BellKind> = new Set(["failure", "interrupted", "login", "resume"]);
const isAbnormal = (item: Pick<BellItem, "kind">): boolean => ABNORMAL.has(item.kind);

/**
 * 急ぎか。期限があるもの（ブラウザーでの認証のコード）と、そのキューにほかに進められる Issue が 1 つも無いものだけを急ぎにする。
 * キューの値が無く決められないものは、まとめて答えればよいものにする。利用者や AI に重さは付けさせない @internal
 */
export function isUrgent(item: Pick<BellItem, "about" | "place">, queues: readonly QueueProgress[] | null): boolean {
  if (item.about.type === "browser") return true;
  if (item.place === null || queues === null) return false;
  const key = containerKey({ machine_id: item.place.machine_id, session_id: item.place.container_id });
  const queue = queues.find((q) => q.key === key);
  return queue !== undefined && queue.movable === 0;
}

type MachineRow = Pick<ListRow<"machines.list">, "machine_id" | "name" | "state" | "last_heartbeat_at">;

/** つながらない PC 1 台。動いているもの（順調の Issue か、動いている会話）があるのに、3 分を超えて届いていないもの。lastAt は最後に届いた時刻 */
export type UnreachableMachine = { machineId: string; name: string; lastAt: string | null };

export type MissionSource = {
  // 「承認待ち・問い合わせ」に並べるもの。読めていなければ null
  bell: readonly BellItem[] | null;
  // セッションのキューの進み。読めていないか、直近の読み出しに失敗していれば null
  queues: readonly QueueProgress[] | null;
  machines: readonly MachineRow[];
  rows: readonly Pick<ListedSession, "state" | "containerStopped" | "machine" | "row">[];
  now: number;
};

/**
 * 右の列に出す状態。calm は「今は任せて大丈夫です」と言い切れるとき、unknown は値が読めないか古くて言い切れないとき、attention は答えを待つものか異常があるとき。
 * lastAt は、calm では最後に通信した時刻、unknown では言い切れない PC から最後に届いた時刻
 */
export type MissionStatus = {
  state: "calm" | "attention" | "unknown";
  waiting: readonly BellItem[];
  abnormal: readonly BellItem[];
  // つながらない PC。異常として出す。キューの値が届かず急ぎかを決められないので、急ぎにはしない（isUrgent の「決められなければまとめて」と同じ）
  unreachable: readonly UnreachableMachine[];
  urgent: readonly BellItem[];
  steady: number;
  // 動いているもの（順調の Issue か、動いている会話）があるか
  moving: boolean;
  lastAt: string | null;
};

const earliest = (times: readonly string[]): string | null => times.reduce<string | null>((a, b) => (a === null || b < a ? b : a), null);

/**
 * 最初の画面の右の列の状態。「今は任せて大丈夫です」は、待つものと異常の読み出しがどれも成功して 0 件で、動いているセッションのある PC の全部から
 * 3 分以内に届いているときだけにする（動いているものが無ければ、PC が止まっていてもよい）
 */
export function missionStatus({ bell, queues, machines, rows, now }: MissionSource): MissionStatus {
  const items = bell ?? [];
  const waiting = items.filter((item) => !isAbnormal(item));
  const abnormal = items.filter(isAbnormal);
  const urgent = items.filter((item) => isUrgent(item, queues));
  const steady = (queues ?? []).reduce((sum, q) => sum + q.steady, 0);
  const steadyMachines = new Set((queues ?? []).filter((q) => q.steady > 0).map((q) => q.key.split("/")[0]!));
  const activeMachines = new Set([...steadyMachines, ...rows.filter((r) => !r.containerStopped && (r.state === "running" || r.state === "attention")).map((r) => r.row.machine_id)]);
  const active = machines.filter((m) => activeMachines.has(m.machine_id));
  const isFresh = (m: MachineRow) => m.state === "online" && m.last_heartbeat_at !== null && now - Date.parse(m.last_heartbeat_at) <= STATE_FRESH_MS;
  const stale = active.filter((m) => !isFresh(m));
  const heard = machines.flatMap((m) => m.last_heartbeat_at ?? []);
  const unreachable = stale.map((m) => ({ machineId: m.machine_id, name: m.name, lastAt: m.last_heartbeat_at }));
  const base = { waiting, abnormal, unreachable, urgent, steady, moving: active.length > 0 || steady > 0 };
  if (items.length > 0) return { ...base, state: "attention", lastAt: latest(heard) };
  if (bell === null || queues === null || stale.length > 0) {
    return { ...base, state: "unknown", lastAt: stale.length > 0 ? earliest(stale.flatMap((m) => m.last_heartbeat_at ?? [])) : latest(heard) };
  }
  return { ...base, state: "calm", lastAt: latest(heard) };
}
