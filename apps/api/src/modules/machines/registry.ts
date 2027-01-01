import { newId, newTokenSecret, parseId, type Id } from "@nd-factory/core/ids";
import { distributionKeyOf } from "@nd-factory/core/response-signature";
import { isSelf, type Principal, selfIdOf } from "@nd-factory/core/auth";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { readRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import { hiddenContainers } from "../local/consultations.ts";
import { EMPTY_LIST, readsOwnLocal } from "../local/visibility.ts";
import { isPlanning } from "../operate.ts";
import { detachView, readDetachChanges } from "./detach-rows.ts";
import type { MachineDeps } from "./index.ts";
import { machineView } from "./limits.ts";
import type { Machine } from "./machine-form.ts";
import { buildRegister, buildRetire, ownerNameColumn, readMachine, readMachineCount, readOwnerMachines, sha256Hex, type RemovalKind } from "./rows.ts";
import { wakeStops, withoutHidden, withoutRemaining } from "./machine-stops.ts";
import { wakeRequested } from "./runtime-updates.ts";
import { closeMachineLinks } from "../local/relay-links.ts";
import { failedAtLimit } from "../teams/rules.ts";

// マシンを持ち主（利用者）に登録し、一覧を読み、登録を解除し、配布物を受け取る 4 つの操作のハンドラー。
// マシンは持ち主のパーティションに置き、チームの席も役割も見ない（machines.md の決定 218）。ほかの人のマシンは無いものと同じ 404 にする

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;
// 止めたキーのフィンガープリント。だれのどのマシンのキーか、いつ・なぜ止めたかは返さない（自分のマシンのキーでも同じ）
const KEY_RETIRED = { ok: false, status: 409, reason: "machine_key_retired" } as const;

// 一覧の頁の長さ（要素の limit を省いたとき）
const LIST_LIMIT_DEFAULT = 50;

export const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});

// 人のログインの利用者。delete はミッションの証明にも閉じる操作（認可が人以外を断つ）なので、人でなければ投げて 503 にする
function humanOwner(principal: Principal): Id<"usr"> {
  if (principal.kind !== "human") throw new TypeError("人のログインだけが呼べる操作");
  return principal.userId;
}

// 呼んだ人を持ち主にして、マシンの行（登録待ち）を作り、token と登録のコマンドを返す。
// token はこの 1 回だけ返す（冪等のキーの 2 回目は dispatch が token を null にして返す）
export function machinesCreateHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = selfIdOf(ctx.principal);
    const body = record(item);
    const count = await readMachineCount(ctx.db, owner);
    // 上限に達していれば書かない。登録を解除していないマシン（登録待ちを含む）が数える対象
    if (count !== null && count.active >= deps.limits.maxMachinesPerUser) return { result: failedAtLimit(409, "machine_limit_reached", count.active, deps.limits.maxMachinesPerUser), writes: [] };
    const machineId = newId("mch", ctx.clock);
    const secret = newTokenSecret();
    const writes = buildRegister({
      row: {
        version: 1,
        user_id: owner,
        machine_id: machineId,
        ...(await ownerNameColumn(ctx.db, owner)),
        name: String(body["name"]),
        fingerprint: String(body["fingerprint"]),
        token_sha256: { current: sha256Hex(secret), retired: [] },
        recent_jtis: [],
        state: "pending",
        created_at: ctx.clock.iso(),
      },
      count,
      maxMachines: deps.limits.maxMachinesPerUser,
    });
    // 応答に署名する設置では、nd ランタイムが固定する配布キーを渡す
    const pin = deps.responseChain === null ? "" : ` --distribution-key ${await distributionKeyOf(deps.responseChain)}`;
    const registerCommand = deps.apiUrl === null ? "node nd-runtime.mjs register" : `node nd-runtime.mjs register --api ${deps.apiUrl}${pin}`;
    return {
      result: { ok: true, item: { machine_id: machineId, token: `ndfm_${owner}.${machineId}.${secret}`, register_command: registerCommand } },
      writes,
      // 数の行の条件（上限より小さいこと）が外れたら、並んだ登録が先に上限へ達した。数の行を作る書き込みが外れたら、数の行を読み直して組み直す
      conflicts: [undefined, count === null ? undefined : { result: failedAtLimit(409, "machine_limit_reached", deps.limits.maxMachinesPerUser, deps.limits.maxMachinesPerUser) }, { result: KEY_RETIRED }],
    };
  };
}

// 主体が人のログインかミッションの証明なら本人、委任なら委任した人を持ち主とし、読めない主体には空の一覧を返す（I30）。
// 登録を解除していないマシンを、マシンの ID の順（登録の順）に返す
export function machinesListHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const { principal } = ctx;
    if (!readsOwnLocal(principal)) return EMPTY_LIST;
    const owner = principal.userId;
    const body = record(item);
    const limit = typeof body["limit"] === "number" ? body["limit"] : LIST_LIMIT_DEFAULT;
    const cursor = typeof body["cursor"] === "string" ? body["cursor"] : null;
    const all = (await readOwnerMachines(ctx.db, owner)).sort((a, b) => (a.machine_id < b.machine_id ? -1 : a.machine_id > b.machine_id ? 1 : 0));
    const rest = cursor === null ? all : all.filter((row) => row.machine_id > cursor);
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    const nowMs = ctx.clock.epochMs();
    await wakeRequested(deps, ctx, page);
    await wakeStops(deps, ctx, page);
    const detaching = await readDetachChanges(ctx.db, page);
    const hidden = page.some((row) => row.stop !== undefined || row.detach !== undefined) ? await hiddenContainers(ctx) : new Set<string>();
    // 切った分はどのプロジェクトのものか分からないので、見えないプロジェクトの分を含みうる委任には、残りの数を出さない
    const remainingOf = ({ session_containers_remaining: remaining = 0 }: (typeof page)[number]) => (isSelf(principal) && remaining > 0 ? { session_containers_remaining: remaining } : {});
    const items = page.map((row) => {
      const view = machineView(row, deps.limits, nowMs, deps);
      return { ...view, ...remainingOf(row), stop: withoutHidden(isSelf(principal) ? view.stop : withoutRemaining(view.stop), hidden), detach: detachView(row, detaching.get(row.machine_id)?.changes ?? null, hidden) };
    });
    return {
      result: { ok: true, items, next_cursor: rest.length > page.length && last !== undefined ? last.machine_id : null },
      writes: [],
    };
  };
}

// 呼んだ人のマシンだけを、登録を解除した状態にする。無いマシン・ほかの人のマシン・すでに解除したマシンは 404。
// WebSocket の接続とエディターは、確定の前に切る要求を出す（dispatch に確定の後の hook が無いため）。切れなくても、確定が外れても、nd ランタイムはつなぎ直せる。
// 接続の行は同じトランザクションで消え、登録を解除した後の $connect は拒まれる。切る要求の失敗はログに残して続ける
export function machinesDeleteHandler(deps: Pick<MachineDeps, "connections" | "editors" | "log"> = {}): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = humanOwner(ctx.principal);
    const body = record(item);
    const machineId = parseId("mch", String(body["machine_id"]));
    const row = machineId === null ? null : await readMachine(ctx.db, owner, machineId);
    if (row === null || row.state === "deleted") return { result: NOT_FOUND, writes: [] };
    return { result: { ok: true, item: { machine_id: row.machine_id } }, writes: await retireMachine(deps, ctx, row, body["removal_kind"] as RemovalKind) };
  };
}

/** 自分のマシンの登録を解除する書き込み。設定の案を受けるときのほかは、接続を切る要求も出す（登録の解除と、無くした PC の切り離しが使う） */
export async function retireMachine(deps: Pick<MachineDeps, "connections" | "editors" | "log">, ctx: HandlerContext, row: Machine, kind: RemovalKind): Promise<readonly TransactItem[]> {
  const writes = buildRetire(row, kind, ctx.clock.epochMs());
  // 設定の案を受けるときは、まだ解除しないので切らない
  if (isPlanning(ctx)) return writes;
  await cutMachine(deps, ctx.db, row, ctx.clock.epochMs());
  return writes;
}

/** 登録を解除するマシンの接続を切る。そのマシンのエディターと手元の Chrome への接続もすべて切り、つながっているフロントも切る（session-editor.md の「切るとき」） */
export async function cutMachine(deps: Pick<MachineDeps, "connections" | "editors" | "log">, db: Db, row: MachineRow, nowMs: number): Promise<void> {
  await cutConnection(deps, db, row.user_id as Id<"usr">, row.machine_id as Id<"mch">);
  await closeMachineLinks({ access: deps.editors, db, nowMs, log: deps.log }, row.machine_id);
}

async function cutConnection(deps: Pick<MachineDeps, "connections" | "log">, db: Db, owner: Id<"usr">, machineId: Id<"mch">): Promise<void> {
  if (deps.connections === undefined) return;
  try {
    const raw = await db.get("local", { pk: `USER#${owner}`, sk: `CONNECTION#${machineId}` }, true);
    const read = raw === null ? null : readRow(connectionCodec, raw);
    if (read?.ok === true) await deps.connections.delete(read.row.connection_id);
  } catch (error) {
    deps.log?.warn("接続を切る要求を出せない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

// 配布物の URL・SHA-256・API の URL。値がそろわなければ空の一覧
export function machineDownloadsListHandler(deps: MachineDeps): Handler {
  return async (): Promise<HandlerOutput> => {
    const items = deps.downloads === null || deps.apiUrl === null ? [] : [{ url: deps.downloads.url, sha256: deps.downloads.sha256, api_endpoint: deps.apiUrl }];
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}
