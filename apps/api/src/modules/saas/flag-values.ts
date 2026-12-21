import { FEATURE_FLAG_NAMES, FEATURE_FLAGS, isFeatureFlagName } from "@nd-factory/contracts/feature-flags";
import { FLAGS_PK, globalFlagCodec, globalFlagKey, userFlagCodec, userFlagKey, type GlobalFlagRow, type UserFlagRow } from "@nd-factory/contracts/rows/saas";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { withOwnerCheck, type SaasOwnerCheck } from "./owners.ts";

// フラグの値の読み出しと変更（saas_flags.list・saas_flags.update。docs/nd-factory/detail/saas-admin.md の「db-saas の行」）。
// 書くのは SaaS オーナー本人だけで、変更は操作の記録の区切り SAAS に状態と同じトランザクションで残す

type UpdateItem = {
  readonly name: string;
  readonly level: "global" | "user";
  readonly user_id?: Id<"usr">;
  readonly value: "on" | "off" | "unset";
  readonly version: number | null;
};

// 定義のフラグを 1 行ずつ、全体の値と利用者の段の一覧で返す。表に無い名前の行は返さない
export async function listFlagValues(db: Db): Promise<HandlerOutput> {
  const [globals, users] = await Promise.all([loadAll(db, globalFlagCodec, FLAGS_PK, "GLOBAL#", "saas"), loadAll(db, userFlagCodec, FLAGS_PK, "USER#", "saas")]);
  const names = new Map(await Promise.all([...new Set(users.map((u) => u.row.user_id as Id<"usr">))].map(async (id) => [id, await displayNameOf(db, id)] as const)));
  const items = FEATURE_FLAG_NAMES.map((name) => {
    const def = FEATURE_FLAGS[name];
    const global = globals.find((g) => g.row.name === name)?.row;
    return {
      name,
      kind: def.kind,
      remove_by: def.removeBy,
      global: global === undefined ? null : { on: global.on, version: global.version },
      users: users.filter((u) => u.row.name === name).map(({ row }) => ({ user_id: row.user_id, display_name: names.get(row.user_id as Id<"usr">) ?? "", on: row.on, version: row.version })),
    };
  });
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
}

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 段の行を読む。全体の段は利用者を持たない
async function readLevel(db: Db, item: UpdateItem): Promise<Loaded<GlobalFlagRow> | Loaded<UserFlagRow> | null> {
  if (item.level === "global") return load(db, globalFlagCodec, globalFlagKey({ name: item.name } as GlobalFlagRow), "saas");
  return load(db, userFlagCodec, userFlagKey({ name: item.name, user_id: item.user_id } as UserFlagRow), "saas");
}

// 段の行を、読んだ版を条件に作る・変える・消す件。読んだときに無かった行は、無いことを条件に作る
function levelWrite(item: UpdateItem, current: Loaded<GlobalFlagRow> | Loaded<UserFlagRow> | null, on: boolean | null, nowIso: string): TransactItem | null {
  if (on === null) {
    if (current === null) return null;
    return deleteIfVersion({ table: "saas", key: { pk: String(current.raw["pk"]), sk: String(current.raw["sk"]) }, expect: { version: current.stored.version, incarnation: current.stored.incarnation }, onConflict: "version_mismatch" });
  }
  if (current === null) {
    const row = item.level === "global" ? rowToCreate(globalFlagCodec, { name: item.name, on, updated_at: nowIso, version: 1 }) : rowToCreate(userFlagCodec, { name: item.name, user_id: item.user_id as string, on, updated_at: nowIso, version: 1 });
    return putIfAbsent({ table: "saas", item: row, onConflict: "version_mismatch" });
  }
  if (item.level === "global") {
    const read = current as Loaded<GlobalFlagRow>;
    return replaceRead({ table: "saas", codec: globalFlagCodec, read, next: { ...read.row, on, updated_at: nowIso }, onConflict: "version_mismatch" });
  }
  const read = current as Loaded<UserFlagRow>;
  return replaceRead({ table: "saas", codec: userFlagCodec, read, next: { ...read.row, on, updated_at: nowIso }, onConflict: "version_mismatch" });
}

// saas_flags.update。定義に無い名前と居ない利用者は 404 not_found、段と利用者の組が合わなければ 400 item_invalid、読んだ版が今と違えば 409 version_mismatch
export async function updateFlagValue(ctx: HandlerContext, me: Extract<SaasOwnerCheck, { ok: true }>, item: UpdateItem): Promise<HandlerOutput> {
  if ((item.level === "user") !== (item.user_id !== undefined)) return refuse(400, "item_invalid");
  if (!isFeatureFlagName(item.name)) return refuse(404, "not_found");
  if (item.user_id !== undefined && (await ctx.db.get("users", { pk: `USER#${item.user_id}`, sk: "USER" }, true)) === null) return refuse(404, "not_found");
  const current = await readLevel(ctx.db, item);
  if ((current?.row.version ?? null) !== item.version) return refuse(409, "version_mismatch");
  const on = item.value === "unset" ? null : item.value === "on";
  const write = levelWrite(item, current, on, ctx.clock.iso());
  const target = { name: item.name, level: item.level, ...(item.user_id === undefined ? {} : { user_id: item.user_id }) };
  const version = on === null ? null : (current?.row.version ?? 0) + 1;
  // 無い段を外す要求は、変えるものが無いので何も書かない
  if (write === null) return { result: { ok: true, item: { ...target, on: null, version: null } }, writes: [] };
  return withOwnerCheck(me, {
    result: { ok: true, item: { ...target, on, version } },
    writes: [write],
    auditSaas: [{ kind: "flag", ...target, before: current?.row.on ?? null, after: on }],
  });
}
