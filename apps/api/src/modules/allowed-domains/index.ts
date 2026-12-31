import { allowedDomainCodec, type AllowedDomainRow } from "@nd-factory/contracts/rows/users";
import { deleteIfVersion, putIfAbsent, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { getDomain } from "tldts";
import { load, loadAll, personOf } from "../projects/rows.ts";
import { failed, failedAtLimit, pageOf } from "../teams/rules.ts";

// 許可されたドメイン（#770）の操作のハンドラー。どれも自分の行だけを読み書きする

// 1 人が登録できる数。フロントはサインインのたびに全件を読む
const MAX_DOMAINS = 100;
const PREFIX = "ALLOWED_DOMAIN#";

const userPk = (userId: string): string => `USER#${userId}`;
const domainsOf = (db: Db, userId: string) => loadAll(db, allowedDomainCodec, userPk(userId), PREFIX, "users");

const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const done = (item: object, writes: HandlerOutput["writes"] = []): HandlerOutput => ({ result: { ok: true, item } as HandlerOutput["result"], writes });

const view = ({ domain, created_at }: Pick<AllowedDomainRow, "domain" | "created_at">) => ({ domain, created_at });

// *.<名前> の名前が、だれでもその下に名前を取れる範囲（com・co.jp・github.io など）か。Public Suffix List の私的な範囲も数える
const isTooBroad = (domain: string): boolean => domain.startsWith("*.") && getDomain(domain.slice(2), { allowPrivateDomains: true }) === null;

const listHandler: Handler = async (raw, ctx) => {
  const rows = (await domainsOf(ctx.db, personOf(ctx))).map((d) => d.row);
  const page = pageOf(rows, (r) => r.domain, raw as { readonly limit?: number; readonly cursor?: string });
  return { result: { ok: true, items: page.items.map(view), next_cursor: page.next_cursor }, writes: [] };
};

const createHandler: Handler = async (raw, ctx) => {
  const { domain } = raw as { readonly domain: string };
  if (isTooBroad(domain)) return refused(400, "domain_too_broad");
  const user_id = personOf(ctx);
  const rows = await domainsOf(ctx.db, user_id);
  const known = rows.find((d) => d.row.domain === domain);
  if (known !== undefined) return done(view(known.row));
  if (rows.length >= MAX_DOMAINS) return { result: failedAtLimit(409, "allowed_domain_limit", rows.length, MAX_DOMAINS), writes: [] };
  const row = { version: 1, user_id, domain, created_at: ctx.clock.iso() };
  return done(view(row), [putIfAbsent({ table: "users", item: rowToCreate(allowedDomainCodec, row), onConflict: "rebuild" })]);
};

const deleteHandler: Handler = async (raw, ctx) => {
  const { domain } = raw as { readonly domain: string };
  const key = { pk: userPk(personOf(ctx)), sk: `${PREFIX}${domain}` };
  const read = await load(ctx.db, allowedDomainCodec, key, "users");
  if (read === null) return refused(404, "not_found");
  return done({ domain }, [deleteIfVersion({ table: "users", key, expect: read.stored, onConflict: "rebuild" })]);
};

export function createAllowedDomainHandlers(): Readonly<Record<string, Handler>> {
  return { "allowed_domains.list": listHandler, "allowed_domains.create": createHandler, "allowed_domains.delete": deleteHandler };
}
