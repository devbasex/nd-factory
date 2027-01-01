import { OPEN_QUESTIONS_MAX, type BrowserApproval, isSessionContainer, type TerminalWaitingKind } from "@nd-factory/contracts/rows/local";
import type { HeartbeatContainers, HeartbeatPlace, HeartbeatRequest, HeartbeatSession } from "@nd-factory/contracts/machine-endpoint";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import { type CollectorContext, containerProcesses } from "../collect.ts";
import { keyOf } from "../conversations.ts";
import type { Askers } from "../session-approvals.ts";
import { commandsOf } from "../session-commands.ts";
import type { SessionNotice } from "../sessions.ts";
import type { ReportedSession } from "../state.ts";
import { type TerminalRole, terminalRoleOf } from "../terminal.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Readings } from "./readings.ts";

// 会話の手元の様子。最後にサーバーへ知らせたものと比べ、知らせる状態を決める

/** 端末が出している選択画面を初めて見つけた時刻と、その種類。前の版が知らせた待ちには、種類が無い */
type TerminalWait = { readonly since: string; readonly kind: TerminalWaitingKind | undefined };
/** 会話の状態に載せる、端末の選択画面の印 */
export const waitFields = ({ since, kind }: TerminalWait) => ({ terminal_waiting: true as const, terminal_waiting_since: since, ...(kind === undefined ? {} : { terminal_waiting_kind: kind }) });

/** プロセスの有無を確かめられなかった理由。コンテナの一覧に無い（一覧を読めなかった回を含む）・Docker のコンテナの ID が無い・`docker exec` の失敗か時間切れ */
type UncheckedReason = "place_not_listed" | "no_docker_id" | "exec_failed";

export type Notices = ReturnType<typeof createNotices>;

export type NoticesDeps = {
  readonly collector: CollectorContext;
  readonly readings: Readings;
  readonly dev: DevWatch;
  readonly jobs: Pick<SessionJobs, "settle_terminal" | "browser_approval">;
  /** セッションが今、一時停止で凍っているか */
  readonly isPaused: (sessionId: string) => Promise<boolean>;
  /** セッションのコンテナの実行が待っている承認（読み終えるまでは null） */
  readonly placeApprovals: () => readonly PlaceApprovals[] | null;
};

/** 2xx のハートビートで最後に知らせた手元の会話（`noticeKey`） */
type Reported = ReadonlyMap<string, ReportedSession>;

const noticeKey = (notice: SessionNotice): string => keyOf(notice.containerId, notice.sessionId);
const processKeyOf = (notice: SessionNotice): string => JSON.stringify([noticeKey(notice), notice.process]);
const endedSignature = (notice: SessionNotice): string => JSON.stringify(["ended", notice.process]);

/** 会話の開いている問いと、`ndf ask` の質問 */
function createQuestions({ readings, placeApprovals }: Pick<NoticesDeps, "readings" | "placeApprovals">) {
  const everyOpen = (containerId: string, sessionId: string): string[] =>
    readings.questions.filter((q) => q.open && q.container_id === containerId && q.session_id === sessionId).map((q) => q.question_id);
  const openQuestions = (containerId: string, sessionId: string): string[] => everyOpen(containerId, sessionId).slice(-OPEN_QUESTIONS_MAX);
  /** 上限で切って `openQuestions` に入れなかった数 */
  const questionsRemaining = (containerId: string, sessionId: string): number => Math.max(0, everyOpen(containerId, sessionId).length - OPEN_QUESTIONS_MAX);
  /** その会話か、続きを受けた前の会話が `ndf ask` で出し、回答を待っている質問があるか。要対応に数える */
  const asksWaiting = ({ containerId, sessionId, continues = [] }: SessionNotice): boolean => {
    const sessionIds = [...continues, sessionId];
    return placeApprovals()?.some((place) => place.container_id === containerId && place.approvals.some((approval) => approval.asker != null && sessionIds.includes(approval.asker))) === true;
  };
  return { openQuestions, questionsRemaining, asksWaiting };
}

/** 会話ごとの Claude Code のプロセスの有無 */
function createProcessChecks(log: RunBase["log"], { collector, readings, isPaused }: NoticesDeps, reported: Reported) {
  const { reportedAll } = readings;
  /** 最後のハートビートの前に、プロセスがあると確かめた会話と、無いと確かめた会話（`processKeyOf`） */
  const aliveProcesses = new Set<string>();
  const goneProcesses = new Set<string>();
  /** 最後の確かめの対象にした会話（`noticeKey`）。確かめる間に始まった会話は入らない。まだ確かめていなければ null */
  let checked: ReadonlySet<string> | null = null;
  /** 最後のハートビートの前に、プロセスの有無を確かめられなかった会話（`noticeKey`）と、その理由。同じ理由が続く間は、記録に書き直さない */
  let unchecked: ReadonlyMap<string, UncheckedReason> = new Map();
  /** 終わりの hook が来ないまま、プロセスが無くなった会話か。同じプロセスは戻らないので、一度確かめたら確かめ直さない */
  const isGone = (notice: SessionNotice): boolean =>
    notice.process !== undefined && (goneProcesses.has(processKeyOf(notice)) || reported.get(noticeKey(notice))?.signature === endedSignature(notice));
  const isAlive = (notice: SessionNotice): boolean => aliveProcesses.has(processKeyOf(notice));

  /** 会話ごとの Claude Code のプロセスがまだあるかを確かめる。確かめられなかったものは、どちらの集まりにも入れず、理由を記録に残す。`places` には、ハートビートに載せる件数に切る前の置き場を渡す */
  const checkProcesses = async (places: readonly HeartbeatPlace[]): Promise<void> => {
    const failed = new Map<string, UncheckedReason>();
    aliveProcesses.clear();
    const notices = reportedAll().filter((notice) => !isGone(notice));
    checked = new Set(notices.map(noticeKey));
    const readStarts = async (containerId: string, pids: readonly number[]): Promise<ReadonlyMap<number, string | null> | UncheckedReason> => {
      const container = readings.containerScan?.containers.find((c) => c.container_id === containerId);
      if (container === undefined) return "place_not_listed";
      const dockerId = container.docker_container_id;
      // どの Docker のコンテナか分からなければ、止まったかも確かめられない
      if (dockerId === undefined) return "no_docker_id";
      const place = places.find((p) => p.container_id === containerId);
      if (place === undefined) return "place_not_listed";
      return place.state === "running" ? ((await containerProcesses(collector, dockerId, pids)) ?? "exec_failed") : new Map(pids.map((pid) => [pid, null]));
    };
    await Promise.all(
      [...new Set(notices.map((notice) => notice.containerId))].map(async (containerId) => {
        const here = notices.flatMap((notice) => (notice.containerId === containerId && notice.process !== undefined ? [{ notice, key: processKeyOf(notice), process: notice.process }] : []));
        // 一時停止で凍った会話のプロセスは残っている。確かめずに、最後に知らせた様子を残す
        if (here.length === 0 || readings.pausedPlaces.has(containerId)) return;
        const starts = await readStarts(containerId, here.map((item) => item.process.pid));
        if (typeof starts === "string") {
          if (isSessionContainer(containerId) && (await isPaused(containerId))) return;
          for (const { notice } of here) failed.set(noticeKey(notice), starts);
          return;
        }
        for (const { key, process: { pid, started } } of here) {
          const now = starts.get(pid);
          if (now !== undefined) (now === started ? aliveProcesses : goneProcesses).add(key);
        }
      }),
    );
    for (const { containerId, sessionId } of notices) {
      const reason = failed.get(keyOf(containerId, sessionId));
      if (reason !== undefined && reason !== unchecked.get(keyOf(containerId, sessionId))) log("session_state_unchecked", { session_id: containerId, conversation_id: sessionId, reason });
    }
    unchecked = failed;
  };
  /** 最後に確かめた後に見つけた会話か。状態をまだ言えないので、次のハートビートで確かめて知らせる */
  const isUnchecked = (notice: SessionNotice): boolean => notice.process !== undefined && !isGone(notice) && checked !== null && !checked.has(noticeKey(notice));
  return { isGone, isAlive, isUnchecked, checkProcesses };
}

/** 動いているセッションのコンテナが人を待っている様子 */
function createWaits(now: RunBase["now"], { readings, jobs, isPaused }: NoticesDeps, reported: Reported) {
  /**
   * 最後のハートビートの前に、端末が選択画面の答えを待っていたセッションのコンテナと、その選択画面を、端末（オーガナイザーとバトラー）ごとに持つ（#1473）。
   * 起き直した後は、最後に知らせた時刻から続ける
   */
  const lastWaiting = (terminal: TerminalRole): ReadonlyMap<string, TerminalWait> =>
    new Map(
      [...reported.values()].flatMap(({ session: { container_id, role, state } }) =>
        state?.terminal_waiting_since === undefined || terminalRoleOf(role) !== terminal ? [] : [[container_id, { since: state.terminal_waiting_since, kind: state.terminal_waiting_kind }] as const],
      ),
    );
  let waitingTerminals: Readonly<Record<TerminalRole, ReadonlyMap<string, TerminalWait>>> = { organizer: lastWaiting("organizer"), butler: lastWaiting("butler") };
  /** 最後のハートビートの前に、コマンドがブラウザーでの承認を待っていたセッションのコンテナと、その承認 */
  let browserApprovals: ReadonlyMap<string, BrowserApproval> = new Map();

  /** 動いているセッションのコンテナが人を待っているかを見る。端末の選択画面の答え（閉じてよいお知らせは閉じる）と、コマンドのブラウザーでの承認 */
  const checkWaits = async (sessions: NonNullable<HeartbeatContainers["sessions"]>): Promise<void> => {
    const running = sessions.filter(({ state }) => state === "running").map(({ session_id }) => session_id);
    // 問いの選択肢も選択画面に見えるので、問いが開いている間の時刻は、次に出る選択画面へ引き継がない
    const sinceOf = (id: string, role: TerminalRole): string => (readings.questions.some((q) => q.open && q.container_id === id) ? undefined : waitingTerminals[role].get(id)?.since) ?? new Date(now()).toISOString();
    /** 一時停止の間と、読む間に凍ったときは、最後に見た待ちを残す */
    const lastOf = async <T>(last: ReadonlyMap<string, T>, id: string): Promise<(readonly [string, T])[]> => {
      const value = last.get(id);
      return value !== undefined && (await isPaused(id)) ? [[id, value]] : [];
    };
    const keptOf = <T>(last: ReadonlyMap<string, T>): (readonly [string, T])[] => [...last].filter(([id]) => sessions.some((s) => s.session_id === id && s.state === "paused"));
    const settle = (role: TerminalRole) => Promise.all(
        running.map(async (id) => {
          const kind = await jobs.settle_terminal({ session_id: id, role });
          return kind === null ? await lastOf(waitingTerminals[role], id) : [[id, { since: sinceOf(id, role), kind }] as const];
        }),
      );
    const [organizer, butler, approvals] = await Promise.all([
      settle("organizer"),
      settle("butler"),
      Promise.all(
        running.map(async (id) => {
          const found = await jobs.browser_approval({ session_id: id, now: now() });
          return found === null ? await lastOf(browserApprovals, id) : [[id, found] as const];
        }),
      ),
    ]);
    waitingTerminals = { organizer: new Map([...keptOf(waitingTerminals.organizer), ...organizer.flat()]), butler: new Map([...keptOf(waitingTerminals.butler), ...butler.flat()]) };
    browserApprovals = new Map([...keptOf(browserApprovals), ...approvals.flat()]);
  };
  return {
    /** 端末（オーガナイザーとバトラー）ごとの、選択画面の答えを待っているコンテナ */
    waiting: (terminal: TerminalRole): ReadonlyMap<string, TerminalWait> => waitingTerminals[terminal],
    browserApproval: (containerId: string): BrowserApproval | undefined => browserApprovals.get(containerId),
    checkWaits,
  };
}

type Questions = ReturnType<typeof createQuestions>;
type ProcessChecks = ReturnType<typeof createProcessChecks>;
type Waits = ReturnType<typeof createWaits>;

/** 会話ごとの今の様子。最後に知らせたものから変わったかと、知らせる状態 */
function createSessionStates({ openQuestions, questionsRemaining, asksWaiting }: Questions, processes: ProcessChecks, waits: Waits, reported: Reported) {
  const { isGone } = processes;
  /** 会話の手元の様子。最後に知らせたときから変われば、次の間隔を待たずにハートビートを送る */
  const signatureOf = (notice: SessionNotice): string =>
    isGone(notice) ? endedSignature(notice) : JSON.stringify([notice.process ?? null, notice.working === true, notice.workingSince ?? null, notice.background ?? null, openQuestions(notice.containerId, notice.sessionId), questionsRemaining(notice.containerId, notice.sessionId), asksWaiting(notice)]);
  const isUnreported = (notice: SessionNotice): boolean => processes.isUnchecked(notice) || reported.get(noticeKey(notice))?.signature !== signatureOf(notice);
  /** 知らせる会話の状態。確かめられない間は、最後に知らせた状態と時刻のままにする。一度も確かめられていなければ、分からない */
  const sessionStateOf = (notice: SessionNotice, at: string): HeartbeatSession["state"] => {
    if (notice.process === undefined) return undefined;
    if (isGone(notice)) return { kind: "ended", at };
    if (!processes.isAlive(notice)) {
      const last = reported.get(noticeKey(notice))?.session.state;
      return last?.kind === "ended" ? undefined : last;
    }
    // 人が話す会話にだけ載せる。同じコンテナの ndf run の会話に載せると、1 つの承認が 2 つ並ぶ
    const approval = notice.role === "organizer" ? waits.browserApproval(notice.containerId) : undefined;
    const browser = approval === undefined ? {} : { browser_approval: approval };
    if (openQuestions(notice.containerId, notice.sessionId).length > 0 || asksWaiting(notice)) return { kind: "asking", at, ...browser };
    // 端末は会話の役ごとに分かれるので、バトラーの端末の待ちをオーガナイザーの会話に付けない（#1473）
    const wait = waits.waiting(terminalRoleOf(notice.role)).get(notice.containerId);
    const terminal = wait === undefined ? {} : waitFields(wait);
    const { working, workingSince, background } = notice;
    if (working === true) return { kind: "working", at, ...terminal, ...browser, ...(workingSince === undefined ? {} : { since: new Date(workingSince).toISOString() }) };
    return { kind: "waiting", at, ...terminal, ...browser, ...(background === undefined ? {} : { background: { count: background.count, since: new Date(background.since).toISOString() } }) };
  };
  return { signatureOf, isUnreported, sessionStateOf };
}

/** ファイルの消えた会話と、始まる前に止まっている会話。今の会話の一覧に無くても、サーバーへ知らせるもの */
function createLostSessions({ readings, dev }: NoticesDeps, { isGone }: ProcessChecks, waits: Waits, reported: Reported) {
  const { reportedAll } = readings;
  /** 知らせた後にセッションファイルが消えた会話。その置き場の今のセッションファイルを読めていないものは除く */
  const vanished = (): ReportedSession[] => {
    if (readings.containerScan === null) return [];
    const current = new Set(reportedAll().map(noticeKey));
    const rejected = readings.containerScan.rejected.filter((item) => item.scope === "session");
    return [...reported.values()].filter(({ session: { container_id, session_id } }) => {
      if (current.has(keyOf(container_id, session_id))) return false;
      // 起動の後、収集コンテナをまだ一度も読めていない
      if (readings.collectorLast === null && !dev.relay.knows(container_id)) return false;
      // 読めないセッションファイルは、どの会話のものか分からない
      return !rejected.some((item) => item.containerId === container_id && (item.sessionId === session_id || (item.sessionId === "" && item.reason === "unreadable")));
    });
  };
  /** セッションのコンテナの、最後に知らせた人の話す会話 */
  const lastOrganizerOf = (containerId: string): ReportedSession | undefined =>
    [...reported.values()]
      .filter(({ session }) => session.container_id === containerId && session.role === "organizer")
      .reduce<ReportedSession | undefined>((last, one) => (last === undefined || Date.parse(one.session.started_at) > Date.parse(last.session.started_at) ? one : last), undefined);
  /** 再開したが、会話の始まる前に端末が選択画面（ログイン・フォルダの信頼など）で止まっている会話。セッションファイルはまだ無いか、前のプロセスのもの */
  const blockedSessions = (): ReportedSession[] =>
    [...waits.waiting("organizer").keys()].flatMap((id) => (reportedAll().some((notice) => notice.containerId === id && notice.role === "organizer" && !isGone(notice)) ? [] : (lastOrganizerOf(id) ?? [])));
  const isBlocked = (containerId: string, sessionId: string): boolean => blockedSessions().some(({ session }) => session.container_id === containerId && session.session_id === sessionId);
  /** 終わったことを、もう 1 度だけ知らせる会話 */
  const endedSessions = (): ReportedSession[] => vanished().filter(({ session }) => session.state?.kind !== "ended" && !isBlocked(session.container_id, session.session_id));
  return { vanished, lastOrganizerOf, blockedSessions, isBlocked, endedSessions };
}

/** 同じコンテナのほかの会話を引く */
function createNeighbors({ reportedAll }: Readings) {
  /** そのコンテナのオーガナイザーとバトラーの会話（続きを受けた前の会話を含む）。`ndf ask` の質問を出した者を見分ける（#1385） */
  const askersOf = (containerId: string): Askers =>
    new Map(reportedAll().flatMap(({ containerId: id, role, continues, sessionId }) => (id === containerId && role !== "conductor" ? [...(continues ?? []), sessionId].map((one) => [one, role] as const) : [])));
  /** 同じコンテナで、ほかのオーガナイザーの会話が最後に始まった時刻。`/clear` が動いたかを見る */
  const organizerStartedAfter = (containerId: string, sessionId: string): number | undefined =>
    reportedAll()
      .filter((n) => n.containerId === containerId && n.role === "organizer" && n.sessionId !== sessionId)
      .reduce<number | undefined>((last, n) => Math.max(last ?? 0, Date.parse(n.startedAt)), undefined);
  return { askersOf, organizerStartedAfter };
}

export function createNotices({ initial, keep, now, log }: RunBase, deps: NoticesDeps) {
  const { reportedAll, sessionSkills } = deps.readings;
  /** 2xx のハートビートで最後に知らせた手元の会話。起き直した後も、止まっていた間に終わった会話を見つけるため、`state.json` に残す */
  const reported = new Map<string, ReportedSession>((initial.reported_sessions ?? []).map((r) => [keyOf(r.session.container_id, r.session.session_id), r]));
  keep(() => ({ reported_sessions: [...reported.values()] }));
  const questions = createQuestions(deps);
  const processes = createProcessChecks(log, deps, reported);
  const waits = createWaits(now, deps, reported);
  const { signatureOf, isUnreported, sessionStateOf } = createSessionStates(questions, processes, waits, reported);
  const { vanished, lastOrganizerOf, blockedSessions, isBlocked, endedSessions } = createLostSessions(deps, processes, waits, reported);

  /** 最後に送れた使える命令と、その Skill の残りの数（JSON。メモリ）。起こし直した後は、サーバーが前の値を残す */
  const sentCommands = new Map<string, string>();
  const commandsSignature = (commands: SessionCommands, remaining: number): string => JSON.stringify([commands, remaining]);
  /** 会話の使える命令のうち、まだ送れていないもの。送るものが無ければ undefined */
  const unsentCommandsOf = (notice: SessionNotice): SessionCommands | undefined => {
    const listing = sessionSkills.get(noticeKey(notice));
    const commands = commandsOf(notice, listing?.skills);
    return commands === null || sentCommands.get(noticeKey(notice)) === commandsSignature(commands, listing?.remaining ?? 0) ? undefined : commands;
  };
  /** 使える命令を載せる会話のうち、Skill を上限で切ったものの残りの数 */
  const skillsRemainingOf = (sessions: HeartbeatRequest["sessions"]): NonNullable<HeartbeatRequest["session_skills_remaining"]> =>
    sessions.flatMap(({ container_id, session_id, commands }) => {
      const count = commands === undefined ? 0 : (sessionSkills.get(keyOf(container_id, session_id))?.remaining ?? 0);
      return count === 0 ? [] : [{ container_id, session_id, count }];
    });

  /** 開いている質問を載せる会話のうち、上限で切ったものの残りの数 */
  const questionsRemainingOf = (sessions: HeartbeatRequest["sessions"]): NonNullable<HeartbeatRequest["open_questions_remaining"]> =>
    sessions.flatMap(({ container_id, session_id, open_questions }) => {
      const remaining = open_questions === undefined ? 0 : questions.questionsRemaining(container_id, session_id);
      return remaining === 0 ? [] : [{ container_id, session_id, remaining }];
    });

  /** 知らせた会話を覚え直す。終わったと知らせた後に消えたファイルの分は、もう覚えておかない。セッションのコンテナがある間は、再開の途中で止まったことを知らせる先として、最後の会話だけを残す */
  const rememberReported = ({ sessions, session_skills_remaining = [] }: Pick<HeartbeatRequest, "sessions" | "session_skills_remaining">, containers: HeartbeatContainers | undefined): void => {
    const kept = ({ session }: ReportedSession): boolean =>
      isSessionContainer(session.container_id) && (containers === undefined || containers.sessions?.some((s) => s.session_id === session.container_id) === true) && lastOrganizerOf(session.container_id)?.session.session_id === session.session_id;
    for (const one of vanished()) {
      if (one.session.state?.kind !== "ended" || kept(one)) continue;
      const key = keyOf(one.session.container_id, one.session.session_id);
      reported.delete(key);
      sessionSkills.delete(key);
      sentCommands.delete(key);
    }
    const notices = new Map(reportedAll().map((notice) => [noticeKey(notice), notice]));
    const remaining = new Map(session_skills_remaining.map((one) => [keyOf(one.container_id, one.session_id), one.count]));
    // 使える命令は送り終えたので、覚えない。終わったと知らせるときに載せ直すと、残りの数の無い一覧でサーバーの値を上書きする
    for (const { commands, ...session } of sessions) {
      const key = keyOf(session.container_id, session.session_id);
      const notice = notices.get(key);
      const blocked = isBlocked(session.container_id, session.session_id);
      // 知らせ終えた手元の様子が無い会話は、止まりが解けたときに知らせ直す
      const next = { session, signature: notice === undefined || blocked ? "" : signatureOf(notice) };
      if (commands !== undefined) sentCommands.set(key, commandsSignature(commands, remaining.get(key) ?? 0));
      reported.set(key, next);
      if (notice === undefined && !blocked && !kept(next)) reported.delete(key);
    }
  };
  return {
    reported: (): readonly ReportedSession[] => [...reported.values()],
    waiting: waits.waiting,
    /** 次の間隔を待たずに知らせる会話があるか */
    unreported: (): boolean => endedSessions().length > 0 || reportedAll().some((notice) => (isUnreported(notice) || unsentCommandsOf(notice) !== undefined) && !isBlocked(notice.containerId, notice.sessionId)),
    noticeKey,
    isGone: processes.isGone,
    isUnreported,
    isBlocked,
    openQuestions: questions.openQuestions,
    unsentCommandsOf,
    skillsRemainingOf,
    questionsRemainingOf,
    sessionStateOf,
    blockedSessions,
    endedSessions,
    lastOrganizerOf,
    ...createNeighbors(deps.readings),
    checkProcesses: processes.checkProcesses,
    checkWaits: waits.checkWaits,
    rememberReported,
  };
}
