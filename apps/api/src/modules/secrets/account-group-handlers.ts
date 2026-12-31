import { ACCOUNT_GROUPS_MAX, accountGroupsCodec, type AccountGroupRef, FIRST_ACCOUNT_GROUP } from "@nd-factory/contracts/rows/account-groups";
import { connectorConnectionCodec, connectorConnectionKey } from "@nd-factory/contracts/rows/connectors";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { type Loaded, loadAll, personOf } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { failed, failedAtLimit } from "../teams/rules.ts";
import { groupOfCaller } from "./account-group-choices.ts";
import { loadAccountGroups } from "./account-groups.ts";
import { secretRowsOf } from "./delivery.ts";

// アカウントグループを足す・名前を変える・消す操作と一覧（docs/nd-factory/work-teams.md の「保存する形と操作」）。どれも呼んだ人の行だけを読み書きする

type GroupsRow = NonNullable<Awaited<ReturnType<typeof loadAccountGroups>>>["row"];
type GroupId = GroupsRow["groups"][number]["group_id"];

const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const NOT_FOUND = refused(404, "not_found");
const done = (item: object, writes: HandlerOutput["writes"]): HandlerOutput => ({ result: { ok: true, item } as HandlerOutput["result"], writes });
const replaced = (read: Loaded<GroupsRow>, over: Partial<Pick<GroupsRow, "default_name" | "groups">>): TransactItem =>
  replaceRead({ table: "users", codec: accountGroupsCodec, read, next: { ...read.row, ...over }, onConflict: "rebuild" });

const listHandler: Handler = async (_raw, ctx) => {
  const [read, caller] = await Promise.all([loadAccountGroups(ctx.db, personOf(ctx)), groupOfCaller(ctx)]);
  const all: { account_group: AccountGroupRef; name: string }[] = [
    { account_group: FIRST_ACCOUNT_GROUP, name: read?.row.default_name ?? FIRST_ACCOUNT_GROUP },
    ...(read?.row.groups ?? []).map(({ group_id, name }) => ({ account_group: group_id, name })),
  ];
  const items = caller === null ? all : all.filter(({ account_group }) => account_group === (caller.group ?? FIRST_ACCOUNT_GROUP));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

const createHandler: Handler = async (raw, ctx) => {
  const { name } = raw as { readonly name: string };
  const user_id = personOf(ctx);
  const read = await loadAccountGroups(ctx.db, user_id);
  const groups = read?.row.groups ?? [];
  if (groups.length >= ACCOUNT_GROUPS_MAX) return { result: failedAtLimit(409, "account_group_limit", groups.length, ACCOUNT_GROUPS_MAX), writes: [] };
  const group_id = newId("acg", ctx.clock);
  const next = [...groups, { group_id, name }];
  const write = read === null ? putIfAbsent({ table: "users", item: rowToCreate(accountGroupsCodec, { version: 1, user_id, default_name: FIRST_ACCOUNT_GROUP, groups: next }), onConflict: "rebuild" }) : replaced(read, { groups: next });
  return done({ account_group: group_id, name }, [write]);
};

const updateHandler: Handler = async (raw, ctx) => {
  const { account_group, name } = raw as { readonly account_group: AccountGroupRef; readonly name: string };
  const read = await loadAccountGroups(ctx.db, personOf(ctx));
  if (read === null) return NOT_FOUND;
  if (account_group === FIRST_ACCOUNT_GROUP) return done({ account_group, name }, [replaced(read, { default_name: name })]);
  if (!read.row.groups.some(({ group_id }) => group_id === account_group)) return NOT_FOUND;
  return done({ account_group, name }, [replaced(read, { groups: read.row.groups.map((group) => (group.group_id === account_group ? { ...group, name } : group)) })]);
};

const hasSameName = (rows: readonly { readonly name: string }[]): boolean => new Set(rows.map(({ name }) => name)).size < rows.length;

// 並んで入れたシークレットは、入れる側がこの行の版を進める（groupToEnter の guards）ので、ここの書き込みが外れて読み直す。接続を入れるか移す操作（modules/connectors/connections.ts）も同じ
const deleteHandler: Handler = async (raw, ctx) => {
  const { account_group } = raw as { readonly account_group: GroupId };
  const userId: Id<"usr"> = personOf(ctx);
  const read = await loadAccountGroups(ctx.db, userId);
  if (read?.row.groups.some(({ group_id }) => group_id === account_group) !== true) return NOT_FOUND;
  const [secrets, connections] = await Promise.all([secretRowsOf(ctx.db, userId), loadAll(ctx.db, connectorConnectionCodec, connectorConnectionKey({ holder_id: userId, connection_id: "" }).pk, "CONNECTION#", "connectors")]);
  if ([...secrets, ...connections.map(({ row }) => row)].some((row) => row.account_group === account_group)) return refused(409, "account_group_in_use");
  const groups = read.row.groups.filter(({ group_id }) => group_id !== account_group);
  if (groups.length === 0 && hasSameName(secrets)) return refused(409, "name_taken");
  return done({ account_group }, [replaced(read, { groups })]);
};

export function createAccountGroupHandlers(flags: Pick<FeatureFlags, "isOn">): Readonly<Record<string, Handler>> {
  const whenOn = (handler: Handler): Handler => whenFlagOn(flags, "account_groups", handler);
  return {
    "account_groups.list": listHandler,
    "account_groups.create": whenOn(createHandler),
    "account_groups.update": whenOn(updateHandler),
    "account_groups.delete": whenOn(deleteHandler),
  };
}
