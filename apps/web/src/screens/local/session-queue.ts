import { createClock } from "@nd-factory/core/clock";
import { useContext, useEffect, useRef, useSyncExternalStore } from "react";
import type { RouteClient } from "../../app/operations.ts";
import { type ChangeMarks, ChangeMarksContext, createMarkGate, WHOLE } from "../shared/change-marks.ts";
import { type ForegroundStop, PollingShownContext, startForegroundPolling } from "../shared/foreground-polling.ts";
import type { QueueRow } from "./queue-view.ts";
import { pageOf } from "./session-chain.ts";
import { SESSION_CONTAINER } from "./session-list.ts";
import { runTarget } from "./side-panel.tsx";

// 会話・進捗・実行の詳細が分け合う、セッションのキューの読み出し（docs/nd-factory/detail/run-detail.md）。
// 実行の詳細は会話のタブから離して描くので、同じセッションのキューを別々に読むと 2 度読む。セッションごとに 1 つだけ読み、読む部品が無くなったら止めて捨てる

/** セッションのキューを読む間隔。nd ランタイムは 1 分ごとに読んで送る */
const QUEUE_POLL_MS = 10_000;
/** 詳細を開いている実行を nd ランタイムへ伝え続ける間隔。サーバーは、読まれてから 60 秒の間だけ伝える（apps/api の queue-views.ts） */
const VIEWED_MS = 30_000;

type LocalClient = RouteClient<"R17">;
type RunTarget = { repo: string; issue: number };
/** キューを使う部品 1 つ。run は詳細を開いている実行、shown は中身が見えているか */
type Reader = { client: LocalClient; marks: ChangeMarks; run: RunTarget | null; shown: boolean };

/** 実行の詳細で開いている実行。Issue の実行でなければ null */
function openedRun(search: string): RunTarget | null {
  const { repo, name } = runTarget(search);
  const issue = /^#(\d+)$/.exec(name ?? "")?.[1];
  return repo === null || issue === undefined ? null : { repo, issue: Number(issue) };
}

function createSessionQueue(machineId: string, containerId: string) {
  // undefined はまだ読めていない、null は届いたキューが無い
  let row: QueueRow | null | undefined;
  // 使っている部品。後から詳細を開いたか見えるようになったものを、後ろに置く
  const readers = new Set<Reader>();
  const watchers = new Set<() => void>();
  let polling: { readonly stop: ForegroundStop; readonly unfollow: () => void } | null = null;
  const clock = createClock();
  let readAt = 0;
  // 最後に読むよう頼んだ実行。変わったら、次の間隔を待たずに読む（#1371）
  let asked = "";

  const set = (next: QueueRow | null | undefined): void => {
    row = next;
    for (const notify of watchers) notify();
  };
  const shownReaders = (): Reader[] => [...readers].filter(({ shown }) => shown);
  // nd ランタイムが工程ごとの経過を読むのは 1 件だけなので、見えている詳細のうち、最後に開いたものを添える
  const target = (): RunTarget | null => shownReaders().findLast(({ run }) => run !== null)?.run ?? null;

  const read = async (_resumed?: boolean, signal?: AbortSignal): Promise<void> => {
    const reader = shownReaders().at(-1);
    if (reader === undefined) return;
    const run = target();
    readAt = clock.epochMs();
    const page = pageOf<QueueRow>(await reader.client.call("session_queues.list", [{ machine_id: machineId as never, session_id: containerId as never, ...(run === null ? {} : { run }) }]));
    signal?.throwIfAborted();
    if (page.kind === "error") throw new Error("read");
    // 待つ間に、使う部品が無くなった
    if (readers.size === 0) return;
    set(page.kind === "ok" ? (page.items.find((one) => one.session_id === containerId) ?? null) : null);
  };

  // 変化の印を使う間は、番号 queues が進んだときと、開いている実行を伝え続ける間だけ読む
  const start = (marks: ChangeMarks) => {
    const isDue = (): boolean => marks.isInterval(machineId) || (target() !== null && clock.epochMs() - readAt >= VIEWED_MS);
    const gate = createMarkGate(marks, clock, () => (isDue() ? [WHOLE] : []));
    const stop = startForegroundPolling(gate.wrap((_names, resumed, signal) => read(resumed, signal)), QUEUE_POLL_MS);
    const wake = () => {
      gate.ask(null);
      stop.now();
    };
    return { stop, unfollow: marks.follow({ machineId, numbersOf: ({ numbers }) => (numbers === undefined ? null : { queues: String(numbers.queues) }), wake }) };
  };

  const sync = (): void => {
    const [reader] = shownReaders();
    if (reader === undefined) {
      polling?.stop();
      polling?.unfollow();
      polling = null;
      return;
    }
    const run = target();
    const next = run === null ? "" : `${run.repo}#${run.issue}`;
    const isNew = next !== "" && next !== asked;
    asked = next;
    if (polling === null) polling = start(reader.marks);
    else if (isNew) read().catch(() => undefined);
  };

  return {
    getRow: () => row,
    subscribe(notify: () => void) {
      watchers.add(notify);
      return () => void watchers.delete(notify);
    },
    /** 部品が使い始めるか、開いている実行か見え方が変わった */
    use(reader: Reader) {
      readers.delete(reader);
      readers.add(reader);
      sync();
    },
    /** 部品が使い終える */
    leave(reader: Reader) {
      readers.delete(reader);
      sync();
      if (readers.size > 0) return;
      asked = "";
      set(undefined);
    },
  };
}
type SessionQueueSource = ReturnType<typeof createSessionQueue>;

const kept = new Map<string, SessionQueueSource>();

function sourceOf(machineId: string, containerId: string): SessionQueueSource {
  const key = `${machineId}/${containerId}`;
  const source = kept.get(key) ?? createSessionQueue(machineId, containerId);
  kept.set(key, source);
  return source;
}

const NOTHING = () => () => {};
const NONE = () => null;

/**
 * セッションのキュー。まだ読めていなければ undefined、届いたキューが無いか、フロントから始めたセッションのコンテナでなければ null。
 * search は開いている実行の詳細の URL の後ろの値（開いていなければ空）で、その 1 件の工程ごとの経過を nd ランタイムに読ませる。
 * hiddenToo は、置いた欄が見えていなくても読み続けるか（中身をほかの見えているパネルに出しているとき）
 */
export function useSessionQueue(client: LocalClient, machineId: string, containerId: string, search: string, hiddenToo = false): QueueRow | null | undefined {
  const source = SESSION_CONTAINER.test(containerId) ? sourceOf(machineId, containerId) : null;
  const shown = useContext(PollingShownContext) || hiddenToo;
  const run = openedRun(search);
  const marks = useContext(ChangeMarksContext);
  const reader = useRef<Reader>({ client, marks, run, shown });
  // 使い終えるのは、セッションが替わるか部品が外れたときだけ。開いている実行が変わっても、読めた値を捨てない
  useEffect(() => () => source?.leave(reader.current), [source]);
  useEffect(() => {
    Object.assign(reader.current, { client, marks, run, shown });
    source?.use(reader.current);
  }, [source, client, marks, shown, run?.repo, run?.issue]);
  return useSyncExternalStore(source?.subscribe ?? NOTHING, source?.getRow ?? NONE);
}
