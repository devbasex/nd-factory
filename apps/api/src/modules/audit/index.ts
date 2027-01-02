import { readRow } from "@nd-factory/contracts/row-codec";
import { type AuditRow, teamAuditPk } from "@nd-factory/contracts/rows/audit";
import { delegationCodec, delegationKey, type DelegationRow } from "@nd-factory/contracts/rows/users";
import { utcDateTime } from "@nd-factory/contracts/values";
import type { AuditChannel } from "@nd-factory/core/audit";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, parseId } from "@nd-factory/core/ids";
import { createProjectsOfTeams, loadProject, personOf, projectPk } from "../projects/rows.ts";
import { DEFAULT_PAGE_LIMIT, failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { missionNumbersOf, parsed, userOf } from "./rows.ts";

// 操作の記録の読み出し（F20。docs/nd-factory/detail/audit-records.md の「記録の読み出し」）。
// 読むのは、チームに今割り当てたプロジェクトの区切りと、チームのオーナー本人が読むときのチームの区切りと、本人が読むときの、本人にだけ見せる対象の行（owner_id を持ち、本人の区切りにある）。
// 利用者の区切りのほかの行は、どのチームでの操作かを持たないので返さない

type ListItem = {
  readonly team_id: Id<"team">;
  readonly project_id?: Id<"prj">;
  readonly actor?: Id<"usr">;
  readonly entry?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: string;
};

// 1 つの区切りから 1 回に読む行の数と、1 つの要素で読み進める回数の上限。絞り込みに当たる行が少なくても関数の時間を使い切らないよう、
// 上限まで読んだら、当たった分と続きのカーソルを返す
const ROWS_PER_READ = 500;
const MAX_READS = 10;

// 移行の記録は区切り SAAS にだけ置き、プロジェクトの区切りに無い
const ENTRY_OF: Record<Exclude<AuditChannel, "migration">, string> = { screen: "screen", api: "api", mcp: "mcp", machine: "machine", github: "github", patrol: "scheduled", db_prep: "db_setup" };

// 並びの鍵の頭（<時刻>#<記録の ID>）。同じ要求の要約の行と要素の行がそろって持つ。カーソルにもこの値を使い、プロジェクトの ID を載せない
const requestKey = (row: AuditRow): string => `${row.at}#${row.audit_id}`;

// 並びの鍵に現れるどの文字よりも後ろの字。鍵の頭に足すと、その頭を持つすべての行を含む上端になる
const AFTER_ALL = "~";

// 読み終えた行の並びの鍵から、次に読む分の頭を決める。要素の行で終わったら、その要求は読み残しがあるので次に回す
function nextBefore(readTo: string): string {
  const [at, id, element] = readTo.split("#");
  return element === undefined ? readTo : `${at}#${id}#${AFTER_ALL}`;
}

function isCursor(value: string): boolean {
  const [at = "", id = "", ...rest] = value.split("#");
  return (rest.length === 0 || (rest.length === 1 && rest[0] === AFTER_ALL)) && utcDateTime.safeParse(at).success && parseId("aud", id) !== null;
}

// 読む区切りと、その中で読んでよい行
type Partition = { readonly pk: string; readonly has: (row: AuditRow) => boolean };

// before より古い記録を、新しい順に要求ごとへまとめて返す。どれかの区切りに続きがあれば、すべての区切りを読み終えた所までで止めて、続きの頭を next に入れる。
// next は返す要求でなく読み終えた所から決めるので、返さない行だけのページでも先へ進む
async function readRequests(db: Db, partitions: readonly Partition[], low: string, before: string): Promise<{ requests: AuditRow[][]; next: string | null }> {
  if (low > before) return { requests: [], next: null };
  const pages = await Promise.all(
    partitions.map(async ({ pk, has }) => {
      const key = { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "between", low, high: before } } as const;
      const page = await db.query("audit", key, { consistent: false, descending: true, limit: ROWS_PER_READ });
      return { rows: page.items.map(parsed).filter(has), readTo: page.lastKey === null ? "" : String(page.lastKey["sk"]) };
    }),
  );
  const readTo = pages.reduce((newest, page) => (page.readTo > newest ? page.readTo : newest), "");
  const groups = new Map<string, AuditRow[]>();
  for (const row of pages.flatMap((page) => page.rows)) {
    const key = requestKey(row);
    if (key < before && key >= readTo) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const requests = [...groups].sort(([a], [b]) => (a < b ? 1 : -1)).map(([, rows]) => rows);
  return { requests, next: readTo === "" ? null : nextBefore(readTo) };
}

// 委任の記録の、委任の ID
function delegationOf({ actor }: AuditRow): Id<"dlg"> | null {
  return actor.kind === "delegation" && typeof actor["delegation_id"] === "string" ? parseId("dlg", actor["delegation_id"]) : null;
}

// 委任のクライアントの名前は記録に写さず、委任の行から引く（委任の行は記録と同じ期間残る）。行が無いか読めなければ、委任の ID を名前の代わりに返す
async function clientNameOf(db: Db, userId: Id<"usr">, delegationId: Id<"dlg">): Promise<string> {
  const raw = await db.get("users", delegationKey({ user_id: userId, delegation_id: delegationId } as DelegationRow), false);
  if (raw === null) return delegationId;
  const read = readRow(delegationCodec, raw);
  return read.ok ? read.row.client_name : delegationId;
}

// 記録の行のほかから引いた、主体の表示の材料。鍵は、利用者・委任・ミッションのセッションの ID
type ActorFacts = { readonly names: ReadonlyMap<string, string>; readonly clients: ReadonlyMap<string, string>; readonly numbers: ReadonlyMap<string, number> };

// 主体の行は知らない項目も持てるため、返す項目を 1 つずつ写す（I9）
function actorOf(row: AuditRow, { names, clients, numbers }: ActorFacts) {
  const userId = userOf(row);
  if (userId === null) return { kind: "system" };
  const person = { kind: row.actor.kind, user_id: userId, display_name: names.get(userId) ?? "" };
  if (row.actor.kind === "human") return person;
  if (row.actor.kind === "mission") return { ...person, session_short_id: numbers.get(row.actor.session_id ?? "") ?? null };
  const delegationId = delegationOf(row);
  return { ...person, delegation_id: delegationId, client_name: clients.get(delegationId ?? "") ?? delegationId };
}

// 1 つの要求の行を 1 件の記録にする。複数のプロジェクトへの要求は、プロジェクトの区切りに要約の行が無いので、要素の行から組む
function viewOf(rows: readonly AuditRow[], facts: ActorFacts, reader: Id<"usr">, teamId: Id<"team">) {
  // 本人にだけ見せる対象の行が、それを除いて組んだ要約の行と並ぶときも、要素の行から組む
  const found = rows.find((row) => row.item_index === undefined);
  const summary = rows.every((row) => row.owner_id === found?.owner_id) ? found : undefined;
  const row = summary ?? rows[0]!;
  // プロジェクトの記録は移した先のチームも読む。前のチームが登録したシークレットの名前は伝えない
  const secretView = rows.find((r) => r.secret_view?.team_id === teamId)?.secret_view;
  const projects = [...new Set(rows.map((r) => r.project_id))];
  return {
    record_id: row.audit_id,
    occurred_at: row.at,
    actor: actorOf(row, facts),
    entry: ENTRY_OF[row.channel as Exclude<AuditChannel, "migration">],
    operation: row.operation,
    target: row.target_ids[0] ?? (projects.length === 1 ? projects[0] : null) ?? null,
    // 開発者モードがあることを、ほかの人の読む記録から伝えない
    developer_mode: userOf(row) === reader ? (row.developer_mode?.kind ?? null) : null,
    ...(row.count === undefined ? {} : { count: row.count }),
    ...(secretView === undefined ? {} : { secret_name: secretView.name }),
    result: summary?.result ?? { outcome: rows.every((r) => r.result.outcome === "ok") ? "ok" : "partial", status: 200, reasons: [...new Set(rows.flatMap((r) => r.result.reasons))] },
  };
}

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 読むプロジェクト。指したプロジェクトがチームのものでなければ null
async function projectIdsOf({ db, principal }: HandlerContext, { team_id, project_id }: ListItem): Promise<readonly Id<"prj">[] | null> {
  // 認可が照らしたのはプロジェクトだけなので、指したチームのものかはここで照らす
  if (project_id !== undefined) return (await loadProject(db, project_id))?.row.current_team_id === team_id ? [project_id] : null;
  const projectIds = (await createProjectsOfTeams(db)([team_id])).map((p) => p.projectId);
  // 認可の後に割り当てられたプロジェクトを、範囲の外の委任へ見せない
  return principal.kind === "delegation" ? projectIds.filter((id) => principal.scope.projectIds.includes(id)) : projectIds;
}

// 返す記録か。self は、自分の分だけを読む人（メンバー）。持ち主なら null
function isWanted(row: AuditRow, { actor, entry }: ListItem, self: Id<"usr"> | null): boolean {
  const user = userOf(row);
  const isReadable = self === null || user === self || row.owner_id === self;
  return isReadable && (actor === undefined || user === actor) && (entry === undefined || ENTRY_OF[row.channel as Exclude<AuditChannel, "migration">] === entry);
}

// 読む区切り。本人にだけ見せる対象は、本人の委任とミッションの AI にも見せない（decisions の canRead と同じ）
function partitionsOf({ principal }: HandlerContext, item: ListItem, projectIds: readonly Id<"prj">[], self: Id<"usr"> | null): readonly Partition[] {
  const projects = projectIds.map((id) => ({ pk: projectPk(id), has: () => true }));
  if (principal.kind !== "human") return projects;
  const reader = principal.userId;
  return [
    ...projects,
    // チームの区切りは、チームのオーナー本人にだけ返す。委任とミッションの AI には返さない。プロジェクトで絞ったときは当たらない
    ...(self !== null || item.project_id !== undefined ? [] : [{ pk: teamAuditPk(item.team_id), has: () => true }]),
    { pk: `USER#${reader}`, has: (row: AuditRow) => row.owner_id === reader && projectIds.some((id) => id === row.project_id) },
  ];
}

// 読む範囲の、並びの鍵の下端と上端。続きのカーソルがあれば、上端をそこまで下げる
function rangeOf({ from, to, cursor }: ListItem): { readonly low: string; readonly before: string } {
  const iso = (at: string): string => new Date(at).toISOString();
  const low = from === undefined ? "0" : iso(from);
  const before = to === undefined ? AFTER_ALL : `${iso(to)}#${AFTER_ALL}`;
  return { low, before: cursor !== undefined && cursor < before ? cursor : before };
}

// 当たる記録を 1 ページ分だけ読む。next は続きのカーソルで、続きが無ければ null
async function readShown(db: Db, partitions: readonly Partition[], item: ListItem, isShown: (row: AuditRow) => boolean): Promise<{ readonly shown: readonly AuditRow[][]; readonly next: string | null }> {
  const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
  const range = rangeOf(item);
  let { before } = range;
  const found: AuditRow[][] = [];
  let more = true;
  for (let reads = 0; more && reads < MAX_READS && found.length <= limit; reads += 1) {
    const page = await readRequests(db, partitions, range.low, before);
    found.push(...page.requests.filter((rows) => isShown(rows[0]!)));
    more = page.next !== null;
    before = page.next ?? before;
  }
  const shown = found.slice(0, limit);
  return { shown, next: found.length > limit ? requestKey(shown.at(-1)![0]!) : more ? before : null };
}

// 記録の要約の行から、主体の表示の材料を引く
async function actorFactsOf(db: Db, rows: readonly AuditRow[]): Promise<ActorFacts> {
  const userIds = [...new Set(rows.flatMap((row) => userOf(row) ?? []))];
  const names = new Map(await Promise.all(userIds.map(async (id) => [id, await displayNameOf(db, id)] as const)));
  const delegations = new Map(rows.flatMap((row) => {
    const user = userOf(row);
    const delegationId = delegationOf(row);
    return user === null || delegationId === null ? [] : [[delegationId, user] as const];
  }));
  const clients = new Map(await Promise.all([...delegations].map(async ([delegationId, user]) => [delegationId, await clientNameOf(db, user, delegationId)] as const)));
  return { names, clients, numbers: await missionNumbersOf(db, rows) };
}

// 認可は、project_id があればそのプロジェクトを、無ければチームを照らし終えている。持ち主はすべて、メンバーは自分と、自分の委任と、自分のミッションのセッションの AI の記録だけを読む
const auditRecordsListHandler: Handler = async (raw, ctx) => {
  const item = raw as ListItem;
  if (item.cursor !== undefined && !isCursor(item.cursor)) return refuse(400, "item_invalid");
  const projectIds = await projectIdsOf(ctx, item);
  if (projectIds === null) return refuse(404, "not_found");
  const self = ctx.authz.role === "owner" ? null : personOf(ctx);
  const { shown, next } = await readShown(ctx.db, partitionsOf(ctx, item, projectIds, self), item, (row) => isWanted(row, item, self));
  const facts = await actorFactsOf(ctx.db, shown.map((rows) => rows[0]!));
  return { result: { ok: true, items: shown.map((rows) => viewOf(rows, facts, personOf(ctx), item.team_id)), next_cursor: next }, writes: [] };
};

export const createAuditHandlers = (): Readonly<Record<string, Handler>> => ({ "audit_records.list": auditRecordsListHandler });
