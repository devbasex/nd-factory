import { SETTLED_INDEXES, TABLES } from "@nd-factory/contracts/tables";
import { describe, expect, it } from "vitest";
import { realWorld, sesOf } from "./read-units-harness.ts";
import { human, MCH, OWNER, type world } from "./world.ts";

// 索引を足した反映の後、DynamoDB が索引を埋め終わるまでの守り（docs/nd-factory/detail/database.md の「索引を足す」、#3099）

type World = ReturnType<typeof world>;
type Read = { readonly operation: string; readonly item: object };

// 後から足した索引と、それを読む操作。索引を足したら、読む操作をここに足す
const READS: Readonly<Record<string, readonly Read[]>> = {
  "listed-sessions": [{ operation: "local_sessions.list", item: { state: "active" } }],
  "container-sessions": [
    { operation: "local_sessions.list", item: { machine_id: MCH, container_id: sesOf(0), session_id: "talk-0" } },
  ],
};

const answerOf = (w: World, { operation, item }: Read) => w.read(human(OWNER), operation, item);

describe("埋めている途中の索引", () => {
  it("後から足した索引には、どれも読む操作の確かめがある", () => {
    const added = Object.values(TABLES).flatMap((table) => table.indexes.map((index) => index.name)).filter((name) => !(SETTLED_INDEXES as readonly string[]).includes(name));
    expect(Object.keys(READS).sort()).toEqual(added.sort());
  });

  it.each(Object.entries(READS).flatMap(([index, reads]) => reads.map((read) => ({ index, ...read }))))("索引 $index を埋めている間も、$operation $item は埋め終わった後と同じ答えを返す", async ({ index, ...read }) => {
    const filled = await answerOf(realWorld(), read);
    expect(filled).toMatchObject({ ok: true });
    const lines: string[] = [];
    const w = realWorld({ logSink: (line) => lines.push(line) });
    w.table.fillIndex(index);
    expect(await answerOf(w, read)).toEqual(filled);
    // 索引を本当に読みに行ったこと（読む操作の書き間違いで素通りしない）と、読めなかったことがログに残ること
    expect(lines.map((line) => JSON.parse(line) as object)).toContainEqual(expect.objectContaining({ level: "warn", unreadable_indexes: [index] }));
  });
});
