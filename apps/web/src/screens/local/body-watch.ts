import { createClock } from "@nd-factory/core/clock";
import { apiFailureRecorder } from "../../offline/front-failures.ts";

// 「最終受信」が進んでいるのに会話の本文が増えないことを見つけ、失敗の記録（docs/nd-factory/problem-report.md の「添えるもの」）に残す。
// 残すのは理由を見分ける値だけで、会話の中身と ID は受け取らない

/** 本文が増えないとみなすまでの時間。読み出しの間隔（2 秒）と、返事を待つ上限（30 秒）より長くする @internal */
export const BODY_STALL_MS = 60_000;

type Seen = {
  // サーバーが会話の本文を最後に受けた時刻（ISO 8601）
  lastReceived: string | null;
  // 読んだ最も新しいチャンクの連番
  newest: number | null;
  // 上限で新しい側の行を落としているか
  trimmed: boolean;
};

export type BodyWatch = {
  /** サーバーから読んだチャンクの数を足す */
  received(count: number): void;
  /** 1 回の読み直しの終わりに呼ぶ */
  check(seen: Seen): void;
};

export function createBodyWatch(): BodyWatch {
  const clock = createClock();
  let read = 0;
  let newest: number | null = null;
  // 本文が増えた次の読み直しで覚える「最終受信」。増えた回の値は、読んだ本文より古いことがある
  let base: string | null | undefined;
  // 本文が増えないまま「最終受信」が進んだのを見つけた時刻
  let since: number | null = null;
  let recorded = false;

  return {
    received(count) {
      read += count;
    },
    check(seen) {
      if (seen.newest !== newest) {
        newest = seen.newest;
        read = 0;
        base = undefined;
        since = null;
        recorded = false;
        return;
      }
      if (base === undefined) base = seen.lastReceived;
      if ((seen.lastReceived ?? "") > (base ?? "")) since ??= clock.epochMs();
      if (since === null || recorded || clock.epochMs() - since < BODY_STALL_MS) return;
      recorded = true;
      apiFailureRecorder("local_messages.body")({ status: 0, reason: "not_growing", body: { newer_trimmed: seen.trimmed, read } });
    },
  };
}
