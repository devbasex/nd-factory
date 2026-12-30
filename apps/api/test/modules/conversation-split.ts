import { writeRow } from "@nd-factory/contracts/row-codec";
import { type LocalSessionRow, localSessionRowV2, sessionPositionCodec } from "@nd-factory/contracts/rows/local";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";

// 版 1 で置いた会話を、版 2 の行に置き換える。サーバーが移した後の表を作るためのテストの道具で、本物の移しは次の反映（#3522）が作る
export function splitConversations(table: FakeTable, isMoved: (sk: string) => boolean = () => true): void {
  for (const row of table.rows("local") as unknown as (LocalSessionRow & { pk: string; sk: string })[]) {
    if (row.started_at === undefined || row.schema_version !== 1 || !row.sk?.startsWith("SESSION#") || !isMoved(row.sk)) continue;
    const { files, next_seq, pk, sk, ...rest } = row;
    const { incarnation, machine_id, container_id, session_id, agent_id, expire_at } = row;
    table.seed("local", { ...localSessionRowV2.parse({ ...rest, schema_version: 2 }), pk, sk });
    table.seed("local", writeRow(sessionPositionCodec, { schema_version: 1, version: 1, incarnation, machine_id, container_id, session_id, ...(agent_id === undefined ? {} : { agent_id }), files, next_seq, expire_at }));
  }
}
