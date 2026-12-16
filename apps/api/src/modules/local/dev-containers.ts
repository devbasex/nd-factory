import { type DevContainer, devContainersCodec, devContainersKey, type DevContainersRow } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";
import { load } from "../projects/rows.ts";
import { ANY } from "./rows.ts";
import { localReadAllowed } from "./visibility.ts";

// 開発コンテナの一覧（#792。machines.md の「開発コンテナの一覧」）。どれが持ち主のものかは nd ランタイムが決め、ここは届いた一覧を残して持ち主に返すだけである

// マシンの行を丸ごと上書きする書き込み。自分では書かない
export function buildDevContainersWrite(machineId: Id<"mch">, items: readonly DevContainer[], nowMs: number): TransactItem {
  const item = rowToCreate(devContainersCodec, { version: 1, machine_id: machineId, items: [...items], reported_at: new Date(nowMs).toISOString() });
  return { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY };
}

// 自分の 1 台のマシンの開発コンテナ。ほかの人のマシンと、まだ届いていないマシンは空
export const devContainersListHandler: Handler = async (raw, ctx) => {
  const { machine_id: wanted } = raw as { readonly machine_id: string };
  const { principal } = ctx;
  const empty: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
  if ((principal.kind !== "human" && principal.kind !== "delegation") || !localReadAllowed(principal, principal.userId)) return empty;
  const machine = (await readOwnerMachines(ctx.db, principal.userId)).find((m) => m.state !== "deleted" && m.machine_id === wanted);
  if (machine === undefined) return empty;
  const row = (await load<DevContainersRow>(ctx.db, devContainersCodec, devContainersKey(machine), "local"))?.row;
  if (row === undefined) return empty;
  return { result: { ok: true, items: [{ machine_id: row.machine_id, items: row.items, reported_at: row.reported_at }], next_cursor: null }, writes: [] };
};
