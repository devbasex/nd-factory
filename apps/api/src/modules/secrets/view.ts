import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { SECRET_VIEWS_MAX, SECRET_VIEWS_WINDOW_MS, secretValueCodec, secretValueKey, secretViewsCodec, secretViewsKey } from "@nd-factory/contracts/rows/secrets";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { load, personOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import type { SecretDecryptor } from "./encrypt.ts";
import { loadSecret, writablePlace } from "./index.ts";

// 登録済みのシークレットの値の表示（docs/nd-factory/secret-view.md）。復号の権限を持つ専用の関数（entries/secret-view-fn.ts）だけが組む。
// 追加認証・委任とミッションとつないだ Chrome の断り・トグルは、操作の印（stepUp など）で振り分けが判定する。
// 値は応答にだけ載せる。復号の失敗は投げ、振り分けが例外の名前だけをログに残して 503 にする

type ViewItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "secret_values.get" }>>;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

type Count = { readonly ok: true; readonly write: TransactItem } | { readonly ok: false; readonly retryAt: string };

/** 直近の 10 分に返した数に 1 件を足す件。上限なら、また見られる時刻。並んだ要求が先に足していれば外れ、数え直す */
async function countView(ctx: HandlerContext): Promise<Count> {
  const user_id = personOf(ctx);
  const at = ctx.clock.iso();
  const nowMs = Date.parse(at);
  const read = await load(ctx.db, secretViewsCodec, secretViewsKey({ user_id }), "users");
  // 期限の過ぎた行は、DynamoDB が消すまで残るので、時刻で数える
  const recent = (read?.row.viewed_at ?? []).filter((viewed) => nowMs - Date.parse(viewed) < SECRET_VIEWS_WINDOW_MS).toSorted();
  const [oldest] = recent;
  if (oldest !== undefined && recent.length >= SECRET_VIEWS_MAX) return { ok: false, retryAt: new Date(Date.parse(oldest) + SECRET_VIEWS_WINDOW_MS).toISOString() };
  const columns = { user_id, viewed_at: [...recent, at], expire_at: expireAtSeconds(nowMs + SECRET_VIEWS_WINDOW_MS) };
  const write =
    read === null
      ? putIfAbsent({ table: "users", item: rowToCreate(secretViewsCodec, { ...columns, version: 1 }), onConflict: "rebuild" })
      : replaceRead({ table: "users", codec: secretViewsCodec, read, next: { ...read.row, ...columns }, onConflict: "rebuild" });
  return { ok: true, write };
}

const viewHandler =
  (decrypt: SecretDecryptor): Handler =>
  async (raw, ctx) => {
    const item = raw as ViewItem;
    const found = await writablePlace(ctx, item);
    if (!found.ok) return found.refused;
    // 版は値より先に読む。間に入れ替わっても、古い値に新しい版を付けて返さない
    const secret = await loadSecret(ctx, found.place, item.secret_id);
    if (secret === null || !secret.row.has_value) return refuse(404, "not_found");
    const { secret_id, holder_id, name, team_id, version } = secret.row;
    const count = await countView(ctx);
    if (!count.ok) return { result: { ...failed(429, "too_many_requests"), retry_at: count.retryAt }, writes: [] };
    const sealed = await load(ctx.db, secretValueCodec, secretValueKey({ holder_id, secret_id }), "secrets");
    if (sealed === null) return refuse(404, "not_found");
    const { ciphertext, envelope } = sealed.row;
    const value = await decrypt({ ciphertext, ...(envelope === undefined ? {} : { envelope }) }, { holder_id, secret_id });
    const viewedTeam = item.holder === "team" ? item.team_id : team_id;
    return {
      result: { ok: true, item: { secret_id, value, version } },
      // 書ける人のままであることも、同じトランザクションで照らす
      writes: [count.write, ...found.place.guards],
      auditSecretView: { name, ...(viewedTeam === undefined ? {} : { team_id: viewedTeam }) },
    };
  };

export const createSecretViewHandlers = (decrypt: SecretDecryptor): Readonly<Record<"secret_values.get", Handler>> => ({ "secret_values.get": viewHandler(decrypt) });
