import type { DeliveryFlow } from "@nd-factory/contracts/rows/local";
import type { queueFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { z } from "zod";

// 開発の流れの指標（docs/nd-factory/detail/delivery-flow.md。#1834）。`ndf run --report` の週ごとの集計から、いちばん新しい週の値を取る。
// 中央値・取り消しの数・前の週との差・比べられるかは NDF が決めた値を写す。NDF が週ごとに出さない待ちの内訳だけを、Issue の行から求める

/** 読み直す間隔と、読めなかったときに読み直す間隔（ミリ秒）。1 回の集計は数秒かかり、週ごとの値はゆっくりしか変わらない */
const READ_EVERY_MS = 60 * 60_000;
const RETRY_EVERY_MS = 5 * 60_000;

const seconds = z.number().nullish().catch(null);
const weekRow = z.looseObject({
  week: z.string(),
  merged: z.int().min(0),
  pr_to_merge_seconds_median: seconds,
  reverted: z.int().nullish().catch(null),
  compared_with: z.string().optional(),
  // 差は、どちらかの週の件数が NDF の決めた数より少ないと、どれも null になる
  change: z.looseObject({ lead_seconds_median: seconds, pr_to_merge_seconds_median: seconds, reverted_rate: seconds }).optional(),
});
const WAITS = ["ci", "queue", "human"] as const;
const issueRow = z.looseObject({ week: z.string(), lead_seconds: z.number(), breakdown: z.looseObject({ ci: z.number(), queue: z.number(), human: z.number() }) });
type IssueRow = z.infer<typeof issueRow>;
const reportOutput = z.looseObject({
  items: z.array(z.unknown()),
  metrics: z.looseObject({ repo: z.string().min(1).max(141).nullish().catch(null), by_week: z.array(weekRow) }),
});

/** 前の週より、Issue 1 件あたりの平均が最も増えた待ち。増えたものが無ければ null。多くの Issue で 0 の待ちがあるので、中央値でなく平均で比べる */
function grownWait(issues: readonly IssueRow[], week: string, before: string): Extract<DeliveryFlow, { kind: "measured" }>["grown"] {
  const meanOf = (at: string, wait: (typeof WAITS)[number]): number => {
    const waits = issues.filter((issue) => issue.week === at).map((issue) => issue.breakdown[wait]);
    return waits.reduce((sum, one) => sum + one, 0) / Math.max(1, waits.length);
  };
  const [most] = WAITS.map((wait) => ({ wait, seconds: Math.round(meanOf(week, wait) - meanOf(before, wait)) })).sort((a, b) => b.seconds - a.seconds);
  return most === undefined || most.seconds <= 0 ? null : most;
}

/** 結果 JSON から、送る 1 件を作る。集計の形でなければ null。name は、NDF がリポジトリの名前を返さないときに使う */
export function deliveryFlowOf(json: unknown, name: string): DeliveryFlow | null {
  const output = reportOutput.safeParse(json).data;
  if (output === undefined) return null;
  const { by_week: weeks } = output.metrics;
  const repo = output.metrics.repo ?? name;
  const now = weeks.at(-1);
  if (now === undefined) return { kind: "not_shown", repo, week: null, reason: "no_record" };
  const { week, compared_with, change } = now;
  const notShown = (reason: "first_week" | "few" | "no_value"): DeliveryFlow => ({ kind: "not_shown", repo, week, reason });
  const before = weeks.find((one) => one.week === compared_with);
  if (compared_with === undefined || change === undefined || before === undefined) return notShown("first_week");
  if (change.lead_seconds_median == null) return notShown("few");
  const [median, slower, reverted, revertedBefore, revertedRate] = [now.pr_to_merge_seconds_median, change.pr_to_merge_seconds_median, now.reverted, before.reverted, change.reverted_rate];
  if (median == null || slower == null || reverted == null || revertedBefore == null || revertedRate == null) return notShown("no_value");
  const issues = output.items.flatMap((raw) => issueRow.safeParse(raw).data ?? []);
  return {
    kind: "measured",
    repo,
    week,
    compared_with,
    merged: now.merged,
    pr_to_merge_seconds: median,
    pr_to_merge_change: slower,
    reverted,
    reverted_change: reverted - revertedBefore,
    worse: slower > 0 || revertedRate > 0,
    grown: slower > 0 ? grownWait(issues, week, compared_with) : null,
  };
}

/** リポジトリの作業場所（主リポジトリは null）ごとに覚えておく、最後に読めた値と、次に読む時刻（ミリ秒） */
export type FlowFacts = z.infer<typeof queueFacts>["flows"];

/**
 * リポジトリごとの値。間隔が過ぎたものだけを read で読み直し、読めなければ前の値を残す。
 * CPU を使うので 1 つずつ読む。read は、読めなければ null を返す
 */
export async function readDeliveryFlows<R extends { readonly path: string | null; readonly name: string }>(repos: readonly R[], facts: FlowFacts, nowMs: number, read: (repo: R) => Promise<unknown>): Promise<DeliveryFlow[]> {
  const flows: DeliveryFlow[] = [];
  for (const repo of repos) {
    let known = facts.get(repo.path);
    if (known === undefined || known.nextAt <= nowMs) {
      const flow = deliveryFlowOf(await read(repo), repo.name);
      known = { nextAt: nowMs + (flow === null ? RETRY_EVERY_MS : READ_EVERY_MS), flow: flow ?? known?.flow ?? null };
      facts.set(repo.path, known);
    }
    if (known.flow !== null) flows.push(known.flow);
  }
  return flows;
}
