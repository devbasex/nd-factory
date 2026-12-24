import { DeleteCommand, GetCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { parseId, type Id } from "./ids.ts";

// セッションのエディターの接続チケットの表（docs/nd-factory/detail/session-editor.md の「接続チケット」）。サービスの表と別の小さな表で、
// 中継の Lambda のロールはこの表だけを読み書きする。条件つきの書き込みを持つので、横断の部品に置く（決定 91）

export const EDITOR_TICKET_TTL_MS = 60_000;
export const EDITOR_LINK_TTL_MS = 15 * 60_000;

export type EditorSide = "browser" | "runtime";
export const EDITOR_SIDES: readonly EditorSide[] = ["browser", "runtime"];

/** 表に置くエディター 1 つ。チケットの要約値・期限・結んだ接続の ID だけを持つ */
export type EditorLink = {
  readonly editorId: Id<"edt">;
  readonly linkExpiresAtMs: number;
  readonly connections: Readonly<Partial<Record<EditorSide, string>>>;
};

/** 表へ置く新しいエディター（チケットは要約値だけ）。nd ランタイムのチケットは、指示を渡すときに issue で足せる */
export type EditorTicketRows = {
  readonly editorId: Id<"edt">;
  readonly hashes: Readonly<Partial<Record<EditorSide, string>>>;
  readonly ticketExpiresAtMs: number;
  readonly linkExpiresAtMs: number;
};

/** チケットの表のポート。テストは偽を渡す */
export type EditorStore = {
  /** エディターと 2 つのチケット（要約値）を置く */
  create(rows: EditorTicketRows): Promise<void>;
  /** 開いているエディターの片側に、チケット（要約値）を 1 つ足す。エディターがもう無いか期限を過ぎていれば false */
  issue(input: { readonly editorId: Id<"edt">; readonly side: EditorSide; readonly hash: string; readonly expiresAtMs: number; readonly nowMs: number }): Promise<boolean>;
  /** 使っていない・期限の内・同じ側のチケットを使い終え、接続を結ぶ。どれかに外れれば null */
  consume(input: { readonly hash: string; readonly side: EditorSide; readonly connectionId: string; readonly nowMs: number }): Promise<{ readonly editorId: Id<"edt"> } | null>;
  /** 接続の ID から、そのエディターと側を引く */
  connection(connectionId: string): Promise<{ readonly editorId: Id<"edt">; readonly side: EditorSide } | null>;
  editor(editorId: Id<"edt">): Promise<EditorLink | null>;
  /** フロントが開いている間、結んだ接続の期限を untilMs（省くと今から 15 分）へ延ばす。もう無いか、期限を過ぎていれば false */
  extend(editorId: Id<"edt">, nowMs: number, untilMs?: number): Promise<boolean>;
  /** エディターを閉じ、結んでいた接続の ID を返す（切るため）。もう無ければ null */
  close(editorId: Id<"edt">): Promise<EditorLink | null>;
};

// チケットの表（オンデマンド・TTL）の中身。鍵は pk だけで、行は 3 種類。
// - TICKET#<要約値>: エディターの ID・側・期限・使い終えたか
// - EDITOR#<エディターの ID>: 結んだ接続の期限と、側ごとの接続の ID
// - CONNECTION#<接続の ID>: エディターの ID と側
// expire_at（秒）は DynamoDB の TTL が消す時刻で、判定には使わない（消えるのが遅れても、期限はミリ秒の列で見る）

const TTL_GRACE_SECONDS = 3_600;
const ttl = (ms: number): number => Math.ceil(ms / 1000) + TTL_GRACE_SECONDS;

const isSide = (value: unknown): value is EditorSide => value === "browser" || value === "runtime";
const editorIdOf = (value: unknown): Id<"edt"> | null => (typeof value === "string" ? parseId("edt", value) : null);

function linkOf(item: Record<string, unknown> | undefined): EditorLink | null {
  const editorId = editorIdOf(item?.["editor_id"]);
  const expires = item?.["link_expires_at_ms"];
  if (item === undefined || editorId === null || typeof expires !== "number") return null;
  const connections: Partial<Record<EditorSide, string>> = {};
  for (const side of EDITOR_SIDES) {
    const value = item[`${side}_connection`];
    if (typeof value === "string") connections[side] = value;
  }
  return { editorId, linkExpiresAtMs: expires, connections };
}

export function createEditorStore(client: DynamoDBDocumentClient, tableName: string): EditorStore {
  const ticketPut = (hash: string, editorId: Id<"edt">, side: EditorSide, expiresAtMs: number) => ({
    TableName: tableName,
    Item: { pk: `TICKET#${hash}`, editor_id: editorId, side, used: false, expires_at_ms: expiresAtMs, expire_at: ttl(expiresAtMs) },
    ConditionExpression: "attribute_not_exists(pk)",
  });
  const get = async (pk: string): Promise<Record<string, unknown> | undefined> => (await client.send(new GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }))).Item;
  const conditionFailed = (error: unknown): boolean => error instanceof Error && (error.name === "TransactionCanceledException" || error.name === "ConditionalCheckFailedException");
  // 条件つきの書き込み。条件が外れたら偽を返し、ほかの失敗は投げる
  const written = async (write: Promise<unknown>): Promise<boolean> => {
    try {
      await write;
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  };
  return {
    async create(t) {
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: tableName, Item: { pk: `EDITOR#${t.editorId}`, editor_id: t.editorId, link_expires_at_ms: t.linkExpiresAtMs, expire_at: ttl(t.linkExpiresAtMs) }, ConditionExpression: "attribute_not_exists(pk)" } },
            ...EDITOR_SIDES.flatMap((side) => {
              const hash = t.hashes[side];
              return hash === undefined ? [] : [{ Put: ticketPut(hash, t.editorId, side, t.ticketExpiresAtMs) }];
            }),
          ],
        }),
      );
    },
    async issue({ editorId, side, hash, expiresAtMs, nowMs }) {
      return written(
        client.send(
          new TransactWriteCommand({
            TransactItems: [
              { ConditionCheck: { TableName: tableName, Key: { pk: `EDITOR#${editorId}` }, ConditionExpression: "attribute_exists(pk) AND link_expires_at_ms > :now", ExpressionAttributeValues: { ":now": nowMs } } },
              { Put: ticketPut(hash, editorId, side, expiresAtMs) },
            ],
          }),
        ),
      );
    },
    async consume({ hash, side, connectionId, nowMs }) {
      const ticket = await get(`TICKET#${hash}`);
      const editorId = editorIdOf(ticket?.["editor_id"]);
      if (ticket === undefined || editorId === null || ticket["side"] !== side || ticket["used"] !== false) return null;
      // 使っていない・期限の内・同じ側・相手と同じエディター、を条件にした 1 回の書き込みで使い終える
      const used = await written(
        client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: tableName,
                  Key: { pk: `TICKET#${hash}` },
                  UpdateExpression: "SET used = :yes",
                  ConditionExpression: "used = :no AND side = :side AND editor_id = :editor AND expires_at_ms > :now",
                  ExpressionAttributeValues: { ":yes": true, ":no": false, ":side": side, ":editor": editorId, ":now": nowMs },
                },
              },
              {
                Update: {
                  TableName: tableName,
                  Key: { pk: `EDITOR#${editorId}` },
                  UpdateExpression: "SET #connection = :connection",
                  ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#connection) AND link_expires_at_ms > :now",
                  ExpressionAttributeNames: { "#connection": `${side}_connection` },
                  ExpressionAttributeValues: { ":connection": connectionId, ":now": nowMs },
                },
              },
              { Put: { TableName: tableName, Item: { pk: `CONNECTION#${connectionId}`, editor_id: editorId, side, expire_at: ttl(nowMs) + 86_400 } } },
            ],
          }),
        ),
      );
      return used ? { editorId } : null;
    },
    async connection(connectionId) {
      const item = await get(`CONNECTION#${connectionId}`);
      const editorId = editorIdOf(item?.["editor_id"]);
      const side = item?.["side"];
      return editorId === null || !isSide(side) ? null : { editorId, side };
    },
    async editor(editorId) {
      return linkOf(await get(`EDITOR#${editorId}`));
    },
    async extend(editorId, nowMs, until = nowMs + EDITOR_LINK_TTL_MS) {
      return written(
        client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: `EDITOR#${editorId}` },
            UpdateExpression: "SET link_expires_at_ms = :until, expire_at = :ttl",
            ConditionExpression: "attribute_exists(pk) AND link_expires_at_ms > :now",
            ExpressionAttributeValues: { ":until": until, ":ttl": ttl(until), ":now": nowMs },
          }),
        ),
      );
    },
    async close(editorId) {
      const removed = await client.send(new DeleteCommand({ TableName: tableName, Key: { pk: `EDITOR#${editorId}` }, ReturnValues: "ALL_OLD" }));
      const link = linkOf(removed.Attributes);
      for (const id of Object.values(link?.connections ?? {})) await client.send(new DeleteCommand({ TableName: tableName, Key: { pk: `CONNECTION#${id}` } }));
      return link;
    },
  };
}

