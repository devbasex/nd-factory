// 捌く者ごとの期限の長さ（ミリ秒）。過ぎたら元の形のまま人へ出す。バトラーは人との話を持たないので、応答の区切りを待たずに短くする。
// 承認と質問（rows/decisions.ts）と失敗（queue-failures.ts）が同じ値を使う。フロントも読むので、行の形と分けて置く
export const TRIAGE_WINDOW_MS = { butler: 10 * 60_000, organizer: 20 * 60_000 } as const;

// PC の接続が切れている間は捌けないので、捌く期限を進めない（#3606。docs/nd-factory/detail/decisions.md の「PC の接続が切れている間」）。

/** 最後のハートビートからこの長さ（ミリ秒）を過ぎたら、PC の接続が切れているとする。ハートビートの間隔（長くて 70 秒）より少し長い。期限を止めるのもここからで、それまでは進める */
const DISCONNECTED_AFTER_MS = 90_000;
/** 接続が切れていた時間の合計がこの長さ（ミリ秒）に達したら、期限を待たずに人へ出す */
const DISCONNECTED_LIMIT_MS = 60 * 60_000;
/** 終わった切断を残す長さ（ミリ秒）。これより前に終わった切断が、期限の中のものに掛かることは無い */
const DISCONNECTIONS_KEPT_MS = Math.max(...Object.values(TRIAGE_WINDOW_MS)) + DISCONNECTED_LIMIT_MS;
/** 残す切断の数の上限。切断は短くても DISCONNECTED_AFTER_MS ごとにしか起きないので、残す長さの中ではこの数に届かない */
export const DISCONNECTIONS_MAX = 64;

/** PC の接続が切れていた間。to が null なら、今も切れている */
export type Disconnection = { readonly from: string; readonly to: string | null };
type MachineContact = { readonly last_heartbeat_at?: string | undefined; readonly disconnections?: readonly Disconnection[] | undefined };

/** PC の接続が切れていた間を古い順に。今切れていれば、最後に to が null のものが付く */
export function disconnectionsOf({ last_heartbeat_at, disconnections = [] }: MachineContact, nowMs: number): readonly Disconnection[] {
  if (last_heartbeat_at === undefined) return disconnections;
  const fromMs = Date.parse(last_heartbeat_at) + DISCONNECTED_AFTER_MS;
  return nowMs <= fromMs ? disconnections : [...disconnections, { from: new Date(fromMs).toISOString(), to: null }];
}

/** PC から連絡が届いたときに、マシンの行へ残す切断。切れていれば今で終え、古いものは落とす */
export const settledDisconnections = (machine: MachineContact, nowMs: number): { readonly from: string; readonly to: string }[] =>
  disconnectionsOf(machine, nowMs)
    .map(({ from, to }) => ({ from, to: to ?? new Date(nowMs).toISOString() }))
    .filter(({ to }) => nowMs - Date.parse(to) < DISCONNECTIONS_KEPT_MS)
    .slice(-DISCONNECTIONS_MAX);

/** 捌く期限の今。held は期限の前（untilMs は切断の分を延ばした期限）、timed_out は期限を過ぎた、disconnected は切断が長く続いて捌けなかった */
export type TriageWait = { readonly kind: "held"; readonly untilMs: number } | { readonly kind: "timed_out" } | { readonly kind: "disconnected" };

/**
 * startMs から windowMs の間だけ捌く者を待つときの、今。接続が切れていた間は期限を進めず、その合計が上限に達したら disconnected にする。
 * 期限を過ぎた後の切断は数えないので、一度 held でなくなったものは held に戻らない
 */
export function triageWait(startMs: number, windowMs: number, disconnections: readonly Disconnection[], nowMs: number): TriageWait {
  let untilMs = startMs + windowMs;
  let lostMs = 0;
  for (const { from, to } of disconnections) {
    const fromMs = Math.max(Date.parse(from), startMs);
    if (fromMs >= untilMs) break;
    const lengthMs = Math.max(0, (to === null ? nowMs : Date.parse(to)) - fromMs);
    untilMs += lengthMs;
    lostMs += lengthMs;
    if (lostMs >= DISCONNECTED_LIMIT_MS) return { kind: "disconnected" };
  }
  return nowMs < untilMs ? { kind: "held", untilMs } : { kind: "timed_out" };
}
