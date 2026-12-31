// 「ステータス」パネルが、次に測定を頼む時の決め方（docs/nd-factory/detail/machine-status.md の「頼む間隔」）。時計は持たず、時刻を受けて決める

/** パネルの状態。active は前に出ていてフォーカスがある、visible は見えているだけ、hidden は見えていない */
export type StatusView = "active" | "visible" | "hidden";

/** 最後の頼み。時刻は UNIX のミリ秒。activeWaitMs は、アクティブな間に次の頼みまで空ける長さ */
export type LastAsk = { readonly askedAt: number; readonly finishedAt: number; readonly activeWaitMs: number };

/** 見えているだけの間に頼む間隔 */
const VISIBLE_WAIT_MS = 30 * 60_000;
/** アクティブでなくなってから、中継を残しておく長さ */
export const LINK_LINGER_MS = 60_000;

/**
 * 次に頼む時刻。頼まないなら null。まだ頼んでいなければ、すぐ頼む。
 * 答えが間隔より遅れたら、届いてすぐには頼まず、頼んだ時から数えた次の区切りまで待つ
 */
export function nextAskAt(view: StatusView, last: LastAsk | null): number | null {
  if (view === "hidden") return null;
  if (last === null) return 0;
  const wait = view === "active" ? last.activeWaitMs : VISIBLE_WAIT_MS;
  return last.askedAt + wait * Math.max(1, Math.ceil((last.finishedAt - last.askedAt) / wait));
}
