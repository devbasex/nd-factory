import type { DefaultBranchRead, DefaultBranchWanted } from "@nd-factory/contracts/machine-endpoint";
import type { FirstGuideRow } from "@nd-factory/contracts/rows/first-guides";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { FIRST_GUIDE_VIEW_PREFIX, firstGuideViewCodec, firstGuideViewKey, type FirstGuideViewRow } from "@nd-factory/contracts/rows/local/first-guide-views";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { firstGuideProgress } from "@nd-factory/core/first-guide";
import type { Id } from "@nd-factory/core/ids";
import { loadGuide } from "../first-guides/rows.ts";
import { supportsFeature } from "../machines/features.ts";
import { load, loadAll } from "../projects/rows.ts";
import type { LocalDeps } from "./deps.ts";
import { ownSession } from "./inputs.ts";
import { ANY } from "./rows.ts";
import { patched, readContainer } from "./session-containers/rows.ts";
import { wakeMachines } from "./wake.ts";

// 最初の 1 件の案内を開いている会話（#4014。detail/users-and-teams.md の「既定のブランチの承認の範囲」）。first_guides.get の viewing で残し、
// ハートビートの応答で nd ランタイムに、既定のブランチの承認の範囲を読むよう頼む。読んだ値は、セッションのコンテナの行の repository_facts に足す

// 開いているとみなす長さ（ミリ秒）。ハートビートの間隔（60 秒）より長くし、読み直しが 1 回抜けても切らさない
const VIEW_WINDOW_MS = 75_000;
// 行の期限（秒）。開いているとみなす長さを過ぎた行は使わない
const VIEW_TTL_SECONDS = 3_600;
// 行を書き直さない間隔（ミリ秒）。フロントの読み直しのたびに書かない
const VIEW_MIN_GAP = 10_000;

export type GuideViewing = { readonly machine_id: string; readonly session_id: string };

const viewAge = (view: FirstGuideViewRow | undefined, nowMs: number): number => (view === undefined ? Number.POSITIVE_INFINITY : nowMs - Date.parse(view.viewed_at));

/** 開いていることを残す。しばらく開いていなかったら nd ランタイムを起こし、次の間隔を待たずに頼む。書けないときも、読み出しの応答は変えない */
async function markViewed(deps: LocalDeps, db: Db, machine: MachineRow, sessionId: string, nowMs: number): Promise<void> {
  const ids = { machine_id: machine.machine_id, session_id: sessionId };
  try {
    const age = viewAge((await load<FirstGuideViewRow>(db, firstGuideViewCodec, firstGuideViewKey(ids), "local"))?.row, nowMs);
    if (age < VIEW_MIN_GAP) return;
    const item = rowToCreate(firstGuideViewCodec, { version: 1, ...ids, viewed_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + VIEW_TTL_SECONDS });
    await writeOne(db, { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });
    if (age > VIEW_WINDOW_MS) await wakeMachines(deps, db, machine.user_id as Id<"usr">, { type: "wake", machineId: machine.machine_id });
  } catch (error) {
    deps.log?.warn("最初の 1 件の案内を開いている会話を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * 案内を開いているセッションを残し、そのマシンの nd ランタイムが既定のブランチを読めるかを返す。自分のセッションでなければ null。
 * 残すのは本人のログインで、案内を閉じていないときだけである。委任した AI の読み出しでは読み取りを増やさない
 */
export async function viewedGuide(deps: LocalDeps, ctx: HandlerContext, viewing: GuideViewing, guide: FirstGuideRow | null): Promise<boolean | null> {
  const own = await ownSession(ctx, viewing);
  if (own === null || (await readContainer(ctx.db, own.machine.machine_id, own.sessionId)) === null) return null;
  const canRead = supportsFeature(own.machine, "default_branch_read");
  if (canRead && isSelf(ctx.principal) && guide?.closed === false) await markViewed(deps, ctx.db, own.machine, own.sessionId, ctx.clock.epochMs());
  return canRead;
}

/** 4 つの段が、どれも済んだか */
function isFinished(guide: FirstGuideRow, { repository_facts }: SessionContainerRow): boolean {
  const { states } = firstGuideProgress({ facts: repository_facts ?? null, readsDefaultBranch: true, taskFinishedAt: guide.task?.finished_at ?? null, resultSeenAt: guide.seen_at ?? null });
  return Object.values(states).every((state) => state === "done");
}

/** 既定のブランチを読むよう頼むセッション。案内を開いた会話が無いか、案内を閉じたか、4 つの段が済んでいれば空 */
export async function defaultBranchesWanted(db: Db, { machine_id, user_id }: Pick<MachineRow, "machine_id" | "user_id">, nowMs: number): Promise<DefaultBranchWanted[]> {
  const views = (await loadAll<FirstGuideViewRow>(db, firstGuideViewCodec, `MACHINE#${machine_id}`, FIRST_GUIDE_VIEW_PREFIX, "local")).map(({ row }) => row).filter((row) => viewAge(row, nowMs) <= VIEW_WINDOW_MS);
  if (views.length === 0) return [];
  const guide = (await loadGuide(db, user_id))?.row;
  if (guide === undefined || guide.closed) return [];
  const containers = await Promise.all(views.map(async ({ session_id }) => await readContainer(db, machine_id, session_id)));
  // ミッションのセッションには案内を出さない
  return containers.flatMap((row) => (row === null || row.state !== "running" || row.consultation !== undefined || isFinished(guide, row) ? [] : [{ session_id: row.session_id, repository: row.repository }]));
}

/** 読んだ後の、リポジトリの値。読めなければ、前に読めた 3 つの値を消す。変えるものが無ければ null */
function nextFacts(before: SessionContainerRow["repository_facts"], facts: DefaultBranchRead["facts"]): NonNullable<SessionContainerRow["repository_facts"]> | null {
  if (facts === null && before === undefined) return null;
  const { phase: _phase, approval_elsewhere: _elsewhere, phase_recommended: _recommended, ...kept } = before ?? { ndf: false, branches: [] };
  const next = { ...kept, ...facts };
  const keys = new Set([...Object.keys(next), ...Object.keys(before ?? {})]) as Set<keyof typeof next>;
  // ブランチの一覧は変えない
  return before !== undefined && [...keys].every((key) => key === "branches" || next[key] === before[key]) ? null : next;
}

/** 読んだ結果を、セッションのコンテナの行に書く。ほかの書き込みと重なったら、次に読んだ値で書く */
export async function defaultBranchReadsCreate(db: Db, machineId: string, reads: readonly DefaultBranchRead[], nowMs: number): Promise<void> {
  for (const { session_id, facts } of reads) {
    const row = await readContainer(db, machineId, session_id);
    const next = row === null ? null : nextFacts(row.repository_facts, facts);
    if (row !== null && next !== null) await writeOne(db, patched(row, { repository_facts: next }, new Date(nowMs).toISOString()));
  }
}
