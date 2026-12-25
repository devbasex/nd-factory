import type { ContextExtensionAnswered, ContextExtensionOutcome, ContextExtensionReport } from "@nd-factory/contracts/machine-endpoint";
import type { ContextExtension, ContextExtensionAnswer } from "@nd-factory/contracts/rows/local/context-extension";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { whenFlagOn } from "../saas/index.ts";
import { readContainers } from "./consultations.ts";
import { patched, readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownSession } from "./inputs.ts";
import { wakeMachines } from "./wake.ts";

// 会話の量の上限の延長の待ちと答え（docs/nd-factory/context-extension.md の「渡す値の形」）。待ちはセッションのコンテナの行に最新の 1 つだけを持ち、
// ハートビートで受けて一覧で返す。答えはハートビートの応答で渡す。延ばせたかを決めるのは NDF で、ここの期限の判定は早めに断るためのものである

/** 答えた待ちを、期限の後も残す長さ。フロントが結果を読み、nd ランタイムが結果を送り終えるための間 */
const ANSWERED_KEEP_MS = 60_000;

const isWaiting = ({ until }: ContextExtension, nowMs: number): boolean => nowMs < Date.parse(until);
const isKept = ({ until }: ContextExtension, nowMs: number): boolean => nowMs < Date.parse(until) + ANSWERED_KEEP_MS;

/** 一覧に出す待ち。動いていないセッションと、答えの無いまま期限を過ぎた待ちには無い */
export function shownExtension({ state, context_extension: held }: SessionContainerRow, nowMs: number) {
  if (state !== "running" || held === undefined || !(held.answered === null ? isWaiting(held, nowMs) : isKept(held, nowMs))) return undefined;
  return { wait_id: held.wait_id, until: held.until, answer: held.answered?.answer ?? null, result: held.result };
}

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

/** 持ち主本人の答えを、待ちに 1 つだけ残して nd ランタイムを起こす */
const answerHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly session_id: string; readonly wait_id: string; readonly answer: ContextExtensionAnswer };
    const { principal } = ctx;
    const own = isSelf(principal) ? await ownSession(ctx, item) : null;
    const row = own === null ? null : await readContainer(ctx.db, own.machine.machine_id, own.sessionId);
    if (!isSelf(principal) || row === null) return refuse(404, "not_found");
    const held = row.context_extension;
    if (row.state !== "running" || held?.wait_id !== item.wait_id) return refuse(409, "state_mismatch");
    const { wait_id, answer } = item;
    const result = { ok: true as const, item: { session_id: row.session_id, wait_id, answer } };
    if (held.answered !== null) return held.answered.answer === answer ? { result, writes: [] } : refuse(409, "extension_answered");
    if (!isWaiting(held, ctx.clock.epochMs())) return refuse(409, "extension_expired");
    const answered = { answer_id: newIdempotencyKey(ctx.clock), answer };
    return {
      result,
      // 並んだ書き込みに外れたら読み直す。先に届いた答えがあれば extension_answered になり、ほかの欄だけが変わったなら答えを残す
      writes: [{ ...patched(row, { context_extension: { ...held, answered } }, ctx.clock.iso()), onConflict: "rebuild" }],
      auditContextExtension: { wait_id, answer },
      afterCommit: async () => void (await wakeMachines(deps, ctx.db, principal.userId, { type: "wake", machineId: row.machine_id })),
    };
  };

export const contextExtensionHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_context_extensions.answer": whenFlagOn(deps.flags ?? { isOn: async () => false }, "context_extension", answerHandler(deps)),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** 届いた待ちと結果を当てた後の値。消すなら null、変わらなければ held のまま */
function received(held: ContextExtension | undefined, report: ContextExtensionReport | undefined, outcome: ContextExtensionOutcome | undefined): ContextExtension | null | undefined {
  const wait = report?.wait;
  if (wait !== undefined && wait !== null && wait.wait_id !== held?.wait_id) return { ...wait, answered: null, result: null };
  if (held === undefined) return held;
  // 答えた待ちは、結果を出せるように残す
  if (wait === null && held.answered === null) return null;
  const isOutcome = outcome !== undefined && held.result === null && outcome.wait_id === held.wait_id && outcome.answer_id === held.answered?.answer_id;
  return isOutcome ? { ...held, result: outcome.result } : held;
}

/** ハートビートの待ちと、答えを渡した結果を行に書く。このマシンの動いているセッションの分だけを受ける */
export async function contextExtensionsHeartbeat(db: Db, machineId: string, reports: readonly ContextExtensionReport[], outcomes: readonly ContextExtensionOutcome[], nowMs: number): Promise<void> {
  if (reports.length === 0 && outcomes.length === 0) return;
  for (const row of (await readContainers(db, machineId)).filter(({ state }) => state === "running")) {
    const held = row.context_extension;
    const of = ({ session_id }: { readonly session_id: string }): boolean => session_id === row.session_id;
    const next = received(held, reports.find(of), outcomes.find(of));
    if (next === held) continue;
    const now = new Date(nowMs).toISOString();
    const write: TransactItem = next === null || next === undefined ? patched(row, {}, now, ["context_extension"]) : patched(row, { context_extension: next }, now);
    // 並んだ書き込みに外れたら、待ちは次のハートビートで、結果は同じ答えをもう一度渡したときに届き直す
    await writeAtomically(db, [write]);
  }
}

/** まだ結果を受けていない答え。期限の 60 秒後まで返す */
export async function contextExtensionAnswers(db: Db, machineId: string, nowMs: number): Promise<ContextExtensionAnswered[]> {
  return (await readContainers(db, machineId)).flatMap(({ session_id, state, context_extension: held }) =>
    state === "running" && held !== undefined && held.answered !== null && held.result === null && isKept(held, nowMs) ? [{ session_id: session_id as Id<"ses">, wait_id: held.wait_id, ...held.answered }] : [],
  );
}
