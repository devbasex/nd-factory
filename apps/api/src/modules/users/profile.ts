import { readRow } from "@nd-factory/contracts/row-codec";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { loginCodec, loginDeleteCodec, userCodec, type LoginDeleteRow, type LoginRow, type UserRow } from "@nd-factory/contracts/rows/users";
import { replaceIfVersion } from "@nd-factory/core/conditional-write";
import type { Db, Row, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { workProjectOf } from "../projects/rows.ts";
import type { UserModuleDeps } from "./index.ts";

// users.get・users.update（詳細設計「利用者のモジュール」）。
// 言語と時刻帯の列を持たない利用者（初回のサインインで作った行）には、読み出しの既定の ja と UTC を返す。行へは書かない

const DEFAULT_LOCALE = "ja";
export const DEFAULT_TIME_ZONE = "UTC";

const failure = (status: number, reason: string) => ({ ok: false, status, reason }) as const;

// 呼び手は人か委任の主体。どちらも利用者の ID を持つ（users.update は委任の管理の範囲からも呼べる）
function selfOf(ctx: HandlerContext): Id<"usr"> {
  const { principal } = ctx;
  if (principal.kind === "human" || principal.kind === "delegation") return principal.userId;
  throw new Error("人か委任の主体だけが呼べる操作");
}

// 利用者のパーティションの全行を強い整合で読む（1 回の読み。続きの頁があればたどる）
async function partitionOf(db: Db, userId: string): Promise<StoredRow[]> {
  const rows: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("users", { partition: { column: "pk", value: `USER#${userId}` } }, { consistent: true, startKey });
    rows.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return rows;
}

function mustRead<L>(codec: Parameters<typeof readRow<L>>[0], raw: StoredRow) {
  const read = readRow(codec, raw);
  if (!read.ok) throw new Error(`行の形が合わない: ${read.reason}`);
  return read.row;
}

export const usersGetHandler =
  (_deps: UserModuleDeps): Handler =>
  async (_item, ctx) => {
    const userId = selfOf(ctx);
    const rows = await partitionOf(ctx.db, userId);
    let user: UserRow | null = null;
    let reservation: LoginDeleteRow | null = null;
    const logins: LoginRow[] = [];
    for (const raw of rows) {
      const sk = raw["sk"];
      if (sk === "USER") user = mustRead(userCodec, raw);
      else if (sk === "LOGIN_DELETE") reservation = mustRead(loginDeleteCodec, raw);
      else if (typeof sk === "string" && sk.startsWith("LOGIN#")) logins.push(mustRead(loginCodec, raw));
    }
    if (user === null || logins.length === 0) throw new Error("利用者の行かログインの組が無い");
    // 委任には、選んだ範囲の外にあるかもしれない仕事のリポジトリを知らせない（I36）
    const work = ctx.principal.kind === "human" && user.work_project_id !== undefined ? await workProjectOf(ctx.db, userId) : null;
    const currentSub = ctx.principal.kind === "human" ? ctx.principal.cognitoSub : null;
    logins.sort((a, b) => (a.linked_at < b.linked_at ? -1 : a.linked_at > b.linked_at ? 1 : a.subject < b.subject ? -1 : 1));
    return {
      result: {
        ok: true,
        item: {
          user_id: user.user_id,
          display_name: user.display_name,
          locale: user.language ?? DEFAULT_LOCALE,
          time_zone: user.time_zone ?? DEFAULT_TIME_ZONE,
          created_at: user.created_at,
          logins: logins.map((l) => ({
            idp: l.idp,
            subject: l.subject,
            // IdP がメールアドレスを返さなかったアカウントは、利用者が見分ける名前の代わりに IdP の主体を出す
            account_label: l.account_label ?? l.subject,
            is_current: currentSub !== null && l.cognito_sub === currentSub,
            bound_auth_time: l.bound_auth_time,
            delete_pending: reservation !== null && reservation.idp === l.idp && reservation.subject === l.subject,
          })),
          ...(work === null ? {} : { work_project_id: work.row.project_id }),
          version: user.version,
        },
      },
      writes: [],
    };
  };

// IANA の時刻帯の名前が実在するか（形は contracts の timeZone が照らし済み）
export function isKnownTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

type UpdateItem = { readonly display_name: string; readonly locale: "ja" | "en"; readonly time_zone: string; readonly version: number };

export const usersUpdateHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const input = item as UpdateItem;
    const userId = selfOf(ctx);
    if (!isKnownTimeZone(input.time_zone)) return { result: failure(400, "item_invalid"), writes: [] };
    const raw = await ctx.db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true);
    if (raw === null) return { result: failure(404, "not_found"), writes: [] };
    const read = readRow(userCodec, raw);
    if (!read.ok) throw new Error(`行の形が合わない: ${read.reason}`);
    const user = read.row;
    if (input.version !== user.version) {
      deps.log?.info("設定の更新を断った", { result: "rejected", reason: "version_mismatch" });
      return { result: failure(409, "version_mismatch"), writes: [] };
    }
    const next: UserRow = { ...user, display_name: input.display_name, language: input.locale, time_zone: input.time_zone };
    const write = replaceIfVersion({
      table: "users",
      item: rowReplaceOf(userCodec, raw, next) as Row,
      version: user.version,
      incarnation: user.incarnation,
      expect: { version: read.stored.version, incarnation: read.stored.incarnation },
      onConflict: "version_mismatch",
    });
    deps.log?.info("設定を更新した", { result: "updated" });
    return { result: { ok: true, item: { version: user.version + 1 } }, writes: [write] };
  };
