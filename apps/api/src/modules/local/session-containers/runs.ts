import { isSessionRun, NDF_UNFINISHED_RESULTS } from "@nd-factory/contracts/ndf-run";
import { DISMISSED_RUNS_MAX, isPausedContainer, type QueueRun, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { supportsFeature } from "../../machines/features.ts";
import { type Change, type ChangeItem, changeHandler } from "./changes.ts";
import { STATE_MISMATCH, accepted, instruct, patched, refuse } from "./rows.ts";
import { developmentRefused, startable } from "./starts.ts";
import { readQueue } from "./queues.ts";

// 止まった実行の操作

// フロントが見せた実行。その後に動いていれば null。続きを流すのはセッションのリポジトリの中なので、ほかのリポジトリの名前が付いたものは外す
async function shownRun(ctx: HandlerContext, row: SessionContainerRow, { issue, updated_at }: ChangeItem): Promise<QueueRun | null> {
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  return queue?.queue.runs.find((run) => run.issue === issue && run.updated_at === updated_at && isSessionRun(run.repo, row.repository)) ?? null;
}

// 止まった実行の続きを流す指示を残す。始めるときと同じ照らしを通す
const continueRun: Change = async (row, ctx, machine, item) => {
  const refused = developmentRefused(row, machine);
  if (refused !== null) return refused;
  const last = row.continued_run;
  if (row.instruction === "run" && last?.issue === item.issue && last?.run_updated_at === item.updated_at) return accepted(row);
  if (isPausedContainer(row)) return refuse(409, "session_paused");
  if (row.state !== "running" || row.instruction !== null) return STATE_MISMATCH;
  const run = await shownRun(ctx, row, item);
  if (run === null || !NDF_UNFINISHED_RESULTS.has(run.result)) return STATE_MISMATCH;
  if (!supportsFeature(machine, "continue_run")) return refuse(409, "runtime_outdated");
  const can = await startable(ctx, machine, row.project_id, row.repository);
  if ("result" in can) return can;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "running", step: "run", instruction: "run", continued_run: { issue: run.issue, run_updated_at: run.updated_at, run_step: run.step, run_reason: run.reason, state: "starting", problem: null, at: now } }, now);
  return { ...out, writes: [...out.writes, ...can.checks] };
};

/** 止まっているセッションでは、フロントが中断と出す結果（apps/web の queue-view.ts）。実行中か、スロットの空きを待ったまま止まったもの */
const HALTED_RESULTS: ReadonlySet<string> = new Set(["running", "queued"]);

// 止まった実行を「承認待ち・問い合わせ」から外す。止まっているセッションの実行は、止まる間に進んだ最終更新がまだ届いていないので、外した時刻まで隠す
const dismissRun: Change = async (row, ctx, _machine, item) => {
  const run = await shownRun(ctx, row, item);
  const halted = row.state === "stopped" || row.state === "failed";
  if (run === null || !(NDF_UNFINISHED_RESULTS.has(run.result) || (halted && HALTED_RESULTS.has(run.result)))) return STATE_MISMATCH;
  const before = row.dismissed_runs ?? [];
  if (before.some((d) => d.issue === run.issue && d.until >= run.updated_at)) return accepted(row);
  const now = ctx.clock.iso();
  const until = halted && now > run.updated_at ? now : run.updated_at;
  return accepted(row, [patched(row, { dismissed_runs: [...before.filter((d) => d.issue !== run.issue), { issue: run.issue, until }].slice(-DISMISSED_RUNS_MAX) }, now)]);
};

export const runHandlers = (): Readonly<Record<string, Handler>> => ({
  "session_runs.continue": changeHandler(continueRun),
  "session_runs.dismiss": changeHandler(dismissRun),
});
