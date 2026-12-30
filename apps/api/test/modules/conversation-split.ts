import { writeRow } from "@nd-factory/contracts/row-codec";
import { type LocalSessionRow, localSessionCodec, localSessionRow, localSessionRowV2, sessionPositionCodec, sessionPositionKey, type SessionPositionRow } from "@nd-factory/contracts/rows/local";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";

// 表の中の会話の行の形を、サーバーを通さずに替えるテストの道具（本物の移しは moveConversation）

/** 版 1 の会話を版 2 にする */
export function splitConversations(table: FakeTable, isMoved: (sk: string) => boolean = () => true): void {
  for (const row of table.rows("local") as unknown as (LocalSessionRow & { pk: string; sk: string })[]) {
    if (row.started_at === undefined || row.schema_version !== 1 || !row.sk?.startsWith("SESSION#") || !isMoved(row.sk)) continue;
    const { files, next_seq, pk, sk, ...rest } = row;
    const { incarnation, machine_id, container_id, session_id, agent_id, expire_at } = row;
    table.seed("local", { ...localSessionRowV2.parse({ ...rest, schema_version: 2 }), pk, sk });
    table.seed("local", writeRow(sessionPositionCodec, { schema_version: 1, version: 1, incarnation, machine_id, container_id, session_id, ...(agent_id === undefined ? {} : { agent_id }), files, next_seq, expire_at }));
  }
}

/** 版 2 の会話を、前の版が書いた版 1 にする。本文を受けていない会話の連番は、始まりの時刻にする */
export function joinConversations(table: FakeTable, isJoined: (sk: string) => boolean = () => true): void {
  for (const row of table.rows("local")) {
    const sk = String(row["sk"]);
    if (row["started_at"] === undefined || row["schema_version"] !== 2 || !sk.startsWith("SESSION#") || !isJoined(sk)) continue;
    const key = sessionPositionKey(row as unknown as LocalSessionRow) as { pk: string; sk: string };
    const position = table.row("local", key) as unknown as SessionPositionRow | undefined;
    if (position !== undefined) table.remove("local", key);
    const { pk: _pk, sk: _sk, ...columns } = row;
    const next_seq = position?.next_seq ?? Date.parse(String(row["started_at"]));
    table.seed("local", writeRow(localSessionCodec, localSessionRow.parse({ ...columns, schema_version: 1, files: position?.files ?? {}, next_seq })));
  }
}
