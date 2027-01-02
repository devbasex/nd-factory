import { isDeepStrictEqual } from "node:util";
import { countFront, FRONT_TARGETS, type FrontFix, type FrontSeen, type FrontSides, frontStepOf, type FrontTarget, type FrontView, isFrontHolding, isFrontMismatch, isFrontRestarting } from "@nd-factory/contracts/front-check";
import { FRONT_STATE_TARGETS, isFrontStateTarget } from "@nd-factory/contracts/front-states";
import type { HeartbeatRequest, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { isPausedContainer, PURGE_PENDING, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { MachineMarkRow } from "@nd-factory/contracts/rows/local/change-marks";
import { FRONT_CANDIDATES_MAX, FRONT_RECORDS_MAX, type FrontCandidate, frontWatchCodec, frontWatchKey, type FrontWatchRow } from "@nd-factory/contracts/rows/local/front-watches";
import { settledDisconnections } from "@nd-factory/contracts/triage-window";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import type { ApprovalMachineRoutes } from "../decisions/session.ts";
import { readContainers } from "../local/consultations.ts";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { AskAudit } from "../local/queue-asks.ts";
import { hasFrontDigests } from "../local/front-states.ts";
import { isAnswerHeld } from "../local/session-pauses.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { type RuntimeFacts, supportsFeature } from "./features.ts";
import { frontNoticeMarks, noticeMismatches, outdatedStep } from "./front-check-notices.ts";
import { type FrontDue, frontSteps } from "./front-check-steps.ts";
import type { MachineAuthOk, MachineEndpointDeps } from "./machine-auth.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の段。全部を読むハートビートの最後に 5 分ごと（セッションの状態と計画は 15 分ごと）に行い、食い違いを数え、直しを頼み、見張りの行と記録を書く。
// 直らなかった後の段（会話への頼みと、持ち主への知らせ）は front-check-steps.ts が決める。依頼の中身・答え・状態と、今ある会話の文は書き換えない。
// 照らす対象を足すときは、FrontView を返す読み手を別のファイルに作り、viewsOf に足す

/** この段に使う時間の上限（ミリ秒）。超えたら次の回に回す */
export const FRONT_CHECK_LIMIT_MS = 3_000;
const ROUND_MS = FRONT_TARGETS.request.every_ms;
const STATES_ROUND_MS = FRONT_STATE_TARGETS.session.every_ms;
const TARGETS: readonly FrontTarget[] = [...Object.values(FRONT_TARGETS), ...Object.values(FRONT_STATE_TARGETS)];

type FrontRecord = NonNullable<FrontWatchRow["records"]>[number];
type FixWanted = NonNullable<HeartbeatResponse["front_fixes_wanted"]>[number];
type FrontBeat = {
  readonly auth: MachineAuthOk;
  readonly request: HeartbeatRequest;
  readonly deps: MachineEndpointDeps;
  readonly local: LocalMachineRoutes;
  readonly approvals: ApprovalMachineRoutes;
  readonly runtime: RuntimeFacts;
  readonly mark: MachineMarkRow;
  /** 会話へ頼む文と一緒に書く、操作の記録の 1 行を作る */
  readonly askAudit: AskAudit;
  /** 渡していないか、結果を受けていない文があるか */
  readonly hasInputs: boolean;
  /** PC が受け取ったと返していない記録が、残っているかもしれないか */
  readonly mayHoldRecords: boolean;
  readonly nowMs: number;
  readonly log: Logger;
};
/** PC の変化の印に書く、照らした時刻。照らさなかった対象の分は持たない */
export type FrontChecked = Pick<MachineMarkRow, "front_checked_at" | "front_states_checked_at">;
/** 応答に足す項目と、照らした時刻 */
type FrontReply = { readonly reply: Pick<HeartbeatResponse, "front_fixes_wanted" | "front_records">; readonly checked: FrontChecked };
export const NOT_CHECKED: FrontReply = { reply: {}, checked: {} };

/** 1 回の照らしの結果 */
type Round = {
  readonly candidates: readonly FrontCandidate[];
  readonly isWaiting: boolean;
  readonly fixes: readonly FixWanted[];
  readonly isWoken: boolean;
  readonly records: readonly FrontRecord[];
  /** 15 分ごとの対象も照らしたか */
  readonly hasStates: boolean;
  /** 見張りの行と同じトランザクションで書く、頼む文と知らせ */
  readonly writes: readonly TransactItem[];
  /** 書いた後に会話を始め直すセッション */
  readonly restarts: readonly SessionContainerRow[];
  /** 頼みと知らせを次の回に回したセッションの数 */
  readonly remaining: number;
};
type Sessions = ReadonlyMap<string, SessionContainerRow>;

const isoOf = (ms: number): string => new Date(ms).toISOString();

/** PC の接続が切れていて、今つながり直したなら、切れた時刻 */
function disconnectedFrom({ auth, nowMs }: FrontBeat): number | null {
  const last = settledDisconnections(auth.row, nowMs).at(-1);
  return last !== undefined && last.to === isoOf(nowMs) ? Date.parse(last.from) : null;
}

/** 前に照らした時刻から見て、照らす回か。つながり直した後と再開した後は、間隔を待たない */
function isDue(beat: FrontBeat, sessions: Sessions, checkedAt: string | undefined, everyMs: number): boolean {
  if (checkedAt === undefined || beat.nowMs - Date.parse(checkedAt) >= everyMs || disconnectedFrom(beat) !== null) return true;
  return [...sessions.values()].some(({ resumed_at = "", unpaused_at = "" }) => resumed_at > checkedAt || unpaused_at > checkedAt);
}

/**
 * 15 分ごとの対象の、両側の値を読む。この回に照らさないなら null で、前の候補はそのまま残す。要約値を比べられない版では空で、前の候補を外す。
 * 5 分ごとの対象を照らす回にだけ呼ぶ。間隔を待たない回は両方に当たるので、2 つの周期はずれない
 */
async function stateViewsOf(beat: FrontBeat, sessions: Sessions): Promise<readonly FrontView[] | null> {
  const { auth, request, deps, local, mark, nowMs } = beat;
  if (!hasFrontDigests(request)) return [];
  return isDue(beat, sessions, mark.front_states_checked_at, STATES_ROUND_MS) ? await local.frontStates(deps.db, auth.machineId, request, sessions, nowMs) : null;
}

/** 5 分ごとの対象ごとに、両側の値を読む */
async function viewsOf(beat: FrontBeat, held: readonly FrontCandidate[], sessions: Sessions, isWatched: boolean): Promise<{ readonly views: readonly FrontView[]; readonly isWaiting: boolean }> {
  const { auth, request, deps, local, approvals, runtime, hasInputs, nowMs } = beat;
  const { talk } = FRONT_TARGETS;
  const hasTalks = supportsFeature(runtime, "front_check");
  // 終わった文だけなら、配達の済んだ 24 時間分の行を読まない。一時停止の前から見えていた文は候補に残り、見えていなかった文は、再開すると渡す文として見える
  const readsInputs = hasTalks && (hasInputs || (request.front_unsettled?.inputs.length ?? 0) > 0 || held.some(({ target }) => target === talk.name));
  const [{ views, isWaiting }, inputs] = await Promise.all([
    approvals.front(deps.db, { machineId: auth.machineId, waiting: request.approvals_waiting, unreadRepositories: request.approvals_unread_repositories, unsettledAnswers: hasTalks ? request.front_unsettled?.answers : undefined, held, sessions, isWatched, nowMs }),
    readsInputs ? local.frontInputs(deps.db, auth.machineId, request.front_unsettled, nowMs) : null,
  ]);
  const all = inputs === null ? views : [...views, inputs];
  // 受け取った文と回答を知らせない版では、途中の様子が分からないので、文と回答を照らさない
  return { views: hasTalks ? all : all.filter(({ target }) => target.name !== talk.name), isWaiting };
}

/** 自分で始め直した会話が現れるのを待っている間か。セッションの再開の途中と、始め直しの失敗は、人が止めたのではないので、止まっていると数えない */
const isRestarting = (before: FrontCandidate | null, session: SessionContainerRow | undefined): boolean => before !== null && isFrontRestarting(before) && (session?.state === "resuming" || session?.state === "failed");

/** PC かセッションが動いていないので、食い違っていてよい理由。無ければ null。待機モードは、待つものがあれば自分で起きるので数えない */
function holdOf({ request }: FrontBeat, target: FrontTarget, session: SessionContainerRow | undefined): string | null {
  if (request.stop !== undefined) return "rested";
  if (session === undefined || target.compares_stopped === true) return null;
  if (isPausedContainer(session)) return "paused";
  return isAnswerHeld(session) ? "container_stopped" : null;
}

const keyOf = ({ session_id, ref }: Pick<FrontCandidate, "session_id" | "ref">): string => `${session_id}#${ref}`;
/** 食い違いとして見つけた後か。止まって数え直している間も、直しを試したものは見つけた後とする */
const wasFound = (candidate: FrontCandidate | null): boolean => candidate !== null && (isFrontMismatch(candidate) || candidate.fixes > 0);

/** この回の分を数える。接続が切れていた間は、切れた時刻で数えを止める。間隔より早く照らした回は、止まっていたものだけを数える */
function counted(target: FrontTarget, before: FrontCandidate | null, seen: FrontSeen, brokenMs: number | null, nowMs: number): FrontCandidate {
  if (before === null) return countFront(target, null, seen, nowMs);
  const isBroken = brokenMs !== null && Date.parse(before.counted_at) < brokenMs && !isFrontHolding(target, before.reason);
  const start = isBroken ? countFront(target, before, { ...before, reason: "offline" }, brokenMs) : before;
  const isEarly = nowMs - Date.parse(start.counted_at) < target.every_ms && !isFrontHolding(target, start.reason);
  return isEarly ? before : countFront(target, start, seen, nowMs);
}

/** PC へ頼む直し。PC を起こすことと PR の値の読み直しは、API が行うので無い */
function wantedOf(fix: FrontFix, { session_id, ref }: FrontCandidate): FixWanted | null {
  const session = session_id as FixWanted["session_id"];
  if (fix === "material") return { kind: "material", session_id: session, digest: ref };
  if (fix === "result") return { kind: "result", session_id: session, of: ref.startsWith("inp_") ? "input" : "answer", id: ref };
  return fix === "waiting" || fix === "state" || fix === "queue" ? { kind: fix, session_id: session } : null;
}

/** 見つけた数・直した数・頼んだ数・知らせた数を、セッション・対象・理由ごとにまとめる */
function tallying({ deps, nowMs }: FrontBeat) {
  const records = new Map<string, FrontRecord>();
  const add = (kind: "found" | "fixed" | "asked" | "noticed", { session_id, target, reason, first_seen_at }: FrontCandidate): void => {
    const key = JSON.stringify([session_id, target, reason]);
    const before = records.get(key) ?? { record_id: newIdempotencyKey(deps.clock), session_id, target, reason, found: 0, fixed: 0, asked: 0, noticed: 0, lasted_ms: 0 };
    records.set(key, { ...before, [kind]: before[kind] + 1, lasted_ms: Math.max(before.lasted_ms, nowMs - Date.parse(first_seen_at)) });
  };
  return { add, records: () => [...records.values()] };
}

/** 同じ対象の読み手が複数あれば、1 つにまとめる */
const byTarget = (views: readonly FrontView[]): readonly FrontView[] =>
  [...new Set(views.map(({ target }) => target))].map((target) => {
    const same = views.filter((view) => view.target === target);
    return { target, seen: same.flatMap(({ seen }) => seen), isUnread: (held) => same.some(({ isUnread }) => isUnread(held)), isGone: (held) => same.some(({ isGone }) => isGone?.(held) === true) };
  });

/** 送信の一時停止の間の回。PC の側の値が届かないので、前に見えたものの時間を止めておく */
function pausedRound(row: FrontWatchRow | null, nowMs: number): Round {
  const candidates = (row?.candidates ?? []).flatMap((before) => {
    const target = TARGETS.find(({ name }) => name === before.target);
    return target === undefined ? [] : [counted(target, before, { ...before, reason: "paused" }, null, nowMs)];
  });
  return { candidates, isWaiting: row?.purge_pending !== undefined, fixes: [], isWoken: false, records: [], hasStates: false, writes: [], restarts: [], remaining: 0 };
}

/** 両側の値を比べ、前の回からの続きを数え、次にすることを決める。書き込みは返すだけにする */
async function compare(beat: FrontBeat, row: FrontWatchRow | null, sessions: Sessions, isUpdateNoticed: boolean): Promise<Round> {
  const { runtime, nowMs } = beat;
  const held = row?.candidates ?? [];
  const tells = supportsFeature(runtime, "front_check");
  const brokenMs = disconnectedFrom(beat);
  const [{ views, isWaiting }, states] = await Promise.all([viewsOf(beat, held, sessions, row !== null), stateViewsOf(beat, sessions)]);
  const tally = tallying(beat);
  const fixes = new Map<string, FixWanted>();
  const due: FrontDue[] = [];
  let isWoken = false;

  // 次の段が直しなら頼み、試した回数を進める。PC への直しを頼めない版では、直しを飛ばす。その後の段は、全部を比べた後にまとめて決める
  const stepped = (target: FrontTarget, candidate: FrontCandidate, sides: FrontSides | undefined): FrontCandidate => {
    const step = frontStepOf(target, candidate, nowMs, (fix) => tells || wantedOf(fix, candidate) === null);
    if (step === null) return candidate;
    if (step.kind !== "fix") {
      due.push({ kind: step.kind, target, candidate, sides });
      return candidate;
    }
    const wanted = wantedOf(step.fix, candidate);
    if (wanted !== null) fixes.set(JSON.stringify(wanted), wanted);
    // pull は、次の回が GitHub から読み直すこと自体が直しになる（PR の値は控えていない）
    if (step.fix === "wake") isWoken = true;
    return { ...candidate, fixes: candidate.fixes + 1 };
  };
  const nextOf = (target: FrontTarget, before: FrontCandidate | null, seen: FrontSeen): FrontCandidate => {
    const session = sessions.get(seen.session_id);
    const reason = (isRestarting(before, session) ? null : holdOf(beat, target, session)) ?? seen.reason;
    const next = counted(target, before, { ...seen, reason }, brokenMs, nowMs);
    if (next === before) return before;
    if (isFrontMismatch(next) && !wasFound(before)) tally.add("found", next);
    return stepped(target, next, seen.sides);
  };
  // 今は見えない候補。読めなかったものは残し、一致したものは直ったと数えて外す。セッションごと無くなったものは、直ったと数えない
  const unseenOf = ({ target, isUnread, isGone }: FrontView, before: FrontCandidate): FrontCandidate[] => {
    const session = sessions.get(before.session_id);
    if (session === undefined || isGone?.(before) === true) return [];
    if (isUnread(before)) return holdOf(beat, target, session) === null ? [before] : [nextOf(target, before, before)];
    if (wasFound(before)) tally.add("fixed", before);
    return [];
  };

  const waiting = states === null ? held.filter(({ target }) => isFrontStateTarget(target)) : [];
  const compared = byTarget([...views, ...(states ?? [])]).flatMap((view) => {
    const { target, seen } = view;
    const now = new Map(seen.map((one) => [keyOf(one), one]));
    const before = held.filter((one) => one.target === target.name);
    const known = new Set(before.map(keyOf));
    const kept = before.flatMap((one) => {
      const found = now.get(keyOf(one));
      return found === undefined ? unseenOf(view, one) : [nextOf(target, one, found)];
    });
    return [...kept, ...[...now].flatMap(([key, one]) => (known.has(key) ? [] : [nextOf(target, null, one)]))];
  });
  const steps = await frontSteps({ ...beat, audit: beat.askAudit, isUpdateNoticed }, due, sessions);
  for (const candidate of steps.asked) tally.add("asked", candidate);
  for (const candidate of steps.noticed) tally.add("noticed", candidate);
  return {
    candidates: [...compared, ...waiting].map((candidate) => steps.next.get(candidate) ?? candidate),
    isWaiting,
    fixes: [...fixes.values()],
    isWoken: isWoken || steps.asked.length > 0,
    records: tally.records(),
    hasStates: states !== null && hasFrontDigests(beat.request),
    writes: steps.writes,
    restarts: steps.restarts,
    remaining: steps.remaining,
  };
}

// 上限を超えたら、頼んだ印と知らせた印を持ちうる、前からのものを残す
const oldestFirst = (candidates: readonly FrontCandidate[]): FrontCandidate[] => candidates.toSorted((a, b) => a.first_seen_at.localeCompare(b.first_seen_at));

/** 見張りの行の書き込み。変わらなければ null。PC がつながったので、つながっていないことを知らせた印は残さない。待っているものも食い違いも渡す記録も古い nd ランタイムの控えも無ければ、読んだときから変わっていないときだけ消す */
function watchWrite({ auth }: FrontBeat, read: Loaded<FrontWatchRow> | null, { candidates, isWaiting }: Pick<Round, "candidates" | "isWaiting">, records: readonly FrontRecord[], outdated: FrontWatchRow["outdated"]): TransactItem | null {
  const { machineId: machine_id, userId: user_id } = auth;
  if (!isWaiting && candidates.length === 0 && records.length === 0 && outdated === undefined)
    return read === null ? null : { ...deleteIfVersion({ table: "local", key: frontWatchKey({ machine_id }), expect: read.stored, onConflict: "fail" }), marks: frontNoticeMarks(read.row, null, machine_id) };
  const remaining = candidates.length - FRONT_CANDIDATES_MAX;
  const values: Omit<FrontWatchRow, "schema_version" | "version" | "incarnation"> = {
    machine_id,
    user_id,
    ...(isWaiting || candidates.length > 0 ? { purge_pending: PURGE_PENDING } : {}),
    ...(candidates.length === 0 ? {} : { candidates: remaining > 0 ? oldestFirst(candidates).slice(0, FRONT_CANDIDATES_MAX) : [...candidates] }),
    ...(remaining > 0 ? { candidates_remaining: remaining } : {}),
    ...(outdated === undefined ? {} : { outdated }),
    ...(records.length === 0 ? {} : { records: [...records] }),
  };
  if (read === null) return putIfAbsent({ table: "local", item: rowToCreate(frontWatchCodec, { ...values, version: 1 }), onConflict: "fail" });
  const { schema_version, version, incarnation } = read.row;
  const next: FrontWatchRow = { ...values, schema_version, version, incarnation };
  return isDeepStrictEqual(next, read.row) ? null : { ...replaceRead({ table: "local", codec: frontWatchCodec, read, next, onConflict: "fail" }), marks: frontNoticeMarks(read.row, next, machine_id) };
}

/** 見つけた数・直した数・頼んだ数・知らせた数を、セッションを除いて対象と理由ごとにまとめ、API のログに残す。名前も ID も書かない */
function logRecords(log: Logger, records: readonly FrontRecord[]): void {
  const sums = new Map<string, Omit<FrontRecord, "record_id" | "session_id">>();
  for (const { record_id: _record, session_id: _session, ...one } of records) {
    const key = JSON.stringify([one.target, one.reason]);
    const sum = sums.get(key);
    sums.set(key, sum === undefined ? one : { ...sum, found: sum.found + one.found, fixed: sum.fixed + one.fixed, asked: sum.asked + one.asked, noticed: sum.noticed + one.noticed, lasted_ms: Math.max(sum.lasted_ms, one.lasted_ms) });
  }
  if (sums.size > 0) log.info("フロントとの食い違いを照らした", { front_checked: [...sums.values()] });
}

/** 終わった会話を始め直す。始めた印を書いた後に呼ぶので、失敗しても 2 度は始めず、時間がたつと持ち主への知らせへ進む */
async function restart({ auth, deps, local, log }: FrontBeat, { session_id }: SessionContainerRow): Promise<void> {
  try {
    const started = await local.restartEndedTalk({ db: deps.db, clock: deps.clock }, auth, session_id);
    log.info("食い違いを頼むために、終わった会話の始め直しを試した", { machine_id: auth.machineId, session_id, started });
  } catch (error) {
    log.error("食い違いを頼むための、会話の始め直しに失敗した", { machine_id: auth.machineId, session_id, error: errorNameOf(error) });
  }
}

/** この回の照らし。送信の一時停止の間は、時間を進めずに前の候補を残す */
async function roundOf(beat: FrontBeat, row: FrontWatchRow | null, sessions: Sessions, isNoticed: boolean): Promise<Round> {
  const { auth, request, nowMs } = beat;
  return request.paused ? { ...pausedRound(row, nowMs), writes: noticeMismatches(auth.row, [], nowMs, isNoticed).writes } : await compare(beat, row, sessions, isNoticed);
}

/** まだ PC が受け取っていない記録と、この回の記録のうち、新しいもの */
function recordsToTell(row: FrontWatchRow | null, round: Round | null, takenIds: readonly string[] | undefined): FrontRecord[] {
  const taken = new Set(takenIds);
  return [...(row?.records ?? []).filter(({ record_id }) => !taken.has(record_id)), ...(round?.records ?? [])].slice(-FRONT_RECORDS_MAX);
}

/** 見張りの行と、頼む文と知らせの書き込み。照らさない回は、受け取ったと返った記録だけを消す */
function writesOf(beat: FrontBeat, read: Loaded<FrontWatchRow> | null, round: Round | null, records: readonly FrontRecord[], outdated: FrontWatchRow["outdated"]): TransactItem[] {
  const kept = { candidates: read?.row.candidates ?? [], isWaiting: read?.row.purge_pending !== undefined };
  const write = watchWrite(beat, read, round ?? kept, records, outdated);
  return [...(write === null ? [] : [write]), ...(round?.writes ?? [])];
}

/** 照らした結果を書いた後に行うこと。ログに残し、PC を起こし、終わった会話を始め直す */
async function followUp(beat: FrontBeat, { records, remaining, isWoken, restarts }: Round): Promise<void> {
  const { auth, deps, local, log } = beat;
  logRecords(log, records);
  if (remaining > 0) log.info("食い違いの頼みと知らせの一部を、次の回に回した", { machine_id: auth.machineId, remaining });
  if (isWoken) await local.wakeForInput(deps.db, auth.userId, auth.machineId);
  for (const row of restarts) await restart(beat, row);
}

/** 照らした回の応答。照らさない回は、まだ受け取られていない記録だけを返す */
function replyOf(round: Round | null, records: readonly FrontRecord[], nowMs: number): FrontReply {
  const told = records.length === 0 ? {} : { front_records: [...records] };
  if (round === null) return { reply: told, checked: {} };
  return {
    reply: { ...(round.fixes.length === 0 ? {} : { front_fixes_wanted: [...round.fixes] }), ...told },
    checked: { front_checked_at: isoOf(nowMs), ...(round.hasStates ? { front_states_checked_at: isoOf(nowMs) } : {}) },
  };
}

async function check(beat: FrontBeat, isExpired: () => boolean): Promise<FrontReply> {
  const { auth, request, deps, runtime, nowMs, log } = beat;
  if ((await deps.featureFlags?.isOn("front_check", auth.userId)) !== true) return NOT_CHECKED;
  const tells = supportsFeature(runtime, "front_check");
  const sessions: Sessions = new Map((await readContainers(deps.db, auth.machineId)).map((row) => [row.session_id, row]));
  const due = isDue(beat, sessions, beat.mark.front_checked_at, ROUND_MS);
  if (!due && !(tells && beat.mayHoldRecords)) return NOT_CHECKED;

  const read = await load(deps.db, frontWatchCodec, frontWatchKey({ machine_id: auth.machineId }), "local");
  const row = read?.row ?? null;
  const { outdated, isNoticed } = outdatedStep(row?.outdated, !tells, nowMs);
  const round = due ? await roundOf(beat, row, sessions, isNoticed) : null;
  // 受け取れない版には渡さないので、残さない
  const records = tells ? recordsToTell(row, round, request.front_records_taken) : [];
  if (isExpired()) return NOT_CHECKED;
  const writes = writesOf(beat, read, round, records, outdated);
  // 読んだ後に依頼が作られていれば外れる。この回は無かったことにし、次の回に同じ行から続ける
  if (writes.length > 0 && !(await writeAtomically(deps.db, writes, log)).ok) return NOT_CHECKED;
  if (round !== null) await followUp(beat, round);
  return replyOf(round, records, nowMs);
}

/** 照らす段。失敗しても長くかかっても、応答と短い道の控えを変えないよう、何もしなかった結果を返す */
export async function frontCheck(beat: FrontBeat): Promise<FrontReply> {
  let isExpired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      isExpired = true;
      resolve(null);
    }, FRONT_CHECK_LIMIT_MS);
  });
  try {
    const done = await Promise.race([check(beat, () => isExpired), expired]);
    if (done !== null) return done;
    beat.log.warn("フロントとの食い違いの照らしを打ち切った", { machine_id: beat.auth.machineId });
  } catch (error) {
    beat.log.error("フロントとの食い違いを照らせない", { machine_id: beat.auth.machineId, error: errorNameOf(error) });
  } finally {
    clearTimeout(timer);
  }
  return NOT_CHECKED;
}
