import { accountGroupsCodec, type AccountGroupRef, FIRST_ACCOUNT_GROUP, type HeldAccountGroupRef, type SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { ownSessionOf } from "../local/consultations.ts";
import { personOf } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { secretRowsOf } from "./delivery.ts";
import { addedGroupsOf, groupOfNewSession, loadAccountGroups, usableInGroup } from "./account-groups.ts";

// 操作で指すアカウントグループと、呼んだ主体に見せてよいもの（docs/nd-factory/work-teams.md の「保存する形と操作」）。
// ミッションのセッションの AI には、そのセッションのものと「どのグループでも使う」ものだけを見せ、ほかが在ることも教えない

type Column = SecretRow["account_group"];
const columnOf = <R extends HeldAccountGroupRef>(ref: R): Exclude<R, typeof FIRST_ACCOUNT_GROUP> | undefined => (ref === FIRST_ACCOUNT_GROUP ? undefined : (ref as Exclude<R, typeof FIRST_ACCOUNT_GROUP>));
/** 列を、操作の入出力で指す値にする */
export const refOf = (column: Column): HeldAccountGroupRef => column ?? FIRST_ACCOUNT_GROUP;

const namesGroup = (raw: unknown): boolean => (raw as { readonly account_group?: string }).account_group !== undefined;

/** アカウントグループを指す要求だけを、トグル account_groups の下に置く。指さない分は前と同じに通す。isNaming は、要求がアカウントグループを指しているか */
export function whenGroupsOn(flags: Pick<FeatureFlags, "isOn">, handler: Handler, isNaming: (raw: unknown) => boolean = namesGroup): Handler {
  const guarded = whenFlagOn(flags, "account_groups", handler);
  return (raw, ctx) => (isNaming(raw) ? guarded : handler)(raw, ctx);
}

/** 呼んだ AI のセッションの列。isSessionKnown は、そのセッションの行があり、そこから引いたか */
type Caller = { readonly group: SessionAccountGroup | undefined; readonly isSessionKnown: boolean };

/** ミッションのセッションの AI なら、そのセッションの列。セッションが分からなければ、選ばずに始めたセッションと同じに見る。本人の要求なら null */
export async function groupOfCaller({ principal, db }: HandlerContext): Promise<Caller | null> {
  if (principal.kind !== "mission") return null;
  const session = principal.sessionId === null ? undefined : await ownSessionOf(db, principal.userId, principal.sessionId);
  return session === undefined ? { group: await groupOfNewSession(db, principal.userId), isSessionKnown: false } : { group: session.account_group, isSessionKnown: true };
}

/** この主体に見せてよい、本人のシークレットか接続か。本人には全部、ミッションのセッションの AI には、そのセッションで使えるものだけ */
export async function visibleToCaller(ctx: HandlerContext): Promise<(row: { readonly account_group?: Column }) => boolean> {
  const caller = await groupOfCaller(ctx);
  if (caller === null) return () => true;
  const usable = await usableInGroup(ctx.db, personOf(ctx), caller.group);
  return (row) => {
    const { own, shared } = usable([row]);
    return own.length + shared.length > 0;
  };
}

/** 呼んだ主体に見せない、本人のシークレットの ID。ミッションのセッションの AI のほかでは空で、行も読まない */
export async function hiddenSecretIds(ctx: HandlerContext): Promise<ReadonlySet<string>> {
  if (ctx.principal.kind !== "mission") return new Set();
  const [isVisible, rows] = await Promise.all([visibleToCaller(ctx), secretRowsOf(ctx.db, ctx.principal.userId)]);
  return new Set(rows.filter((row) => !isVisible(row)).map(({ secret_id }) => secret_id));
}

/** 指されたアカウントグループの列。無いものと、AI のセッションのものでないものは、見分けられないよう、どちらも null */
async function columnFor<R extends AccountGroupRef>(ctx: HandlerContext, ref: R, caller: Caller | null): Promise<{ readonly column: ReturnType<typeof columnOf<R>> } | null> {
  const column = columnOf(ref);
  if (caller !== null && caller.group !== column) return null;
  return column === undefined || (await addedGroupsOf(ctx.db, personOf(ctx))).some(({ group_id }) => group_id === column) ? { column } : null;
}

/** 一覧を絞るアカウントグループの列。指せなければ null */
export const groupToList = async (ctx: HandlerContext, ref: HeldAccountGroupRef): Promise<{ readonly column: Column } | null> => (ref === "any" ? { column: "any" } : columnFor(ctx, ref, await groupOfCaller(ctx)));

/**
 * 始めるセッションと、始める前の一覧が見るアカウントグループの列。省くと、本人には選ばずに始めたとき、AI にはそのセッションのもの。指せなければ null。
 * isInherited は、AI が自分のセッションのものを引き継ぐか
 */
export async function groupToStart(ctx: HandlerContext, ref: AccountGroupRef | undefined): Promise<{ readonly group: SessionAccountGroup | undefined; readonly isInherited: boolean } | null> {
  const caller = await groupOfCaller(ctx);
  const isInherited = caller?.isSessionKnown === true;
  if (ref === undefined) return { group: caller === null ? await groupOfNewSession(ctx.db, personOf(ctx)) : caller.group, isInherited };
  const found = await columnFor(ctx, ref, caller);
  return found === null ? null : { group: found.column, isInherited };
}

/** 始めるセッションの行に残す列。指せなければ null */
export async function columnsToStart(ctx: HandlerContext, ref: AccountGroupRef | undefined): Promise<Pick<SessionContainerRow, "account_group" | "account_group_inherited"> | null> {
  const start = await groupToStart(ctx, ref);
  if (start === null) return null;
  return { ...(start.group === undefined ? {} : { account_group: start.group }), ...(start.isInherited ? { account_group_inherited: true } : {}) };
}

/** シークレットか接続を入れる先。sameName は、同じ名前（接続は同じ種類）があれば断る列、guards は、確かめた後に組が変わっていないことの条件 */
type GroupToEnter = { readonly ok: true; readonly column: Column; readonly sameName: readonly Column[]; readonly guards: readonly TransactItem[] } | { readonly ok: false; readonly status: 400 | 404; readonly reason: "account_group_required" | "not_found" };

/**
 * シークレットか接続を入れるか移すアカウントグループを決める。2 つ以上の人の登録が指定を省くと断り、AI の登録は、そのセッションのものに入る。
 * AI は、そのセッションのものにだけ入れられる。ほかは、在ることも教えずに 404 で断る。
 * 1 つの人は「どのグループでも使う」を選べない。同じ名前を 1 つに保ち、次に始めるセッションへ渡るものを 1 つに決めるためである
 */
export async function groupToEnter(ctx: HandlerContext, wanted: HeldAccountGroupRef | undefined): Promise<GroupToEnter> {
  const [read, caller] = await Promise.all([loadAccountGroups(ctx.db, personOf(ctx)), groupOfCaller(ctx)]);
  const added = read?.row.groups ?? [];
  const isGrouped = added.length > 0;
  if (caller === null && wanted === undefined && isGrouped) return { ok: false, status: 400, reason: "account_group_required" };
  const column = wanted === undefined ? caller?.group : columnOf(wanted);
  const isOwn = column === undefined || added.some(({ group_id }) => group_id === column);
  const canEnter = caller === null ? isOwn || (column === "any" && isGrouped) : isOwn && column === caller.group;
  if (!canEnter || column === "none") return { ok: false, status: 404, reason: "not_found" };
  if (read === null || !isGrouped) return { ok: true, column, sameName: [undefined, "any"], guards: [] };
  // 並んでグループを消しても、消したグループに入らず、1 つに戻った人に同じ名前が残らないよう、行の版を進める
  return { ok: true, column, sameName: [column], guards: [replaceRead({ table: "users", codec: accountGroupsCodec, read, next: read.row, onConflict: "rebuild" })] };
}
