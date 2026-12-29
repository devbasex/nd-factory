// 手で進める時計。`sleep` は、時計が進むまで待つ（本物の待ちを挟まずに、何秒もの間隔を試すため）

export type FakeClock = {
  now: () => number;
  /** `signal` が止まった待ちは数えない（`sleeping` が 0 なら、`run` は待ちに入らず処理を続けている） */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 時計を進め、時刻が来た待ちを解く */
  advance: (ms: number) => void;
  /** 待っている数と、待ちを登録した通算の数 */
  sleeping: () => number;
  registered: () => number;
  /** いちばん早く解ける待ちの時刻。待ちが無ければ null */
  nextAt: () => number | null;
  /** `atMs` まで時計を進める（今までに時刻の来た待ちを解く）。今より前には戻さない */
  advanceTo: (atMs: number) => void;
};

export function createFakeClock(startMs: number): FakeClock {
  let current = startMs;
  let registered = 0;
  const sleepers: { at: number; resolve: () => void }[] = [];
  return {
    now: () => current,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        registered += 1;
        const sleeper = { at: current + ms, resolve };
        sleepers.push(sleeper);
        signal?.addEventListener(
          "abort",
          () => {
            const index = sleepers.indexOf(sleeper);
            if (index >= 0) sleepers.splice(index, 1);
          },
          { once: true },
        );
      }),
    advance: (ms) => {
      current += ms;
      for (const sleeper of sleepers.filter((s) => s.at <= current)) {
        sleepers.splice(sleepers.indexOf(sleeper), 1);
        sleeper.resolve();
      }
    },
    sleeping: () => sleepers.length,
    registered: () => registered,
    nextAt: () => (sleepers.length === 0 ? null : Math.min(...sleepers.map((s) => s.at))),
    advanceTo: (atMs) => {
      // 今と同じ時刻でも、時刻の来ている待ち（0 ms の待ち）は解く。解かないと、`nextAt()` へ進め続けても終わらない
      if (atMs < current) return;
      current = atMs;
      for (const sleeper of sleepers.filter((s) => s.at <= current)) {
        sleepers.splice(sleepers.indexOf(sleeper), 1);
        sleeper.resolve();
      }
    },
  };
}
