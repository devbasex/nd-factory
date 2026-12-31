import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { createClock } from "@nd-factory/core/clock";
import { openStatusLink, type StatusClient, type StatusLink, type StatusMachineId } from "./status-link.ts";
import { type LastAsk, LINK_LINGER_MS, nextAskAt, type StatusView } from "./status-timing.ts";

// 「ステータス」パネルの、所有PC 1 台分の測定の頼み方（docs/nd-factory/detail/machine-status.md の「頼む間隔」）。
// パネルの状態に合わせて中継を開き、答えを受けてから次を頼む。中継は頼むときに開き、アクティブでなくなって 1 分で切る

type StatusWatchOptions = {
  readonly client: StatusClient;
  readonly machineId: StatusMachineId;
  readonly onStatus: (status: MachineStatus) => void;
  /** 中継を開けなかった。理由のコードが分からなければ null */
  readonly onRefused: (reason: string | null) => void;
};

/** @internal カード（#3838）がつなぐまで、テストだけが使う */
export type StatusWatch = {
  /** パネルの状態を知らせる。始めは hidden */
  setView(view: StatusView): void;
  /** 頼むのをやめ、中継を切る */
  stop(): void;
};

/** 答えを受けられなかったときに、アクティブな間に次の頼みまで空ける長さ */
const UNANSWERED_WAIT_MS = 10_000;
/** 中継を開けなかったときに空ける長さ。開く操作はデータベースに書くので、測る間隔では繰り返さない */
const REFUSED_WAIT_MS = 60_000;

/** @internal カード（#3838）がつなぐまで、テストだけが使う */
export function watchMachineStatus({ client, machineId, onStatus, onRefused }: StatusWatchOptions): StatusWatch {
  const clock = createClock();
  let view: StatusView = "hidden";
  let leftAt = 0;
  let last: LastAsk | null = null;
  let link: StatusLink | null = null;
  let asking = false;
  let stopped = false;
  let askTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const closeLink = (): void => {
    link?.close();
    link = null;
  };

  /** 1 回分を頼み、アクティブな間に次まで空ける長さを返す。頼まなかったら null */
  const measureOnce = async (): Promise<number | null> => {
    if (link === null || link.closed()) {
      const opened = await openStatusLink(client, machineId);
      if ("refused" in opened) {
        if (!stopped) onRefused(opened.refused);
        return REFUSED_WAIT_MS;
      }
      link = opened;
      if (stopped) closeLink();
    }
    // 開いている間に見えなくなっていれば、測らせない
    if (stopped || view === "hidden") return null;
    const status = await link.measure();
    if (stopped) return null;
    if (status === null) {
      // 答えない中継は使い続けず、次に頼むときに開き直す
      closeLink();
      return UNANSWERED_WAIT_MS;
    }
    onStatus(status);
    return status.next_after_seconds * 1_000;
  };

  const ask = async (): Promise<void> => {
    asking = true;
    const askedAt = clock.epochMs();
    // 途中で投げても、間を空けずに頼み直さない
    let activeWaitMs: number | null = UNANSWERED_WAIT_MS;
    try {
      activeWaitMs = await measureOnce();
    } finally {
      if (activeWaitMs !== null) last = { askedAt, finishedAt: clock.epochMs(), activeWaitMs };
      asking = false;
      plan();
    }
  };

  /** 次に頼む時と、中継を切る時を決め直す。頼んでいる間は、答えを受けてから決める */
  function plan(): void {
    clearTimeout(askTimer);
    clearTimeout(closeTimer);
    if (stopped || asking) return;
    const now = clock.epochMs();
    const askAt = nextAskAt(view, last);
    if (askAt !== null) askTimer = setTimeout(() => void ask(), Math.max(0, askAt - now));
    if (link !== null && view !== "active") closeTimer = setTimeout(closeLink, Math.max(0, leftAt + LINK_LINGER_MS - now));
  }

  return {
    setView(next) {
      if (next === view) return;
      if (view === "active") leftAt = clock.epochMs();
      // アクティブになったら、前の頼みからの間隔を待たずに頼む
      if (next === "active") last = null;
      view = next;
      plan();
    },
    stop() {
      stopped = true;
      plan();
      closeLink();
    },
  };
}
