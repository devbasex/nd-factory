import { readRow } from "@nd-factory/contracts/row-codec";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { loginCodec, loginDeleteCodec, userCodec, type LoginDeleteRow, type LoginRow, type UserRow } from "@nd-factory/contracts/rows/users";
import { replaceIfVersion } from "@nd-factory/core/conditional-write";
import type { Db, Row, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { type ColorTheme, CONVERSATION_LANGUAGES, type ConversationLanguage } from "@nd-factory/contracts/values";
import { isPlanning } from "../operate.ts";
import { load, workProjectOf } from "../projects/rows.ts";
import type { UserModuleDeps } from "./index.ts";

// users.get・users.update（詳細設計「利用者のモジュール」）。
// 言語と時刻帯の列を持たない利用者（初回のサインインで作った行）には、読み出しの既定の ja と UTC を返す。行へは書かない。
// 配色テーマを選んでいない利用者には standard を返す（行へは書かない）

const DEFAULT_LOCALE = "ja";
export const DEFAULT_TIME_ZONE = "UTC";
const DEFAULT_COLOR_THEME: ColorTheme = "standard";

// 対話の言語。選んでいなければフロントの表示の言語に従い、それも無ければ読み出しの既定の ja（docs/nd-factory/detail/users-and-teams.md の「対話の言語」）
function conversationLanguageOf(user: Pick<UserRow, "conversation_language" | "language">): ConversationLanguage {
  if (user.conversation_language !== undefined) return user.conversation_language;
  const locale = user.language ?? DEFAULT_LOCALE;
  return (CONVERSATION_LANGUAGES as readonly string[]).includes(locale) ? (locale as ConversationLanguage) : DEFAULT_LOCALE;
}

/** 利用者の設定の値。選んでいないものは読み出しの既定で補う */
export const profileOf = (user: UserRow) => ({
  display_name: user.display_name,
  locale: user.language ?? DEFAULT_LOCALE,
  conversation_language: conversationLanguageOf(user),
  time_zone: user.time_zone ?? DEFAULT_TIME_ZONE,
  color_theme: user.color_theme ?? DEFAULT_COLOR_THEME,
});

// 利用者の対話の言語を読む。利用者の行が無ければ null（セッションの始める指示に載せる。session-containers.md の「対話の言語」）
export async function conversationLanguageOfUser(db: Db, userId: string): Promise<ConversationLanguage | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  return user === null ? null : conversationLanguageOf(user.row);
}

// 利用者の時刻帯を読む。利用者の行が無いか、選んでいないか、知らない時刻帯なら UTC（セッションに始めたときの名前を付ける。local-conversation.md の「名前と短いセッション ID」）
export async function timeZoneOfUser(db: Db, userId: string): Promise<string> {
  const zone = (await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users"))?.row.time_zone;
  return zone !== undefined && isKnownTimeZone(zone) ? zone : DEFAULT_TIME_ZONE;
}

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
  (deps: UserModuleDeps): Handler =>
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
    const saasAdmin = (await deps.saasOwners?.admin(ctx.db, userId)) ?? null;
    const currentSub = ctx.principal.kind === "human" ? ctx.principal.cognitoSub : null;
    logins.sort((a, b) => (a.linked_at < b.linked_at ? -1 : a.linked_at > b.linked_at ? 1 : a.subject < b.subject ? -1 : 1));
    return {
      result: {
        ok: true,
        item: {
          user_id: user.user_id,
          ...profileOf(user),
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
          ...(saasAdmin === null ? {} : { saas_admin: saasAdmin }),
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

type UpdateItem = {
  readonly display_name: string;
  readonly locale: "ja" | "en";
  readonly conversation_language?: ConversationLanguage;
  readonly time_zone: string;
  readonly color_theme?: ColorTheme;
  readonly version: number;
};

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
    // 対話の言語と配色テーマを渡さない呼び手（この欄を知らない前の版のフロントなど）は、選んだ値を変えない
    const next: UserRow = {
      ...user,
      display_name: input.display_name,
      language: input.locale,
      time_zone: input.time_zone,
      ...(input.conversation_language === undefined ? {} : { conversation_language: input.conversation_language }),
      ...(input.color_theme === undefined ? {} : { color_theme: input.color_theme }),
    };
    const write = replaceIfVersion({
      table: "users",
      item: rowReplaceOf(userCodec, raw, next) as Row,
      version: user.version,
      incarnation: user.incarnation,
      expect: { version: read.stored.version, incarnation: read.stored.incarnation },
      onConflict: "version_mismatch",
    });
    // 設定の案を受けるときの確かめでは、書き込みが捨てられることがある。書いたかは、案を受けた側がログに残す
    if (!isPlanning(ctx)) deps.log?.info("設定を更新した", { result: "updated" });
    return { result: { ok: true, item: { version: user.version + 1 } }, writes: [write] };
  };
