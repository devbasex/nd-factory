import { accountGroupsCodec, type AccountGroupRef, FIRST_ACCOUNT_GROUP, type HeldAccountGroupRef, type SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { ownSessionOf } from "../local/consultations.ts";
import { personOf } from "../projects/rows.ts";
import { secretRowsOf } from "./delivery.ts";
import { addedGroupsOf, groupOfNewSession, loadAccountGroups, usableInGroup } from "./account-groups.ts";

// 操作で指すアカウントグループと、呼んだ主体に見せてよいもの（docs/nd-factory/work-teams.md の「保存する形と操作」）。
// ミッションのセッションの AI には、そのセッションのものと「どのグループでも使う」ものだけを見せ、ほかが在ることも教えない

type Column = SecretRow["account_group"];
const columnOf = <R extends HeldAccountGroupRef>(ref: R): Exclude<R, typeof FIRST_ACCOUNT_GROUP> | undefined => (ref === FIRST_ACCOUNT_GROUP ? undefined : (ref as Exclude<R, typeof FIRST_ACCOUNT_GROUP>));
export const refOf = (column: Column): HeldAccountGroupRef => column ?? FIRST_ACCOUNT_GROUP;

/** ミッションのセッションの AI なら、そのセッションの列。セッションが分からなければ、選ばずに始めたセッションと同じに見る。本人の要求なら null */
export async function groupOfCaller({ principal, db }: HandlerContext): Promise<{ readonly group: SessionAccountGroup | undefined } | null> {
  if (principal.kind !== "mission") return null;
  const session = principal.sessionId === null ? undefined : await ownSessionOf(db, principal.userId, principal.sessionId);
  return { group: session === undefined ? await groupOfNewSession(db, principal.userId) : session.account_group };
}

/** この主体に見せてよい、本人のシークレットか。本人には全部、ミッションのセッションの AI には、そのセッションで使えるものだけ */
export async function visibleToCaller(ctx: HandlerContext): Promise<(row: SecretRow) => boolean> {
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
async function columnFor<R extends AccountGroupRef>(ctx: HandlerContext, ref: R): Promise<{ readonly column: ReturnType<typeof columnOf<R>> } | null> {
  const column = columnOf(ref);
  const caller = await groupOfCaller(ctx);
  if (caller !== null && caller.group !== column) return null;
  return column === undefined || (await addedGroupsOf(ctx.db, personOf(ctx))).some(({ group_id }) => group_id === column) ? { column } : null;
}

/** 一覧を絞るアカウントグループの列。指せなければ null */
export const groupToList = async (ctx: HandlerContext, ref: HeldAccountGroupRef): Promise<{ readonly column: Column } | null> => (ref === "any" ? { column: "any" } : columnFor(ctx, ref));

/** 始める前の一覧が見るアカウントグループの列。省くと、本人には選ばずに始めたとき、AI にはそのセッションのもの。指せなければ null */
export async function groupToStart(ctx: HandlerContext, ref: AccountGroupRef | undefined): Promise<{ readonly group: SessionAccountGroup | undefined } | null> {
  if (ref === undefined) return (await groupOfCaller(ctx)) ?? { group: await groupOfNewSession(ctx.db, personOf(ctx)) };
  const found = await columnFor(ctx, ref);
  return found === null ? null : { group: found.column };
}

/** シークレットを入れる先。sameName は、同じ名前があれば断る列、guards は、確かめた後に組が変わっていないことの条件 */
type GroupToEnter = { readonly ok: true; readonly column: Column; readonly sameName: readonly Column[]; readonly guards: readonly TransactItem[] } | { readonly ok: false; readonly status: 400 | 404; readonly reason: "account_group_required" | "not_found" };

/**
 * シークレットを入れるか移すアカウントグループを決める。2 つ以上の人の登録が指定を省くと断り、AI の登録は、そのセッションのものに入る。
 * AI は、そのセッションのものにだけ入れられる。ほかへ移すと鍵の届く先が広がるので、在ることも教えずに 404 で断る。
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
