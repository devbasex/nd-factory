import { readRow, type RowCodec, writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow, machineRow, sessionBranchesCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { machineAuthCodec, machineBytesCodec, machineProofsBeforeCodec, machinePulseCodec, type MachineRowV2, machineRowV2 } from "@nd-factory/contracts/rows/local/machine-parts";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";

// 表の中のマシンの行の形を、サーバーを通さずに替えるテストの道具（本物の移しは machineWrite と moveWrites）。splitStored は版 1 を版 2 へ、joinStored は版 2 を前の版が書いた版 1 へ戻す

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

export function joinStored(table: FakeTable, key: { readonly pk: string; readonly sk: string }): void {
  const row = table.row("local", key) as (MachineRowV2 & { pk: string; sk: string }) | undefined;
  if (row?.schema_version !== 2) throw new Error("戻すマシンの行が無い");
  const take = <L>(codec: RowCodec<L>, at: { readonly pk: string; readonly sk: string }): L | null => {
    const raw = table.row("local", at);
    if (raw === undefined) return null;
    table.remove("local", at);
    const read = readRow(codec, raw);
    if (!read.ok) throw new Error(`分けた行を読めない: ${at.sk}`);
    return read.row;
  };
  const partOf = (kind: string) => ({ pk: key.pk, sk: key.sk.replace("MACHINE#", `MACHINE_${kind}#`) });
  const auth = take(machineAuthCodec, partOf("AUTH"));
  const pulse = take(machinePulseCodec, partOf("PULSE"));
  const bytes = take(machineBytesCodec, partOf("BYTES"));
  const before = take(machineProofsBeforeCodec, { pk: `PROOF#${row.machine_id}`, sk: "BEFORE" });
  if (auth === null) throw new Error("照合の行が無い");
  // 前の版は、受けた proof を前の列と proof の行の両方に控えていた。proof の行には ID の要約値しか無いので、ID は作り物にする
  const proofs = table.rows("local").filter((one) => one["pk"] === `PROOF#${row.machine_id}`).map((one, n) => `${String(one["received_ms"])}:joined-${n}`);
  const { schema_version: _v, version: _n, incarnation: _i, user_id: _u, machine_id: _m, places_seen_at = row.created_at, ...pulsed } = pulse ?? {};
  const minute = auth.request_counts.at(-1);
  const joined = {
    ...row,
    ...pulsed,
    schema_version: 1,
    token_sha256: auth.token_sha256,
    ...(auth.server_nonce === undefined ? {} : { server_nonce: auth.server_nonce }),
    recent_jtis: [...(before?.recent_jtis ?? []).filter((entry) => !entry.includes(":joined-")), ...proofs],
    ...(minute === undefined ? {} : { rate_window_start: minute.minute_start, rate_window_count: minute.count }),
    ...(bytes === null ? {} : { stored_bytes_by_day: bytes.stored_bytes_by_day }),
    ...(row.places === undefined ? {} : { places: row.places.map((place) => ({ last_seen_at: places_seen_at, ...place })) }),
  };
  const { pk: _pk, sk: _sk, ...columns } = joined;
  table.seed("local", writeRow(machineCodec, machineRow.parse(columns)));
}

/** セッションのコンテナの行のブランチの一覧を、分けた行へ移す */
export function splitBranches(table: FakeTable, machine_id: string, session_id: string): void {
  const row = table.row("local", { pk: `MACHINE#${machine_id}`, sk: `CONTAINER#${session_id}` }) as unknown as SessionContainerRow;
  const { branches = [], ...repository_facts } = row.repository_facts ?? { ndf: false };
  table.seed("local", { ...row, repository_facts } as never);
  table.seed("local", writeRow(sessionBranchesCodec, { schema_version: 1, version: 1, incarnation: row.incarnation, machine_id: row.machine_id, session_id: row.session_id, branches }));
}
