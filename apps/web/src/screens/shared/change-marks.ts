import type { SessionNumber } from "@nd-factory/contracts/rows/local/change-marks";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import type { Clock } from "@nd-factory/core/clock";
import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import type { OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type ForegroundRead, PollingShownContext, startForegroundPolling } from "./foreground-polling.ts";
import { startEvery, usePollWhile } from "./poll.ts";
import type { ScreenReadView } from "./read.ts";

// 変化の印を読む部品（docs/nd-factory/detail/web-reload.md の「変化の印での読み直し」）。枠に 1 つだけ置き、番号の進んだ読み出しだけを起こす。
// 読み出しの側は、今の間隔のまま「読む要るか」を尋ね（createMarkGate・useMarkedReload）、要らない回は何も送らない。
// トグル change_marks が Off のとき・印がまだ無い PC・印を読む操作の無い API では、いつも要ると答えるので、今の間隔の読み直しに戻る

/** 会話か実行の会話を開いている間と、ほかの間の、印を読む間隔 */
const CONVERSATION_MARK_MS = 2_000;
const PAGE_MARK_MS = 5_000;
/** 印を読めないまま、見えているものを直接読むまでの長さと、その後の間隔 */
const UNREADABLE_MS = 20_000;
/** 番号の進め忘れに備えて、番号によらず読む間隔。操作の無い API に、もう一度尋ねる間隔にも使う */
const BACKSTOP_MS = 5 * 60_000;
/** 使った量などの表示を新しくする間隔。開いている会話と、会話の一覧 */
export const USAGE_GAP_MS = 30_000;
export const STATUS_GAP_MS = 60_000;
/** 期限が過ぎたかを確かめる間隔。通信はしない */
const STEP_MS = 1_000;
/** change_marks.get の要素 1 つで指せるセッションの数。こぼれたセッションは、今の間隔で読み直す（isInterval） */
const SESSIONS_MAX = 8;
/** 消えた番号の値 */
const GONE = "";
/** 最後に受けた時刻がこれだけ進むたびに、枠を描き直す */
const BEAT_STEP_MS = 60_000;

export type MachineMark = OneItem<"change_marks.get">;

type NumberRule = {
  /** この長さに多くても 1 回だけ起こす */
  readonly gapMs?: number;
  /** 強整合で読むものは偽にする。番号が止まった後の、もう 1 回の読み直しをしない */
  readonly recheck?: false;
};

/** 番号を見る読み出し 1 つ */
type Follow = {
  readonly machineId: string;
  /** 見る番号。まだ分からなければ null */
  readonly numbersOf: (mark: MachineMark) => Readonly<Record<string, string>> | null;
  readonly rules?: Readonly<Record<string, NumberRule>>;
  /** セッションの印を読むセッション */
  readonly containerId?: string;
  /** 会話か実行の会話か。開いている間は印を 2 秒ごとに読む */
  readonly isConversation?: boolean;
  /** 置いた欄が見えているか。セッションが上限より多いとき、見えているものを先に印へ入れる */
  readonly isShown?: () => boolean;
  /** 番号によらず読み直す、読んだ中身の期限（サーバーの時刻のミリ秒） */
  readonly dueAt?: () => number | null;
  /** 裏に置いたページでも、readHidden で起こすか */
  readonly isHiddenToo?: boolean;
  /** 進んだ番号の名前。null は、番号によらずすべてを読む */
  readonly wake: (names: readonly string[] | null) => void;
};

type NumberState = { seen: string; isSettling: boolean; owedAt: number | null; readAt: number };
type Follower = { readonly spec: Follow; readonly numbers: Map<string, NumberState>; hasBase: boolean; firedDue: number | null; readonly startedAt: number };

export type ChangeMarks = {
  /** トグルを切り替える。Off の間は印を読まない */
  setOn(isOn: boolean): void;
  /** 印を読み始める。止める関数を返す */
  start(): () => void;
  /** 一覧にある PC。印を読む相手になる */
  setMachines(ids: readonly string[]): void;
  /** 番号を見始める。やめる関数を返す */
  follow(spec: Follow): () => void;
  /** その PC の分を、今の間隔で読み直すか。PC を挙げなければ、どの PC も。セッションを挙げれば、最後の印にその番号が載っていないときも真 */
  isInterval(machineId?: string, containerId?: string): boolean;
  /** 印を続けて読めていないなら、読めなくなった時刻。読めていれば null */
  failingSince(): number | null;
  /** 裏に置いたページが 1 回だけ読む。読めなければ、裏でも起こすものをすべて起こす */
  readHidden(): Promise<void>;
  /** 最後に読めた印 */
  markOf(machineId: string): MachineMark | null;
  /** サーバーの今の時刻。端末の時計のずれで、動いている PC を止まったと見せない */
  serverNow(): number;
  /** 承認待ちの番号と、描き直す時を表す文字。変わったら subscribe の相手へ知らせる */
  approvals(): string | null;
  beats(): string;
  subscribe(notify: () => void): () => void;
};

type Deps = { readonly client: Pick<RouteClient<"R2">, "call">; readonly clock: Pick<Clock, "epochMs">; readonly online: () => boolean };

/** セッションを印に入れる順。小さいほど先で、見えている会話を最も先にする */
const rankOf = ({ isConversation, isShown }: Follow): number => {
  if (isShown?.() !== true) return 2;
  return isConversation === true ? 0 : 1;
};

const isVisible = (): boolean => document.visibilityState === "visible";

/** 印を読む部品の今の値。createChangeMarks が 1 つ持ち、下の関数が読み書きする */
type State = Pick<Deps, "clock" | "online"> & {
  isOn: boolean;
  machines: readonly string[];
  readonly marks: Map<string, MachineMark>;
  readonly followers: Set<Follower>;
  readonly listeners: Set<() => void>;
  missingUntil: number | null;
  failedAt: number | null;
  /** 印を読めた・見えるようになった・直接読んだ、のうち最も新しい時刻 */
  freshAt: number;
  wokeAllAt: number;
  serverAhead: number;
  /** 過ぎた捌く期限と、その数 */
  readonly passedDues: Map<string, { due: string; count: number }>;
  restart: (() => void) | null;
  isPlanned: boolean;
  text: string;
};

const isMissing = ({ missingUntil }: State): boolean => missingUntil !== null;
const isInterval = (state: State, machineId?: string, containerId?: string): boolean => {
  if (!state.isOn || isMissing(state)) return true;
  const mark = machineId === undefined ? undefined : state.marks.get(machineId);
  if (mark === undefined) return false;
  return mark.state === "unmarked" || (containerId !== undefined && !mark.sessions.some(({ container_id }) => container_id === containerId));
};
const approvalsOf = ({ isOn, marks, passedDues }: State): string | null => {
  const parts = [...marks].flatMap(([id, { numbers }]) => (numbers === undefined ? [] : [`${id}:${numbers.approvals}+${passedDues.get(id)?.count ?? 0}`]));
  return !isOn || parts.length === 0 ? null : parts.sort().join();
};
const beatsOf = ({ isOn, marks }: State): string => (isOn ? [...marks].map(([id, { state, last_heartbeat_at }]) => `${id}:${state}:${last_heartbeat_at === null ? "" : Math.floor(Date.parse(last_heartbeat_at) / BEAT_STEP_MS)}`).sort().join() : "");
const announce = (state: State): void => {
  const next = `${approvalsOf(state)} ${beatsOf(state)}`;
  if (next === state.text) return;
  state.text = next;
  for (const notify of [...state.listeners]) notify();
};

const forgetNumbers = (follower: Follower): void => {
  follower.numbers.clear();
  follower.hasBase = false;
};
// 番号によらず起こす
const wakeWhole = (follower: Follower, now: number): void => {
  for (const number of follower.numbers.values()) Object.assign(number, { owedAt: null, readAt: now });
  follower.spec.wake(null);
};
const wakeAll = (state: State, now: number): void => {
  state.wokeAllAt = now;
  state.freshAt = now;
  for (const follower of [...state.followers]) if (!isInterval(state, follower.spec.machineId, follower.spec.containerId)) wakeWhole(follower, now);
};
// 間を空けて読む番号のうち、時刻の来たもの
const takeOwed = ({ numbers }: Follower, now: number): string[] =>
  [...numbers].flatMap(([name, number]) => {
    if (number.owedAt === null || number.owedAt > now) return [];
    Object.assign(number, { owedAt: null, readAt: now });
    return [name];
  });

// 番号 1 つを前と比べて控える。すぐ起こすなら真
const takeNumber = ({ spec, numbers, hasBase, startedAt }: Follower, name: string, value: string, now: number): boolean => {
  const { gapMs, recheck } = spec.rules?.[name] ?? {};
  const canRecheck = recheck !== false;
  const before = numbers.get(name);
  const number: NumberState = before ?? { seen: value, isSettling: false, owedAt: null, readAt: startedAt };
  if (before === undefined) numbers.set(name, number);
  const isMoved = before === undefined ? hasBase || !canRecheck || gapMs !== undefined : before.seen !== value;
  if (!isMoved) {
    const wasSettling = number.isSettling;
    number.isSettling = before === undefined;
    return wasSettling;
  }
  number.seen = value;
  if (gapMs === undefined) {
    number.isSettling = canRecheck;
    return true;
  }
  // 間を空けて読む一覧は、番号が進んだ直後の結果整合の読みが前の中身を返さないよう、1 回分待ってから読む
  number.owedAt ??= Math.max(now + (canRecheck ? PAGE_MARK_MS : 0), number.readAt + gapMs);
  return false;
};

// 印の番号を前と比べ、読み直すものを起こす。起こす前に印を 1 度も見ていなければ（hasBase が偽）、
// 見始めてから今までの変化を取りこぼさないよう、強整合のものはすぐ、ほかは次の回に 1 回だけ読む
const compare = (follower: Follower, mark: MachineMark, now: number): void => {
  const { spec, numbers } = follower;
  const found = spec.numbersOf(mark);
  if (found === null) return;
  const woken: string[] = [];
  for (const name of new Set([...numbers.keys(), ...Object.keys(found)])) {
    const value = found[name] ?? GONE;
    if (takeNumber(follower, name, value, now)) woken.push(name);
    const number = numbers.get(name);
    if (value === GONE && number?.isSettling === false && number.owedAt === null) numbers.delete(name);
  }
  follower.hasBase = true;
  woken.push(...takeOwed(follower, now));
  if (woken.length > 0) spec.wake(woken);
};

const askedOf = ({ followers, machines }: State) => {
  const opened = new Map<string, Set<string>>();
  for (const { spec } of [...followers].sort((a, b) => rankOf(a.spec) - rankOf(b.spec))) {
    if (spec.containerId === undefined) continue;
    opened.set(spec.machineId, (opened.get(spec.machineId) ?? new Set()).add(spec.containerId));
  }
  // 1 人が登録できる PC は MAX_ITEMS 台までなので（contracts の max_machines_per_user）、PC はこぼれない
  return [...new Set([...machines, ...opened.keys()])].slice(0, MAX_ITEMS).map((id) => ({
    machine_id: id as MachineMark["machine_id"],
    ...(opened.size === 0 ? {} : { container_ids: [...(opened.get(id) ?? [])].slice(0, SESSIONS_MAX) }),
  }));
};

// 印を読めなかった回。前の版の API でなければ投げる
const takeFailure = (state: State, status: number | null, isHidden: boolean, now: number): void => {
  if (status === 404) {
    // 前の版の API。今の間隔の読み直しに戻す
    state.missingUntil = now + BACKSTOP_MS;
    state.marks.clear();
    announce(state);
    return;
  }
  state.failedAt ??= now;
  // サインインのやり直しは、一覧と会話の読み出しが持つ
  if (status === 401 && !isHidden) wakeAll(state, now);
  throw new Error("change_marks");
};

// 読めた印を、番号を見る読み出しへ渡す
const passMarks = ({ followers, marks }: State, isHidden: boolean, now: number): void => {
  for (const follower of [...followers]) {
    const mark = marks.get(follower.spec.machineId);
    if (mark === undefined || (isHidden && follower.spec.isHiddenToo !== true)) continue;
    if (mark.state === "marked") compare(follower, mark, now);
    else forgetNumbers(follower);
  }
};

// 印を 1 回読む。読めなければ投げる
const readMarks = async (state: State, client: Deps["client"], signal: AbortSignal | null, isHidden: boolean): Promise<void> => {
  const { clock, marks, missingUntil } = state;
  const [first, ...rest] = askedOf(state);
  if (first === undefined || !state.isOn || !state.online() || (missingUntil !== null && clock.epochMs() < missingUntil)) return;
  const reply = await client.call("change_marks.get", [first, ...rest]).catch(() => null);
  if (signal?.aborted === true) return;
  const now = clock.epochMs();
  if (reply?.kind !== "response" || !reply.result.ok) return takeFailure(state, reply?.kind === "response" ? reply.status : null, isHidden, now);
  state.missingUntil = null;
  state.failedAt = null;
  state.freshAt = now;
  if (reply.date !== null && !Number.isNaN(Date.parse(reply.date))) state.serverAhead = Date.parse(reply.date) - now;
  reply.result.results.forEach((result, at) => {
    const { machine_id } = [first, ...rest][at] ?? first;
    // 登録を解除した PC は、一覧から消えるまで今の間隔で読む
    marks.set(machine_id, result.ok ? result.item : { machine_id, state: "unmarked", last_heartbeat_at: null, conversations: [], sessions: [] });
  });
  announce(state);
  passMarks(state, isHidden, now);
};

// 捌く期限の過ぎた PC を数える
const countPassedDues = ({ marks, passedDues }: State, server: number): void => {
  for (const [id, { next_triage_due_at: due }] of marks) {
    const passed = passedDues.get(id);
    if (typeof due === "string" && Date.parse(due) <= server && passed?.due !== due) passedDues.set(id, { due, count: (passed?.count ?? 0) + 1 });
  }
};

// 読んだ中身の期限が過ぎたか、間を空けて読む番号の時刻が来ていれば起こす
const wakeDue = (follower: Follower, now: number, server: number): void => {
  const due = follower.spec.dueAt?.() ?? null;
  if (due !== null && due <= server && due !== follower.firedDue) {
    follower.firedDue = due;
    // 端末の時計が進んでいて早く読んだときのために、次の回にもう 1 回読む
    for (const number of follower.numbers.values()) number.isSettling = true;
    return wakeWhole(follower, now);
  }
  const owed = takeOwed(follower, now);
  if (owed.length > 0) follower.spec.wake(owed);
};

// 時刻で決まる読み直し。印を読む回とは別に確かめ、通信はしない
const step = (state: State): void => {
  const now = state.clock.epochMs();
  if (!isVisible() || !state.online() || !state.isOn || isMissing(state)) {
    state.freshAt = now;
    return;
  }
  const server = now + state.serverAhead;
  countPassedDues(state, server);
  announce(state);
  if (now - state.wokeAllAt >= BACKSTOP_MS - STEP_MS || now - state.freshAt >= UNREADABLE_MS) return wakeAll(state, now);
  for (const follower of [...state.followers]) if (!isInterval(state, follower.spec.machineId, follower.spec.containerId)) wakeDue(follower, now, server);
};

const intervalOf = ({ followers }: State): number => ([...followers].some(({ spec }) => spec.isConversation === true) ? CONVERSATION_MARK_MS : PAGE_MARK_MS);
// 会話を開くか閉じたら、間隔を替えて読み始め直す。会話を移る間に 2 度替えないよう、描き終えてから決める
const plan = (state: State): void => {
  if (state.isPlanned) return;
  state.isPlanned = true;
  queueMicrotask(() => {
    state.isPlanned = false;
    state.restart?.();
  });
};

const startReading = (state: State, client: Deps["client"]): (() => void) => {
  let running: { intervalMs: number; hasMachines: boolean; stop: () => void } | null = null;
  state.freshAt = state.clock.epochMs();
  const begin = () => {
    const next = { intervalMs: intervalOf(state), hasMachines: askedOf(state).length > 0 };
    if (running !== null && running.intervalMs === next.intervalMs && running.hasMachines === next.hasMachines) return;
    running?.stop();
    const stop = startForegroundPolling(async (resumed, signal) => {
      if (resumed) state.freshAt = state.clock.epochMs();
      await readMarks(state, client, signal, false);
    }, next.intervalMs);
    running = { ...next, stop };
  };
  begin();
  state.restart = begin;
  const stopSteps = startEvery(() => step(state), STEP_MS);
  return () => {
    state.restart = null;
    running?.stop();
    stopSteps();
  };
};

const addFollower = (state: State, spec: Follow): (() => void) => {
  const { followers, marks } = state;
  const follower: Follower = { spec, numbers: new Map(), hasBase: false, firedDue: null, startedAt: state.clock.epochMs() };
  followers.add(follower);
  // 前に読めた印があれば、これから読む中身はそれより新しいので、その番号から比べる
  const found = marks.get(spec.machineId);
  const numbers = found?.state === "marked" ? spec.numbersOf(found) : null;
  if (numbers !== null) {
    for (const [name, seen] of Object.entries(numbers)) follower.numbers.set(name, { seen, isSettling: false, owedAt: null, readAt: follower.startedAt });
    follower.hasBase = true;
  }
  plan(state);
  return () => {
    followers.delete(follower);
    plan(state);
  };
};

export function createChangeMarks({ client, clock, online }: Deps): ChangeMarks {
  const marks = new Map<string, MachineMark>();
  const followers = new Set<Follower>();
  const listeners = new Set<() => void>();
  const state: State = {
    clock,
    online,
    marks,
    followers,
    listeners,
    isOn: false,
    machines: [],
    missingUntil: null,
    failedAt: null,
    freshAt: 0,
    wokeAllAt: clock.epochMs(),
    serverAhead: 0,
    passedDues: new Map(),
    restart: null,
    isPlanned: false,
    text: "",
  };
  return {
    setOn(next) {
      if (state.isOn === next) return;
      state.isOn = next;
      marks.clear();
      state.missingUntil = null;
      state.failedAt = null;
      state.freshAt = state.wokeAllAt = clock.epochMs();
      for (const follower of followers) forgetNumbers(follower);
      announce(state);
    },
    start: () => startReading(state, client),
    setMachines(ids) {
      state.machines = ids;
      for (const id of [...marks.keys()]) if (!ids.includes(id) && ![...followers].some(({ spec }) => spec.machineId === id)) marks.delete(id);
      plan(state);
    },
    follow: (spec) => addFollower(state, spec),
    isInterval: (machineId, containerId) => isInterval(state, machineId, containerId),
    failingSince: () => (state.isOn ? state.failedAt : null),
    async readHidden() {
      await readMarks(state, client, null, true).catch(() => {
        for (const { spec } of [...followers]) if (spec.isHiddenToo === true) spec.wake(null);
      });
    },
    markOf: (machineId) => (state.isOn ? (marks.get(machineId) ?? null) : null),
    serverNow: () => clock.epochMs() + state.serverAhead,
    approvals: () => approvalsOf(state),
    beats: () => beatsOf(state),
    subscribe(notify) {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
  };
}

/** 印を読まない。枠の外（サインインのページなど）で使う */
const NO_MARKS = createChangeMarks({ client: { call: () => Promise.reject(new Error("no marks")) }, clock: { epochMs: () => 0 }, online: () => false });

/** 枠に 1 つだけ置いた、印を読む部品 */
export const ChangeMarksContext = createContext<ChangeMarks>(NO_MARKS);

/** 印を読む。On の間、つながっているときだけ。つながりが戻ったら、すぐ 1 回読む */
export function ChangeMarksReader({ isOn, online }: { isOn: boolean; online: boolean }): null {
  const marks = useContext(ChangeMarksContext);
  useEffect(() => marks.setOn(isOn), [marks, isOn]);
  useEffect(() => (isOn && online ? marks.start() : undefined), [marks, isOn, online]);
  return null;
}

/** セッションの印の番号。まだ読んでいないセッションなら null */
export function sessionNumbers(mark: MachineMark, containerId: string, names: readonly SessionNumber[]): Record<string, string> | null {
  const found = mark.sessions.find(({ container_id }) => container_id === containerId);
  return found === undefined ? null : Object.fromEntries(names.map((name) => [name, String(found.numbers?.[name] ?? "none")]));
}

/** 番号によらず、すべてを読む印 */
export const WHOLE = "*";

export type MarkGate = {
  /** 次の回に読むものを足す。null はすべて */
  ask(names: readonly string[] | null): void;
  /** 間隔ごとの読み出しを、読むものがある回だけ通す。失敗したか見切られた回のものは、次の回にもう一度読む */
  wrap(read: (names: ReadonlySet<string>, resumed: boolean, signal: AbortSignal) => Promise<void>): ForegroundRead;
};

/** always は、番号によらずその回に読むもの（今の間隔で読む PC の分など）。初めの 1 回は、すべてを読む */
export function createMarkGate(marks: ChangeMarks, clock: Pick<Clock, "epochMs">, always: () => readonly string[], first: readonly string[] = [WHOLE]): MarkGate {
  const pending = new Set<string>(first);
  let readAt = Number.NEGATIVE_INFINITY;
  return {
    ask(names) {
      for (const name of names ?? [WHOLE]) pending.add(name);
    },
    wrap: (read) => async (resumed, signal) => {
      const names = new Set([...pending, ...always()]);
      if (names.size === 0) {
        // 印を読めず、変わったかが分からない。読めているとは言わない
        if ((marks.failingSince() ?? Number.NEGATIVE_INFINITY) > readAt) throw new Error("change_marks");
        return;
      }
      pending.clear();
      const again = () => names.forEach((name) => pending.add(name));
      signal.addEventListener("abort", again, { once: true });
      try {
        await read(names, resumed, signal);
        readAt = clock.epochMs();
      } catch (error) {
        again();
        readAt = Number.NEGATIVE_INFINITY;
        throw error;
      } finally {
        signal.removeEventListener("abort", again);
      }
    },
  };
}

/** 読み直しの途中なら、終わった後にもう 1 回読む。途中で頼むと、進行中の古い応答を受けるか、その結果を捨てることになる */
function useQueuedReload({ reload, reloading }: Pick<ScreenReadView<unknown>, "reload" | "reloading">): () => void {
  const isReading = useRef(reloading);
  const isOwed = useRef(false);
  useEffect(() => {
    isReading.current = reloading;
    if (reloading || !isOwed.current) return;
    isOwed.current = false;
    reload();
  }, [reloading, reload]);
  return useCallback(() => {
    if (isReading.current) isOwed.current = true;
    else reload();
  }, [reload]);
}

/** 置いた欄が見えているかを、そのつど答える関数。見え方が変わっても作り直さない（作り直すと、見終えた番号を忘れる） */
export function useIsShown(): () => boolean {
  const shown = useContext(PollingShownContext);
  const current = useRef(shown);
  useEffect(() => {
    current.current = shown;
  }, [shown]);
  return useCallback(() => current.current, []);
}

type SessionSource = {
  readonly machineId: string;
  readonly containerId: string;
  readonly number: SessionNumber;
  /** 一緒に見る、ほかのセッション */
  readonly others?: readonly { readonly machine_id: string; readonly container_id: string }[];
  /** 読んだ一覧の中の、最も早い期限 */
  readonly dueAt?: number | null;
  readonly isHiddenToo?: boolean;
};

/** セッション 1 つのカードなどの一覧を、番号が進んだときに読み直す。印を使えない間・印からこぼれたセッションがある間・読めなかった間・isWatching が真の間は、今の間隔で読み直す */
export function useMarkedReload(read: ScreenReadView<unknown>, source: SessionSource, intervalMs: number, io: Pick<ScreenIo, "online">, isWatching: () => boolean = () => false): ChangeMarks {
  const marks = useContext(ChangeMarksContext);
  const { machineId, containerId, number, others = [], dueAt = null, isHiddenToo = false } = source;
  const queued = useQueuedReload(read);
  const isShown = useIsShown();
  const due = useRef(dueAt);
  useEffect(() => {
    due.current = dueAt;
  }, [dueAt]);
  const places = JSON.stringify([[machineId, containerId], ...others.map(({ machine_id, container_id }) => [machine_id, container_id])]);
  useEffect(() => {
    const stops = (JSON.parse(places) as [string, string][]).map(([machine, container], at) =>
      marks.follow({ machineId: machine, containerId: container, numbersOf: (mark) => sessionNumbers(mark, container, [number]), wake: () => queued(), isHiddenToo, isShown, ...(at === 0 ? { dueAt: () => due.current } : {}) }),
    );
    return () => stops.forEach((stop) => stop());
  }, [marks, places, number, isHiddenToo, isShown, queued]);
  const isFailed = read.kind === "error" || (read.kind === "rows" && read.failedAt !== null);
  const isUnmarked = () => (JSON.parse(places) as [string, string][]).some(([machine, container]) => marks.isInterval(machine, container));
  usePollWhile(() => void ((isWatching() || isFailed || isUnmarked()) && read.reload()), true, intervalMs, io);
  return marks;
}
