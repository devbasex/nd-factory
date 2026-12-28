import type { ListRow } from "../../app/operations.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { STATE_FRESH_MS } from "./group-sessions.ts";
import { isResting } from "./machine-rest.ts";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import { movingEntries, queueView, type SessionQueue } from "./queue-view.ts";

// 会話の末尾の、動いていることを示す 1 行の決め方（docs/nd-factory/detail/local-conversation.md の「動いていることの表示」）。
// PC から届いた値だけで決め、動いているかをフロントの側で推さない。時刻は引数で受け、1 秒ごとに数え直すのは描く側（session-activity-view.tsx）が行う

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;

/** 裏で動いているもの */
type Background = { kind: "background"; count: number; since: number | null };

export type Activity =
  // since は数え始める時刻（ミリ秒）。届いていなければ null で、時間を出さない。tokens は会話ログに数があるときだけ。
  // background は、同時に裏で動いているものの数。無ければ 0
  | { kind: "thinking"; since: number | null; tokens: number | null; background: number }
  | { kind: "tool"; name: string; since: number | null; background: number }
  // count は裏で動いている実行の数。実行が無ければ、背景のコマンドなどの数
  | Background
  // background は、答えを待つ間も裏で動いているもの。無ければ null
  | { kind: "asking"; background: Background | null }
  // at は最後に届いた時刻
  | { kind: "disconnected"; at: number };

export type ActivitySource = {
  // このページがつながっているか
  online: boolean;
  machine: MachineRow | null;
  session: SessionRow;
  // コンテナが止まっているか、準備の途中か、一時停止中
  stopped: boolean;
  // この会話に当たるキュー。フロントから始めたセッションの今の会話でなければ null
  queue: SessionQueue | null;
  // 待っている承認か質問がある
  approvalsWaiting: boolean;
  // 会話の末尾の単位。末尾を持っていない間（古い所を読んでいる）は空
  units: readonly DisplayUnit[];
};

const timeOf = (iso: string | null | undefined): number | null => (iso == null ? null : Date.parse(iso));
const latest = (times: readonly (number | null)[]): number | null => {
  const known = times.filter((time) => time !== null);
  return known.length === 0 ? null : Math.max(...known);
};

/** 裏の作業の数を足す前の、作業中の会話がしていること */
type Work = Omit<Extract<Activity, { kind: "thinking" }>, "background"> | Omit<Extract<Activity, { kind: "tool" }>, "background">;

/** 作業中の会話が、今ツールを動かしているか、考えているか */
function workOf(session: SessionRow, units: readonly DisplayUnit[]): Work {
  const since = timeOf(session.state?.since);
  // 今の作業の応答だけを見る。始めた時刻が届いていなければ、どこからが今の作業かが分からない
  const turn = since === null ? [] : units.filter((unit) => unit.kind === "assistant").filter((unit) => (timeOf(unit.lastAt) ?? 0) >= since);
  const last = turn.at(-1);
  const running = last?.blocks.findLast((block) => block.type === "tool_use" && block.result === null);
  if (last !== undefined && running?.type === "tool_use") return { kind: "tool", name: toolName(running), since: timeOf(last.lastAt) };
  const counts = turn.flatMap((unit) => unit.outputTokens ?? []);
  return { kind: "thinking", since, tokens: counts.length === 0 ? null : counts.reduce((sum, count) => sum + count, 0) };
}

/** ツールの呼び方。Claude が添えた説明（「テストを流す」など）があればそれ、無ければツールの名前 */
function toolName({ name, input }: { name: string; input: unknown }): string {
  const description = typeof input === "object" && input !== null && "description" in input ? input.description : null;
  return typeof description === "string" && description.trim() !== "" ? description.trim() : name;
}

/** 裏で動いているもの。無ければ null */
function backgroundOf(background: { count: number; since: string } | undefined, queue: SessionQueue | null): Background | null {
  const running = queue === null ? [] : movingEntries(queueView(queue).groups);
  if (running.length === 0) return background === undefined ? null : { kind: "background", count: background.count, since: timeOf(background.since) };
  const starts = running.flatMap(({ run, releaseProgress }) => timeOf(run?.started_at ?? releaseProgress?.started_at) ?? []);
  return {
    kind: "background",
    count: running.length,
    since: starts.length === 0 ? null : Math.min(...starts),
  };
}

type SessionState = NonNullable<SessionRow["state"]>;

/** ブラウザーでの承認を待つコマンドがあるか。期限が切れたら、人を待っているものに数えない */
const isBrowserWaiting = (state: SessionState, now: number): boolean => state.browser_approval !== undefined && Date.parse(state.browser_approval.expires_at) > now;

/** 会話が人の答え（問い・端末の選択画面・ブラウザーでの承認）を待っているか */
const isAsking = (state: SessionState, browser: boolean): boolean => state.kind === "asking" || state.terminal_waiting === true || browser;

/** フロントかマシンがつながっていないか、最後に届いた時刻から STATE_FRESH_MS を過ぎたか */
const isDisconnected = (online: boolean, machine: MachineRow | null, at: number, now: number): boolean => !online || (machine !== null && machine.state !== "online") || now - at > STATE_FRESH_MS;

/** 最後に届いた時刻。終わった会話の時刻は進まないので、裏の実行だけが残るときはハートビートの時刻を見る */
const lastSeenAt = (ended: boolean, machine: MachineRow | null, state: SessionState, session: SessionRow): number | null =>
  ended ? timeOf(machine?.last_heartbeat_at) : latest([timeOf(state.at), timeOf(session.last_chunk_at)]);

/** 作業も問いもしていない会話。待っている承認があっても、ほかの実行が動いていれば、動いていることを出す */
const idleOf = (background: Background | null, approvalsWaiting: boolean): Activity | null => background ?? (approvalsWaiting ? { kind: "asking", background: null } : null);

/** 動きを出す会話の状態。コンテナが止まっているか、マシンが一時停止しているか休ませているか、状態が届いていなければ null */
const shownStateOf = (stopped: boolean, machine: MachineRow | null, session: SessionRow): SessionState | null => (stopped || machine?.paused === true || (machine !== null && isResting(machine)) ? null : (session.state ?? null));

/** 会話の末尾に出すもの。次の指示を待っているだけなら null */
export function activityOf({ online, machine, session, stopped, queue, approvalsWaiting, units }: ActivitySource, now: number): Activity | null {
  // 状態を送らない版の会話は、動いているとも切れているとも言えない。一時停止と休止中は、マシンの知らせが出す
  const state = shownStateOf(stopped, machine, session);
  if (state === null) return null;
  const ended = state.kind === "ended";
  // ブラウザーでの承認を待つコマンドは、裏の作業にも数えられる
  const browser = isBrowserWaiting(state, now);
  const refused = isInputRefused(machine, session.container_id);
  const background = backgroundOf(ended || (browser && !refused) ? undefined : state.background, queue);
  if (ended && background === null) return null;
  const at = lastSeenAt(ended, machine, state, session);
  if (at === null) return null;
  if (isDisconnected(online, machine, at, now)) return { kind: "disconnected", at };
  if (isAsking(state, browser)) {
    // フロントから答えられない開発コンテナの会話は、回答待ちと言わない
    return refused ? background : { kind: "asking", background };
  }
  if (state.kind === "working") return { ...workOf(session, units), background: background?.count ?? 0 };
  return idleOf(background, approvalsWaiting);
}

/** token の数の短い形（1.0k） */
export const shortTokens = (count: number): string => (count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`);
