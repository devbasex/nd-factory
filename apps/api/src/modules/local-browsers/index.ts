import { browserPresenceCodec, type BrowserPresenceRow, localBrowserCodec, type LocalBrowserRow } from "@nd-factory/contracts/rows/users";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { personOf } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { failed, failedAtLimit, pageOf } from "../teams/rules.ts";
import { browsersOf, findOwnBrowser, pendingChoice, presencesOf, presenceState } from "./rows.ts";

// 手元の Chrome の登録（docs/nd-factory/local-browser.md の「接続の保存」）の操作のハンドラー。どれも自分の行だけを読み書きする

// 1 人が登録できる数。ID で指された行も、この数までの行を読んで探す
const MAX_BROWSERS = 20;
/** フロントを開いていることの行を残す長さ（秒）。知らせが止まってから 1 日 */
const PRESENCE_TTL_SECONDS = 86_400;

const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const done = (item: object, writes: HandlerOutput["writes"] = []): HandlerOutput => ({ result: { ok: true, item } as HandlerOutput["result"], writes });

type Shown = Pick<LocalBrowserRow, "local_browser_id" | "name" | "os" | "public_key" | "origins" | "created_at" | "last_used_at" | "version">;
const view = ({ local_browser_id, name, os, public_key, origins, created_at, last_used_at, version }: Shown) => ({ local_browser_id, name, os, public_key, origins, created_at, last_used_at: last_used_at ?? null, version });

const listHandler: Handler = async (raw, ctx) => {
  const user_id = personOf(ctx);
  const [browsers, presences] = await Promise.all([browsersOf(ctx.db, user_id), presencesOf(ctx.db, user_id)]);
  const rows = browsers.map((b) => b.row);
  const nowMs = ctx.clock.epochMs();
  const listed = (row: LocalBrowserRow) => {
    const presence = presences.find((p) => p.row.local_browser_id === row.local_browser_id)?.row;
    return { ...view(row), presence: presenceState(presence, nowMs), chosen_connection_id: pendingChoice(presence, nowMs)?.connection_id ?? null };
  };
  const page = pageOf(rows, (r) => r.local_browser_id, raw as { readonly limit?: number; readonly cursor?: string });
  return { result: { ok: true, items: page.items.map(listed), next_cursor: page.next_cursor }, writes: [] };
};

const createHandler: Handler = async (raw, ctx) => {
  const { name, os, public_key } = raw as Pick<LocalBrowserRow, "name" | "os" | "public_key">;
  const user_id = personOf(ctx);
  const rows = await browsersOf(ctx.db, user_id);
  const known = rows.find((b) => b.row.public_key === public_key);
  if (known !== undefined) return done(view(known.row));
  if (rows.length >= MAX_BROWSERS) return { result: failedAtLimit(409, "local_browser_limit", rows.length, MAX_BROWSERS), writes: [] };
  const row = { version: 1, local_browser_id: newId("lbr", ctx.clock), user_id, name, os, public_key, origins: [], created_at: ctx.clock.iso() };
  return done(view(row), [putIfAbsent({ table: "users", item: rowToCreate(localBrowserCodec, row), onConflict: "rebuild" })]);
};

const updateHandler: Handler = async (raw, ctx) => {
  const { local_browser_id, version, name, origins } = raw as Pick<LocalBrowserRow, "local_browser_id" | "version"> & Partial<Pick<LocalBrowserRow, "name" | "origins">>;
  const read = await findOwnBrowser(ctx.db, personOf(ctx), local_browser_id);
  if (read === undefined) return refused(404, "not_found");
  if (read.row.version !== version) return refused(409, "version_mismatch");
  const next = { ...read.row, name: name ?? read.row.name, origins: origins ?? read.row.origins };
  return done(view({ ...next, version: version + 1 }), [replaceRead({ table: "users", codec: localBrowserCodec, read, next, onConflict: "version_mismatch" })]);
};

/** その Chrome でフロントを開いていることを書き、選ばれた接続を返す。つなぐかは、受けたフロントが接続の状態を読み直して決める */
const reportHandler: Handler = async (raw, ctx) => {
  const { local_browser_id, state } = raw as Pick<BrowserPresenceRow, "local_browser_id" | "state">;
  const user_id = personOf(ctx);
  if ((await findOwnBrowser(ctx.db, user_id, local_browser_id)) === undefined) return refused(404, "not_found");
  const read = (await presencesOf(ctx.db, user_id)).find((p) => p.row.local_browser_id === local_browser_id);
  const nowMs = ctx.clock.epochMs();
  const choice = pendingChoice(read?.row, nowMs);
  const seen = { state, seen_at: ctx.clock.iso(), choice, expire_at: Math.floor(nowMs / 1000) + PRESENCE_TTL_SECONDS };
  const chosen = choice === null || state !== "ready" ? null : { machine_id: choice.machine_id, session_id: choice.session_id, connection_id: choice.connection_id };
  return done({ local_browser_id, chosen }, [
    read === undefined
      ? putIfAbsent({ table: "users", item: rowToCreate(browserPresenceCodec, { version: 1, user_id, local_browser_id, ...seen }), onConflict: "rebuild" })
      : replaceRead({ table: "users", codec: browserPresenceCodec, read, next: { ...read.row, ...seen }, onConflict: "rebuild" }),
  ]);
};

/** その Chrome への接続を切る、手元の会話のモジュールの関数（closeChromeLinks）。投げない。api-fn の配線が渡す */
export type ChromeLinkCloser = (db: Db, userId: Id<"usr">, localBrowserId: string) => Promise<unknown>;

const deleteHandler = (closeLinks: ChromeLinkCloser | undefined): Handler => async (raw, ctx) => {
  const { local_browser_id } = raw as Pick<LocalBrowserRow, "local_browser_id">;
  const user_id = personOf(ctx);
  const read = await findOwnBrowser(ctx.db, user_id, local_browser_id);
  if (read === undefined) return refused(404, "not_found");
  return {
    ...done({ local_browser_id }, [deleteIfVersion({ table: "users", key: { pk: String(read.raw["pk"]), sk: String(read.raw["sk"]) }, expect: read.stored, onConflict: "rebuild" })]),
    // 切りそこねても、期限を延ばす操作が登録を確かめて断る
    ...(closeLinks === undefined ? {} : { afterCommit: async () => void (await closeLinks(ctx.db, user_id, local_browser_id)) }),
  };
};

export function createLocalBrowserHandlers(flags: Pick<FeatureFlags, "isOn">, closeLinks?: ChromeLinkCloser): Readonly<Record<string, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(flags, "local_browser", handler);
  return {
    "local_browsers.list": guarded(listHandler),
    "local_browsers.create": guarded(createHandler),
    "local_browsers.update": guarded(updateHandler),
    "local_browsers.report": guarded(reportHandler),
    "local_browsers.delete": guarded(deleteHandler(closeLinks)),
  };
}
