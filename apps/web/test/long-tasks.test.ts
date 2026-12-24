import { expect, it } from "vitest";
import { longTaskCpuMs } from "../e2e/support/long-tasks.ts";

const thread = (pid: number, name: string) => ({ name: "thread_name", pid, tid: 1, args: { name } });
// 時間の単位はマイクロ秒
const task = (pid: number, cpuMs: number, wallMs = cpuMs) => ({ name: "RunTask", pid, tid: 1, dur: wallMs * 1000, tdur: cpuMs * 1000 });
const traceOf = (...traceEvents: object[]) => JSON.stringify({ traceEvents });

it("フロントの側の主スレッドで CPU を 50 ms 以上使ったタスクだけを足す", () => {
  const trace = traceOf(thread(1, "CrRendererMain"), thread(2, "CrBrowserMain"), task(1, 50), task(1, 120), task(1, 49), task(2, 300));
  expect(longTaskCpuMs(trace)).toBe(170);
});

it("CPU の順番を待って長くなっただけのタスクは数えない", () => {
  expect(longTaskCpuMs(traceOf(thread(1, "CrRendererMain"), task(1, 10, 900)))).toBe(0);
});

it("フロントの側のタスクの CPU の時間が無いトレースは、0 にせず投げる", () => {
  expect(() => longTaskCpuMs(traceOf(thread(1, "CrRendererMain"), thread(2, "CrBrowserMain"), task(2, 300)))).toThrow("CPU の時間が無い");
  expect(() => longTaskCpuMs(traceOf(thread(1, "CrRendererMain"), { name: "RunTask", pid: 1, tid: 1, dur: 90_000 }))).toThrow("CPU の時間が無い");
});

it("テストの側が DevTools から打った処理のタスクは、フロントの処理ではないので数えない（#273）", () => {
  const at = (ms: number, event: object) => ({ ...event, ts: ms * 1000 });
  const command = { name: "DevToolsSession::DispatchProtocolCommand", pid: 1, tid: 1, ts: 1_010_000, dur: 280_000 };
  const trace = traceOf(thread(1, "CrRendererMain"), at(1000, task(1, 170, 290)), command, at(2000, task(1, 80)));
  expect(longTaskCpuMs(trace)).toBe(80);
  // ほかのスレッドで打った処理は、フロントの側の主スレッドのタスクを外さない
  expect(longTaskCpuMs(traceOf(thread(1, "CrRendererMain"), at(1000, task(1, 170, 290)), { ...command, tid: 2 }))).toBe(170);
});
