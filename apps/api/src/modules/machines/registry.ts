import { newId, newTokenSecret, parseId, type Id } from "@nd-factory/core/ids";
import type { Principal } from "@nd-factory/core/auth";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { StoredRow } from "@nd-factory/core/db";
import { readRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { createHash } from "node:crypto";
import { localReadAllowed } from "../local/visibility.ts";
import type { MachineDeps } from "./index.ts";
import { machineView } from "./limits.ts";
import { buildRegister, buildRetire, readMachine, readMachineCount, type RemovalKind } from "./rows.ts";

// マシンを持ち主（利用者）に登録し、一覧を読み、登録を解除し、配布物を受け取る 4 つの操作のハンドラー。
// マシンは持ち主のパーティションに置き、チームの席も役割も見ない（remote.md の決定 218）。ほかの人のマシンは無いものと同じ 404 にする

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;
const LIMIT_REACHED = { ok: false, status: 409, reason: "machine_limit_reached" } as const;

// 一覧の頁の長さ（要素の limit を省いたとき）
const LIST_LIMIT_DEFAULT = 50;

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});

// 人のログインの利用者。create と delete は人だけの操作（認可が人以外を断つ）なので、人でなければ投げて 503 にする
function humanOwner(principal: Principal): Id<"usr"> {
  if (principal.kind !== "human") throw new TypeError("人のログインだけが呼べる操作");
  return principal.userId;
}

// 登録の token の秘密の部分の SHA-256（16 進）。マシンの行へ控えるのはこの値だけで、token そのものは控えない
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// 呼んだ人を持ち主にして、マシンの行（登録待ち）を作り、token と登録のコマンドを返す。
// token はこの 1 回だけ返す（冪等のキーの 2 回目は dispatch が token を null にして返す）
export function machinesCreateHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = humanOwner(ctx.principal);
    const body = record(item);
    const count = await readMachineCount(ctx.db, owner);
    // 上限に達していれば書かない。登録を解除していないマシン（登録待ちを含む）が数える対象
    if (count !== null && count.active >= deps.limits.maxMachinesPerUser) return { result: LIMIT_REACHED, writes: [] };
    const machineId = newId("mch", ctx.clock);
    const secret = newTokenSecret();
    const writes = buildRegister({
      row: {
        version: 1,
        user_id: owner,
        machine_id: machineId,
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
    const registerCommand = deps.apiUrl === null ? "node nd-runtime.mjs register" : `node nd-runtime.mjs register --api ${deps.apiUrl}`;
    return {
      result: { ok: true, item: { machine_id: machineId, token: `ndfm_${owner}.${machineId}.${secret}`, register_command: registerCommand } },
      writes,
      // 数の行の条件（上限より小さいこと）が外れたら、並んだ登録が先に上限へ達した。数の行を作る書き込みが外れたら、数の行を読み直して組み直す
      conflicts: [undefined, count === null ? undefined : { result: LIMIT_REACHED }],
    };
  };
}

async function machinesOf(ctx: HandlerContext, owner: Id<"usr">): Promise<MachineRow[]> {
  const rows: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await ctx.db.query("local", { partition: { column: "pk", value: `USER#${owner}` }, sort: { column: "sk", op: "begins_with", value: "MACHINE#" } }, { consistent: true, startKey });
    rows.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  // 読めない行は見せない（迷うときは見せない）
  return rows.flatMap((raw) => {
    const read = readRow(machineCodec, raw);
    return read.ok && read.row.state !== "deleted" ? [read.row] : [];
  });
}

// 主体が人のログインなら本人、委任なら委任した人を持ち主とし、読めない主体には空の一覧を返す（I30）。
// 登録を解除していないマシンを、マシンの ID の順（登録の順）に返す
export function machinesListHandler(deps: MachineDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = ctx.principal.kind === "human" || ctx.principal.kind === "delegation" ? ctx.principal.userId : null;
    if (owner === null || !localReadAllowed(ctx.principal, owner)) return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    const body = record(item);
    const limit = typeof body["limit"] === "number" ? body["limit"] : LIST_LIMIT_DEFAULT;
    const cursor = typeof body["cursor"] === "string" ? body["cursor"] : null;
    const all = (await machinesOf(ctx, owner)).sort((a, b) => (a.machine_id < b.machine_id ? -1 : a.machine_id > b.machine_id ? 1 : 0));
    const rest = cursor === null ? all : all.filter((row) => row.machine_id > cursor);
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    const nowMs = ctx.clock.epochMs();
    return {
      result: { ok: true, items: page.map((row) => machineView(row, deps.limits, nowMs)), next_cursor: rest.length > page.length && last !== undefined ? last.machine_id : null },
      writes: [],
    };
  };
}

// 呼んだ人のマシンだけを、登録を解除した状態にする。無いマシン・ほかの人のマシン・すでに解除したマシンは 404。
// WebSocket の接続を切る要求は、接続を持つマシンの照合（Task 8）が足す
export function machinesDeleteHandler(): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = humanOwner(ctx.principal);
    const body = record(item);
    const machineId = parseId("mch", String(body["machine_id"]));
    const row = machineId === null ? null : await readMachine(ctx.db, owner, machineId);
    if (row === null || row.state === "deleted") return { result: NOT_FOUND, writes: [] };
    return { result: { ok: true, item: { machine_id: row.machine_id } }, writes: buildRetire(row, body["removal_kind"] as RemovalKind, ctx.clock.epochMs()) };
  };
}

// 配布物の URL・SHA-256・API の URL。値がそろわなければ空の一覧
export function machineDownloadsListHandler(deps: MachineDeps): Handler {
  return async (): Promise<HandlerOutput> => {
    const items = deps.downloads === null || deps.apiUrl === null ? [] : [{ url: deps.downloads.url, sha256: deps.downloads.sha256, api_endpoint: deps.apiUrl }];
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}
