import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import type { MessageKey } from "../i18n/translate.ts";
import type { NoticePress } from "../sw/notice-messages.ts";

// 直前の API の失敗と、出ているエラーを、このタブのメモリにだけ覚える（docs/nd-factory/problem-report.md の「添えるもの」）。
// 応答の本文・送った値・例外の文は受け取らない。下の形に写してから覚えるので、余分な項目や文が渡っても残らない

const MAX_FAILURES = 10;
const FAILURE_KEEP_MS = 30 * 60 * 1000;

// 理由のコードと例外の種類の名前。文は空白か記号を含むので、この形に合わない
const code = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/).catch("unknown");
// 会話の本文が増えないときの、理由を見分ける値。newer_trimmed は新しい側の行を落としているか、read は増えない間に読んだチャンクの数
const bodyShape = z.object({ newer_trimmed: z.boolean(), read: z.number().int() });
const failureShape = z.object({ operation: z.string().regex(/^[a-z_]+(\.[a-z_]+)+$/).catch("unknown"), status: z.number().int().catch(0), reason: code, body: bodyShape.optional().catch(undefined) });
// key は、名前を埋める前の文のキー。描画の失敗は、例外の種類の名前だけを持ち、文を持たない
const errorShape = z.object({ code, key: z.custom<MessageKey>((key) => typeof key === "string" && /^[A-Za-z][\w.]*$/.test(key)).nullable().catch(null) });

/** API の失敗。status の 0 は、応答を受け取れなかった通信の失敗 */
export type ApiFailure = z.infer<typeof failureShape> & { count: number; first: number; last: number };
export type ShownError = z.infer<typeof errorShape>;

// 古い順。同じ失敗が続いたら、数えて後ろへ移す
let failures: readonly ApiFailure[] = [];
let shown: ReadonlySet<ShownError> = new Set();
// 通知を押した後の段階。古い順。端末に残すのは Service Worker で、ここは知らされた写しを持つ
let presses: readonly NoticePress[] = [];
// サインアウトのたびに進む。前のサインインで送った呼び出しの失敗を、消した後に覚えない
let generation = 0;

const fresh = (now: number) => failures.filter(({ last }) => now - last <= FAILURE_KEEP_MS);

/** 送る前に呼び、失敗を覚える関数を受け取る */
export function apiFailureRecorder(operation: string): (failed: Pick<ApiFailure, "status" | "reason" | "body">) => void {
  const started = generation;
  return (failed) => {
    if (started !== generation) return;
    const failure = failureShape.parse({ ...failed, operation });
    const now = createClock().epochMs();
    const isSame = (one: ApiFailure) => one.operation === failure.operation && one.status === failure.status && one.reason === failure.reason;
    const kept = fresh(now);
    const before = kept.find(isSame);
    failures = [...kept.filter((one) => !isSame(one)), { ...failure, count: (before?.count ?? 0) + 1, first: before?.first ?? now, last: now }].slice(-MAX_FAILURES);
  };
}

/** 出したエラーを覚える。返す関数を、エラーが消えたときに呼ぶ */
export function rememberShownError(error: ShownError): () => void {
  const entry = errorShape.parse(error);
  shown = new Set([...shown, entry]);
  return () => {
    shown = new Set([...shown].filter((one) => one !== entry));
  };
}

/** 描画の失敗を覚える。例外の文とスタックは読まない */
export const rememberRenderFailure = (error: unknown): (() => void) => rememberShownError({ code: error instanceof Error ? error.name : "unknown", key: null });

/** Service Worker が知らせた、通知を押した後の段階を覚える */
export function rememberNoticePresses(told: readonly NoticePress[]): void {
  presses = told;
}

/** 30 分以内の API の失敗と、今出ているエラーと、通知を押した後の段階。どれも新しい順 */
export const frontFailures = (): { failures: readonly ApiFailure[]; shown: readonly ShownError[]; presses: readonly NoticePress[] } => ({
  failures: fresh(createClock().epochMs()).reverse(),
  shown: [...shown].reverse(),
  presses: [...presses].reverse(),
});

/** サインアウトで消す */
export function forgetFrontFailures(): void {
  generation += 1;
  failures = [];
  shown = new Set();
  presses = [];
}
