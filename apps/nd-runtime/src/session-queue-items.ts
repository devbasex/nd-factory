import { posix } from "node:path";
import { QUEUE_REASON_MAX, QUEUE_TITLE_MAX, QUEUE_TOGETHER_MAX, QUEUE_VERIFIES_MAX, type QueueItem, queueItem, type queueWait } from "@nd-factory/contracts/rows/local";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { cut, inScreenWords } from "./approvals.ts";

// `ndf supervisor --status` のキューの 1 件を、送る形にする。読み取りと組み立ては session-queues.ts が持つ。
// 値の形をそろえる小さな関数は、session-queues.ts が実行の 1 件を送る形にするときも使う

export const looseText = z.string().nullish().catch(null);
export const looseInt = z.int().nullish().catch(null);
export const looseTime = z.iso.datetime({ offset: true }).nullish().catch(null);

type QueueWait = z.infer<typeof queueWait>;
/** 1 件の待つ理由の数と、理由 1 つの相手の Issue の数の上限（契約の queueItem の waits と queueWait の issues と同じ） */
const WAITS_MAX = 8;
const WAIT_ISSUES_MAX = 10;
const waitSchema = z.looseObject({
  kind: z.string(),
  issues: z.array(z.looseObject({ repo: z.string(), number: z.int() })).nullish().catch(null),
});
// スロットの状態と、マージの工程の中の今（#1734）。返さない前の NDF では無い
export const slotSchema = { slot: looseText, merge_phase: looseText };
/** スロットの状態とマージの工程の中の今を、語として写す。無いものは項目を付けない */
export function slotOf(raw: { slot?: string | null; merge_phase?: string | null }): Pick<QueueItem, "slot" | "merge_phase"> {
  return { ...(raw.slot == null || raw.slot === "" ? {} : { slot: word(raw.slot) }), ...(raw.merge_phase == null || raw.merge_phase === "" ? {} : { merge_phase: word(raw.merge_phase) }) };
}
export const queueItemSchema = z.looseObject({
  kind: z.string(),
  name: z.string(),
  repo: z.string(),
  result: z.string(),
  reason: looseText,
  title: looseText,
  position: looseInt,
  // 計画の全体で何番目に始まる見込みか（devbasex/ai-plugins#7228）。返さない前の NDF では無い
  start_position: looseInt,
  // 確認の Issue が確かめる元の Issue の番号の一覧（#1580）。返さない前の NDF では無い
  verifies: z.array(z.unknown()).nullish().catch(null),
  // 項目が無い（前の NDF）と、形の違うものを分ける
  waits: z.array(z.unknown()).optional().catch(undefined),
  // locked の項目の、ロックを持つマシンと今の工程。マシンの名前はフロントに出さないので読まない（#1658）
  holder: z.looseObject({ step: looseText }).optional().catch(undefined),
  // 運用の Issue の次の手順（#2513）。返さない前の NDF と、形の違うものでは無い
  operation: z
    .looseObject({ step: z.looseObject({ number: z.int().min(1), who: z.string(), text: z.string(), why: looseText }).nullable(), together: z.array(z.unknown()).nullish().catch(null) })
    .optional()
    .catch(undefined),
  // 始めたリリースの進み（devbasex/ai-plugins#7043）。返さない前の NDF と、出すかを問うだけの行では step の項目が無い
  step: looseText,
  version: looseText,
  pr: looseInt,
  started_at: looseTime,
  ...slotSchema,
});

/** 人の読む文。秘密の形に当たる行を伏せてから切る（切ってから伏せると、切れ目で形が崩れた秘密を見逃す） */
export function safeText(text: string, max: number): string {
  return cut(
    text
      .split("\n")
      .map((line) => redact(line) as string)
      .join("\n"),
    max,
  );
}

/** NDF が送った数。下限より小さいか無ければ null */
export const atLeast = (value: number | null | undefined, min: number): number | null => (value != null && value >= min ? value : null);
export const word = (text: string): string => cut(text, 32) || "-";
export const repoName = (path: string): string => cut(posix.basename(path) || "-", 128);
/** `metrics.repos` の 1 件の作業場所。文字列か、`repo` を持つ形 */
export const repoPathOf = (raw: unknown): string | null => (typeof raw === "string" ? raw : (z.looseObject({ repo: z.string() }).safeParse(raw).data?.repo ?? null));

/** 上限まで切った並びと、切った数 */
export type Limited<T> = { readonly kept: T[]; readonly rest: number };
export const limited = <T>(all: readonly T[], max: number): Limited<T> => ({ kept: all.slice(0, max), rest: Math.max(0, all.length - max) });
/** 切った数だけを、名前ごとに残す。どれも切っていなければ undefined */
export function restsOf<K extends string>(rests: Readonly<Record<K, number>>): Partial<Record<K, number>> | undefined {
  const cut = (Object.entries(rests) as [K, number][]).filter(([, count]) => count > 0);
  return cut.length === 0 ? undefined : (Object.fromEntries(cut) as Partial<Record<K, number>>);
}

/** NDF が送った番号の並び。1 以上の整数だけを、重ねず小さい順に、上限まで */
const numbersOf = (raw: readonly unknown[] | null | undefined, max: number): Limited<number> =>
  limited([...new Set((raw ?? []).filter((n): n is number => Number.isInteger(n) && (n as number) >= 1))].sort((a, b) => a - b), max);

/** 運用の Issue の次の手順。文は Issue の本文から来るので、伏せてから切る。NDF が返さなければ項目を付けない */
function operationOf(raw: z.infer<typeof queueItemSchema>["operation"], together: readonly number[]): Pick<QueueItem, "operation"> {
  if (raw === undefined) return {};
  const { step } = raw;
  return {
    operation: {
      step: step === null ? null : { number: step.number, who: word(step.who), text: safeText(step.text, QUEUE_REASON_MAX), why: step.why == null ? null : safeText(step.why, QUEUE_REASON_MAX) },
      together: [...together],
    },
  };
}

/** 始めたリリースの進み（#1968）。リリースでない項目と、進みを返さない行では項目を付けない */
function releaseProgressOf({ kind, step, version, pr, started_at }: z.infer<typeof queueItemSchema>): Pick<QueueItem, "release_progress"> {
  if (kind !== "release" || step === undefined) return {};
  const textOf = (text: string | null | undefined): string | null => (text == null || text === "" ? null : cut(text, 64));
  return { release_progress: { step: textOf(step), version: textOf(version), pr: atLeast(pr, 1), started_at: started_at == null ? null : new Date(started_at).toISOString() } };
}

/** 実行（`ndf run --status`）のリリースの行の結果を、キューの項目の語にする。`ndf supervisor --status` が手で始めたリリースに付ける語と同じ（ai-plugins の `queue/status.py` の `_OF_PROGRESS`） */
const RELEASE_RUN_RESULTS: ReadonlyMap<string, string> = new Map([
  ["waiting", "approval_held"],
  ["stopped", "stuck"],
  ["lost", "stuck"],
]);
const releaseRunSchema = z.looseObject({ kind: z.literal("release"), result: z.string() });
/** 実行のリリースの行を、キューの 1 件にする。`ndf run --status` はリポジトリを返さないので、呼ぶ側が渡す。リリースの行でないか、形が違えば null */
export function releaseItemOf(repo: string, raw: unknown): QueueItem | null {
  const row = releaseRunSchema.safeParse(raw).data;
  return row === undefined ? null : queueItemOf({ ...row, repo, result: RELEASE_RUN_RESULTS.get(row.result) ?? row.result });
}

/** 待っている理由。NDF が返さなければ null */
function waitsOf(raw: readonly unknown[] | undefined): Limited<QueueWait> | null {
  if (raw === undefined) return null;
  const all = raw.flatMap((one) => {
    const wait = waitSchema.safeParse(one).data;
    if (wait === undefined) return [];
    const { kept, rest } = limited((wait.issues ?? []).filter((i) => i.number >= 1 && i.repo.length > 0 && i.repo.length <= 141), WAIT_ISSUES_MAX);
    return [{ kind: word(wait.kind), issues: kept.map(({ repo, number }) => ({ repo, number })), ...(rest === 0 ? {} : { issues_rest: rest }) }];
  });
  return limited(all, WAITS_MAX);
}

/** キューの 1 件。形が違えば null */
export function queueItemOf(raw: unknown): QueueItem | null {
  const parsed = queueItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { kind, name, repo, result, reason, title, position, start_position, holder, operation } = parsed.data;
  const waits = waitsOf(parsed.data.waits);
  // 確認の Issue が確かめる元の Issue の番号。1 つも無ければ項目を付けない
  const verifies = numbersOf(parsed.data.verifies, QUEUE_VERIFIES_MAX);
  const together = numbersOf(operation?.together, QUEUE_TOGETHER_MAX);
  const rest = restsOf({ verifies: verifies.rest, waits: waits?.rest ?? 0, together: together.rest });
  const item = queueItem.safeParse({
    kind: word(kind),
    repo: repoName(repo),
    name: cut(name, 64),
    result: word(result),
    // NDF の質問の文の語を、フロントの語にそろえる
    reason: reason == null ? null : safeText(inScreenWords(reason), QUEUE_REASON_MAX),
    title: title == null ? null : safeText(title, QUEUE_TITLE_MAX),
    position: atLeast(position, 1),
    ...(start_position != null && start_position >= 1 ? { start_position } : {}),
    ...(verifies.kept.length === 0 ? {} : { verifies: verifies.kept }),
    ...(holder === undefined ? {} : { holder: { step: holder.step == null || holder.step === "" ? null : cut(holder.step, 64) } }),
    ...operationOf(operation, together.kept),
    ...releaseProgressOf(parsed.data),
    ...slotOf(parsed.data),
    waits: waits?.kept ?? null,
    ...(rest === undefined ? {} : { rest }),
  });
  return item.success ? item.data : null;
}
