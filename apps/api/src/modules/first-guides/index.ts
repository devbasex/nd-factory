import { isSessionRun } from "@nd-factory/contracts/ndf-run";
import { firstGuideCodec, type FirstGuideRow, type FirstGuideTask } from "@nd-factory/contracts/rows/first-guides";
import type { QueueRun, SessionContainerRow, SessionQueue } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { LocalDeps } from "../local/deps.ts";
import { type GuideViewing, viewedGuide } from "../local/first-guide-views.ts";
import { readsOwnLocal } from "../local/visibility.ts";
import { personOf } from "../projects/rows.ts";
import { loadGuide } from "./rows.ts";

// 最初の 1 件の案内（docs/nd-factory/first-guide.md と docs/nd-factory/detail/users-and-teams.md の「最初の 1 件の案内の行」）。利用者ごとの 1 行を、呼んだ本人の分だけ読み書きする

type Update = { readonly closed: boolean } | { readonly seen: true };

const taskView = (task: FirstGuideTask) => ({ ...task, tracker: task.tracker ?? null, pr: task.pr ?? null, finished_at: task.finished_at ?? null });

const view = ({ closed, task, seen_at, created_at }: FirstGuideRow) => ({ closed, task: task === undefined ? null : taskView(task), seen_at: seen_at ?? null, created_at });

const answer = (guide: FirstGuideRow, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { guide: view(guide) } }, writes });

// 任せた Issue は手元のマシンのキューから写すので、手元のマシンを範囲に持たない委任には、行が無いときと同じに返す
const getHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { viewing } = raw as { readonly viewing?: GuideViewing };
    const guide = readsOwnLocal(ctx.principal) ? ((await loadGuide(ctx.db, personOf(ctx)))?.row ?? null) : null;
    const reads_default_branch = viewing === undefined ? null : await viewedGuide(deps, ctx, viewing, guide);
    return { result: { ok: true, item: { guide: guide === null ? null : view(guide), reads_default_branch } }, writes: [] };
  };

const updateHandler: Handler = async (raw, ctx) => {
  const item = raw as Update;
  const read = readsOwnLocal(ctx.principal) ? await loadGuide(ctx.db, personOf(ctx)) : null;
  if (read === null) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  const { row } = read;
  const isSame = "closed" in item ? row.closed === item.closed : row.seen_at !== undefined;
  if (isSame) return answer(row);
  const next: FirstGuideRow = "closed" in item ? { ...row, closed: item.closed } : { ...row, seen_at: ctx.clock.iso() };
  return answer(next, [replaceRead({ table: "users", codec: firstGuideCodec, read, next, onConflict: "rebuild" })]);
};

export const firstGuideHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "first_guides.get": getHandler(deps),
  "first_guides.update": updateHandler,
});

/** 案内の行を作る書き込み。すでにあれば何も書かない。初めてのプロジェクトのセッションかは、呼ぶ側が確かめる */
export async function firstGuideWrites(db: Db, userId: string, now: string): Promise<readonly TransactItem[]> {
  if ((await loadGuide(db, userId)) !== null) return [];
  const row = { version: 1, user_id: userId, closed: false, created_at: now };
  return [putIfAbsent({ table: "users", item: rowToCreate(firstGuideCodec, row), onConflict: "rebuild" })];
}

/** 始まってからの実行と、そのリポジトリ（GitHub の owner/name） */
type StartedRun = { readonly run: QueueRun; readonly startedAt: string; readonly projectId: string; readonly repository: string };

/** セッションのコンテナの行と、届いたキュー */
type ReceivedQueue = { readonly container: SessionContainerRow; readonly queue: SessionQueue | null };

// 終わった実行の状態（docs/nd-factory/detail/runner.md の「結果の訳し方」）。知らない語は、終わったと言い切れないので入れない
const FINISHED_RESULTS: ReadonlySet<string> = new Set(["done", "partial", "skipped_closed", "closed_after_stop"]);

// 止まった実行も、Issue が閉じたか Pull Request がマージされていれば、終わったと扱う
const isFinished = ({ result, settled }: QueueRun): boolean => FINISHED_RESULTS.has(result) || settled === true;

// プロジェクトのセッションの、始まった実行。リポジトリが分からない実行は数えない
function startedRuns({ container, queue }: ReceivedQueue): StartedRun[] {
  if (container.consultation !== undefined || queue === null) return [];
  return queue.runs.flatMap((run) => {
    const repository = run.github ?? (isSessionRun(run.repo, container.repository) ? container.repository : undefined);
    return run.started_at === null || repository === undefined ? [] : [{ run, startedAt: run.started_at, projectId: container.project_id, repository }];
  });
}

const isTask = (task: FirstGuideTask, { run, repository }: StartedRun): boolean =>
  task.number === run.issue && task.repository.toLowerCase() === repository.toLowerCase() && task.tracker?.kind === run.tracker?.kind;

// 実行の今の姿を写した、任せた Issue。始めた時刻は、初めに残したものを変えない
const taskOf = ({ run, startedAt, projectId, repository }: StartedRun, before?: FirstGuideTask): FirstGuideTask => ({
  ...(before ?? { project_id: projectId, repository, number: run.issue, ...(run.tracker === undefined ? {} : { tracker: run.tracker }), started_at: startedAt }),
  ...(run.pr === null ? {} : { pr: run.pr }),
  ...(isFinished(run) ? { finished_at: run.updated_at } : {}),
});

// 任せた Issue を書いた次の行。書くものが無ければ null
function withTask(guide: FirstGuideRow, runs: readonly StartedRun[]): FirstGuideRow | null {
  const before = guide.task;
  if (before?.finished_at !== undefined) return null;
  // 始める前に Issue が閉じていた実行は、任せた 1 件に数えない
  const found = before === undefined ? runs.find(({ run }) => run.result !== "skipped_closed") : runs.find((run) => isTask(before, run));
  if (found === undefined) return null;
  const task = taskOf(found, before);
  return before !== undefined && task.finished_at === undefined && task.pr === before.pr ? null : { ...guide, task };
}

// 本人が閉じる・結果を見たことを残す書き込みや、別のマシンの知らせと並んで外れたときに、読み直して書く回数
const WRITE_ATTEMPTS = 3;

/**
 * 届いたキューから、任せた最初の Issue と、その実行が終わった時刻を案内の行に残す。2 件目からは書かず、終わった時刻を残した後は変えない。
 * マシンの API の関数は表 users の書き換え（UpdateItem）を許されていないので、読んだ行の置き換え（PutItem）で書く
 */
export async function recordFirstTask(db: Db, received: readonly ReceivedQueue[]): Promise<void> {
  const runs = received.flatMap(startedRuns).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const owner = received[0]?.container.started_by;
  if (runs.length === 0 || owner === undefined) return;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const read = await loadGuide(db, owner);
    const next = read === null ? null : withTask(read.row, runs);
    if (read === null || next === null) return;
    if ((await writeOne(db, replaceRead({ table: "users", codec: firstGuideCodec, read, next, onConflict: "fail" }))).ok) return;
  }
  throw new Error("最初の 1 件の案内の行を書けない。ほかの書き込みと続けて重なった");
}
