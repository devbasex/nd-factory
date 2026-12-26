import { isOrderable } from "@nd-factory/contracts/queue-order";
import { z } from "zod";

// `ndf supervisor --status` の結果のうち、計画に無い自分の Issue / チケットを決めるのに使う値（#2615。docs/nd-factory/detail/own-issues.md）。
// フロントへ送るキューは上限で切るので、切る前の番号を手元だけで持つ。送らない

/** 計画のリポジトリ 1 つ。outside は流してよい範囲の外にある番号、queued は順番待ちの項目の名前（並び順） */
type PlannedRepo = { readonly leaving: boolean; readonly numbers: ReadonlySet<number>; readonly outside: ReadonlySet<number>; readonly queued: readonly string[] };
/** `ndf supervisor --ask` の要望 1 つを NDF が判断した結果 */
type WishOutcome = { readonly repo: string; readonly text: string; readonly at: string; readonly refused: boolean; readonly reasons: readonly string[] };
/** repos のキーは clone の場所。at は読んだ時刻（ミリ秒） */
export type PlanFacts = { readonly at: number; readonly repos: ReadonlyMap<string, PlannedRepo>; readonly wishes: readonly WishOutcome[] };

const numbers = z.array(z.int()).catch([]);
const planOutput = z.looseObject({
  metrics: z.looseObject({ repos: z.array(z.unknown()).nullish().catch(null), judgments: z.array(z.unknown()).nullish().catch(null) }),
  items: z.array(z.unknown()),
});
const repoRow = z.looseObject({
  repo: z.string(),
  leaving: z.boolean().optional().catch(undefined),
  queue: numbers.optional(),
  running: numbers.optional(),
  outside_why: z.record(z.string(), numbers).optional().catch(undefined),
});
const itemRow = z.looseObject({ kind: z.string(), name: z.string().regex(/^#\d+$/), repo: z.string(), result: z.string(), position: z.int().nullish().catch(null) });
const judgmentRow = z.looseObject({ repo: z.string(), wishes: z.array(z.unknown()) });
const wishRow = z.looseObject({ text: z.string(), at: z.string(), result: z.string(), reasons: z.array(z.string()).catch([]) });
/** 流してよい範囲の外にある理由のうち、担当者のためのもの。本人が担当の Issue だけを読むので、範囲の外とは言わない */
const ASSIGNEE_WHYS: ReadonlySet<string> = new Set(["no_assignee", "other_assignee"]);

/** 並び順の無い項目は後ろに置く */
const LAST = Number.MAX_SAFE_INTEGER;

/** 結果 JSON から取る。形が違えば null（計画に無いとは言えない） */
export function planFactsOf(json: unknown, at: number): PlanFacts | null {
  const output = planOutput.safeParse(json).data;
  if (output === undefined) return null;
  const items = output.items.flatMap((raw) => itemRow.safeParse(raw).data ?? []);
  const repos = (output.metrics.repos ?? []).flatMap((raw) => {
    const row = repoRow.safeParse(raw).data;
    if (row === undefined) return [];
    const own = items.filter(({ repo }) => repo === row.repo);
    const queued = own.filter(isOrderable).sort((a, b) => (a.position ?? LAST) - (b.position ?? LAST));
    return [[row.repo, {
      leaving: row.leaving === true,
      numbers: new Set([...own.map(({ name }) => Number(name.slice(1))), ...(row.queue ?? []), ...(row.running ?? [])]),
      outside: new Set(Object.entries(row.outside_why ?? {}).flatMap(([why, found]) => (ASSIGNEE_WHYS.has(why) ? [] : found))),
      queued: queued.map(({ name }) => name),
    }] as const];
  });
  const wishes = (output.metrics.judgments ?? []).flatMap((raw) => {
    const judged = judgmentRow.safeParse(raw).data;
    return (judged?.wishes ?? []).flatMap((one) => {
      const wish = wishRow.safeParse(one).data;
      return judged === undefined || wish === undefined ? [] : [{ repo: judged.repo, text: wish.text, at: wish.at, refused: wish.result === "refused", reasons: wish.reasons }];
    });
  });
  return { at, repos: new Map(repos), wishes };
}
