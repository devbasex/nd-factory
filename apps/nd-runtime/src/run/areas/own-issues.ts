import { createOwnIssuesReader, type OwnIssuesDeps } from "../../own-issues.ts";
import { createQueueAdder } from "../../queue-adds.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** 計画に無い自分の Issue / チケットを読む頼みと、計画に入れる頼み（#2615）。人が待っているので、結果ができたら次の間隔を待たずに送る */
export function createArea({ base: { dir, now, signal, status, waker }, sessions, queues }: RunContext): RunArea {
  const hasResults = (): boolean => reader.results().length > 0 || adder.results().length > 0;
  const onDone = (): void => {
    if (hasResults()) waker.wake();
  };
  const deps: OwnIssuesDeps = {
    sessionPlace: async (sessionId) => (await sessions.places()).find((place) => place.container_id === sessionId) ?? null,
    maskOf: sessions.manager.maskOf,
    planOf: (sessionId) => queues.issueFacts.get(sessionId)?.plan ?? null,
    nowMs: now,
    signal,
  };
  const reader = createOwnIssuesReader({ ...deps, onDone });
  const adder = createQueueAdder({ ...deps, dir, onAsked: queues.readSoon, onDone });
  return {
    unreported: () => !status.paused && hasResults(),
    heartbeat: () => {
      const [reads, adds] = [reader.results(), adder.results()];
      return { ...(reads.length === 0 ? {} : { own_issues_results: [...reads] }), ...(adds.length === 0 ? {} : { queue_add_results: [...adds] }) };
    },
    reported: (body) => {
      reader.sent(body.own_issues_results ?? []);
      adder.sent(body.queue_add_results ?? []);
    },
    heard: (response) => {
      if (status.paused) return;
      reader.accept(response.own_issues_wanted ?? []);
      adder.accept(response.queue_adds_wanted ?? []);
    },
  };
}
