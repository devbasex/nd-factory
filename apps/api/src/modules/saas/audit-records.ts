import { SAAS_AUDIT_PK, type AuditRow, type AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import { utcDateTime } from "@nd-factory/contracts/values";
import type { Db } from "@nd-factory/core/db";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, parseId } from "@nd-factory/core/ids";
import { loadProject } from "../projects/rows.ts";
import { missionNumbersOf, parsed, userOf } from "../audit/rows.ts";
import { DEFAULT_PAGE_LIMIT, failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";

// SaaS 管理の操作の記録の読み出し（saas_audit_records.list。docs/nd-factory/detail/saas-admin.md の「操作の記録」）。
// 区切り SAAS の行を新しい順に返す。呼び名とプロジェクトの名前は記録に書かず、読むときに引く

type ListItem = { readonly limit?: number; readonly cursor?: string };

// カーソルは並びの鍵（<時刻>#<記録の ID>#<要素の番号>）そのもの。時刻と記録の ID のほかを持たない
function isCursor(value: string): boolean {
  const [at = "", id = "", index, ...rest] = value.split("#");
  return rest.length === 0 && utcDateTime.safeParse(at).success && parseId("aud", id) !== null && (index === undefined || /^\d{3}$/.test(index));
}

const sortKeyOf = (row: AuditRow): string => (row.item_index === undefined ? `${row.at}#${row.audit_id}` : `${row.at}#${row.audit_id}#${String(row.item_index).padStart(3, "0")}`);

// 主体の行は知らない項目も持てるため、返す項目を 1 つずつ写す（I9）
function actorOf(row: AuditRow, names: ReadonlyMap<string, string>, numbers: ReadonlyMap<string, number>) {
  const userId = userOf(row);
  if (userId !== null) {
    const person = { user_id: userId, display_name: names.get(userId) ?? "" };
    if (row.actor.kind === "mission") return { kind: "mission" as const, ...person, session_short_id: numbers.get(row.actor.session_id ?? "") ?? null };
    return { kind: row.actor.kind as "human" | "delegation", ...person };
  }
  return { kind: row.actor.kind === "migration" ? ("migration" as const) : ("system" as const) };
}

// 記録に出てくるプロジェクトのうち、読む人に見えるものの名前（Value 9）
async function projectNamesOf(db: Db, changes: readonly AuditSaasChange[], visible: () => Promise<readonly string[]>): Promise<ReadonlyMap<string, string>> {
  const ids = new Set(changes.flatMap((c) => (c.kind === "developer_mode" ? [c.project_id] : [])));
  if (ids.size === 0) return new Map();
  const shown = (await visible()).filter((id) => ids.has(id));
  const projects = await Promise.all(shown.map((id) => loadProject(db, id)));
  return new Map(projects.flatMap((p) => (p === null ? [] : [[p.row.project_id, p.row.name] as const])));
}

function changeOf(change: AuditSaasChange, names: ReadonlyMap<string, string>, projects: ReadonlyMap<string, string>) {
  if (change.user_id === undefined) return change;
  const display_name = names.get(change.user_id) ?? "";
  if (change.kind !== "developer_mode") return { ...change, display_name };
  const { project_id, ...rest } = change;
  const name = projects.get(project_id);
  return { ...rest, display_name, project: name === undefined ? null : { project_id, name } };
}

export async function listSaasAuditRecords(db: Db, item: ListItem, reader: Id<"usr">, visible: () => Promise<readonly string[]>): Promise<HandlerOutput> {
  if (item.cursor !== undefined && !isCursor(item.cursor)) return { result: failed(400, "item_invalid"), writes: [] };
  const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
  const sort = item.cursor === undefined ? undefined : ({ column: "sk", op: "<", value: item.cursor } as const);
  const page = await db.query("audit", { partition: { column: "pk", value: SAAS_AUDIT_PK }, ...(sort === undefined ? {} : { sort }) }, { consistent: true, descending: true, limit: limit + 1 });
  // 区切り SAAS の行はどれも SaaS 管理の変更を持つ
  const rows = page.items.map(parsed);
  const shown = rows.slice(0, limit);
  const more = rows.length > limit;
  const targets = shown.flatMap((row) => [userOf(row), ...(row.saas ?? []).map((c) => (c.user_id ?? null) as Id<"usr"> | null)]).filter((id): id is Id<"usr"> => id !== null);
  const names = new Map(await Promise.all([...new Set(targets)].map(async (id) => [id, await displayNameOf(db, id)] as const)));
  const numbers = await missionNumbersOf(db, shown);
  const projects = await projectNamesOf(db, shown.flatMap((row) => row.saas ?? []), visible);
  const items = shown.map((row) => ({
    record_id: row.audit_id,
    occurred_at: row.at,
    actor: actorOf(row, names, numbers),
    operation: row.operation,
    changes: (row.saas ?? []).map((c) => changeOf(c, names, projects)),
    // チームの監査ログ（modules/audit）と同じく、操作した本人にだけ返す
    developer_mode: userOf(row) === reader ? (row.developer_mode?.kind ?? null) : null,
    ...(row.count === undefined ? {} : { count: row.count }),
  }));
  return { result: { ok: true, items, next_cursor: more ? sortKeyOf(shown.at(-1)!) : null }, writes: [] };
}
