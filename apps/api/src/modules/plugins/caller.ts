import { type PluginScope, userCodec } from "@nd-factory/contracts/rows/users";
import { isSelf } from "@nd-factory/core/auth";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createProjectsOfTeams, load, personOf } from "../projects/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { isInScope, staysWithin, withoutUnseen } from "./scope.ts";

// 呼び出した人に見える範囲と、選択と接続をその人に見せて変えさせてよいか（docs/nd-factory/plugins.md の「委任の範囲」）

// visible は本人に見えるプロジェクト、shown はそのうち、委任なら委任の範囲の中のもの。shownTeams は、shown の範囲で見えるチーム
export type Caller = { readonly userId: Id<"usr">; readonly isDelegated: boolean; readonly visible: ReadonlySet<string>; readonly shown: ReadonlySet<string>; readonly shownTeams: ReadonlySet<Id<"team">> };

export async function callerOf(ctx: HandlerContext): Promise<Caller> {
  const { principal, db } = ctx;
  const userId = personOf(ctx);
  const teams = (await createSeatsOf(db)(userId)).map((s) => s.teamId);
  const projects = await createProjectsOfTeams(db)(teams);
  const visible = new Set<string>(projects.map((p) => p.projectId));
  const isDelegated = !isSelf(principal);
  if (principal.kind !== "delegation") return { userId, isDelegated, visible, shown: visible, shownTeams: new Set(teams) };
  const shown = new Set<string>(principal.scope.projectIds.filter((id) => visible.has(id)));
  return { userId, isDelegated, visible, shown, shownTeams: new Set(projects.filter((p) => shown.has(p.projectId)).map((p) => p.teamId)) };
}

type Scoped = { readonly scope: PluginScope };

// 委任には、委任の範囲のプロジェクトのどれかで使うものだけがある
export const usedIn = ({ scope }: Scoped, { shown }: Caller): string[] => [...shown].filter((id) => isInScope(scope, id));
export const isListed = (row: Scoped, caller: Caller): boolean => !caller.isDelegated || usedIn(row, caller).length > 0;
export const isOwnerOnly = ({ scope }: Scoped, { isDelegated, visible, shown }: Caller): boolean => isDelegated && !staysWithin(withoutUnseen(scope, visible), shown);

/** 足すか更新する要素の書き込みに入れる件。利用者の行の版を上げ、並んだ追加と更新を片方ずつ通す（同じ名前のプラグインや、同じ種類の接続を 2 つ入れない・上限を超えない） */
export async function oneByOne(db: Db, userId: string): Promise<TransactItem> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) throw new Error("利用者の行が無い");
  return replaceRead({ table: "users", codec: userCodec, read: user, next: user.row, onConflict: "rebuild" });
}
