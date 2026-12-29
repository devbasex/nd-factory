import { join } from "node:path";
import type { HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { type IssueFacts, newIssueFacts, type SavedTitles, savedTitlesFile, titlesToSave } from "../session-queues.ts";
import { readTextOrNull, writeSmall } from "../state.ts";
import type { RunBase } from "./base.ts";
import type { Sessions } from "./sessions.ts";

// 動いているセッションのコンテナのキューの読み取りと、起動し直しても残す Issue の題

/** 起動し直しても残す Issue の題（状態ディレクトリの中。session-queues.md の「セッションのキュー」） */
const TITLES_FILE = "issue-titles.json";

/** 残しておいた題。無いか、読めないか、別の版が書いた形なら空から始める */
async function readSavedTitles(dir: string): Promise<Map<string, SavedTitles>> {
  try {
    return new Map(Object.entries(savedTitlesFile.parse(JSON.parse((await readTextOrNull(join(dir, TITLES_FILE))) ?? "{}"))));
  } catch {
    return new Map();
  }
}

/** `kept` に無いセッションの値を捨てる */
export function keepOnly(values: Map<string, unknown>, kept: ReadonlySet<string>): void {
  for (const sessionId of values.keys()) if (!kept.has(sessionId)) values.delete(sessionId);
}

/** 1 回分の読み取りの結果 */
export type QueueRound = {
  /** 変わったキューがあるか */
  readonly changed: boolean;
  /** この回に読んだコンテナのキュー。読めなかったコンテナは null */
  readonly read: ReadonlyMap<string, SessionQueue | null>;
  /** 動いているか、一時停止で凍っているセッション。ほかのセッションの覚えた値は捨てる */
  readonly kept: ReadonlySet<string>;
};

/** `viewed` は、持ち主がフロントで詳細を開いている実行 */
export function createQueueReadings({ dir, log }: Pick<RunBase, "dir" | "log">, { jobs, manager }: Pick<Sessions, "jobs" | "manager">, viewed: () => HeartbeatResponse["queue_run_viewed"]) {
  /** 最後に読んだセッションのキュー（セッションの ID ごと） */
  const queues = new Map<string, SessionQueue>();
  /** Issue の題と、止まった実行が済んだか。前の回に読めなかった理由も持つ（セッションの ID ごと） */
  const issueFacts = new Map<string, IssueFacts>();
  /** 状態ディレクトリに残す題（セッションの ID ごと。止まったセッションの分も持つ）と、最後に書いた中身。初めて読むまでは null */
  let savedTitles: Map<string, SavedTitles> | null = null;
  let titlesWritten = "";

  /** 1 つのコンテナのキューを読む。読めなければ null。一時停止で凍っていて読めなければ `paused` */
  const readOne = async (session_id: string, at: number, saved: Map<string, SavedTitles>): Promise<SessionQueue | null | "paused"> => {
    const known = issueFacts.get(session_id) ?? newIssueFacts(saved.get(session_id));
    issueFacts.set(session_id, known);
    const mask = await manager.maskOf(session_id);
    const opened = viewed();
    const found = mask === null ? null : await jobs.read_queue({ session_id, now: at, facts: known, viewed: opened?.session_id === session_id ? opened : null });
    const { queue, problems, facts: readFacts } = found ?? { queue: null, problems: [], facts: known };
    if ((queue === null || problems.length > 0) && (await manager.isPaused(session_id))) return "paused";
    for (const reason of problems) log("session_queue_not_read", { session_id, reason });
    // 読む間に本体が変えた値（シークレットを渡し直した時刻と、置き場の外と分かった会話）は、本体のものを残す
    const facts = { ...readFacts, secretsAt: known.secretsAt, talksOutside: known.talksOutside };
    issueFacts.set(session_id, facts);
    saved.set(session_id, titlesToSave(facts));
    return queue;
  };

  /** 読めたキューを覚える。変わったら真 */
  const remember = (sessionId: string, queue: SessionQueue | null): boolean => {
    if (queue === null || JSON.stringify(queue) === JSON.stringify(queues.get(sessionId))) return false;
    queues.set(sessionId, queue);
    return true;
  };

  const writeTitles = async (saved: ReadonlyMap<string, SavedTitles>): Promise<void> => {
    const titles = JSON.stringify(Object.fromEntries(saved));
    // 書けなければ覚えるのはメモリだけにし、次の回に書き直す
    if (titles !== titlesWritten && (await writeSmall(join(dir, TITLES_FILE), titles))) titlesWritten = titles;
  };

  /** 動いているセッションのコンテナのキューを、1 つずつ読む。読めなかったコンテナは前の値のまま */
  const read = async (at: number): Promise<QueueRound> => {
    const { sessions: listed } = await manager.state();
    const idsIn = (state: "running" | "paused"): string[] => (listed ?? []).flatMap((s) => (s.state === state ? [s.session_id] : []));
    const saved = (savedTitles ??= await readSavedTitles(dir));
    let changed = false;
    const found = new Map<string, SessionQueue | null>();
    const running = idsIn("running");
    for (const sessionId of running) {
      const queue = await readOne(sessionId, at, saved);
      // 読む間に凍ったものは、最後に読めた値を残す
      if (queue === "paused") continue;
      found.set(sessionId, queue);
      if (remember(sessionId, queue)) changed = true;
    }
    const kept = new Set([...running, ...idsIn("paused")]);
    keepOnly(queues, kept);
    keepOnly(issueFacts, kept);
    // 一覧を読めなかった回は、消えたセッションとみなさない
    if (listed !== undefined) keepOnly(saved, new Set(listed.map((s) => s.session_id)));
    await writeTitles(saved);
    return { changed, read: found, kept };
  };

  return { queues, issueFacts, read };
}
