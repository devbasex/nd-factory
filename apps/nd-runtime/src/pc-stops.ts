import { rm } from "node:fs/promises";
import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { type MachineStopMark, machineStopMark, type MachineStopOrder, type MachineStopProgress, machineStopStep, unsavedWork } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { type CommandRunner, spawnApart } from "./command.ts";
import { DETACH_LOCK, readDetachRecord, removeDetachRecord } from "./detach-record.ts";
import type { Io } from "./io.ts";
import { removeContainers } from "./local-env/containers.ts";
import { readLocalEnvRecords } from "./local-env/records.ts";
import { createTailscaleRunner, dropServe } from "./local-env/tailscale.ts";
import { sessionActivity } from "./storage-cleanup.ts";
import { guardDocker } from "./storage-recovery.ts";
import { interruptScript, LABEL, REPOSITORY_LABEL, sessionNames, stepsOut, stopScript, unsavedScript } from "./session-containers.ts";
import { waitForCarries } from "./session-carry-wait.ts";
import { lockOwnerAlive, readTextOrNull, writeFileAtomic } from "./state.ts";

// PC を休ませる（`stop`）・nd-factory を終了する（`quit`）・戻す（`start`）。docs/nd-factory/pc-stop.md の「安全に止める順」「止めた印」「戻す」。
// 止める順は PC の側だけで行い、サーバーに届かなくても止められる。止めた印（stop.json）が正本で、印がある間は始める指示を行わない。
// 触れるのは、このPC の登録のラベルが付いたセッションのコンテナと、決まった名前の収集コンテナだけ

export const STOP_FILE = "stop.json";
/** 常駐が最後に見た、動いているセッション（`["ses_…"]`）。常駐も Docker も突然止まりうるので、次に見られたときに止まったものを見分けるために残す（interruptions.ts） */
const RUNNING_FILE = "running-sessions.json";
/** 休ませるときに一時停止中だったセッション。止める途中で終わって打ち直したときに、戻してから止めたものを、戻すときに起こす対象に入れないために残す */
const PAUSED_FILE = "paused-sessions.json";
/** Git の書き込みが終わるのを待つ上限。過ぎても待ち続け、待っているものを出す（`--now` で待たずに止められる） */
const GIT_WAIT_MS = 10 * 60_000;
/** Git のプロセスを見直す間隔 */
const GIT_POLL_MS = 2_000;
/** 上限を過ぎた後に、待っているものを出し直す間隔 */
const GIT_NOTICE_MS = 60_000;
/** `docker stop` の待つ長さ（コンテナに与える 10 秒と、Docker の応答の分） */
const DOCKER_STOP_MS = 60_000;
const DOCKER_SHORT_MS = 30_000;
/** 今すぐ止めるに切り替えたとき、支度が打ち切りの印に気づいて終わるのを待つ長さ */
const INTERRUPT_WAIT_MS = 5_000;

export type StopMark = MachineStopMark;

/** 止めた印を読む。無ければ null。形が違えば投げる（読めない印を「無い」とみなすと、休ませた PC が動き出す） */
export async function readStopMark(dir: string): Promise<StopMark | null> {
  const text = await readTextOrNull(join(dir, STOP_FILE));
  return text === null ? null : machineStopMark.parse(JSON.parse(text));
}

export const runningRecord = z.array(idOf("ses"));

const readSessionIds = async (path: string): Promise<string[]> => {
  try {
    return runningRecord.parse(JSON.parse((await readTextOrNull(path)) ?? "[]"));
  } catch {
    return [];
  }
};
const writeSessionIds = async (path: string, sessions: readonly string[]): Promise<void> => {
  const text = `${JSON.stringify([...sessions].sort())}\n`;
  if (((await readTextOrNull(path)) ?? "[]\n") !== text) await writeFileAtomic(path, text, 0o600);
};
/** 最後に見た、動いているセッション。無いか読めなければ空（分からないものは起こさない） */
export const readRunning = async (dir: string): Promise<string[]> => await readSessionIds(join(dir, RUNNING_FILE));

/** 動いているセッションを残す。変わらなければ書かない */
export const writeRunning = async (dir: string, sessions: readonly string[]): Promise<void> => await writeSessionIds(join(dir, RUNNING_FILE), sessions);

/** 休ませているか。戻している途中（starting）は休ませていない。印を読めなければ休ませている側に倒す */
export async function isMachineStopped(dir: string): Promise<boolean> {
  try {
    const mark = await readStopMark(dir);
    return mark !== null && mark.phase !== "starting";
  } catch {
    return true;
  }
}

/**
 * サーバーが戻している途中の印を受けた（応答の stop_seen）ら、印を消す。受けた世代と今の印の世代が違えば（受けた後に stop を打った）消さない。
 * 消したら真
 */
export async function settleStart(dir: string, seen: number): Promise<boolean> {
  const mark = await readStopMark(dir).catch(() => null);
  if (mark?.phase !== "starting" || mark.generation !== seen) return false;
  await rm(join(dir, STOP_FILE), { force: true });
  return true;
}

const writeStopMark = async (dir: string, mark: StopMark): Promise<void> => await writeFileAtomic(join(dir, STOP_FILE), JSON.stringify(mark) + "\n", 0o600);

export type PcStopDeps = {
  dir: string;
  machineId: string;
  /** 収集コンテナの名前 */
  collectorName: string;
  docker: CommandRunner;
  /** `tailscale` の実行器。省けば本物 */
  tailscale?: CommandRunner;
  /** 予備タンクを確かめてあるか。無い間は、一時停止中のセッションを戻さない。戻すときも収集コンテナを起こさず、常駐が予備タンクを作ってから起こす（disk-space.md の「予備タンクが無い間」） */
  reserveReady: () => Promise<boolean>;
  /** 常駐サービスを止め、PC の起動で起きないようにする（`quit`）。失敗したら理由を出して偽 */
  disableService: () => Promise<boolean>;
  /** 止めた常駐サービスを戻して起こす（終了した後の `start`）。失敗したら理由を出して偽 */
  enableService: () => Promise<boolean>;
  out: (line: string) => void;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  /** Git の書き込みを待つ上限（既定 10 分。テスト用） */
  gitWaitMs?: number;
  /** 常駐が止まる合図。PC で打つときは無い */
  signal?: AbortSignal;
};

/** 休ませるのに使う部品。常駐サービスには触れない */
export type RestDeps = Omit<PcStopDeps, "disableService" | "enableService">;

/** 常駐が止まる合図を受けたか */
const isAborted = (deps: Pick<PcStopDeps, "signal">): boolean => deps.signal?.aborted === true;

/** セッションの ID の形（ラベルの値が違う形なら、このPC のセッションとみなさない） */
const SESSION_ID = /^ses_[0-9a-f-]{36}$/;

/** paused は、一時停止（docker pause）で凍っているか */
type RunningSession = { readonly sessionId: string; readonly repository: string; readonly paused: boolean };

/** セッションを止めるのに使う部品。常駐も、OS の終了のときに使う（forceStopSessions） */
export type SessionStopDeps = Pick<PcStopDeps, "machineId" | "docker" | "out" | "now" | "wait" | "gitWaitMs" | "signal">;

/** このPC のラベルの付いた、動いているか一時停止で凍っているセッションのコンテナ。Docker を呼べなければ null */
async function runningSessions(deps: SessionStopDeps): Promise<RunningSession[] | null> {
  const listed = await deps
    .docker(["ps", "--filter", `label=${LABEL}.machine=${deps.machineId}`, "--filter", `label=${LABEL}.role=session`, "--filter", "status=running", "--filter", "status=paused", "--format", `{{.Label "${LABEL}.session"}} {{.Label "${REPOSITORY_LABEL}"}} {{.State}}`], { timeoutMs: DOCKER_SHORT_MS })
    .catch(() => null);
  if (listed === null || listed.code !== 0) return null;
  return listed.stdout.split("\n").flatMap((line) => {
    const [sessionId = "", repository = "", state] = line.trim().split(" ");
    return SESSION_ID.test(sessionId) ? [{ sessionId, repository, paused: state === "paused" }] : [];
  });
}

/** このPC の nd-factory のコンテナのうち、まだ動いているものの名前（収集コンテナを含む）。Docker を呼べなければ null */
async function stillRunning(deps: RestDeps): Promise<string[] | null> {
  const listed = await deps.docker(["ps", "--filter", `label=${LABEL}.machine=${deps.machineId}`, "--format", "{{.Names}}"], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  if (listed === null || listed.code !== 0) return null;
  const names = listed.stdout.split("\n").map((line) => line.trim()).filter((name) => name !== "");
  const collector = await deps.docker(["container", "inspect", "--format", "{{.State.Running}}", deps.collectorName], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  return collector?.code === 0 && collector.stdout.trim() === "true" ? [...names, deps.collectorName] : names;
}

/** `pgrep -a` の 1 行（番号とコマンドの行）から、Git のサブコマンドまで。後ろの引数は秘密を含みうるので読まない */
function gitCommandOf(line: string): string {
  const words = line.trim().split(/\s+/).slice(2);
  // サブコマンドの前に、値を取るオプション（-C・-c）と、取らないオプションが並びうる
  while (words[0]?.startsWith("-") === true) words.splice(0, words[0] === "-C" || words[0] === "-c" ? 2 : 1);
  const [command = ""] = words;
  return /^[a-z][a-z0-9-]{0,39}$/.test(command) ? `git ${command}` : "git";
}

/** コンテナの中で動いている `git` のコマンド。無いか、調べられなければ（pgrep が無い・コンテナが止まった）null */
async function gitRunning(deps: SessionStopDeps, container: string): Promise<string | null> {
  const found = await deps.docker(["exec", container, "pgrep", "-a", "-x", "git"], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  return found?.code === 0 ? gitCommandOf(found.stdout.split("\n")[0] ?? "") : null;
}

/** セッション 1 つの、止める途中の進み */
type SessionProgress = MachineStopProgress["sessions"][number];
type Report = (patch: Partial<Omit<SessionProgress, "session_id">>) => void;

export type StopOptions = {
  /** 今すぐ止める（区切りと Git の書き込みを待たない） */
  force: boolean;
  /** 休ませるか、nd-factory を終了するか（既定は休ませる） */
  kind?: "rest" | "quit";
  /** どこから止めたか（既定は PC） */
  from?: StopMark["from"];
  /** 止めている途中に、今すぐ止めるへ切り替える合図 */
  hurry?: AbortSignal;
  /** 印を書いた後と、進みが変わるたびに、まだ止め終えていないセッションの進みを受ける */
  onProgress?: (sessions: readonly SessionProgress[]) => void;
};
const isHurried = (opts: StopOptions): boolean => opts.force || opts.hurry?.aborted === true;

/**
 * Git の書き込み（マージ・push・rebase・記録のコミット）が終わるまで待つ。上限を過ぎても止めずに待ち続け、待っているものを出す。
 * 書き込みの途中で `docker stop` を打つと、リポジトリが壊れうる（#1715）
 */
async function waitGit(deps: SessionStopDeps, container: string, opts: StopOptions, report: Report): Promise<void> {
  const limit = deps.now() + (deps.gitWaitMs ?? GIT_WAIT_MS);
  let noticeAt = limit;
  while (!isHurried(opts) && !isAborted(deps)) {
    const git = await gitRunning(deps, container);
    report({ git });
    if (git === null) return;
    if (deps.now() >= noticeAt) {
      deps.out(`${container}: Git の書き込みが終わるのを待っています。待てないときは Ctrl+C で止め、同じコマンドに --now を付けて実行してください（途中の書き込みは失われます）`);
      noticeAt = deps.now() + GIT_NOTICE_MS;
    }
    await deps.wait(GIT_POLL_MS);
  }
}

/** 止める。動いていない・無いコンテナは済んでいるとみなす */
async function dockerStop(deps: SessionStopDeps, name: string): Promise<void> {
  await deps.docker(["stop", name], { timeoutMs: DOCKER_STOP_MS }).catch(() => null);
}

/**
 * 一時停止で凍ったセッションを、止める前の支度を打てるように、サイドカー、コンテナの順に戻す（session-pause.md の「止める順と戻す順」）。
 * 予備タンクを確かめていないなどで戻せなければ、一時停止のまま残して偽を返す。先に戻したサイドカーは凍らせ直す
 */
async function thaw(deps: RestDeps, sessionId: string): Promise<boolean> {
  const names = sessionNames(sessionId, deps.machineId);
  const ready = await deps.reserveReady();
  const docker = guardDocker(deps.docker, () => ready);
  const unpause = async (name: string): Promise<boolean> => await docker(["unpause", name], { timeoutMs: DOCKER_SHORT_MS }).then(({ code }) => code === 0, () => false);
  const { sidecar, container } = await sessionActivity(deps.docker, sessionId, deps.machineId);
  if (sidecar === "paused" && !(await unpause(names.sidecar))) return false;
  if (container !== "paused" || (await unpause(names.container))) return true;
  if (sidecar === "paused") await deps.docker(["pause", names.sidecar], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  return false;
}

/** push していないコミットの数。数えられなければ null */
async function unpushedCommits(deps: SessionStopDeps, container: string): Promise<number | null> {
  try {
    const counted = await deps.docker(unsavedScript(container), { timeoutMs: DOCKER_STOP_MS });
    const work = unsavedWork.parse(JSON.parse(counted.stdout));
    return work.unknown ? null : work.commits;
  } catch {
    return null;
  }
}

/** 止める前の支度をする。今すぐ止めるに切り替わったら打ち切って偽を返す */
async function prepareStop(deps: SessionStopDeps, session: RunningSession, container: string, opts: StopOptions, report: Report): Promise<boolean> {
  const stopping = stopScript(container, session.repository, false);
  const onOutput = stepsOut((step) => {
    const known = machineStopStep.safeParse(step);
    // push を終えたら、push していないコミットの数は古い
    if (known.success) report({ step: known.data, ...(known.data === "stop" ? { commits: null } : {}) });
  });
  const ending = deps.docker(stopping.args, { timeoutMs: stopping.timeoutMs, onOutput }).catch(() => null);
  const hurried = new Promise<"hurried">((resolve) => {
    opts.hurry?.addEventListener("abort", () => resolve("hurried"), { once: true });
  });
  const ended = await Promise.race([ending, hurried]);
  if (ended === "hurried") {
    await deps.docker(interruptScript(container), { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
    await Promise.race([ending, deps.wait(INTERRUPT_WAIT_MS)]);
    return false;
  }
  if (ended?.code !== 0) deps.out(`${container}: 止める前の支度を終えられませんでした。止めた後に、続きから再開できるかを確かめてください`);
  return true;
}

/** 1 つのセッションを、支度をしてから（今すぐ止めるなら強制で）止める。支度が失敗しても止める（続きは NDF と Claude Code の記録から始まる） */
async function stopSession(deps: SessionStopDeps, session: RunningSession, opts: StopOptions, report: Report): Promise<void> {
  const names = sessionNames(session.sessionId, deps.machineId);
  const prepared = !isHurried(opts) && (await prepareStop(deps, session, names.container, opts, report));
  if (prepared) await waitGit(deps, names.container, opts, report);
  else {
    const forced = stopScript(names.container, session.repository, true);
    const ended = await deps.docker(forced.args, { timeoutMs: forced.timeoutMs }).catch(() => null);
    if (ended?.code !== 0) deps.out(`${names.container}: 止める前の支度を終えられませんでした。止めた後に、続きから再開できるかを確かめてください`);
  }
  if (isAborted(deps)) return;
  await dockerStop(deps, names.sidecar);
  await dockerStop(deps, names.container);
}

/** 動いているセッションを並べて止め、進みが変わるたびに知らせる */
async function stopSessions(deps: SessionStopDeps, running: readonly RunningSession[], opts: StopOptions): Promise<void> {
  const progress = new Map(running.map(({ sessionId }): [string, SessionProgress] => [sessionId, { session_id: sessionId, step: isHurried(opts) ? "stop" : "settle", git: null, commits: null }]));
  const tell = (): void => opts.onProgress?.([...progress.values()]);
  tell();
  await Promise.all(
    running.map(async (session) => {
      const report: Report = (patch) => {
        const before = progress.get(session.sessionId);
        const next = before === undefined ? undefined : { ...before, ...patch };
        if (next === undefined || JSON.stringify(next) === JSON.stringify(before)) return;
        progress.set(session.sessionId, next);
        tell();
      };
      if (opts.onProgress !== undefined && !isHurried(opts)) {
        // 支度と並べて数える。数え終わる前に push が済んでいれば、古い数なので出さない
        void unpushedCommits(deps, sessionNames(session.sessionId, deps.machineId).container).then((commits) => {
          if (progress.get(session.sessionId)?.step !== "stop") report({ commits });
        });
      }
      await stopSession(deps, session, opts, report);
      progress.delete(session.sessionId);
      tell();
    }),
  );
}

/**
 * 動いているセッションをすべて並べて強制で止め、`deadline` までに止まったと分からなかったものを返す。OS の終了で、常駐に残された時間が短いときに使う。
 * Docker を呼べなければ null（Docker が先に止まった）
 */
export async function forceStopSessions(deps: SessionStopDeps, deadline: Promise<void>): Promise<{ readonly sessions: readonly string[]; readonly left: readonly string[] } | null> {
  const found = await Promise.race([runningSessions(deps), deadline.then(() => null)]);
  if (found === null) return null;
  // 一時停止中のセッションは支度を打てず、次の起動でも再開しないので、Docker の終了に任せる
  const running = found.filter((session) => !session.paused);
  const sessions = running.map((s) => s.sessionId);
  const left = new Set(sessions);
  const stopping = running.map(async (session) => {
    await stopSession(deps, session, { force: true }, () => undefined);
    left.delete(session.sessionId);
  });
  await Promise.race([Promise.all(stopping), deadline]);
  return { sessions, left: [...left] };
}

/** 休ませる印を書く。`running` は、いま動いているセッション（Docker を呼べなければ null） */
async function markStopping(deps: RestDeps, opts: StopOptions, before: StopMark | null, running: readonly RunningSession[]): Promise<StopMark> {
  // 休ませている間にもう一度打ったときは、最初に止めた時刻とどこからを保つ。戻している途中に打ったときは、新しく止め直す
  const kept = before?.phase === "starting" ? null : before;
  // 一時停止は人が動かさないと選んだ状態なので、戻す対象に入れない
  const paused = new Set([...(kept === null ? [] : await readSessionIds(join(deps.dir, PAUSED_FILE))), ...running.flatMap((s) => (s.paused ? [s.sessionId] : []))]);
  await writeSessionIds(join(deps.dir, PAUSED_FILE), [...paused]);
  // 操作せずに止まって（Docker の終了など）まだ再開していないものも、戻す対象に入れる
  const sessions = [...new Set([...(before?.sessions ?? []), ...running.map((s) => s.sessionId), ...(await readRunning(deps.dir))])].filter((id) => !paused.has(id));
  const mark: StopMark = {
    // 終了した後に stop を打っても、常駐は止まったままなので、終了した印のままにする
    kind: opts.kind === "quit" || kept?.kind === "quit" ? "quit" : "rest",
    // 印の無い所からは時刻で始める。1 から数え直すと、前の印を見て押した古い「戻す」が、同じ数になった新しい印に当たる
    generation: before === null ? deps.now() : before.generation + 1,
    stopped_at: kept?.stopped_at ?? new Date(deps.now()).toISOString(),
    from: kept?.from ?? opts.from ?? "pc",
    sessions,
    phase: "stopping",
    left: [],
  };
  await writeStopMark(deps.dir, mark);
  return mark;
}

/** 一時停止中のセッションを、止められるように戻す。戻せなかったものは、一時停止のまま残したと知らせて frozen に分ける */
async function thawAll(deps: RestDeps, running: readonly RunningSession[]): Promise<{ readonly stopping: readonly RunningSession[]; readonly frozen: readonly RunningSession[] }> {
  const thawed = await Promise.all(running.map(async (session) => !session.paused || (await thaw(deps, session.sessionId))));
  const frozen = running.filter((_, at) => thawed[at] !== true);
  for (const { sessionId } of frozen) deps.out(`${sessionNames(sessionId, deps.machineId).container}: 一時停止から戻せなかったため、一時停止のまま残しました`);
  return { stopping: running.filter((_, at) => thawed[at] === true), frozen };
}

/** 止まったことを確かめ、動いているものの名前を返す（Docker を呼べなければ null）。残れば、止め直してもう一度見る。一時停止のまま残したものは、凍ったまま止めない */
async function confirmStopped(deps: RestDeps, frozen: readonly RunningSession[]): Promise<string[] | null> {
  const left = await stillRunning(deps);
  if (left === null || left.length === 0) return left;
  const kept = new Set(
    frozen.flatMap(({ sessionId }) => {
      const { container, sidecar } = sessionNames(sessionId, deps.machineId);
      return [container, sidecar];
    }),
  );
  for (const name of left) if (!kept.has(name)) await dockerStop(deps, name);
  return await stillRunning(deps);
}

/** 止まったかを確かめた結果を知らせ、終了コードを返す */
function reportStopped(deps: RestDeps, command: string, left: readonly string[] | null): number {
  if (left === null) {
    deps.out(`Docker を呼べなくなったため、コンテナが止まったかを確かめられませんでした。Docker を起動してから、もう一度 ${command} を実行してください`);
    return 1;
  }
  if (left.length > 0) {
    deps.out(`止まらなかったコンテナがあります: ${left.join(", ")}。もう一度 ${command} を実行してください`);
    return 1;
  }
  deps.out("安全に止まりました。戻すには start を実行してください");
  return 0;
}

/**
 * `stop`: このPC を休ませる。印を書いて新しい着手を断り、動いているセッションをすべて並べて止め、収集コンテナを止め、
 * nd-factory のコンテナが 1 つも動いていないことを確かめてから「安全に止まりました」と出す。`force` は今すぐ止める（区切りと Git の書き込みを待たない）。
 * 何度打っても、前の印で止めたセッションは戻す対象に残る。`kind` が quit（終了する）でも、止める順は同じである。
 * 常駐が止まる合図（signal）を受けたら、止めている途中の印を残して終わる
 */
export async function stopMachine(deps: RestDeps, opts: StopOptions): Promise<number> {
  const command = opts.kind === "quit" ? "quit" : "stop";
  const before = await readStopMark(deps.dir);
  const running = await runningSessions(deps);
  // 止め始める前に印を書く。これで、止めている間に届いた始める指示を断る
  const mark = await markStopping(deps, opts, before, running ?? []);
  if (running === null) {
    deps.out(`Docker を呼べないため、コンテナが止まったかを確かめられません。Docker を起動してから、もう一度 ${command} を実行してください（休ませる印は残したので、新しいセッションは始めません）`);
    return 1;
  }
  if (running.length > 0) deps.out(`${running.length} 個のセッションを${opts.force ? "今すぐ" : "、区切りまで進めてから"}止めています`);
  const { stopping, frozen } = await thawAll(deps, running);
  if (isAborted(deps)) return 1;
  await stopSessions(deps, stopping, opts);
  if (isAborted(deps)) return 1;
  await waitForCarries(deps, stopping.map((s) => s.sessionId));
  if (isAborted(deps)) return 1;
  // 検証環境は、セッションの後に止める。データは残る。止まった理由は、常駐が受付の無いことから PC の停止とみて残す
  const tailscale = deps.tailscale ?? createTailscaleRunner(process.env);
  for (const { name, serve } of await readLocalEnvRecords(deps.dir)) {
    await removeContainers(deps.docker, name).catch(() => deps.out(`検証環境 ${name} を止められませんでした`));
    // 終了した後は常駐が起きないので、ここで外す。覚え書きは、常駐が次に様子を見るときに直す
    if (serve !== null && !(await dropServe(tailscale, serve))) deps.out(`検証環境 ${name} の Tailscale の serve を外せませんでした。次に nd ランタイムが起きたときに、もう一度外します`);
  }
  await dockerStop(deps, deps.collectorName);

  const left = await confirmStopped(deps, frozen);
  if (isAborted(deps)) return 1;
  await writeStopMark(deps.dir, { ...mark, generation: mark.generation + 1, phase: "stopped", left: left ?? [] });
  return reportStopped(deps, command, left);
}

/**
 * `quit`: nd-factory を終了する。休ませるのと同じに止めて止まったことを確かめてから、常駐サービスを止め、PC の起動で起きないようにする。
 * 止まったと確かめられなければ、常駐は止めない（動いているコンテナを見る者がいなくなる）
 */
export async function quitMachine(deps: PcStopDeps, opts: { force: boolean }): Promise<number> {
  const stopped = await stopMachine(deps, { force: opts.force, kind: "quit" });
  if (stopped !== 0) {
    deps.out("常駐サービスは、まだ止めていません");
    return stopped;
  }
  if (!(await deps.disableService())) return 1;
  deps.out("nd-factory を終了しました。PC を起動し直しても、常駐サービスは起動しません");
  return 0;
}

/** 常駐が、フロントからの終了の残りを任せるコマンドの名前 */
export const QUIT_COMMAND = "quit-service";
/** 終了の残りを行うプロセスを、常駐の終了に巻き込まれないように起こす */
export const spawnQuit = ({ execPath, scriptPath }: Pick<Io, "execPath" | "scriptPath">): void => spawnApart(execPath, [scriptPath, QUIT_COMMAND]);

/**
 * フロントからの終了の残り。常駐が止め終えて終わる前に起こす別のプロセスで、PC で打つ `quit` と同じ `quitMachine` を通す。
 * 起きるまでに PC で戻していれば、何もしない。常駐がいないので、失敗は PC の OS の通知で知らせる
 */
export async function finishQuit(deps: PcStopDeps, notify: (title: string, body: string) => Promise<unknown>): Promise<number> {
  const mark = await readStopMark(deps.dir).catch(() => null);
  if (mark?.kind !== "quit" || mark.phase !== "stopped") return 0;
  const code = await quitMachine(deps, { force: false });
  if (code !== 0) await notify("nd-factory", "nd-factory の終了を終えられませんでした。常駐サービスが残っています。ターミナルで nd-runtime quit を実行してください");
  return code;
}

/**
 * `start`: 休ませた PC を戻す。終了した PC では、先に常駐サービスを戻して起こす。収集コンテナを起こし、印を「戻している途中」（starting）に書き換えて始める指示を受けるようにする。
 * 止めたセッションの再開は、常駐が次のハートビートで印の写しを送り、サーバーが再開の照らし（席・プロジェクト・使用するチーム）を通して指示する。
 * 休ませる前から止まっていたものは印に無いので起きない。サーバーが受けたら（応答の stop_seen）、常駐が印を消す。止めたセッションが無ければすぐ消す
 */
export async function startMachine(deps: Omit<PcStopDeps, "disableService">): Promise<number> {
  // 壊れた印は、どのセッションを止めたかが分からないだけで、戻すことはできる。終了したのかも分からないので、常駐サービスも戻す
  const mark: StopMark | null = await readStopMark(deps.dir).catch(() => ({ kind: "quit", generation: 1, stopped_at: new Date(deps.now()).toISOString(), from: "pc", sessions: [], phase: "stopped", left: [] }));
  if (mark === null) {
    deps.out("このPC は休ませていません");
    return 0;
  }
  if ((await readDetachRecord(deps.dir))?.stage === "removing" && (await lockOwnerAlive(deps.dir, DETACH_LOCK))) {
    deps.out("フロントからの切り離しで、もう削除を始めています。戻せません");
    return 1;
  }
  // 切り離しを取りやめる。前に選んだ答えを、次の切り離しに使わない
  await removeDetachRecord(deps.dir);
  if (mark.kind === "quit" && !(await deps.enableService())) return 1;
  const collector = await deps.docker(["container", "inspect", "--format", "{{.State.Running}}", deps.collectorName], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  if (collector?.code === 0 && collector.stdout.trim() !== "true" && !(await deps.reserveReady())) {
    deps.out("PC のディスクの空き容量（予備タンク）を確保できていないため、確保が終わってからコンテナを起動します");
  } else if (collector?.code === 0 && collector.stdout.trim() !== "true") {
    const started = await deps.docker(["start", deps.collectorName], { timeoutMs: DOCKER_STOP_MS }).catch(() => null);
    if (started?.code !== 0) {
      deps.out("収集コンテナを起動できませんでした。Docker が動いているかを確かめてから、もう一度 start を実行してください");
      return 1;
    }
  }
  if (mark.sessions.length === 0) {
    await rm(join(deps.dir, STOP_FILE), { force: true });
    deps.out("戻しました。新しいセッションを始められます");
    return 0;
  }
  await writeStopMark(deps.dir, { ...mark, generation: mark.generation + 1, phase: "starting", left: [] });
  deps.out(`戻しました。休ませる前に動いていた ${mark.sessions.length} 個のセッションは、サーバーに接続すると再開します（休ませる前から止まっていたものは起こしません）:`);
  for (const id of mark.sessions) deps.out(`  ${id}`);
  return 0;
}

/** フロントから受けた、止める指示の 1 回分。isTakable は、受けたとサーバーへ返してよいか */
type StopRun = { readonly kind: "rest" | "quit"; orderId: string | undefined; readonly hurry: AbortController; isTakable: boolean };

export type StopOrders = {
  /** ハートビートの応答で受けた指示を行い始める。同じ指示は 2 回行わない */
  accept: (order: MachineStopOrder) => void;
  /** 次のハートビートに載せる、受けた指示の ID */
  taken: () => string | undefined;
  /** サーバーがハートビートを受けた。載せた印の写しと、受けた指示の ID を渡す */
  delivered: (body: { readonly stop?: StopMark | undefined; readonly stop_taken?: string | undefined }) => void;
  /** 印の写しに添える進み。止めている途中でなく、失敗もしていなければ null */
  progress: (mark: StopMark | null) => MachineStopProgress | null;
  busy: () => boolean;
  /** 休ませるのと同じ順で止め終えるまで待つ。止めている途中なら、その終わりを待つ。止まったと確かめられたら真 */
  restAll: () => Promise<boolean>;
  /** 常駐が起きたとき、フロントから止めている途中で落ちていれば続ける */
  recover: () => Promise<void>;
};

/**
 * フロントから受けた休ませる・終了する・戻す操作（pc-stop.md の「受け持ち」）。ハートビートを止めずに裏で 1 つずつ行い、進みが変わるたびに `onChange` を呼ぶ。
 * 休ませる・終了する指示は受けた時点の PC に当て、戻す指示は、押したときに見えていた印の世代が今の印と同じときだけ行う。
 * 終了する指示では、止め終えた印をサーバーが受けてから `onQuit` を呼ぶ。常駐サービスを止めるのは、常駐の外のプロセス（finishQuit）である
 */
export function createStopOrders(deps: RestDeps, onChange: () => void, onFailed: (kind: MachineStopOrder["kind"]) => void, onQuit: () => void): StopOrders {
  /** 今の印。読めなければ null（フロントからの指示を当てる先が分からないので、何もしない） */
  const currentMark = async (): Promise<StopMark | null> => await readStopMark(deps.dir).catch(() => null);
  let handled: string | null = null;
  let unsent: string | undefined;
  // 行っているか、行うのを待っている止める指示。止めている途中に受けた指示（今すぐ止める）は、最後のものと同じ止める順で済ませる
  const runs: StopRun[] = [];
  /** 終了し終えた印がサーバーに届くのを待っている間の、届いたハートビートの受け手 */
  let onDelivered: ((stop: StopMark | undefined) => void) | null = null;
  let sessions: readonly SessionProgress[] = [];
  let failedAt: number | null = null;
  let waiting = 0;
  let tail = Promise.resolve();

  const enqueue = (kind: MachineStopOrder["kind"], work: () => Promise<number>, done: () => void): void => {
    waiting += 1;
    tail = tail.then(async () => {
      const code = await work().catch(() => 1);
      if (code !== 0 && !isAborted(deps)) {
        failedAt = (await currentMark())?.generation ?? null;
        onFailed(kind);
      }
      waiting -= 1;
      done();
      onChange();
    });
  };
  /** 終了し終えた印がサーバーに届くまで待つ。届けば真、その前に PC で戻したか、常駐が止まるなら偽 */
  const quitDelivered = async (): Promise<boolean> =>
    await new Promise<boolean>((resolve) => {
      onDelivered = (stop) => {
        void currentMark().then((mark) => {
          if (mark?.kind !== "quit" || mark.phase !== "stopped") resolve(false);
          else if (stop?.generation === mark.generation && unsent === undefined) resolve(true);
        });
      };
      deps.signal?.addEventListener("abort", () => resolve(false), { once: true });
      if (isAborted(deps)) resolve(false);
    });
  const stop = (kind: StopRun["kind"], force: boolean, orderId?: string): void => {
    const run: StopRun = { kind, orderId, hurry: new AbortController(), isTakable: kind === "rest" };
    runs.push(run);
    const take = (): void => {
      unsent = run.orderId ?? unsent;
    };
    const onProgress = (next: readonly SessionProgress[]): void => {
      sessions = next;
      // 印を書いた後に知らせる。先に知らせると、休ませていない写しと一緒に指示が消え、フロントが一瞬元に戻る。
      // 終了する指示は、止め終えるまで受けたと返さない。途中で常駐が落ちても、サーバーがもう一度渡す
      if (run.isTakable) take();
      onChange();
    };
    enqueue(
      kind,
      async () => {
        const code = await stopMachine(deps, { force, kind, from: "front", hurry: run.hurry.signal, onProgress });
        if (kind === "rest" || code !== 0) return code;
        run.isTakable = true;
        take();
        onChange();
        if (await quitDelivered()) onQuit();
        return 0;
      },
      () => {
        runs.splice(runs.indexOf(run), 1);
        sessions = [];
        take();
      },
    );
  };
  const start = async (generation: number): Promise<number> => {
    const mark = await currentMark();
    // 終了した PC は PC の start で戻す。ここで戻すのは休ませた PC だけなので、常駐サービスは戻さない
    return mark?.kind === "rest" && mark.generation === generation && mark.phase === "stopped" ? await startMachine({ ...deps, enableService: async () => true }) : 0;
  };

  return {
    accept: (order) => {
      if (order.order_id === handled) return;
      handled = order.order_id;
      if (order.kind === "start") {
        enqueue("start", async () => await start(order.generation), () => {
          unsent = order.order_id;
        });
        return;
      }
      if (order.force) for (const { hurry } of runs) hurry.abort();
      const last = runs.at(-1);
      // 休ませている途中の終了するは、休ませ終えてから続けて行う。終了している途中の休ませるは、弱めずに終了するへまとめる
      if (last === undefined || (last.kind === "rest" && order.kind === "quit")) {
        stop(order.kind, order.force, order.order_id);
        return;
      }
      last.orderId = order.order_id;
      if (last.isTakable) unsent = order.order_id;
      onChange();
    },
    taken: () => unsent,
    delivered: (body) => {
      if (unsent === body.stop_taken) unsent = undefined;
      onDelivered?.(body.stop);
    },
    progress: (mark) => {
      const failed = mark !== null && mark.generation === failedAt;
      return mark !== null && (runs.length > 0 || failed) ? { sessions: [...sessions], failed } : null;
    },
    busy: () => waiting > 0,
    restAll: async () => {
      if (runs.length === 0) stop("rest", false);
      await tail;
      const mark = await currentMark();
      return mark?.phase === "stopped" && mark.left.length === 0 && mark.generation !== failedAt;
    },
    recover: async () => {
      const mark = await currentMark();
      if (mark !== null && mark.kind !== "detach" && mark.phase === "stopping" && mark.from === "front") stop(mark.kind, false);
    },
  };
}
