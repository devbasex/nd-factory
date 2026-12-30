import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, sessionBranchesCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { machineAuthCodec, machineBytesCodec, machineProofsBeforeCodec, machinePulseCodec, machineRowV2, machineStatusKeysCodec } from "@nd-factory/contracts/rows/local/machine-parts";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";

// 版 1 で置いたマシンを、版 2 の行に置き換える。サーバーが移した後の表を作るためのテストの道具で、本物の移しは次の反映（#3522）が作る

const MINUTE = 60_000;

export function splitStored(table: FakeTable, key: { readonly pk: string; readonly sk: string }): void {
  const row = table.row("local", key) as (MachineRow & { pk: string; sk: string }) | undefined;
  if (row === undefined) throw new Error("移すマシンの行が無い");
  const { token_sha256, server_nonce, recent_jtis, rate_window_start: _start, rate_window_count: _count, last_heartbeat_at, clock_skew_seconds, free_memory_bytes, storage, stored_bytes_by_day, places, ...rest } = row;
  const { user_id, machine_id, incarnation } = row;
  const part = { schema_version: 1 as const, version: 1, incarnation, user_id, machine_id };
  const defined = <T extends object>(values: T) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

  const minutes = new Map<number, number>();
  for (const entry of recent_jtis) {
    const minute = Math.floor(Number(entry.split(":")[0]) / MINUTE) * MINUTE;
    minutes.set(minute, (minutes.get(minute) ?? 0) + 1);
  }
  const request_counts = [...minutes].sort(([a], [b]) => a - b).slice(-11).map(([minute_start, count]) => ({ minute_start, count }));
  const running = places?.find(({ state }) => state === "running");

  const machine = { ...rest, schema_version: 2, ...(places === undefined ? {} : { places: places.map(({ last_seen_at: at, ...place }) => (place.state === "running" ? place : { ...place, last_seen_at: at })) }) };
  table.seed("local", { ...machineRowV2.parse(machine), ...key });
  table.seed("local", writeRow(machineAuthCodec, { ...part, token_sha256, ...(server_nonce === undefined ? {} : { server_nonce }), request_counts }));
  table.seed("local", writeRow(machinePulseCodec, { ...part, ...defined({ last_heartbeat_at, clock_skew_seconds, free_memory_bytes, storage, places_seen_at: running?.last_seen_at }) }));
  if (stored_bytes_by_day !== undefined) table.seed("local", writeRow(machineBytesCodec, { ...part, stored_bytes_by_day }));
  if (recent_jtis.length > 0) table.seed("local", writeRow(machineProofsBeforeCodec, { schema_version: 1, version: 1, incarnation, machine_id, recent_jtis, expire_at: 1_900_000_000 }));
}

/** 版 2 のマシンの行の status_keys を、分けた行へ移す */
export function splitStatusKeys(table: FakeTable, key: { readonly pk: string; readonly sk: string }): void {
  const { status_keys = {}, ...rest } = table.row("local", key) as MachineRow & { pk: string; sk: string };
  const { machine_id, incarnation } = rest;
  table.seed("local", rest);
  table.seed("local", writeRow(machineStatusKeysCodec, { schema_version: 1, version: 1, incarnation, machine_id, status_keys }));
}

/** セッションのコンテナの行のブランチの一覧を、分けた行へ移す */
export function splitBranches(table: FakeTable, machine_id: string, session_id: string): void {
  const row = table.row("local", { pk: `MACHINE#${machine_id}`, sk: `CONTAINER#${session_id}` }) as unknown as SessionContainerRow;
  const { branches = [], ...repository_facts } = row.repository_facts ?? { ndf: false };
  table.seed("local", { ...row, repository_facts } as never);
  table.seed("local", writeRow(sessionBranchesCodec, { schema_version: 1, version: 1, incarnation: row.incarnation, machine_id: row.machine_id, session_id: row.session_id, branches }));
}
