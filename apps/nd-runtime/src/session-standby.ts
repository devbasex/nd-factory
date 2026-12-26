import type { HeartbeatContainers, HeartbeatSession } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer, type SessionQueue } from "@nd-factory/contracts/rows/local";

// 待機モード（docs/nd-factory/detail/session-restarts.md の「待機モード」）。キューに、動いているものと順番を待つものがどちらも無く、
// 入らない条件にも当たらないまま STANDBY_AFTER_MS たったセッションを、待機モードに入れる。空になった時刻はメモリにだけ持ち、
// nd ランタイムを起動し直したら最初の読み取りから測り直す（休むのが遅れる側にだけ倒れる）

/** 空のまま待機モードに入るまでの長さ（ミリ秒）。設定では変えない */
export const STANDBY_AFTER_MS = 50 * 60_000;

/**
 * キューの項目の結果のうち、動いているもの（スロットを使う実行と、CI とマージを待つ実行）か順番待ちに数えるもの。進捗のカードの分け方（apps/web の queue-view.ts の ITEM_RESULTS）と同じ。
 * 人の確認・着手の条件・前工程・失敗・中断・済んだものは、スロットの空きを待たないので数えない
 */
const MOVING_ITEMS: ReadonlySet<string> = new Set(["running", "queued", "answered"]);
/** 実行（`ndf run --status`）の結果のうち、動いているものか順番待ちに数えるもの。キューの外の実行もここで数える */
const MOVING_RUNS: ReadonlySet<string> = new Set(["running", "queued"]);

/**
 * キューに、動いているものか順番待ちのものか、動いている計画の AI の会話があるか。読めなかった（unread）キューは、無いとは言えないので空としない。
 * 版上げと棚卸しのロック待ち（Issue でない locked）は、パネルが順番待ちに置くので数える
 */
export function queueQuiet(queue: SessionQueue): boolean {
  if (queue.unread === true || queue.state === "pausing") return false;
  if (queue.items.some((item) => MOVING_ITEMS.has(item.result) || (item.result === "locked" && item.kind !== "issue"))) return false;
  if (queue.runs.some((run) => MOVING_RUNS.has(run.result))) return false;
  return !(queue.talks ?? []).some((talk) => talk.ended_at === null);
}

type Conversation = Pick<HeartbeatSession, "container_id" | "state">;

/**
 * セッションのコンテナの会話（オーガナイザー・バトラー・セクレタリー）のどれかが作業中か、裏の作業を残しているか。
 * 捌いている途中の承認・問い合わせは、捌く会話が作業中なので、ここで当たる
 */
export const conversationsBusy = (sessionId: string, conversations: readonly Conversation[]): boolean =>
  conversations.some(({ container_id, state }) => container_id === sessionId && state !== undefined && (state.kind === "working" || state.background !== undefined));

export type StandbyClock = {
  /**
   * 動いているセッションの今の様子を取り込み、待機モードに入れるセッションを返す。quiet が偽か、読めなかった（undefined）セッションは測り直す。
   * 待機モードにいるセッションと、ここに無いセッションは測らない
   */
  observe(sessions: readonly { readonly session_id: string; readonly quiet: boolean | undefined; readonly standby: boolean }[], nowMs: number): string[];
  /** 測り直す（待機モードに入れなかったとき・起きたとき） */
  reset(sessionId: string): void;
};

export function createStandbyClock(afterMs = STANDBY_AFTER_MS): StandbyClock {
  const quietSince = new Map<string, number>();
  return {
    observe: (sessions, nowMs) => {
      const seen = new Set(sessions.map((s) => s.session_id));
      for (const id of quietSince.keys()) if (!seen.has(id)) quietSince.delete(id);
      const due: string[] = [];
      for (const { session_id, quiet, standby } of sessions) {
        if (standby || quiet !== true) {
          quietSince.delete(session_id);
          continue;
        }
        const since = quietSince.get(session_id) ?? nowMs;
        quietSince.set(session_id, since);
        if (nowMs - since >= afterMs) due.push(session_id);
      }
      return due;
    },
    reset: (sessionId) => {
      quietSince.delete(sessionId);
    },
  };
}

/** 待機モードに入れる・戻す口（session-containers.ts の SessionManager の standby と wake） */
export type StandbyDoor = { standby(sessionId: string): void; wake(sessionId: string): void };

export type Standby = {
  /**
   * ハートビートごとに、動いているセッションのキューと会話の様子を取り込み、空のまま STANDBY_AFTER_MS たったセッションを待機モードに入れる。
   * キューをまだ読めていないセッションは測らない
   */
  observe(sessions: NonNullable<HeartbeatContainers["sessions"]>, queues: ReadonlyMap<string, SessionQueue>, conversations: readonly Conversation[], nowMs: number): void;
  /** 人が文を送ったか答えたセッション（会話のコンテナの ID）を、待機モードから戻し、測り直す。文と答えの渡し方は変えない */
  touched(containerIds: readonly string[]): void;
};

export function createStandby(door: StandbyDoor, clock: StandbyClock = createStandbyClock()): Standby {
  return {
    observe: (sessions, queues, conversations, nowMs) => {
      const observed = sessions
        .filter((s) => s.state === "running")
        .map(({ session_id, standby_at }) => {
          const queue = queues.get(session_id);
          return { session_id, standby: standby_at !== undefined && standby_at !== null, quiet: queue === undefined ? undefined : queueQuiet(queue) && !conversationsBusy(session_id, conversations) };
        });
      for (const sessionId of clock.observe(observed, nowMs)) {
        clock.reset(sessionId);
        door.standby(sessionId);
      }
    },
    touched: (containerIds) => {
      for (const id of new Set(containerIds)) {
        if (!isSessionContainer(id)) continue;
        clock.reset(id);
        door.wake(id);
      }
    },
  };
}
