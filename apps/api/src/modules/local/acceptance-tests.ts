import { type AcceptanceSummaries, type AcceptanceTestsCreateRequest, type AcceptanceWanted } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { acceptanceStart, acceptanceTest, acceptanceTestCodec, acceptanceTestKey, acceptanceTestPrefix, type AcceptanceTestRow, acceptanceTestsCodec, acceptanceTestsKey, acceptanceTestsPrefix, type AcceptanceTestsRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { transactionsOf } from "@nd-factory/core/change-marks";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { openApprovals, stateOf } from "../decisions/waiting.ts";
import { load, loadAll, personOf } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import { acceptanceStartHandler } from "./acceptance-start-handler.ts";
import { deleteStarts, readStarts, type Started, testKeyOf } from "./acceptance-starts.ts";
import { readContainers } from "./consultations.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownSession } from "./inputs.ts";
import { RESPONSE_ENCODED_LIMIT } from "./reads.ts";
import { ANY, isExpired, purgePrefix } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";

// 受け入れテストの一覧（#2520。docs/nd-factory/detail/acceptance-tests.md）。行は NDF が決め、nd ランタイムが送る。API は置いて、持ち主へ返す

/** 行と見出しを残す長さ（秒）。セッションのキューと同じ 30 日 */
const ROW_TTL_SECONDS = 30 * 86_400;
/** 残りがこれより短い一覧は、変わっていなくても送り直してもらう（ミリ秒）。変わらない一覧を、期限で消さない */
const RENEW_BEFORE_MS = 15 * 86_400_000;

const pkOf = (machineId: string): string => `MACHINE#${machineId}`;
const isOn = async (deps: LocalDeps, machine: Pick<MachineRow, "user_id">): Promise<boolean> => (await deps.flags?.isOn("acceptance_tests", machine.user_id as Id<"usr">)) ?? false;

const readHeadings = async (db: Db, machineId: string, sessionId: string, nowMs: number): Promise<AcceptanceTestsRow[]> =>
  (await loadAll<AcceptanceTestsRow>(db, acceptanceTestsCodec, pkOf(machineId), acceptanceTestsPrefix(sessionId), "local")).map(({ row }) => row).filter(({ expire_at }) => !isExpired(expire_at, nowMs));

const readTests = async (db: Db, machineId: string, sessionId: string, github: string): Promise<AcceptanceTestRow[]> =>
  (await loadAll<AcceptanceTestRow>(db, acceptanceTestCodec, pkOf(machineId), acceptanceTestPrefix(sessionId, github), "local")).map(({ row }) => row);

/** セッションの一覧に出ている行。見出しに無い行（受けている途中の行）は、出ていないものとする */
async function readListedTest(db: Db, item: { readonly machine_id: string; readonly session_id: string; readonly github: string; readonly test_id: string }, nowMs: number): Promise<AcceptanceTestRow | null> {
  const [heading, test] = await Promise.all([load<AcceptanceTestsRow>(db, acceptanceTestsCodec, acceptanceTestsKey(item), "local"), load<AcceptanceTestRow>(db, acceptanceTestCodec, acceptanceTestKey(item), "local")]);
  return heading === null || test === null || isExpired(heading.row.expire_at, nowMs) || !heading.row.test_ids.includes(item.test_id) ? null : test.row;
}

// ---- 答えを待つ依頼 ----

/**
 * マシンのセッションが待っている、持ち主の受け入れテストの検証依頼。同じテストの依頼が 2 つ以上あれば、後から出したもの。
 * 始めたテストの依頼は承認待ち・問い合わせに出ないので、どのセッションが出したものも引けるようにする
 */
async function askedTests(db: Db, userId: string, machineIds: Iterable<string>): Promise<ReadonlyMap<string, string>> {
  const opens = (await Promise.all([...new Set(machineIds)].map((machineId) => openApprovals(db, machineId)))).flat();
  const asked = opens.flatMap(({ approval }) => {
    if (approval === null || stateOf(approval.row) !== "waiting") return [];
    const { origin, acceptance_test_id, approval_id } = approval.row;
    return origin?.owner_id !== userId || acceptance_test_id === undefined ? [] : [[testKeyOf(origin.repository, acceptance_test_id), approval_id] as const];
  });
  // 依頼の ID は時刻の順に並ぶ
  return new Map(asked.sort(([, a], [, b]) => (a < b ? -1 : 1)));
}

// ---- 読み出し ----

/** リポジトリ 1 つの見出しと行を、応答の形にする。行の列は、鍵と残す期限を zod（知らない列を落とす）で除く */
function listedOf(heading: AcceptanceTestsRow, rows: readonly AcceptanceTestRow[], starts: ReadonlyMap<string, Started>, asked: ReadonlyMap<string, string>) {
  const byId = new Map(rows.map((row) => [row.test_id, row]));
  const tests = heading.test_ids.flatMap((testId) => {
    const row = byId.get(testId);
    if (row === undefined) return [];
    const key = testKeyOf(heading.github, testId);
    const started = starts.get(key);
    return [{ ...acceptanceTest.strip().parse(row), started: started === undefined ? null : acceptanceStart.strip().parse(started.row), delivery: started?.delivery ?? null, approval_id: asked.get(key) ?? null }];
  });
  const { machine_id, session_id, github, read_at, total, url, waiting_rest, repositories_rest } = heading;
  return { machine_id, session_id, github, read_at, total, url, rest: Math.max(0, total - tests.filter(({ waiting }) => waiting === null).length), ...(waiting_rest === undefined ? {} : { waiting_rest }), ...(repositories_rest === undefined ? {} : { repositories_rest }), tests };
}

// 応答の大きさは、要求の全体（複数の要素）で共有する
const USED_KEY = Symbol("acceptance_tests.response_bytes");
const usedBytes = (ctx: HandlerContext): number => (ctx.requestScope.get(USED_KEY) as number | undefined) ?? 0;

const listHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly session_id: string; readonly cursor?: string };
  const own = await ownSession(ctx, item);
  if (own === null) return EMPTY_LIST;
  const machineId = own.machine.machine_id;
  const nowMs = ctx.clock.epochMs();
  const headings = (await readHeadings(ctx.db, machineId, own.sessionId, nowMs)).filter(({ github }) => item.cursor === undefined || github.toLowerCase() >= item.cursor);
  if (headings.length === 0) return EMPTY_LIST;
  const userId = personOf(ctx);
  const starts = await readStarts(ctx.db, userId, nowMs);
  const asked = await askedTests(ctx.db, userId, [machineId, ...[...starts.values()].map(({ row }) => row.machine_id)]);
  const items: ReturnType<typeof listedOf>[] = [];
  for (const heading of headings) {
    const listed = listedOf(heading, await readTests(ctx.db, machineId, own.sessionId, heading.github), starts, asked);
    const used = usedBytes(ctx);
    const bytes = used + Buffer.byteLength(JSON.stringify(listed));
    // 1 つのリポジトリは、必ず 1 回の応答に収まる（上限の 200 件と欄の長さから）
    if (used > 0 && bytes > RESPONSE_ENCODED_LIMIT) return { result: { ok: true, items, next_cursor: heading.github.toLowerCase() }, writes: [] };
    ctx.requestScope.set(USED_KEY, bytes);
    items.push(listed);
  }
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

export const acceptanceTestHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => {
  const whenOn = (handler: Handler): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "acceptance_tests", handler);
  return { "acceptance_tests.list": whenOn(listHandler), "acceptance_tests.start": whenOn(acceptanceStartHandler(deps, readListedTest)) };
};

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/**
 * ハートビートの要約値と数を、置いてある見出しと照らし、送ってほしい一覧を返す。知らせに無くなったリポジトリの一覧は消す。
 * トグルが Off の間は何も頼まない
 */
export async function acceptanceTestsWanted(deps: LocalDeps, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, summaries: readonly AcceptanceSummaries[], nowMs: number): Promise<AcceptanceWanted[]> {
  if (summaries.length === 0 || !(await isOn(deps, machine))) return [];
  const machineId = machine.machine_id;
  const running = new Set((await readContainers(db, machineId)).filter(({ state }) => state === "running").map(({ session_id }) => session_id as string));
  const wanted: AcceptanceWanted[] = [];
  for (const { session_id, lists } of summaries) {
    if (!running.has(session_id)) continue;
    const held = new Map((await readHeadings(db, machineId, session_id, nowMs)).map((heading) => [heading.github.toLowerCase(), heading]));
    for (const { github, digest, total } of lists) {
      const heading = held.get(github.toLowerCase());
      held.delete(github.toLowerCase());
      if (heading?.digest !== digest || heading.total !== total || heading.expire_at * 1000 - nowMs < RENEW_BEFORE_MS) wanted.push({ session_id, github });
    }
    for (const gone of held.values()) {
      await writeAtomically(db, [{ table: "local", op: "delete", key: acceptanceTestsKey(gone), condition: ANY, onConflict: "fail" }]);
      await purgePrefix(db, machineId, acceptanceTestPrefix(session_id, gone.github));
      await deleteStarts(db, machine.user_id, session_id, gone.github, () => true);
    }
  }
  return wanted;
}

type AcceptanceTestsReceived =
  | { readonly ok: false; readonly status: number; readonly reason: string }
  // afterCommit は、書き込みが確定した後に、新しい一覧に無い行を消す
  | { readonly ok: true; readonly result: "recorded" | "incomplete"; readonly writes: readonly TransactItem[]; readonly afterCommit: () => Promise<void> };

/** nd ランタイムが送った行と見出しを受ける。書き込みを返し、要求の照合と 1 回のトランザクションで書く */
export async function acceptanceTestsCreate(deps: LocalDeps, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, { session_id, github, tests, heading }: AcceptanceTestsCreateRequest, nowMs: number): Promise<AcceptanceTestsReceived> {
  if (!(await isOn(deps, machine))) return { ok: false, status: 404, reason: "feature_disabled" };
  const machine_id = machine.machine_id as Id<"mch">;
  const container = await readContainer(db, machine_id, session_id);
  if (container?.state !== "running") return { ok: false, status: 404, reason: "not_found" };
  const received = new Set(tests.map(({ test_id }) => test_id));
  const kept = new Set(heading?.test_ids);
  const before = heading === undefined ? [] : (await readTests(db, machine_id, session_id, github)).map(({ test_id }) => test_id);
  const known = new Set([...before, ...received]);
  if ([...kept].some((testId) => !known.has(testId))) return { ok: true, result: "incomplete", writes: [], afterCommit: async () => {} };

  const common = { version: 1, machine_id, session_id, github, expire_at: Math.floor(nowMs / 1000) + ROW_TTL_SECONDS };
  const put = (item: ReturnType<typeof rowToCreate>): TransactItem => ({ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });
  return {
    ok: true,
    result: "recorded",
    writes: [
      // 削除の途中のセッションに書かない（消した後に行が残る）
      { table: "local", op: "check", key: sessionContainerKey(container), condition: cond.eq("state", "running"), onConflict: "fail" },
      ...tests.map((test) => put(rowToCreate(acceptanceTestCodec, { ...common, ...test }))),
      ...(heading === undefined ? [] : [put(rowToCreate(acceptanceTestsCodec, { ...common, ...heading }))]),
    ],
    afterCommit: async () => {
      if (heading === undefined) return;
      const gone = [...known].filter((testId) => !kept.has(testId)).map((test_id): TransactItem => ({ table: "local", op: "delete", key: acceptanceTestKey({ machine_id, session_id, github, test_id }), condition: ANY, onConflict: "fail" }));
      for (const group of transactionsOf(gone)) await writeAtomically(db, group);
      if (gone.length > 0) await deleteStarts(db, machine.user_id, session_id, github, (testId) => !kept.has(testId));
    },
  };
}
