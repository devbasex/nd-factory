import { readRow } from "@nd-factory/contracts/row-codec";
import { rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { loginCodec, loginDeleteCodec, userCodec, type LoginDeleteRow, type LoginRow, type UserRow } from "@nd-factory/contracts/rows/users";
import { replaceIfVersion } from "@nd-factory/core/conditional-write";
import { isSelf } from "@nd-factory/core/auth";
import type { Db, Row, StoredRow } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { type ColorTheme, CONVERSATION_LANGUAGES, type ConversationLanguage, type GuideMode } from "@nd-factory/contracts/values";
import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import { ownerAsks } from "../local/owner-asks.ts";
import { isPlanning } from "../operate.ts";
import { load, personOf, workProjectOf } from "../projects/rows.ts";
import type { UserModuleDeps } from "./index.ts";

// users.get・users.update（詳細設計「利用者のモジュール」）。
// 言語と時刻帯の列を持たない利用者（初回のサインインで作った行）には、読み出しの既定の ja と UTC を返す。行へは書かない。
// 配色テーマを選んでいない利用者には standard を返す（行へは書かない）。
// 進め方は、選んでいないか、トグル guide.beginner_mode が Off なら standard を返す。値は消さないので、On に戻すと続きから使える

const DEFAULT_LOCALE = "ja";
export const DEFAULT_TIME_ZONE = "UTC";
const DEFAULT_COLOR_THEME: ColorTheme = "standard";
const DEFAULT_GUIDE_MODE: GuideMode = "standard";

const isBeginnerModeOn = async (deps: UserModuleDeps, userId: Id<"usr">): Promise<boolean> => (await deps.beginnerModeOn?.(userId)) === true;

// 今効く進め方（docs/nd-factory/beginner-mode.md の「選び方と切り替え」と「フィーチャートグル」）
async function guideModeOf(deps: UserModuleDeps, userId: Id<"usr">, chosen: GuideMode = DEFAULT_GUIDE_MODE): Promise<GuideMode> {
  return chosen !== DEFAULT_GUIDE_MODE && (await isBeginnerModeOn(deps, userId)) ? chosen : DEFAULT_GUIDE_MODE;
}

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

// 利用者の対話の言語を読む。利用者の行が無ければ null（セッションの始める指示に載せる。session-claude.md の「対話の言語」）
export async function conversationLanguageOfUser(db: Db, userId: string): Promise<ConversationLanguage | null> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  return user === null ? null : conversationLanguageOf(user.row);
}

// 利用者に今効く進め方を読む。トグル guide.beginner_mode が Off（isOn が偽）なら、行を読まずに standard（ハートビートの応答に載せる。beginner-mode.md の「nd ランタイムからの受け渡し」）
export async function guideModeOfUser(db: Db, userId: string, isOn: boolean): Promise<GuideMode> {
  if (!isOn) return DEFAULT_GUIDE_MODE;
  return (await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users"))?.row.guide_mode ?? DEFAULT_GUIDE_MODE;
}

// 利用者の時刻帯を読む。利用者の行が無いか、選んでいないか、知らない時刻帯なら UTC（セッションに始めたときの名前を付ける。local-conversation.md の「名前と短いセッション ID」）
export async function timeZoneOfUser(db: Db, userId: string): Promise<string> {
  const zone = (await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users"))?.row.time_zone;
  return zone !== undefined && isKnownTimeZone(zone) ? zone : DEFAULT_TIME_ZONE;
}

const failure = (status: number, reason: string) => ({ ok: false, status, reason }) as const;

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
    const userId = personOf(ctx);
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
    const work = isSelf(ctx.principal) && user.work_project_id !== undefined ? await workProjectOf(ctx.db, userId) : null;
    const saasAdmin = (await deps.saasOwners?.admin(ctx.db, userId)) ?? null;
    // ミッションの証明は、サインインのログインを持たない
    const currentSub = ctx.principal.kind === "human" ? ctx.principal.cognitoSub : null;
    logins.sort((a, b) => (a.linked_at < b.linked_at ? -1 : a.linked_at > b.linked_at ? 1 : a.subject < b.subject ? -1 : 1));
    return {
      result: {
        ok: true,
        item: {
          user_id: user.user_id,
          ...profileOf(user),
          guide_mode: await guideModeOf(deps, userId, user.guide_mode),
          guide_mode_chosen: user.guide_mode !== undefined,
          created_at: user.created_at,
          logins: logins.map((l) => ({
            idp: l.idp,
            subject: l.subject,
            // IdP がメールアドレスを返さなかったアカウントは、利用者が見分ける名前の代わりに IdP の主体を出す
            account_label: l.account_label ?? l.subject,
            is_current: currentSub !== null && l.cognito_sub === currentSub,
            bound_auth_time: l.bound_auth_time,
            delete_pending: reservation !== null && reservation.idp === l.idp && reservation.subject === l.subject,
            // 委任には、本人の会社を知らせない
            ...(isSelf(ctx.principal) && l.hosted_domain !== undefined ? { hosted_domain: l.hosted_domain } : {}),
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
  readonly guide_mode?: GuideMode;
  readonly version: number;
};

export const usersUpdateHandler =
  (deps: UserModuleDeps): Handler =>
  async (item, ctx) => {
    const input = item as UpdateItem;
    const userId = personOf(ctx);
    if (!isKnownTimeZone(input.time_zone)) return { result: failure(400, "item_invalid"), writes: [] };
    // 進め方は、トグル guide.beginner_mode が Off の人からは受けない（フロントで欄を隠すだけに頼らない）
    if (input.guide_mode !== undefined && !(await isBeginnerModeOn(deps, userId))) return { result: failure(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] };
    const raw = await ctx.db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true);
    if (raw === null) return { result: failure(404, "not_found"), writes: [] };
    const read = readRow(userCodec, raw);
    if (!read.ok) throw new Error(`行の形が合わない: ${read.reason}`);
    const user = read.row;
    if (input.version !== user.version) {
      deps.log?.info("設定の更新を断った", { result: "rejected", reason: "version_mismatch" });
      return { result: failure(409, "version_mismatch"), writes: [] };
    }
    // 対話の言語・配色テーマ・進め方を渡さない呼び手（この欄を知らない前の版のフロントなど）は、選んだ値を変えない
    const next: UserRow = {
      ...user,
      display_name: input.display_name,
      language: input.locale,
      time_zone: input.time_zone,
      ...(input.conversation_language === undefined ? {} : { conversation_language: input.conversation_language }),
      ...(input.color_theme === undefined ? {} : { color_theme: input.color_theme }),
      ...(input.guide_mode === undefined ? {} : { guide_mode: input.guide_mode }),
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
    // ビギナーモードを選んだことを、機能の使われ方に数える（docs/nd-factory/feature-usage.md）
    const used = input.guide_mode === "beginner" ? ({ auditFeature: "guide.beginner_mode" } as const) : {};
    // 進め方が変わったら、次のハートビートを待たせずに持ち主のマシンへ知らせ、次の発言から AI の文に効かせる。
    // 知らせで起きた回も短い道なら前の値を返すので、PC の印の asks も進めて全部を読ませる
    const { wakeOwner } = deps;
    const isGuideChanged = (next.guide_mode ?? DEFAULT_GUIDE_MODE) !== (user.guide_mode ?? DEFAULT_GUIDE_MODE);
    const marks = isGuideChanged ? await ownerAsks(ctx.db, userId) : [];
    const waking = isGuideChanged && wakeOwner !== undefined ? { afterCommit: async () => await wakeOwner(ctx.db, userId) } : {};
    return { result: { ok: true, item: { version: user.version + 1 } }, writes: [{ ...write, marks }], ...used, ...waking };
  };
