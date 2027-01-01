import { type FrontReasonRule, type FrontTarget, HOLDING } from "./front-check.ts";
import { type LocalSessionStatus, parseLocalSessionStatus } from "./local-session-status.ts";
import type { SessionQueue } from "./rows/local/session-queues.ts";
import { sha256HexOf } from "./sha256.ts";

// 照らし（front-check.ts）のうち、15 分ごとの対象と、両側の値を比べる要約値。
// nd ランタイムは会話の状態と計画を、変わったときだけ送る。受け取られた後にサーバーの行がずれても気付けるよう、毎回の要約値で比べる

const MINUTE = 60_000;

const differing = (fix: "state" | "queue"): Readonly<Record<string, FrontReasonRule>> => ({ ...HOLDING, differs: { limit_ms: 0, fix } });

/** 15 分ごとに照らす対象 */
export const FRONT_STATE_TARGETS = {
  // セッションと会話の状態
  session: { name: "session", every_ms: 15 * MINUTE, compares_stopped: true, reasons: differing("state") },
  // 計画と実行
  queue: { name: "queue", every_ms: 15 * MINUTE, compares_stopped: true, reasons: differing("queue") },
} as const satisfies Readonly<Record<string, FrontTarget>>;

export const isFrontStateTarget = (name: string): boolean => Object.hasOwn(FRONT_STATE_TARGETS, name);

/**
 * 要約値の作り方の版。両側で違えば比べない。会話の状態か計画の項目を足す・消すか、下の関数を変えたら上げる。
 * 上げないと、項目を知らない側が落とした値との違いを、食い違いと数え続ける（front-states.test.ts が項目の一覧を縛る）
 */
export const FRONT_DIGEST_VERSION = 1;

/** 保存で項目の順が変わっても同じ文字列にする */
const inKeyOrder = (_key: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
const digestOf = (value: unknown): string => sha256HexOf(JSON.stringify(value, inKeyOrder)).slice(0, 16);

/** 会話の状態の要約値。行へ書く形にそろえ、中身が同じでも変わる時刻（updated_at）は入れない */
export function statusDigest(status: LocalSessionStatus): string {
  const { updated_at: _updated, ...rest } = parseLocalSessionStatus(status) ?? { schema: null };
  return digestOf(rest);
}

/**
 * 計画と実行の要約値。項目と実行の since と title は入れない。since は API が付け、title は nd ランタイムが読めなければ API が前の値を残すので、
 * 正しく届いても送った値と違いうる
 */
export function queueDigest(queue: SessionQueue): string {
  const sent = <T extends { readonly since?: unknown; readonly title?: unknown }>({ since: _since, title: _title, ...rest }: T) => rest;
  return digestOf({ ...queue, items: queue.items.map(sent), runs: queue.runs.map(sent) });
}
