import { readRelay, RELAY_POLL_MS, type RelayReading } from "../approval-triages.ts";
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
  /** 間隔を待たずに読むよう頼まれた。読んでいる間に頼まれたら、読み終えてからもう一度読む（始めた後の変化を取りこぼさない） */
  let ndfAsked = false;
  /** 間隔が来ていれば、セッションのコンテナの中の `ndf` の様子を読み始める。終わりは待たず、会話の送信を止めない。読めて変わっていれば、待ちを切り上げて送る */
  const pollNdf = (at: number): void => {
    if (at < ndfPollAtMs && (ndfPolling || !ndfAsked)) return;
    ndfPollAtMs = at + RUNS_POLL_MS;
    if (ndfPolling) return;
    ndfAsked = false;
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
        if (ndfAsked) waker.wake();
      });
  };
  /** 次の間隔を待たずに、コンテナの中の `ndf` の様子を読む */
  const ndfSoon = (): void => {
    ndfAsked = true;
    waker.wake();
  };
  /** コンテナごとの、最後に読めた、待っている質問と承認の印（メモリ） */
  const marks = new Map<string, string>();
  /** 印が前の回から変わったか。初めて読めた回は、起動の直後の読み取りと重ねないよう、覚えるだけにする */
  const markChanged = ({ container_id, mark }: RelayReading): boolean => {
    const before = marks.get(container_id);
    if (mark === null || mark === before) return false;
    marks.set(container_id, mark);
    return before !== undefined;
  };
  /**
   * 依頼を出したコンテナの中のコマンドが結果を待つので、承認の読み取りより短い間隔で見に行く（`nd-approvals answer|escalate|withdraw`。#1385）。
   * 同じ 1 回で待っている質問と承認の印も見て、変わっていれば、間隔を待たずに `ndf` の様子を読む（#2289）
   */
  let relayPollAtMs = 0;
  let relayPolling = false;
  const pollRelay = (at: number): void => {
    if (at < relayPollAtMs || status.paused) return;
    relayPollAtMs = at + RELAY_POLL_MS;
    if (relayPolling) return;
    relayPolling = true;
    void (async () => {
      let found = await readAreas((area) => area.readMissions?.());
      for (const place of await sessions.places()) {
        const reading = await readRelay(place, signal);
        if (await readAreas((area) => area.readRequests?.(reading, place))) found = true;
        if (markChanged(reading)) ndfSoon();
      }
      if (found) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("approval_triages_not_read", { reason: "error" });
      })
      .finally(() => {
        relayPolling = false;
      });
  };
  return {
    ndfSoon,
    /** 次に見に行く時刻のうち早い方。一時停止の間は、依頼を見に行かない */
    nextAtMs: (): number => Math.min(ndfPollAtMs, status.paused ? Number.POSITIVE_INFINITY : relayPollAtMs),
    area: {
      poll: (at) => {
        pollNdf(at);
        pollRelay(at);
      },
      clockBack: () => {
        ndfPollAtMs = 0;
        relayPollAtMs = 0;
      },
    } satisfies RunArea as RunArea,
  };
}
