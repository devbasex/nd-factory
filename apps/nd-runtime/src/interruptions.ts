import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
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
  /** サーバーが、送った写しの再開を受けた（応答の stop_seen）。印か写しを消し、次のハートビートで知らせる必要があれば真 */
  settled(seen: number): Promise<boolean>;
  /** OS が終わる。動いているセッションを `deadline` までに強制で止める。利用者が休ませていれば何もしない */
  osEnding(deadline: Promise<void>): Promise<void>;
};

export function createInterruptions(deps: InterruptionDeps): Interruptions {
  const { dir, docker, logger } = deps;
  /** Docker を見られない間があった。起動の後の最初の回も、前の常駐がどう終わったか分からないので真 */
  let missed = true;
  let ending = false;
  const lost = new Set<string>();
  /** lost のうち、満杯からの復旧で止まったもの */
  const fromFull = new Set<string>();
  const stoppedByUser = new Set<string>();
  /** 確かめたセッションと、壊れていたリポジトリ */
  const checked = new Map<string, readonly string[]>();
  let checking = false;
  /** 最後に送った starting の写し */
  let sent: StopMark | null = null;

  /** 作業場所を読むだけの、ログインもネットワークも無い一時のコンテナで確かめる。確かめられなければ、記録に残して壊れていないとみなす（再開を止め続けない） */
  const brokenRepositories = async (sessionId: string): Promise<string[]> => {
    const names = sessionNames(sessionId, deps.machineId);
    const image = await containerImage(docker, names.container, SHORT_MS);
    const result = image === null ? null : await docker(["run", "--rm", "--init", "--label", `${LABEL}.machine=${deps.machineId}`, "--label", `${LABEL}.role=check`, "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--network", "none", "--mount", `type=volume,src=${names.work},dst=${WORK},readonly`, image, "bash", "-c", CHECK_SCRIPT, "bash", WORK], { timeoutMs: CHECK_MS }).catch(() => null);
    const lines = result?.code === 0 ? result.stdout.split("\n") : [];
    const done = lines.find((line) => line.startsWith("checked: "));
    if (done === undefined) {
      logger.warn("session_check_failed", { session_id: sessionId });
      return [];
    }
    const broken = lines.flatMap((line) => (line.startsWith("broken: ") ? [line.slice("broken: ".length, "broken: ".length + BROKEN_REPOSITORY_NAME_MAX)] : []));
    logger.info("session_checked", { session_id: sessionId, broken: broken.length, runs: Number(done.slice("checked: ".length)) });
    return broken.slice(0, BROKEN_REPOSITORIES_MAX);
  };

  const check = async (sessionIds: readonly string[]): Promise<void> => {
    if (checking) return;
    checking = true;
    await Promise.all(sessionIds.map(async (id) => checked.set(id, await brokenRepositories(id))));
    checking = false;
    deps.onChecked();
  };

  /** 止まったセッションとして追うのをやめる */
  const forget = (sessionId: string): void => {
    lost.delete(sessionId);
    fromFull.delete(sessionId);
    checked.delete(sessionId);
  };

  /** 見られない間に止まったものを足し、動いているものと消えたものを外して、動いていた記録を書き直す。動いているセッションを返す */
  const trackSessions = async (sessions: NonNullable<HeartbeatContainers["sessions"]>, mark: StopMark | null): Promise<ReadonlySet<string>> => {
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
    await writeRunning(dir, [...running, ...lost].filter((id) => !stoppedByUser.has(id)));
    return running;
  };

  /** 起こすセッションを載せた starting の写し。まだ確かめていないものがあれば、確かめを始めて null。起こすものが無ければ印のまま */
  const startingCopy = (mark: StopMark | null, running: ReadonlySet<string>): StopMark | null => {
    const wanted = [...new Set([...(mark?.sessions ?? []), ...lost])].slice(0, SESSION_CONTAINERS_MAX);
    if (wanted.length === 0) return mark;
    const unchecked = wanted.filter((id) => !running.has(id) && !checked.has(id));
    if (unchecked.length > 0) {
      void check(unchecked);
      return null;
    }
    const broken = wanted.flatMap((session_id) => {
      const repositories = [...(checked.get(session_id) ?? [])];
      return repositories.length === 0 ? [] : [{ session_id, repositories }];
    });
    const sound = wanted.filter((id) => !fromFull.has(id) && !broken.some((b) => b.session_id === id));
    // 写しで頼むものが無い（満杯からの復旧の分だけで、壊れていない）
    if (mark === null && sound.length === 0 && broken.length === 0) return null;
    const base = mark ?? { kind: "rest", generation: 1, stopped_at: new Date(deps.now()).toISOString(), from: "os", phase: "starting", left: [] };
    sent = { ...base, sessions: sound, ...(broken.length === 0 ? {} : { broken }) };
    return sent;
  };

  return {
    dockerLost: () => {
      missed = true;
    },
    add: (sessionIds) => {
      for (const id of sessionIds) {
        lost.add(id);
        fromFull.add(id);
      }
    },
    checkedOf: (sessionIds) => sessionIds.filter((id) => fromFull.has(id) && checked.get(id)?.length === 0),
    resumed: (sessionIds) => {
      for (const id of sessionIds) forget(id);
    },
    instructed: (instructions) => {
      for (const { session_id, kind } of instructions) {
        if (kind === "start") stoppedByUser.delete(session_id);
        if (kind !== "stop" && kind !== "delete") continue;
        stoppedByUser.add(session_id);
        forget(session_id);
      }
    },
    copy: async (reading) => {
      sent = null;
      let mark: StopMark | null;
      try {
        mark = await readStopMark(dir);
      } catch {
        // 読めない印は status が出す。休ませている側に倒し、何も起こさない
        return null;
      }
      if (mark !== null && mark.phase !== "starting") {
        // 利用者が止めた。戻すときに起こすのは、印のセッションだけ
        lost.clear();
        fromFull.clear();
        checked.clear();
        await writeRunning(dir, []);
        return mark;
      }
      if (reading === undefined || ending) return mark;
      if (reading.sessions === undefined) {
        missed = true;
        checked.clear();
        return mark;
      }
      // コンテナを起こせない間（予備タンクを確かめる前）は、サーバーも再開しない
      if (reading.state !== "ready") return mark;

      return startingCopy(mark, await trackSessions(reading.sessions, mark));
    },
    settled: async (seen) => {
      const removed = await settleStart(dir, seen);
      if (sent?.generation !== seen) return removed;
      for (const id of [...sent.sessions, ...(sent.broken ?? []).map((b) => b.session_id)]) forget(id);
      sent = null;
      return true;
    },
    osEnding: async (deadline) => {
      if (await isMachineStopped(dir)) return;
      // 止めている途中を「動いていない」と記録し直さない。次の起動で、記録のセッションを再開する
      ending = true;
      const stopped = await forceStopSessions(deps.stop, deadline);
      if (stopped === null) return;
      await writeRunning(dir, [...new Set([...(await readRunning(dir)), ...stopped.sessions])].filter((id) => !stoppedByUser.has(id)));
      logger.info("sessions_stopped_for_os", { count: stopped.sessions.length, left: stopped.left.length });
    },
  };
}
