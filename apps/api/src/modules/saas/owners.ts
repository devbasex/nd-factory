import { readRow } from "@nd-factory/contracts/row-codec";
import type { AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import { FLAGS_PK, OWNERS_PK, SAAS_OWNER_MARK_SK, saasOwnerCodec, saasOwnerKey, saasOwnerMarkCodec, userFlagCodec, type SaasOwnerMarkRow, type SaasOwnerRow } from "@nd-factory/contracts/rows/saas";
import { loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { EnvironmentKind } from "@nd-factory/contracts/values";
import { auditItem } from "@nd-factory/core/audit";
import type { Clock } from "@nd-factory/core/clock";
import { checkIfVersion, deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, writeAtomically, type ConflictRule, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId, type Id } from "@nd-factory/core/ids";
import { load, loadAll, personOf, type Loaded } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { releaseDeveloperModesOf } from "./developer-mode-rows.ts";

// SaaS オーナー（docs/nd-factory/detail/saas-admin.md の「SaaS オーナー」）。行は db-saas の区切り OWNERS に、利用者ごとの行と「付けた」印の行を置く。
// 印の行は SaaS オーナーの数と版を持ち、足す・外すたびに版を条件に数を変える。並んだ足し・外しは印の行で取り合い、負けた方は読み直して組み直す

const markKey = { pk: OWNERS_PK, sk: SAAS_OWNER_MARK_SK } as const;

export const readMark = (db: Db): Promise<Loaded<SaasOwnerMarkRow> | null> => load(db, saasOwnerMarkCodec, markKey, "saas");

export const readOwner = (db: Db, userId: Id<"usr">): Promise<Loaded<SaasOwnerRow> | null> => load(db, saasOwnerCodec, saasOwnerKey({ user_id: userId }), "saas");

export const readOwners = (db: Db): Promise<Loaded<SaasOwnerRow>[]> => loadAll(db, saasOwnerCodec, OWNERS_PK, "OWNER#", "saas");

const NOT_FOUND = failed(404, "not_found");

// 読んだ SaaS オーナーの行が、確定のときも読んだときのままであること
const ownerUnchanged = (owner: Loaded<SaasOwnerRow>, onConflict: ConflictRule): TransactItem =>
  checkIfVersion({ table: "saas", key: saasOwnerKey(owner.row), expect: { version: owner.stored.version, incarnation: owner.stored.incarnation }, onConflict });

const deleteOwner = (owner: Loaded<SaasOwnerRow>, onConflict: ConflictRule): TransactItem =>
  deleteIfVersion({ table: "saas", key: saasOwnerKey(owner.row), expect: { version: owner.stored.version, incarnation: owner.stored.incarnation }, onConflict });

// 印の行の数を by だけ変える。0 は数を変えずに版だけを進め、並んだ足し・外しと取り合う。版の条件が外れたら組み直す（rebuild）か、onConflict の扱い
export const countBy = (mark: Loaded<SaasOwnerMarkRow>, by: 1 | 0 | -1, onConflict: ConflictRule): TransactItem =>
  replaceRead({ table: "saas", codec: saasOwnerMarkCodec, read: mark, next: { ...mark.row, owners: mark.row.owners + by }, onConflict });

const createOwner = (userId: Id<"usr">, nowIso: string, onConflict: ConflictRule): TransactItem =>
  putIfAbsent({ table: "saas", item: rowToCreate(saasOwnerCodec, { user_id: userId, added_at: nowIso }), onConflict });

// users.get に載せる、SaaS オーナーだけに見せる値（docs/nd-factory/detail/saas-admin.md の「SaaS 管理ページ」）。SaaS オーナーでなければ null
export async function saasAdminOf(db: Db, userId: Id<"usr">, environmentKind: EnvironmentKind | null): Promise<{ readonly environment_kind: EnvironmentKind | null } | null> {
  return (await readOwner(db, userId)) === null ? null : { environment_kind: environmentKind };
}

// 確認済みのメールアドレスが完全に一致する利用者の ID。索引は候補を出すだけで、ログインの組を強い整合で読み直して照らす（決定 14）。
// 居ないか、同じアドレスを複数の利用者が持つ（どの人か決められない）ときは null
async function userIdByEmail(db: Db, email: string): Promise<Id<"usr"> | null> {
  const candidates = new Set<Id<"usr">>();
  let startKey: StoredRow | null = null;
  do {
    const page = await db.queryIndex("users", "account-labels", { partition: { column: "account_label", value: email } }, { startKey });
    // 索引には、ログインをつなぐ流れの行（確認済みの印を持たない）も載る
    for (const row of page.items) if (row["email_verified"] === true) candidates.add(row["user_id"] as Id<"usr">);
    startKey = page.lastKey;
  } while (startKey !== null);
  const found: Id<"usr">[] = [];
  for (const userId of candidates) {
    const logins = await db.query("users", { partition: { column: "pk", value: `USER#${userId}` }, sort: { column: "sk", op: "begins_with", value: "LOGIN#" } }, { consistent: true });
    const matches = logins.items.some((raw) => {
      const read = readRow(loginCodec, raw);
      return read.ok && read.row.email_verified && read.row.account_label === email;
    });
    if (matches) found.push(userId);
  }
  return found.length === 1 ? found[0]! : null;
}

// saas_users.get。利用者の ID か確認済みのメールアドレスの完全一致で 1 人を引く。当たらなければ 404 not_found だけを返す
export async function getSaasUser(db: Db, item: { readonly user_id: Id<"usr"> } | { readonly email: string }): Promise<HandlerOutput> {
  const userId = "email" in item ? await userIdByEmail(db, item.email) : item.user_id;
  const user = userId === null ? null : await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) return { result: NOT_FOUND, writes: [] };
  return { result: { ok: true, item: { user_id: user.row.user_id, display_name: user.row.display_name } }, writes: [] };
}

// 呼び出し元（委任なら委任した人）が SaaS オーナーであること。違えば 404 not_found（操作の先に何かがあることを伝えない）。
// check は、確定のときも SaaS オーナーのままであることの照らしで、外れると 404 not_found（外された直後の人の要求を通さない）。
// 組み直しの呼び直しでは認可が判定し直されないため、呼ばれるたびに読み直す
export type SaasOwnerCheck = { readonly ok: true; readonly person: Id<"usr">; readonly owner: Loaded<SaasOwnerRow>; readonly check: TransactItem } | { readonly ok: false; readonly refused: HandlerOutput };

export async function requireSaasOwner(ctx: HandlerContext): Promise<SaasOwnerCheck> {
  const person = personOf(ctx);
  const owner = await readOwner(ctx.db, person);
  if (owner === null) return { ok: false, refused: { result: NOT_FOUND, writes: [] } };
  return { ok: true, person, owner, check: ownerUnchanged(owner, "state_mismatch") };
}

// 書き込みの件に、呼び出し元の照らしを足した結果。照らしが外れたときは 404 not_found にする
export function withOwnerCheck(me: Extract<SaasOwnerCheck, { ok: true }>, out: HandlerOutput): HandlerOutput {
  const conflicts = [...(out.conflicts ?? []), ...Array.from({ length: out.writes.length - (out.conflicts?.length ?? 0) }, () => undefined)];
  return { ...out, writes: [...out.writes, me.check], conflicts: [...conflicts, { result: NOT_FOUND }] };
}

// 最初の SaaS オーナーを付ける件（docs/nd-factory/feature-toggles.md の「SaaS オーナー」）。
type SaasOwnerWrites = { readonly writes: readonly TransactItem[]; readonly changes: readonly AuditSaasChange[] };

const NO_WRITES: SaasOwnerWrites = { writes: [], changes: [] };

const firstOwnerChange = (userId: Id<"usr">): AuditSaasChange => ({ kind: "owner", user_id: userId, action: "add" });

// 印の行が無ければ「まだ無い」を条件に、owners の印の行を書く。owners が 1 なら SaaS オーナーの行も書く。
// 並んだ書き込みが先に印の行を作ったら、印の行の条件で外れて組み直す（onConflict）
const createMark = (owners: 0 | 1, nowIso: string): TransactItem =>
  putIfAbsent({ table: "saas", item: rowToCreate(saasOwnerMarkCodec, { owners, assigned_at: nowIso, version: 1 }), onConflict: "rebuild" });

// 初めてのサインイン（sessions.create）で、利用者を作るトランザクションに入れる件。表 users を走査しない（api-fn の権限に Scan は無い）。
// 印の行の owners が 0（導入の時の移行が「利用者が居ない」と確かめて開けた）ときだけ、版を条件に owners を 1 にし、SaaS オーナーの行を書く。
// 同時に 2 人が初めてサインインすると、負けた方は印の行の版で外れて組み直し、読み直した owners が 1 なので何も足さない。
// 印の行が無い（移行をまだ流していない）ときは付けず、利用者だけを作る。その環境の最初の SaaS オーナーは、後の移行が作った時刻の最も早い利用者に付ける。
export async function firstSaasOwnerAtSignin(db: Db, userId: Id<"usr">, nowIso: string): Promise<SaasOwnerWrites> {
  const mark = await readMark(db);
  if (mark === null || mark.row.owners > 0) return NO_WRITES;
  return {
    writes: [
      replaceRead({ table: "saas", codec: saasOwnerMarkCodec, read: mark, next: { ...mark.row, owners: 1, assigned_at: nowIso }, onConflict: "rebuild" }),
      createOwner(userId, nowIso, "rebuild"),
    ],
    changes: [firstOwnerChange(userId)],
  };
}

// 退会で、その利用者の db-saas の行を消す件。利用者の段のフラグの値と開発者モードを消し、SaaS オーナーなら外す。最後の SaaS オーナーなら "last_saas_owner"。
// 退会は外へ働きかけた後に確定するため組み直さず、並んだ変更に負けたら 409 state_mismatch にする（送り直せば読み直す）
export async function releaseSaasOwnerOf(db: Db, userId: Id<"usr">): Promise<SaasOwnerWrites | "last_saas_owner"> {
  const writes: TransactItem[] = [];
  const changes: AuditSaasChange[] = [];
  const owner = await readOwner(db, userId);
  if (owner !== null) {
    const mark = await readMark(db);
    if (mark === null) throw new Error("SaaS オーナーの行があるのに、付けた印の行が無い");
    if (mark.row.owners <= 1) return "last_saas_owner";
    writes.push(deleteOwner(owner, "state_mismatch"), countBy(mark, -1, "state_mismatch"));
    changes.push({ kind: "owner", user_id: userId, action: "remove" });
  }
  // 印の行を読んだ後に読む。間に入れた開発者モードは、印の行の版で外れる
  const modes = await releaseDeveloperModesOf(db, userId, "state_mismatch");
  writes.push(...modes.writes);
  changes.push(...modes.changes);
  for (const flag of await loadAll(db, userFlagCodec, FLAGS_PK, `USER#${userId}#`, "saas")) {
    writes.push(deleteIfVersion({ table: "saas", key: { pk: String(flag.raw["pk"]), sk: String(flag.raw["sk"]) }, expect: { version: flag.stored.version, incarnation: flag.stored.incarnation }, onConflict: "state_mismatch" }));
    changes.push({ kind: "flag", name: flag.row.name, level: "user", user_id: userId, before: flag.row.on, after: null });
  }
  return { writes, changes };
}

// saas_owners.add。指した利用者を SaaS オーナーにする。利用者が無ければ 404 not_found、既に SaaS オーナーなら 409 already_saas_owner
export async function addSaasOwner(ctx: HandlerContext, me: Extract<SaasOwnerCheck, { ok: true }>, userId: Id<"usr">): Promise<HandlerOutput> {
  if ((await ctx.db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true)) === null) return { result: NOT_FOUND, writes: [] };
  if ((await readOwner(ctx.db, userId)) !== null) return { result: failed(409, "already_saas_owner"), writes: [] };
  const mark = await readMark(ctx.db);
  if (mark === null) throw new Error("SaaS オーナーがいるのに、付けた印の行が無い");
  const out: HandlerOutput = {
    result: { ok: true, item: { user_id: userId } },
    // 足す利用者が確定のときも居ること。外れたら 404（退会と並んだとき）
    writes: [
      createOwner(userId, ctx.clock.iso(), "rebuild"),
      countBy(mark, 1, "rebuild"),
      { table: "users", op: "check", key: { pk: `USER#${userId}`, sk: "USER" }, condition: { kind: "exists", path: "pk" }, onConflict: "state_mismatch" },
    ],
    conflicts: [undefined, undefined, { result: NOT_FOUND }],
    auditSaas: [{ kind: "owner", user_id: userId, action: "add" }],
  };
  return withOwnerCheck(me, out);
}

// saas_owners.remove。指した SaaS オーナーを外し、その人の開発者モードも消す。自分も外せる。最後の 1 人は 409 last_saas_owner。
// 並んだ外し合いは印の行の版で取り合い、負けた方は読み直して、最後の 1 人なら断る（0 人にならない）
export async function removeSaasOwner(ctx: HandlerContext, me: Extract<SaasOwnerCheck, { ok: true }>, userId: Id<"usr">): Promise<HandlerOutput> {
  const target = await readOwner(ctx.db, userId);
  if (target === null) return { result: NOT_FOUND, writes: [] };
  const mark = await readMark(ctx.db);
  if (mark === null) throw new Error("SaaS オーナーがいるのに、付けた印の行が無い");
  if (mark.row.owners <= 1) return { result: failed(409, "last_saas_owner"), writes: [] };
  // 印の行を読んだ後に読む。間に入れた開発者モードは、印の行の版で外れて組み直す
  const modes = await releaseDeveloperModesOf(ctx.db, userId, "rebuild");
  const out: HandlerOutput = {
    result: { ok: true, item: { user_id: userId } },
    writes: [deleteOwner(target, "rebuild"), countBy(mark, -1, "rebuild"), ...modes.writes],
    auditSaas: [{ kind: "owner", user_id: userId, action: "remove" }, ...modes.changes],
  };
  // 自分を外すときは、自分の行を消す件の条件が呼び出し元の照らしを兼ねる
  return userId === me.person ? out : withOwnerCheck(me, out);
}

// 導入の時の移行が変えたことの、主体「移行」の操作の記録
const migrationAudit = (clock: Clock, migrateId: string, changes: readonly AuditSaasChange[]): TransactItem =>
  auditItem(
    {
      auditId: newId("aud", clock),
      requestId: migrateId,
      at: clock.iso(),
      actor: { principal: { kind: "migration" }, mcpClientName: null },
      channel: "migration",
      operation: null,
      targetIds: {},
      projectId: null,
      result: { outcome: "ok", status: 200, reasons: [] },
      itemIndex: null,
      saas: changes,
    },
    null,
    clock,
  );

// 導入の時の 1 回の移行（docs/nd-factory/feature-toggles.md の「SaaS オーナー」）。印の行がすでにあれば何もしない（何度流しても結果が変わらない）。
// 利用者が居れば（userId）、作った時刻の最も早い利用者を最初の SaaS オーナーにし、印の行と SaaS オーナーの行と、主体「移行」の操作の記録を 1 つのトランザクションで書く。
// 利用者が居なければ（null）、owners が 0 の印の行だけを書いて、後の初めてのサインインが最初の SaaS オーナーになれるよう開ける。
// 並んだ書き込みが先に印の行を作ったら、印の行の条件で外れて何もしない
export async function assignFirstSaasOwnerByMigration(db: Db, clock: Clock, userId: Id<"usr"> | null, migrateId: string): Promise<"assigned" | "opened" | "already"> {
  if ((await readMark(db)) !== null) return "already";
  const nowIso = clock.iso();
  if (userId === null) {
    const opened = await writeAtomically(db, [createMark(0, nowIso)]);
    return opened.ok ? "opened" : "already";
  }
  const outcome = await writeAtomically(db, [createMark(1, nowIso), createOwner(userId, nowIso, "rebuild"), migrationAudit(clock, migrateId, [firstOwnerChange(userId)])]);
  return outcome.ok ? "assigned" : "already";
}
