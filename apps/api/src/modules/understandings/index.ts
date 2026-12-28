import { understandingCodec, understandingPrefix, type UnderstandingRow } from "@nd-factory/contracts/rows/users";
import { UNDERSTANDING_STAGES, UNDERSTANDING_VIEWPOINTS, type UnderstandingStage, type UnderstandingViewpoint } from "@nd-factory/contracts/values";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { parsed, personOf } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";

// 理解の記録の操作（docs/nd-factory/beginner-mode.md の「理解をどう見るか」）。どれも呼んだ人（委任なら委任した人）の行だけを読み書きする。
// 段が変わるときだけ 1 行を追記し、書いた行は変えない。観点と段は、操作の記録にもログにも出さない

type Change = { readonly viewpoint: UnderstandingViewpoint; readonly stage: UnderstandingStage; readonly issue?: string };

const rankOf = (stage: UnderstandingStage): number => UNDERSTANDING_STAGES.indexOf(stage);

// 観点の最新の行。記録が無ければ null
async function latestOf(db: Db, userId: string, viewpoint: UnderstandingViewpoint): Promise<UnderstandingRow | null> {
  const page = await db.query("users", { partition: { column: "pk", value: `USER#${userId}` }, sort: { column: "sk", op: "begins_with", value: understandingPrefix(viewpoint) } }, { consistent: true, descending: true, limit: 1 });
  const [raw] = page.items;
  return raw === undefined ? null : parsed(understandingCodec, raw).row;
}

// 委任には、範囲の外にあるかもしれないリポジトリを知らせない（users.get の仕事のリポジトリと同じ）
const view = ({ principal }: HandlerContext, viewpoint: UnderstandingViewpoint, row: Pick<UnderstandingRow, "stage" | "at" | "issue"> | null) => ({
  viewpoint,
  stage: row?.stage ?? UNDERSTANDING_STAGES[0],
  changed_at: row?.at ?? null,
  issue: isSelf(principal) ? (row?.issue ?? null) : null,
});

const listHandler: Handler = async (_item, ctx) => {
  const userId = personOf(ctx);
  const items = await Promise.all(UNDERSTANDING_VIEWPOINTS.map(async (viewpoint) => view(ctx, viewpoint, await latestOf(ctx.db, userId, viewpoint))));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

// 並びの鍵は時刻なので、最新の行より必ず後の時刻にする（関数ごとの時計のずれと、同じミリ秒の書き込みで順が入れ替わらない）
const timeAfter = (latest: UnderstandingRow | null, { clock }: HandlerContext): string => new Date(Math.max(clock.epochMs(), latest === null ? 0 : Date.parse(latest.at) + 1)).toISOString();

// 段を動かす。direction は、advance なら 1（進めるだけ）、revert なら -1（戻すだけ）。動かないときは何も書かず、今の段を返す
const moveHandler =
  (direction: 1 | -1): Handler =>
  async (item, ctx) => {
    const { viewpoint, stage, issue } = item as Change;
    const userId = personOf(ctx);
    const latest = await latestOf(ctx.db, userId, viewpoint);
    const moved = rankOf(stage) - rankOf(latest?.stage ?? UNDERSTANDING_STAGES[0]);
    if (moved * direction <= 0) return { result: { ok: true, item: view(ctx, viewpoint, latest) }, writes: [] };
    const row = { user_id: userId, viewpoint, stage, at: timeAfter(latest, ctx), ...(issue === undefined ? {} : { issue }) };
    return { result: { ok: true, item: view(ctx, viewpoint, row) }, writes: [putIfAbsent({ table: "users", item: rowToCreate(understandingCodec, row), onConflict: "rebuild" })] };
  };

export function createUnderstandingHandlers(flags: Pick<FeatureFlags, "isOn">): Readonly<Record<string, Handler>> {
  const gated = (handler: Handler): Handler => whenFlagOn(flags, "guide.beginner_mode", handler);
  return {
    "understandings.list": gated(listHandler),
    "understandings.advance": gated(moveHandler(1)),
    "understandings.revert": gated(moveHandler(-1)),
  };
}
