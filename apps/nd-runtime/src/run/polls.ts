import { RELAY_POLL_MS, type RelayReading } from "../approval-triages.ts";
import { RUNS_POLL_MS } from "../ndf-runs.ts";
import type { Approvals } from "./approvals.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Queues } from "./queues.ts";
import type { Sessions } from "./sessions.ts";

// 動いているセッションのコンテナの中を、間隔ごとに裏で読む

export type PollsDeps = { readonly sessions: Sessions; readonly approvals: () => Approvals; readonly queues: () => Queues; readonly areas: () => readonly RunArea[] };

export function createPolls({ log, signal, status, waker }: RunBase, { sessions, approvals, queues, areas }: PollsDeps) {
  /**
   * セッションのコンテナの中の `ndf` の様子の読み取り 1 つ。read は、始まったきっかけの時刻を受け、変わったものがあれば真を返す。
   * 同じきっかけの読み取りは、始まりが遅れても同じ時刻を渡し、`--status` の出力を共にする（session-status.ts）
   */
  const createNdfPoll = (read: (startedFor: number) => Promise<boolean>) => {
    let polling = false;
    /** 読んでいる間に頼まれた、最後のきっかけ。読み終えてからもう一度読む（始めた後の変化を取りこぼさない） */
    let waiting: number | null = null;
    return {
      /** きっかけ（`cue`。無ければ null）か、待たせたきっかけがあれば読み始める。終わりは待たず、会話の送信を止めない。読めて変わっていれば、待ちを切り上げて送る */
      poll: (cue: { readonly at: number; readonly asked: boolean } | null): void => {
        if (polling) {
          if (cue !== null && (cue.asked || waiting !== null)) waiting = cue.at;
          return;
        }
        const startedFor = cue?.at ?? waiting;
        if (startedFor === null) return;
        waiting = null;
        polling = true;
        void read(startedFor)
          .then((changed) => {
            if (changed && signal?.aborted !== true) waker.wake();
          })
          .catch(() => {
            if (signal?.aborted !== true) log("session_ndf_not_read", { reason: "error" });
          })
          .finally(() => {
            polling = false;
            if (waiting !== null) waker.wake();
          });
      },
    };
  };
  /** 領域を 1 つずつ順に読む。変わったものがあれば真 */
  const readAreas = async (read: (area: RunArea) => Promise<boolean> | undefined): Promise<boolean> => {
    let changed = false;
    for (const area of areas()) if ((await read(area)) === true) changed = true;
    return changed;
  };
  /** 承認と質問。ほかの読み取りの終わりを待たせず、読めて変わっていれば、すぐ待ちを切り上げて送る */
  const approvalsPoll = createNdfPoll(async (at) => await approvals().read(at));
  /** キューと、ほかの領域。セッションの数だけ長くなる。一時停止の間は読まない */
  const workPoll = createNdfPoll(async (at) => {
    void sessions.manager.checkSidecars();
    const queuesChanged = status.paused ? false : await queues().read(at);
    const areasChanged = status.paused ? false : await readAreas((area) => area.readSessions?.());
    return queuesChanged || areasChanged;
  });
  /** 承認とキューの読み取りは、間隔も、間隔を待たずに読むよう頼まれたことも 1 つにし、同じきっかけで始める */
  let ndfPollAtMs = 0;
  let ndfAsked = false;
  const pollNdf = (at: number): void => {
    const cue = at >= ndfPollAtMs || ndfAsked ? { at, asked: ndfAsked } : null;
    if (cue !== null) {
      ndfPollAtMs = at + RUNS_POLL_MS;
      ndfAsked = false;
    }
    approvalsPoll.poll(cue);
    workPoll.poll(cue);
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
   * 送信の一時停止の間は、サーバーへ何も送らずに答える依頼だけを受ける（`answersWhilePaused`）。
   * 同じ 1 回で待っている質問と承認の印も見て、変わっていれば、間隔を待たずに `ndf` の様子を読む（#2289）
   */
  let relayPollAtMs = 0;
  let relayPolling = false;
  const pollRelay = (at: number): void => {
    if (at < relayPollAtMs) return;
    relayPollAtMs = at + RELAY_POLL_MS;
    if (relayPolling) return;
    relayPolling = true;
    void (async () => {
      let found = false;
      for (const place of await sessions.places()) {
        const { requests, mark } = await sessions.jobs.read_relay({ session_id: place.container_id });
        const reading: RelayReading = { container_id: place.container_id, requests: new Map(requests.map(([dirName, items]) => [dirName, new Map(items)])), mark };
        const { paused } = status;
        if (await readAreas((area) => (paused && area.answersWhilePaused !== true ? undefined : area.readRequests?.(reading, place)))) found = true;
        if (!paused && markChanged(reading)) ndfSoon();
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
    /** 次に見に行く時刻のうち早い方 */
    nextAtMs: (): number => Math.min(ndfPollAtMs, relayPollAtMs),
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
