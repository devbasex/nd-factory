// Chromium のトレースから、画面の側のロングタスクの合計を、CPU を使った時間で求める。
// Long Tasks API の長さは CPU の順番を待った時間を含み、同じ機械のほかの実行で伸びる。CPU を使った時間なら、画面の処理が重くなったときだけ伸びる

/** browser.startTracing に渡す種類。タスク（RunTask）の実行を含む */
export const TASK_CATEGORIES = ["disabled-by-default-devtools.timeline"];

const LONG_TASK_MS = 50;

type TraceEvent = { name: string; pid: number; tid: number; tdur?: number; args?: { name?: string } };

/** 画面の側の主スレッドのタスクのうち、CPU を 50 ms 以上使ったものの合計（ms）。タスクの CPU の時間が取れていなければ投げる */
export function longTaskCpuMs(trace: string): number {
  const { traceEvents } = JSON.parse(trace) as { traceEvents: TraceEvent[] };
  const threadOf = (event: TraceEvent) => `${event.pid}/${event.tid}`;
  const mains = new Set(traceEvents.filter((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain").map(threadOf));
  const times = traceEvents.flatMap((e) => (e.name === "RunTask" && e.tdur !== undefined && mains.has(threadOf(e)) ? [e.tdur / 1000] : []));
  // 出来事の名前が変わったときに、合計 0 で通さない
  if (times.length === 0) throw new Error("トレースに、画面の側のタスクの CPU の時間が無い");
  return times.filter((ms) => ms >= LONG_TASK_MS).reduce((sum, ms) => sum + ms, 0);
}
