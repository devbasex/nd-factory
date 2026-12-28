// Chromium のトレースから、フロントの側のロングタスクの合計を、CPU を使った時間で求める。
// Long Tasks API の長さは CPU の順番を待った時間を含み、同じ機械のほかの実行で伸びる。CPU を使った時間なら、フロントの処理が重くなったときだけ伸びる。
// テストの側が DevTools から打った処理（Playwright の page.evaluate や、トレースの記録のための DOM の写し）のタスクは、フロントの処理ではないので数えない（#273）

/** browser.startTracing に渡す種類。タスク（RunTask）の実行を含む */
export const TASK_CATEGORIES = ["disabled-by-default-devtools.timeline"];

const LONG_TASK_MS = 50;

type TraceEvent = { name: string; pid: number; tid: number; ts?: number; dur?: number; tdur?: number; args?: { name?: string } };

const DEVTOOLS_COMMAND = "DevToolsSession::DispatchProtocolCommand";

/** フロントの側の主スレッドのタスクのうち、CPU を 50 ms 以上使ったものの合計（ms）。タスクの CPU の時間が取れていなければ投げる */
export function longTaskCpuMs(trace: string): number {
  const { traceEvents } = JSON.parse(trace) as { traceEvents: TraceEvent[] };
  const threadOf = (event: TraceEvent) => `${event.pid}/${event.tid}`;
  const mains = new Set(traceEvents.filter((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain").map(threadOf));
  const tasks = traceEvents.filter((e) => e.name === "RunTask" && e.tdur !== undefined && mains.has(threadOf(e)));
  const commands = traceEvents.filter((e) => e.name === DEVTOOLS_COMMAND && e.ts !== undefined && mains.has(threadOf(e)));
  const byTest = (task: TraceEvent) =>
    task.ts !== undefined && task.dur !== undefined && commands.some((c) => threadOf(c) === threadOf(task) && c.ts! >= task.ts! && c.ts! < task.ts! + task.dur!);
  const times = tasks.map((e) => (byTest(e) ? 0 : e.tdur! / 1000));
  // 出来事の名前が変わったときに、合計 0 で通さない
  if (times.length === 0) throw new Error("トレースに、フロントの側のタスクの CPU の時間が無い");
  return times.filter((ms) => ms >= LONG_TASK_MS).reduce((sum, ms) => sum + ms, 0);
}
