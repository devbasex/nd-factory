import { rm } from "node:fs/promises";
import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { type MachineStopMark, machineStopMark } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { LABEL, REPOSITORY_LABEL, sessionNames, stopScript } from "./session-containers.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// PC を休ませる（`stop`）・nd-factory を終了する（`quit`）・戻す（`start`）。docs/nd-factory/pc-stop.md の「安全に止める順」「止めた印」「戻す」。
// 止める順は PC の側だけで行い、サーバーに届かなくても止められる。止めた印（stop.json）が正本で、印がある間は始める指示を行わない。
// 触れるのは、このPC の登録のラベルが付いたセッションのコンテナと、決まった名前の収集コンテナだけ

export const STOP_FILE = "stop.json";
/** 常駐が最後に見た、動いているセッション（`["ses_…"]`）。常駐も Docker も突然止まりうるので、次に見られたときに止まったものを見分けるために残す（interruptions.ts） */
const RUNNING_FILE = "running-sessions.json";
/** Git の書き込みが終わるのを待つ上限。過ぎても待ち続け、待っているものを出す（`--now` で待たずに止められる） */
const GIT_WAIT_MS = 10 * 60_000;
/** Git のプロセスを見直す間隔 */
const GIT_POLL_MS = 2_000;
/** 上限を過ぎた後に、待っているものを出し直す間隔 */
const GIT_NOTICE_MS = 60_000;
/** `docker stop` の待つ長さ（コンテナに与える 10 秒と、Docker の応答の分） */
const DOCKER_STOP_MS = 60_000;
const DOCKER_SHORT_MS = 30_000;

export type StopMark = MachineStopMark;

/** 止めた印を読む。無ければ null。形が違えば投げる（読めない印を「無い」とみなすと、休ませた PC が動き出す） */
export async function readStopMark(dir: string): Promise<StopMark | null> {
  const text = await readTextOrNull(join(dir, STOP_FILE));
  return text === null ? null : machineStopMark.parse(JSON.parse(text));
}

const runningRecord = z.array(idOf("ses"));

/** 最後に見た、動いているセッション。無いか読めなければ空（分からないものは起こさない） */
export async function readRunning(dir: string): Promise<string[]> {
  try {
    return runningRecord.parse(JSON.parse((await readTextOrNull(join(dir, RUNNING_FILE))) ?? "[]"));
  } catch {
    return [];
  }
}

/** 動いているセッションを残す。変わらなければ書かない */
export async function writeRunning(dir: string, sessions: readonly string[]): Promise<void> {
  const text = `${JSON.stringify([...sessions].sort())}\n`;
  const path = join(dir, RUNNING_FILE);
  if (((await readTextOrNull(path)) ?? "[]\n") !== text) await writeFileAtomic(path, text, 0o600);
}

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
  /** 予備タンクを確かめてあるか。無い間は、戻すときに収集コンテナを起こさず、常駐が予備タンクを作ってから起こす（disk-space.md の「予備タンクが無い間」） */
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
};

/** セッションの ID の形（ラベルの値が違う形なら、このPC のセッションとみなさない） */
const SESSION_ID = /^ses_[0-9a-f-]{36}$/;

type RunningSession = { readonly sessionId: string; readonly repository: string };

/** セッションを止めるのに使う部品。常駐も、OS の終了のときに使う（forceStopSessions） */
export type SessionStopDeps = Pick<PcStopDeps, "machineId" | "docker" | "out" | "now" | "wait" | "gitWaitMs">;

/** このPC のラベルの付いた、動いているセッションのコンテナ。Docker を呼べなければ null */
async function runningSessions(deps: SessionStopDeps): Promise<RunningSession[] | null> {
  const listed = await deps
    .docker(["ps", "--filter", `label=${LABEL}.machine=${deps.machineId}`, "--filter", `label=${LABEL}.role=session`, "--filter", "status=running", "--format", `{{.Label "${LABEL}.session"}} {{.Label "${REPOSITORY_LABEL}"}}`], { timeoutMs: DOCKER_SHORT_MS })
    .catch(() => null);
  if (listed === null || listed.code !== 0) return null;
  return listed.stdout.split("\n").flatMap((line) => {
    const [sessionId = "", repository = ""] = line.trim().split(" ");
    return SESSION_ID.test(sessionId) ? [{ sessionId, repository }] : [];
  });
}

/** このPC の nd-factory のコンテナのうち、まだ動いているものの名前（収集コンテナを含む）。Docker を呼べなければ null */
async function stillRunning(deps: PcStopDeps): Promise<string[] | null> {
  const listed = await deps.docker(["ps", "--filter", `label=${LABEL}.machine=${deps.machineId}`, "--format", "{{.Names}}"], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  if (listed === null || listed.code !== 0) return null;
  const names = listed.stdout.split("\n").map((line) => line.trim()).filter((name) => name !== "");
  const collector = await deps.docker(["container", "inspect", "--format", "{{.State.Running}}", deps.collectorName], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  return collector?.code === 0 && collector.stdout.trim() === "true" ? [...names, deps.collectorName] : names;
}

/** コンテナの中で `git` のプロセスが動いているか。調べられなければ（pgrep が無い・コンテナが止まった）偽 */
async function gitRunning(deps: SessionStopDeps, container: string): Promise<boolean> {
  const found = await deps.docker(["exec", container, "pgrep", "-x", "git"], { timeoutMs: DOCKER_SHORT_MS }).catch(() => null);
  return found?.code === 0;
}

/**
 * Git の書き込み（マージ・push・rebase・記録のコミット）が終わるまで待つ。上限を過ぎても止めずに待ち続け、待っているものを出す。
 * 書き込みの途中で `docker stop` を打つと、リポジトリが壊れうる（#1715）
 */
async function waitGit(deps: SessionStopDeps, container: string): Promise<void> {
  const limit = deps.now() + (deps.gitWaitMs ?? GIT_WAIT_MS);
  let noticeAt = limit;
  while (await gitRunning(deps, container)) {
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

/** 1 つのセッションを、支度をしてから（`force` なら強制で）止める。支度が失敗しても止める（続きは NDF と Claude Code の記録から始まる） */
async function stopSession(deps: SessionStopDeps, session: RunningSession, force: boolean): Promise<void> {
  const names = sessionNames(session.sessionId, deps.machineId);
  const stopping = stopScript(names.container, session.repository, force);
  const ended = await deps.docker(stopping.args, { timeoutMs: stopping.timeoutMs }).catch(() => null);
  if (ended?.code !== 0) deps.out(`${names.container}: 止める前の支度を終えられませんでした。止めた後に、続きから再開できるかを確かめてください`);
  if (!force) await waitGit(deps, names.container);
  await dockerStop(deps, names.sidecar);
  await dockerStop(deps, names.container);
}

/**
 * 動いているセッションをすべて並べて強制で止め、`deadline` までに止まったと分からなかったものを返す。OS の終了で、常駐に残された時間が短いときに使う。
 * Docker を呼べなければ null（Docker が先に止まった）
 */
export async function forceStopSessions(deps: SessionStopDeps, deadline: Promise<void>): Promise<{ readonly sessions: readonly string[]; readonly left: readonly string[] } | null> {
  const running = await Promise.race([runningSessions(deps), deadline.then(() => null)]);
  if (running === null) return null;
  const sessions = running.map((s) => s.sessionId);
  const left = new Set(sessions);
  const stopping = running.map(async (session) => {
    await stopSession(deps, session, true);
    left.delete(session.sessionId);
  });
  await Promise.race([Promise.all(stopping), deadline]);
  return { sessions, left: [...left] };
}

/**
 * `stop`: このPC を休ませる。印を書いて新しい着手を断り、動いているセッションをすべて並べて止め、収集コンテナを止め、
 * nd-factory のコンテナが 1 つも動いていないことを確かめてから「安全に止まりました」と出す。`force` は今すぐ止める（区切りと Git の書き込みを待たない）。
 * 何度打っても、前の印で止めたセッションは戻す対象に残る。`kind` が quit（終了する）でも、止める順は同じである
 */
export async function stopMachine(deps: PcStopDeps, opts: { force: boolean; kind?: "rest" | "quit" }): Promise<number> {
  const command = opts.kind === "quit" ? "quit" : "stop";
  const before = await readStopMark(deps.dir);
  const running = await runningSessions(deps);
  // 操作せずに止まって（Docker の終了など）まだ再開していないものも、戻す対象に入れる
  const sessions = [...new Set([...(before?.sessions ?? []), ...(running ?? []).map((s) => s.sessionId), ...(await readRunning(deps.dir))])];
  // 休ませている間にもう一度打ったときは、最初に止めた時刻とどこからを保つ。戻している途中に打ったときは、新しく止め直す
  const kept = before?.phase === "starting" ? null : before;
  // 終了した後に stop を打っても、常駐は止まったままなので、終了した印のままにする
  const mark: StopMark = { kind: opts.kind === "quit" || kept?.kind === "quit" ? "quit" : "rest", generation: (before?.generation ?? 0) + 1, stopped_at: kept?.stopped_at ?? new Date(deps.now()).toISOString(), from: kept?.from ?? "pc", sessions, phase: "stopping", left: [] };
  // 止め始める前に印を書く。これで、止めている間に届いた始める指示を断る
  await writeStopMark(deps.dir, mark);
  if (running === null) {
    deps.out(`Docker を呼べないため、コンテナが止まったかを確かめられません。Docker を起動してから、もう一度 ${command} を実行してください（休ませる印は残したので、新しいセッションは始めません）`);
    return 1;
  }
  if (running.length > 0) deps.out(`${running.length} 個のセッションを${opts.force ? "今すぐ" : "、区切りまで進めてから"}止めています`);
  await Promise.all(running.map((session) => stopSession(deps, session, opts.force)));
  await dockerStop(deps, deps.collectorName);

  // 止まったことを確かめる。動いているものが残れば、止め直してもう一度見る
  let left = await stillRunning(deps);
  if (left !== null && left.length > 0) {
    for (const name of left) await dockerStop(deps, name);
    left = await stillRunning(deps);
  }
  await writeStopMark(deps.dir, { ...mark, generation: mark.generation + 1, phase: "stopped", left: left ?? [] });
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

/**
 * `start`: 休ませた PC を戻す。終了した PC では、先に常駐サービスを戻して起こす。収集コンテナを起こし、印を「戻している途中」（starting）に書き換えて始める指示を受けるようにする。
 * 止めたセッションの再開は、常駐が次のハートビートで印の写しを送り、サーバーが再開の照らし（席・プロジェクト・使用するチーム）を通して指示する。
 * 休ませる前から止まっていたものは印に無いので起きない。サーバーが受けたら（応答の stop_seen）、常駐が印を消す。止めたセッションが無ければすぐ消す
 */
export async function startMachine(deps: PcStopDeps): Promise<number> {
  // 壊れた印は、どのセッションを止めたかが分からないだけで、戻すことはできる。終了したのかも分からないので、常駐サービスも戻す
  const mark: StopMark | null = await readStopMark(deps.dir).catch(() => ({ kind: "quit", generation: 1, stopped_at: new Date(deps.now()).toISOString(), from: "pc", sessions: [], phase: "stopped", left: [] }));
  if (mark === null) {
    deps.out("このPC は休ませていません");
    return 0;
  }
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
