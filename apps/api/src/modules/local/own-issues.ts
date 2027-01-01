import type { OwnIssuesResult, OwnIssuesWanted, QueueAddResult, QueueAddWanted } from "@nd-factory/contracts/machine-endpoint";
import { isOrderable, sameMembers } from "@nd-factory/contracts/queue-order";
import { githubUserIds, OWN_ISSUES_REPOSITORIES_MAX, type OwnIssuesFound, ownIssuesCodec, ownIssuesKey, type OwnIssuesRow, QUEUE_ADDS_MAX, type MachineRow, type QueueAdd, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { loginCodec } from "@nd-factory/contracts/rows/users";
import { isSelf } from "@nd-factory/core/auth";
import { cond, putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { stateOf } from "../machines/limits.ts";
import { load, loadAll, repositoriesOf } from "../projects/rows.ts";
import { readContainers } from "./consultations.ts";
import { allowedProject, allowedRepository, developmentRefused, patched, problemText, readContainer, readQueue } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownSession } from "./inputs.ts";
import { ANY, isExpired } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// 計画に無い自分の Issue / チケットを読む頼みと、計画に入れる頼み（#2275。docs/nd-factory/detail/own-issues.md）。
// 読むのも計画に入れるのもコンテナの中の nd ランタイムで、API は、本人のつないだ GitHub のアカウントとプロジェクトのリポジトリを頼みに添え、結果をこの範囲に絞って返す

/** 読んだ結果を覚える長さ（ミリ秒） */
const FOUND_KEEP_MS = 5 * 60_000;
/** 結果を待つ長さ（ミリ秒）。過ぎた頼みは渡さず、次に読まれたときに頼み直す。閉じたカードのために読まない */
const ASK_WAIT_MS = 2 * 60_000;
/** 行を残す長さ（秒） */
const ROW_TTL_SECONDS = 3_600;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

/** isOutdated は、ミッションのセッションの計画を扱えない前の版の nd ランタイムか */
type Opened = { readonly machine: MachineRow; readonly row: SessionContainerRow; readonly isOutdated: boolean };

/** 持ち主本人の、計画を持つセッション。ほかの人・委任・テーマの相談には null */
async function openedBy(ctx: HandlerContext, item: { readonly machine_id: string; readonly session_id: string }): Promise<Opened | null> {
  const own = isSelf(ctx.principal) ? await ownSession(ctx, item) : null;
  const row = own === null ? null : await readContainer(ctx.db, own.machine.machine_id, own.sessionId);
  if (own === null || row === null) return null;
  const refusal = developmentRefused(row, own.machine)?.result;
  const isOutdated = refusal?.ok === false && refusal["reason"] === "runtime_outdated";
  return refusal !== undefined && !isOutdated ? null : { machine: own.machine, row, isOutdated };
}

/** nd ランタイムに頼めない理由。頼めれば null */
function blockedBy({ machine, row }: Opened, nowMs: number): "not_running" | "machine_offline" | null {
  if (row.state !== "running") return "not_running";
  return stateOf(machine, nowMs) !== "online" || machine.paused === true ? "machine_offline" : null;
}

/** 本人がつないだ GitHub のアカウントの数値の ID。つないでいなければ null */
export async function linkedGithubUsers(db: Db, userId: string): Promise<string[] | null> {
  const logins = await loadAll(db, loginCodec, `USER#${userId}`, "LOGIN#github#", "users");
  return githubUserIds.safeParse(logins.map(({ row }) => row.subject)).data ?? null;
}

/** 読むプロジェクトのリポジトリ（メインが先）と、上限のために読まない数 */
async function repositoryNames(db: Db, projectId: string): Promise<{ readonly names: string[]; readonly remaining: number }> {
  const rows = (await repositoriesOf(db, projectId)).map(({ row }) => row);
  const names = rows.sort((a, b) => Number(b.primary) - Number(a.primary) || a.added_at.localeCompare(b.added_at)).map(({ github_repo }) => github_repo);
  return { names: names.slice(0, OWN_ISSUES_REPOSITORIES_MAX), remaining: Math.max(0, names.length - OWN_ISSUES_REPOSITORIES_MAX) };
}

/** プロジェクトのリポジトリのものだけを残す */
function within<F extends OwnIssuesFound>(found: F, repositories: readonly string[]): F {
  const names = new Set(repositories.map((name) => name.toLowerCase()));
  const isListed = ({ github }: { readonly github: string }): boolean => names.has(github.toLowerCase());
  return { ...found, repositories: found.repositories.filter(isListed), issues: found.issues.filter(isListed) };
}

/** 今の頼みの結果を、続きまで受け終えたか */
const isAnswered = ({ read_id, found }: Pick<OwnIssuesRow, "read_id" | "found">): boolean => found?.read_id === read_id && found.more !== true;
const isWaiting = (row: OwnIssuesRow, nowMs: number): boolean => !isAnswered(row) && nowMs - Date.parse(row.asked_at) < ASK_WAIT_MS;
const isFresh = (row: OwnIssuesRow, nowMs: number): boolean => isAnswered(row) && row.found !== null && nowMs - Date.parse(row.found.at) < FOUND_KEEP_MS;

type Target = Pick<OwnIssuesRow, "machine_id" | "session_id">;

/** 読めた結果を返す。remaining は、上限のために読まないリポジトリの数 */
function shownOf(target: Target, found: OwnIssuesRow["found"], remaining: number, reading: boolean): HandlerOutput {
  const { problem, repositories, issues } = found ?? { problem: null, repositories: [], issues: [] };
  return { result: { ok: true, item: { ...target, reading, read_at: found?.at ?? null, problem, repositories, issues, ...(remaining === 0 ? {} : { repositories_rest: remaining }) } }, writes: [] };
}

/** 読めない理由だけを返す */
const unreadOf = (target: Target, problem: NonNullable<OwnIssuesFound["problem"]>): HandlerOutput => ({ result: { ok: true, item: { ...target, reading: false, read_at: null, problem, repositories: [], issues: [] } }, writes: [] });

/** 覚えている行。期限を過ぎたか、つなぐアカウントを変えていれば null（前のアカウントで読んだ結果を見せない） */
async function heldRow(db: Db, key: Parameters<typeof ownIssuesKey>[0], users: readonly string[], nowMs: number): Promise<OwnIssuesRow | null> {
  const stored = (await load<OwnIssuesRow>(db, ownIssuesCodec, ownIssuesKey(key), "local"))?.row ?? null;
  return stored === null || isExpired(stored.expire_at, nowMs) || !sameMembers(stored.github_user_ids, users) ? null : stored;
}

/** この nd ランタイムが、自分の（authored なら、自分が起票した）Issue を読めるか */
const canRead = ({ machine, isOutdated }: Opened, authored: true | undefined): boolean => !isOutdated && supportsFeature(machine, authored === true ? "authored_issues" : "own_issues");

/** 読む頼みを残し、マシンを起こす。今の結果があれば、新しい結果が届くまで持ち続ける */
async function askToRead(deps: LocalDeps, { db, clock }: HandlerContext, userId: Id<"usr">, asked: Pick<OwnIssuesRow, "machine_id" | "session_id" | "authored" | "github_user_ids" | "found">, nowMs: number): Promise<void> {
  const row = rowToCreate(ownIssuesCodec, { version: 1, ...asked, read_id: newIdempotencyKey(clock), asked_at: clock.iso(), expire_at: Math.floor(nowMs / 1000) + ROW_TTL_SECONDS });
  await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item: row, onConflict: "fail" }), condition: ANY }]);
  await wakeMachines(deps, db, userId, { type: "wake", machineId: asked.machine_id });
}

const getHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly session_id: string; readonly authored?: true; readonly refresh?: true };
    const { principal, db } = ctx;
    const opened = await openedBy(ctx, item);
    if (!isSelf(principal) || opened === null) return refuse(404, "not_found");
    const { machine, row } = opened;
    const allowed = await allowedProject(db, machine, row.project_id);
    if ("reason" in allowed) return refuse(allowed.status, allowed.reason);

    const listed = await repositoryNames(db, row.project_id);
    const target = { machine_id: row.machine_id, session_id: row.session_id };
    const users = await linkedGithubUsers(db, principal.userId);
    if (users === null) return unreadOf(target, "not_linked");
    const authored = item.authored === undefined ? {} : { authored: item.authored };
    if (!canRead(opened, item.authored)) return unreadOf(target, "runtime_outdated");

    const nowMs = ctx.clock.epochMs();
    const held = await heldRow(db, { ...target, ...authored }, users, nowMs);
    const found = held?.found == null ? null : within(held.found, listed.names);
    if (held !== null && item.refresh !== true && isFresh(held, nowMs)) return shownOf(target, found, listed.remaining, false);
    const blocked = blockedBy(opened, nowMs);
    if (blocked !== null) return unreadOf(target, blocked);
    if (held !== null && isWaiting(held, nowMs)) return shownOf(target, found, listed.remaining, true);

    await askToRead(deps, ctx, principal.userId, { ...target, ...authored, github_user_ids: users, found: held?.found ?? null }, nowMs);
    return shownOf(target, found, listed.remaining, true);
  };

type AddItem = Pick<QueueAdd, "github" | "tracker" | "number" | "how"> & { readonly machine_id: string; readonly session_id: string };

/** 計画への入れ方。並び順を受けない前の版の NDF では、位置を外して末尾に入れる。落とした位置の行がもう無ければ null */
async function placedHow(db: Db, row: SessionContainerRow, { github, how }: AddItem, nowMs: number): Promise<AddItem["how"] | null> {
  if (how.kind !== "plan" || how.before === null) return how;
  const queue = (await readQueue(db, row.machine_id, row.session_id, nowMs))?.queue;
  if (queue?.order !== true) return { kind: "plan", before: null };
  const isShown = queue.items.some((item) => isOrderable(item) && item.github?.toLowerCase() === github.toLowerCase() && item.name === how.before);
  return isShown ? how : null;
}

/** 頼みを足す。上限に達したら、終わったものの古い方から落とす。待っているものだけで上限なら null */
function withAdd(adds: readonly QueueAdd[], add: QueueAdd): QueueAdd[] | null {
  if (adds.length < QUEUE_ADDS_MAX) return [...adds, add];
  const oldest = adds.find(({ state }) => state !== "pending");
  return oldest === undefined ? null : [...adds.filter((a) => a !== oldest), add];
}

const addHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as AddItem;
    const { principal, db } = ctx;
    const opened = await openedBy(ctx, item);
    if (!isSelf(principal) || opened === null) return refuse(404, "not_found");
    const { machine, row } = opened;
    const nowMs = ctx.clock.epochMs();
    const allowed = await allowedRepository(db, machine, row.project_id, item.github);
    if ("reason" in allowed) return refuse(allowed.status, allowed.reason);
    const blocked = blockedBy(opened, nowMs);
    if (blocked !== null) return refuse(409, blocked === "not_running" ? "state_mismatch" : "containers_unavailable");
    if (opened.isOutdated || !supportsFeature(machine, "own_issues")) return refuse(409, "runtime_outdated");
    const users = await linkedGithubUsers(db, principal.userId);
    if (users === null) return refuse(409, "github_not_linked");
    const how = await placedHow(db, row, item, nowMs);
    if (how === null) return refuse(409, "state_mismatch");

    const github = allowed.repository.github_repo;
    const adds = row.queue_adds ?? [];
    const result = (addId: string) => ({ ok: true as const, item: { session_id: row.session_id, add_id: addId } });
    const waiting = adds.find((a) => a.state === "pending" && a.github.toLowerCase() === github.toLowerCase() && a.number === item.number);
    if (waiting !== undefined) return { result: result(waiting.add_id), writes: [] };
    const now = ctx.clock.iso();
    const add: QueueAdd = { add_id: newIdempotencyKey(ctx.clock), github, tracker: item.tracker, number: item.number, how, github_user_ids: users, state: "pending", problem: null, at: now };
    const queue_adds = withAdd(adds, add);
    if (queue_adds === null) return refuse(409, "queue_adds_full");
    return {
      result: result(add.add_id),
      // 続けて頼んだものやハートビートの書き込みと並んで外れたら、読み直して足す
      writes: [{ ...patched(row, { queue_adds }, now), onConflict: "rebuild" }],
      afterCommit: async () => void (await wakeMachines(deps, db, principal.userId, { type: "wake", machineId: row.machine_id })),
    };
  };

export const ownIssuesHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_own_issues.get": getHandler(deps),
  "session_queue_issues.add": addHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** まだ結果を受けていない頼み。動いているセッションの分だけを返す */
export async function ownIssuesAsks(db: Db, machineId: string, nowMs: number): Promise<{ readonly reads: OwnIssuesWanted[]; readonly adds: QueueAddWanted[] }> {
  const running = new Map((await readContainers(db, machineId)).filter(({ state }) => state === "running").map((row) => [row.session_id as string, row]));
  const waiting = (await loadAll<OwnIssuesRow>(db, ownIssuesCodec, `MACHINE#${machineId}`, "OWN_ISSUES#", "local")).filter(({ row }) => isWaiting(row, nowMs));
  const reads = await Promise.all(
    waiting.map(async ({ row: { session_id, read_id, github_user_ids, authored } }): Promise<OwnIssuesWanted[]> => {
      const container = running.get(session_id);
      const repositories = container === undefined ? [] : (await repositoryNames(db, container.project_id)).names;
      return repositories.length === 0 ? [] : [{ session_id: session_id as Id<"ses">, read_id, github_user_ids, repositories, ...(authored === undefined ? {} : { authored }) }];
    }),
  );
  const adds = [...running.values()].flatMap(({ session_id, queue_adds = [] }) =>
    queue_adds.flatMap(({ add_id, github, tracker, number, how, github_user_ids, state }) => (state === "pending" ? [{ session_id: session_id as Id<"ses">, add_id, github, tracker, number, how, github_user_ids }] : [])),
  );
  return { reads: reads.flat(), adds };
}

/** 読んだ結果を、プロジェクトのリポジトリのものだけに絞って書く。頼み直した後に届いた前の頼みの結果は捨てる。読めた分だけの結果（more）は、頼みを待ちのまま残して書く */
export async function ownIssuesResults(db: Db, machineId: string, results: readonly OwnIssuesResult[], nowMs: number): Promise<void> {
  for (const { session_id, read_id, found, more } of results) {
    const [container, rows] = await Promise.all([readContainer(db, machineId, session_id), loadAll<OwnIssuesRow>(db, ownIssuesCodec, `MACHINE#${machineId}`, `OWN_ISSUES#${session_id}`, "local")]);
    const held = rows.find(({ row }) => row.read_id === read_id);
    if (container === null || held === undefined || isAnswered(held.row)) continue;
    const value = { ...within(found, (await repositoryNames(db, container.project_id)).names), read_id, at: new Date(nowMs).toISOString(), ...(more === undefined ? {} : { more }) };
    await writeAtomically(db, [
      {
        table: "local",
        op: "update",
        key: ownIssuesKey(held.row),
        update: [{ kind: "set", path: "found", value }, { kind: "increment", path: "version", by: 1 }],
        condition: cond.and(cond.exists("pk"), cond.eq("read_id", read_id)),
        onConflict: "fail",
      },
    ]);
  }
}

/** 計画に入れる頼みの結果を書く。待っていない頼みの結果は捨てる */
export async function queueAddResults(db: Db, machineId: string, results: readonly QueueAddResult[], nowMs: number): Promise<void> {
  if (results.length === 0) return;
  const now = new Date(nowMs).toISOString();
  for (const row of await readContainers(db, machineId)) {
    const of = ({ add_id, state }: QueueAdd) => (state === "pending" ? results.find((r) => r.session_id === row.session_id && r.add_id === add_id) : undefined);
    const adds = row.queue_adds ?? [];
    if (!adds.some((add) => of(add) !== undefined)) continue;
    const queue_adds = adds.map((add) => {
      const result = of(add);
      return result === undefined ? add : { ...add, state: result.state, problem: problemText(result), at: now };
    });
    // 並んだ書き込みに外れたら、頼みは待ちのまま残り、次のハートビートでもう一度渡る。nd ランタイムは覚えた結果を送り直す
    await writeAtomically(db, [patched(row, { queue_adds }, now)]);
  }
}
