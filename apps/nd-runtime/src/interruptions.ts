import type { HeartbeatContainers, HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { BROKEN_REPOSITORIES_MAX, BROKEN_REPOSITORY_NAME_MAX, SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "./command.ts";
import type { LogWriter } from "./logs.ts";
import { forceStopSessions, isMachineStopped, readRunning, readStopMark, type SessionStopDeps, settleStart, type StopMark, writeRunning } from "./pc-stops.ts";
import { containerImage, LABEL, sessionNames } from "./session-containers.ts";

// 操作せずに止まるとき（docs/nd-factory/pc-stop.md の「操作せずに止まるとき」）。OS の終了・Docker の終了・突然の停止のどれも、
// 「最後に見た、動いていたセッション」（running-sessions.json）と、次に Docker を見られたときに動いているセッションの差で見分ける。
// 差があれば、作業場所の Git を確かめてから、サーバーに再開を頼む（休ませた PC を戻すときと同じ、starting の写し）。Docker は起こさない

/** Git の確かめを待つ上限。大きなリポジトリでも、再開をこれより遅らせない */
const CHECK_MS = 5 * 60_000;
const SHORT_MS = 30_000;
const WORK = "/work";

/**
 * 作業場所 $1 の clone ごとに、履歴のつながりと、書き込みの途中で残ったロックを見る。壊れていれば「broken: <場所>」を、見終えたら「checked: <途切れた実行の数>」を出す。
 * 前の版のイメージの session.sh には無い手順なので、手順の文をここから渡す。リポジトリの設定が指すコマンドは動かさない
 */
export const CHECK_SCRIPT = `
work=$1
export GIT_OPTIONAL_LOCKS=0
while IFS= read -r -d '' gitdir; do
  repo=\${gitdir%/.git}
  if [ -z "$(find "$gitdir" -path "$gitdir/objects" -prune -o -name index.lock -print)" ] &&
    git -c safe.directory='*' -c core.fsmonitor=false -c core.hooksPath=/dev/null --git-dir="$gitdir" fsck --connectivity-only --no-reflogs --no-dangling --no-progress > /dev/null 2>&1; then continue; fi
  printf 'broken: %s\\n' "\${repo#"$work"/}"
done < <(find "$work" -path "$work/.nd" -prune -o -path '*/node_modules' -prune -o -name .git -type d -print0)
echo "checked: $(cat "$work/.nd/runs-stopping" 2> /dev/null | wc -l | tr -d ' ')"
`;

export type InterruptionDeps = {
  dir: string;
  machineId: string;
  /** 確かめの一時のコンテナを動かす `docker`（予備タンクの判定を通すもの） */
  docker: CommandRunner;
  /** OS の終了のときに、セッションを止める部品 */
  stop: SessionStopDeps;
  now: () => number;
  /** 確かめが済み、ハートビートで再開を頼めるようになった */
  onChecked: () => void;
  logger: Pick<LogWriter, "info" | "warn">;
};

type StopRemaining = Pick<HeartbeatRequest, "stop_sessions_remaining" | "broken_repositories_remaining">;

export type Interruptions = {
  /** Docker を呼べなかった。次に見られたときに、止まったセッションを探す */
  dockerLost(): void;
  /** 満杯からの復旧で、止まる前に動いていたセッション。確かめた後の再開は `resume_sessions` で頼むので、写しには壊れていたものだけを載せる */
  add(sessionIds: readonly string[]): void;
  /** `add` したもののうち、確かめが済んで壊れておらず、`resume_sessions` で頼んでよいもの */
  checkedOf(sessionIds: readonly string[]): string[];
  /** サーバーが `resume_sessions` を済ませた（応答の resumes_settled） */
  resumed(sessionIds: readonly string[]): void;
  /** 人が止めるか消すセッション。止まっても再開しない。始める指示を受けたら、また数える */
  instructed(instructions: readonly { readonly session_id: string; readonly kind: string }[]): void;
  /** ハートビートに載せる印の写し。休ませた印があればそのまま、起こすセッションがあれば、確かめを済ませてから starting の写しにする。無ければ null */
  copy(reading: HeartbeatContainers | undefined): Promise<StopMark | null>;
  /** 最後の `copy` の写しを上限で切って載せなかった残りの数。写しの外に載せる（前の版の API は、写しの中の知らない項目を断る）。切っていなければ空 */
  remaining(): StopRemaining;
  /** サーバーが、送った写しの再開を受けた（応答の stop_seen）。印か写しを消し、次のハートビートで知らせる必要があれば真 */
  settled(seen: number): Promise<boolean>;
  /** OS が終わる。動いているセッションを `deadline` までに強制で止める。利用者が休ませていれば何もしない */
  osEnding(deadline: Promise<void>): Promise<void>;
};

/** 壊れていたリポジトリと、上限で切って載せなかった残りの数 */
type Broken = { readonly repositories: readonly string[]; readonly remaining: number };
const SOUND: Broken = { repositories: [], remaining: 0 };

/** 作業場所を読むだけの、ログインもネットワークも無い一時のコンテナで確かめる。確かめられなければ、記録に残して壊れていないとみなす（再開を止め続けない） */
async function brokenRepositories({ docker, logger, machineId }: InterruptionDeps, sessionId: string): Promise<Broken> {
  const names = sessionNames(sessionId, machineId);
  const image = await containerImage(docker, names.container, SHORT_MS);
  const result = image === null ? null : await docker(["run", "--rm", "--init", "--label", `${LABEL}.machine=${machineId}`, "--label", `${LABEL}.role=check`, "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--network", "none", "--mount", `type=volume,src=${names.work},dst=${WORK},readonly`, image, "bash", "-c", CHECK_SCRIPT, "bash", WORK], { timeoutMs: CHECK_MS }).catch(() => null);
  const lines = result?.code === 0 ? result.stdout.split("\n") : [];
  const done = lines.find((line) => line.startsWith("checked: "));
  if (done === undefined) {
    logger.warn("session_check_failed", { session_id: sessionId });
    return SOUND;
  }
  const broken = lines.flatMap((line) => (line.startsWith("broken: ") ? [line.slice("broken: ".length, "broken: ".length + BROKEN_REPOSITORY_NAME_MAX)] : []));
  logger.info("session_checked", { session_id: sessionId, broken: broken.length, runs: Number(done.slice("checked: ".length)) });
  const repositories = broken.slice(0, BROKEN_REPOSITORIES_MAX);
  return { repositories, remaining: broken.length - repositories.length };
}

/** 止まったセッションの作業場所の確かめと、その結果 */
function createChecks(deps: InterruptionDeps) {
  /** 確かめたセッションと、壊れていたリポジトリ */
  const checked = new Map<string, Broken>();
  let checking = false;
  return {
    /** 確かめを始める。前の確かめが済んでいなければ何もしない */
    start: async (sessionIds: readonly string[]): Promise<void> => {
      if (checking) return;
      checking = true;
      await Promise.all(sessionIds.map(async (id) => checked.set(id, await brokenRepositories(deps, id))));
      checking = false;
      deps.onChecked();
    },
    /** 壊れていたリポジトリ。まだ確かめていなければ undefined */
    brokenOf: (sessionId: string): Broken | undefined => checked.get(sessionId),
    forget: (sessionId: string): void => void checked.delete(sessionId),
    clear: (): void => checked.clear(),
  };
}

type Checks = ReturnType<typeof createChecks>;

/** 操作せずに止まったセッションと、動いていた記録（running-sessions.json） */
function createLostSessions(dir: string, checks: Checks) {
  /** Docker を見られない間があった。起動の後の最初の回も、前の常駐がどう終わったか分からないので真 */
  let missed = true;
  const lost = new Set<string>();
  /** lost のうち、満杯からの復旧で止まったもの */
  const fromFull = new Set<string>();
  const stoppedByUser = new Set<string>();

  const record = (sessionIds: Iterable<string>): Promise<void> => writeRunning(dir, [...new Set(sessionIds)].filter((id) => !stoppedByUser.has(id)));

  /** 止まったセッションとして追うのをやめる */
  const forget = (sessionId: string): void => {
    lost.delete(sessionId);
    fromFull.delete(sessionId);
    checks.forget(sessionId);
  };

  return {
    forget,
    ids: (): readonly string[] => [...lost],
    isFromFull: (sessionId: string): boolean => fromFull.has(sessionId),
    missed: (): void => {
      missed = true;
    },
    addFromFull: (sessionIds: readonly string[]): void => {
      for (const id of sessionIds) {
        lost.add(id);
        fromFull.add(id);
      }
    },
    instructed: (instructions: Parameters<Interruptions["instructed"]>[0]): void => {
      for (const { session_id, kind } of instructions) {
        if (kind === "start") stoppedByUser.delete(session_id);
        if (kind !== "stop" && kind !== "delete") continue;
        stoppedByUser.add(session_id);
        forget(session_id);
      }
    },
    /** 利用者が休ませた。追っていたものと、動いていた記録を消す */
    clear: async (): Promise<void> => {
      lost.clear();
      fromFull.clear();
      checks.clear();
      await writeRunning(dir, []);
    },
    /** 見られない間に止まったものを足し、動いているものと消えたものを外して、動いていた記録を書き直す。動いているセッションを返す */
    track: async (sessions: NonNullable<HeartbeatContainers["sessions"]>, mark: StopMark | null): Promise<ReadonlySet<string>> => {
      if (missed) for (const id of await readRunning(dir)) lost.add(id);
      missed = false;
      const running = new Set(sessions.flatMap((s) => (s.state === "running" ? [s.session_id] : [])));
      // 一時停止中のセッションは止まっていない。人が動かさないと選んだので、止まっても再開しない
      for (const { session_id, state } of sessions) if (state !== "stopped") forget(session_id);
      // 復旧の間に消えたコンテナは、再開を頼まない。戻している途中の印にあるものは、印の写しで頼む
      const present = new Set<string>(sessions.map((s) => s.session_id));
      for (const id of [...fromFull]) {
        if (!present.has(id)) forget(id);
        else if (mark?.sessions.some((marked) => marked === id) === true) fromFull.delete(id);
      }
      await record([...running, ...lost]);
      return running;
    },
    /** OS の終了で止めたセッションを、動いていた記録に足す */
    recordStopped: async (sessionIds: readonly string[]): Promise<void> => record([...(await readRunning(dir)), ...sessionIds]),
  };
}

export function createInterruptions(deps: InterruptionDeps): Interruptions {
  const { dir, logger } = deps;
  const checks = createChecks(deps);
  const lost = createLostSessions(dir, checks);
  let ending = false;
  /** 最後に送った starting の写し */
  let sent: StopMark | null = null;
  let remaining: StopRemaining = {};

  /** 起こすセッションを載せた starting の写し。まだ確かめていないものがあれば、確かめを始めて null。起こすものが無ければ印のまま */
  const startingCopy = (mark: StopMark | null, running: ReadonlySet<string>): StopMark | null => {
    const all = [...new Set([...(mark?.sessions ?? []), ...lost.ids()])];
    const wanted = all.slice(0, SESSION_CONTAINERS_MAX);
    const sessionsRemaining = all.length - wanted.length;
    if (wanted.length === 0) return mark;
    const unchecked = wanted.filter((id) => !running.has(id) && checks.brokenOf(id) === undefined);
    if (unchecked.length > 0) {
      void checks.start(unchecked);
      return null;
    }
    const broken = wanted.flatMap((session_id) => {
      const { repositories } = checks.brokenOf(session_id) ?? SOUND;
      return repositories.length === 0 ? [] : [{ session_id, repositories: [...repositories] }];
    });
    const brokenRemaining = broken.flatMap(({ session_id }) => {
      const { remaining: unlisted } = checks.brokenOf(session_id) ?? SOUND;
      return unlisted === 0 ? [] : [{ session_id, remaining: unlisted }];
    });
    const sound = wanted.filter((id) => !lost.isFromFull(id) && !broken.some((b) => b.session_id === id));
    // 写しで頼むものが無い（満杯からの復旧の分だけで、壊れていない）
    if (mark === null && sound.length === 0 && broken.length === 0) return null;
    const base = mark ?? { kind: "rest", generation: 1, stopped_at: new Date(deps.now()).toISOString(), from: "os", phase: "starting", left: [] };
    sent = { ...base, sessions: sound, ...(broken.length === 0 ? {} : { broken }) };
    remaining = {
      ...(sessionsRemaining === 0 ? {} : { stop_sessions_remaining: sessionsRemaining }),
      ...(brokenRemaining.length === 0 ? {} : { broken_repositories_remaining: brokenRemaining }),
    };
    return sent;
  };

  return {
    dockerLost: lost.missed,
    add: lost.addFromFull,
    checkedOf: (sessionIds) => sessionIds.filter((id) => lost.isFromFull(id) && checks.brokenOf(id)?.repositories.length === 0),
    resumed: (sessionIds) => {
      for (const id of sessionIds) lost.forget(id);
    },
    instructed: lost.instructed,
    copy: async (reading) => {
      sent = null;
      remaining = {};
      let mark: StopMark | null;
      try {
        mark = await readStopMark(dir);
      } catch {
        // 読めない印は status が出す。休ませている側に倒し、何も起こさない
        return null;
      }
      if (mark !== null && mark.phase !== "starting") {
        // 利用者が止めた。戻すときに起こすのは、印のセッションだけ
        await lost.clear();
        return mark;
      }
      if (reading === undefined || ending) return mark;
      if (reading.sessions === undefined) {
        lost.missed();
        checks.clear();
        return mark;
      }
      // コンテナを起こせない間（予備タンクを確かめる前）は、サーバーも再開しない
      if (reading.state !== "ready") return mark;

      return startingCopy(mark, await lost.track(reading.sessions, mark));
    },
    remaining: () => remaining,
    settled: async (seen) => {
      const removed = await settleStart(dir, seen);
      if (sent?.generation !== seen) return removed;
      for (const id of [...sent.sessions, ...(sent.broken ?? []).map((b) => b.session_id)]) lost.forget(id);
      sent = null;
      return true;
    },
    osEnding: async (deadline) => {
      if (await isMachineStopped(dir)) return;
      // 止めている途中を「動いていない」と記録し直さない。次の起動で、記録のセッションを再開する
      ending = true;
      const stopped = await forceStopSessions(deps.stop, deadline);
      if (stopped === null) return;
      await lost.recordStopped(stopped.sessions);
      logger.info("sessions_stopped_for_os", { count: stopped.sessions.length, left: stopped.left.length });
    },
  };
}
