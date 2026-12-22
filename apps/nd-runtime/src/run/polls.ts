import { TRIAGE_POLL_MS } from "../approval-triages.ts";
import { RUNS_POLL_MS } from "../ndf-runs.ts";
import type { Approvals } from "./approvals.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Queues } from "./queues.ts";
import type { Sessions } from "./sessions.ts";

// 動いているセッションのコンテナの中を、間隔ごとに裏で読む

export type PollsDeps = { readonly sessions: Sessions; readonly approvals: () => Approvals; readonly queues: () => Queues; readonly areas: () => readonly RunArea[] };

export function createPolls({ log, signal, status, waker }: RunBase, { sessions, approvals, queues, areas }: PollsDeps) {
  /** 領域を 1 つずつ順に読む。変わったものがあれば真 */
  const readAreas = async (read: (area: RunArea) => Promise<boolean> | undefined): Promise<boolean> => {
    let changed = false;
    for (const area of areas()) if ((await read(area)) === true) changed = true;
    return changed;
  };
  let ndfPollAtMs = 0;
  let ndfPolling = false;
  /** 間隔が来ていれば、セッションのコンテナの中の `ndf` の様子を読み始める。終わりは待たず、会話の送信を止めない。読めて変わっていれば、待ちを切り上げて送る */
  const pollNdf = (at: number): void => {
    if (at < ndfPollAtMs) return;
    ndfPollAtMs = at + RUNS_POLL_MS;
    if (ndfPolling) return;
    ndfPolling = true;
    void sessions.manager.checkSidecars();
    void (async () => {
      const changed = await approvals().read(at);
      if (signal?.aborted === true) return;
      const queuesChanged = status.paused ? false : await queues().read(at);
      const areasChanged = status.paused ? false : await readAreas((area) => area.readSessions?.());
      if (changed || queuesChanged || areasChanged) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("session_ndf_not_read", { reason: "error" });
      })
      .finally(() => {
        ndfPolling = false;
      });
  };
  /** 依頼を出したコンテナの中のコマンドが結果を待つので、承認の読み取りより短い間隔で見に行く（`nd-approvals answer|escalate|withdraw`。#1385） */
  let triagePollAtMs = 0;
  let triagePolling = false;
  const pollTriages = (at: number): void => {
    if (at < triagePollAtMs || triagePolling || status.paused) return;
    triagePollAtMs = at + TRIAGE_POLL_MS;
    triagePolling = true;
    void (async () => {
      let found = await readAreas((area) => area.readMissions?.());
      for (const place of await sessions.places()) if (await readAreas((area) => area.readRequests?.(place))) found = true;
      if (found) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("approval_triages_not_read", { reason: "error" });
      })
      .finally(() => {
        triagePolling = false;
      });
  };
  return {
    /** 次の間隔を待たずに、コンテナの中の `ndf` の様子を読む */
    ndfSoon: (): void => {
      ndfPollAtMs = 0;
      waker.wake();
    },
    /** 次に見に行く時刻のうち早い方。一時停止の間は、依頼を見に行かない */
    nextAtMs: (): number => Math.min(ndfPollAtMs, status.paused ? Number.POSITIVE_INFINITY : triagePollAtMs),
    area: {
      poll: (at) => {
        pollNdf(at);
        pollTriages(at);
      },
      clockBack: () => {
        ndfPollAtMs = 0;
        triagePollAtMs = 0;
      },
    } satisfies RunArea as RunArea,
  };
}
