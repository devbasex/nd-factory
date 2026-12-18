import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { createClock } from "../src/clock.ts";
import { createEditorStore } from "../src/editor-tickets.ts";
import { newId } from "../src/ids.ts";

// 現状固定: 条件つきの書き込み（チケットを足す・使い終える・期限を延ばす）は、条件が外れたら偽か null を返し、ほかの失敗は投げる。
// #1264 で 3 か所の同じ扱いを 1 つにまとめる前に置いた

const NOW = Date.parse("2026-01-02T03:04:05.000Z");
const EDITOR = newId("edt", createClock(() => NOW));

function named(name: string): Error {
  const error = new Error("見本の失敗");
  error.name = name;
  return error;
}

// 読み（GetCommand）は items から返し、書き（それ以外）は write の結果に従う
function storeWith(write: () => Error | null, items: Record<string, Record<string, unknown>> = {}) {
  const client = {
    send: async (command: { constructor: { name: string }; input: { Key?: { pk: string } } }) => {
      if (command.constructor.name === "GetCommand") return { Item: items[command.input.Key?.pk ?? ""] };
      const error = write();
      if (error !== null) throw error;
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  return createEditorStore(client, "見本の表");
}

const TICKET = { "TICKET#h": { pk: "TICKET#h", editor_id: EDITOR, side: "browser", used: false } };
const issue = (write: () => Error | null) => storeWith(write).issue({ editorId: EDITOR, side: "browser", hash: "h", expiresAtMs: NOW + 60_000, nowMs: NOW });
const consume = (write: () => Error | null) => storeWith(write, TICKET).consume({ hash: "h", side: "browser", connectionId: "c1", nowMs: NOW });
const extend = (write: () => Error | null) => storeWith(write).extend(EDITOR, NOW);

describe("エディターのチケットの表の条件つきの書き込み", () => {
  it("書けたら、チケットを足すと延ばすは真、使い終えるはエディターの ID を返す", async () => {
    await expect(issue(() => null)).resolves.toBe(true);
    await expect(consume(() => null)).resolves.toEqual({ editorId: EDITOR });
    await expect(extend(() => null)).resolves.toBe(true);
  });

  it.each(["TransactionCanceledException", "ConditionalCheckFailedException"])("条件が外れた（%s）ら、足すと延ばすは偽、使い終えるは null", async (name) => {
    await expect(issue(() => named(name))).resolves.toBe(false);
    await expect(consume(() => named(name))).resolves.toBeNull();
    await expect(extend(() => named(name))).resolves.toBe(false);
  });

  it("ほかの失敗はそのまま投げる", async () => {
    const other = () => named("ProvisionedThroughputExceededException");
    await expect(issue(other)).rejects.toThrow("見本の失敗");
    await expect(consume(other)).rejects.toThrow("見本の失敗");
    await expect(extend(other)).rejects.toThrow("見本の失敗");
  });

  it("使い終えるは、チケットが無いか使い終えていれば書かずに null", async () => {
    const write = () => {
      throw new Error("書かない");
    };
    await expect(storeWith(write).consume({ hash: "h", side: "browser", connectionId: "c1", nowMs: NOW })).resolves.toBeNull();
    const used = { "TICKET#h": { ...TICKET["TICKET#h"], used: true } };
    await expect(storeWith(write, used).consume({ hash: "h", side: "browser", connectionId: "c1", nowMs: NOW })).resolves.toBeNull();
  });
});
