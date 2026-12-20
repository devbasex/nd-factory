import { type QueueRunTarget, queueViewCodec, queueViewKey, type QueueViewRow } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { load } from "../projects/rows.ts";
import { ANY } from "./rows.ts";

// 進捗のページで詳細を開いている実行（#1371。detail/session-queues.md の「開いた実行の工程ごとの経過」）。フロントの読み取りで残し、
// ハートビートの応答で nd ランタイムへ渡す。nd ランタイムは周期の読み取りで、その 1 件の工程ごとの経過を先に読む

// 開いているとみなす長さ（ミリ秒）。フロントは 10 秒ごとに読み直すので、数回抜けても切らさない
const VIEW_WINDOW_MS = 60_000;
// 行の期限（秒）。開いているとみなす長さを過ぎた行は使わない
const VIEW_TTL_SECONDS = 3_600;
// 同じ実行の行を書き直さない間隔（ミリ秒）。フロントの読み直しのたびに書かない
const VIEW_MIN_GAP = 10_000;

const readView = async (db: Db, machineId: string): Promise<QueueViewRow | null> => (await load<QueueViewRow>(db, queueViewCodec, queueViewKey({ machine_id: machineId }), "local"))?.row ?? null;
const sameRun = (row: QueueViewRow, sessionId: string, run: QueueRunTarget): boolean => row.session_id === sessionId && row.repo === run.repo && row.issue === run.issue;

// 人が詳細を開いている実行を残す。マシンごとに 1 件で、後から開いたものに替える。書けないときも、読み出しの応答は変えない
export async function markQueueViewed(db: Db, machineId: string, sessionId: string, run: QueueRunTarget, nowMs: number, log?: Logger): Promise<void> {
  try {
    const view = await readView(db, machineId);
    if (view !== null && sameRun(view, sessionId, run) && nowMs - Date.parse(view.viewed_at) < VIEW_MIN_GAP) return;
    const item = rowToCreate(queueViewCodec, { version: 1, machine_id: machineId, session_id: sessionId, repo: run.repo, issue: run.issue, viewed_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + VIEW_TTL_SECONDS });
    await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }]);
  } catch (error) {
    log?.warn("詳細を開いている実行を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

// 持ち主が今詳細を開いている実行。開いていなければ null
export async function queueRunViewed(db: Db, machineId: string, nowMs: number): Promise<(QueueRunTarget & { session_id: string }) | null> {
  const view = await readView(db, machineId);
  if (view === null || nowMs - Date.parse(view.viewed_at) > VIEW_WINDOW_MS) return null;
  return { session_id: view.session_id, repo: view.repo, issue: view.issue };
}
