import type { RowCodec } from "@nd-factory/contracts/row-codec";
import { connectorAppCodec, connectorAppKey, connectorConfirmationCodec, connectorConfirmationKey, connectorConnectionCodec, connectorConnectionKey, connectorConnectionWriterOf, connectorValueCodec, connectorValueKey } from "@nd-factory/contracts/rows/connectors";
import { putIfAbsent, replaceRead, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import { load } from "../projects/rows.ts";
import type { ConnectorStore } from "./ports.ts";

// 表 connectors の、接続・暗号文・書き込みの確認の行の読み書きと、アプリの登録の読み取り（docs/nd-factory/connectors.md の「保管と更新」）

const TABLE = "connectors";

type Versioned = { readonly version: number; readonly incarnation: string };

export function createConnectorStore(db: Db): ConnectorStore {
  // 保存してある行そのものを条件に使うため、書く前に読み直す。読み直した後に変わった行は、書き込みの条件が止める
  async function replace<L extends Versioned>(codec: RowCodec<L>, key: RowKey, read: L, next: L): Promise<L | null> {
    const stored = await load(db, codec, key, TABLE);
    if (stored === null || stored.row.version !== read.version || stored.row.incarnation !== read.incarnation) return null;
    const { ok } = await writeAtomically(db, [replaceRead({ table: TABLE, codec, read: stored, next, onConflict: "fail" })]);
    return ok ? { ...next, version: read.version + 1, incarnation: read.incarnation } : null;
  }
  const valueOf = async (ref: Parameters<typeof connectorValueKey>[0]) => (await load(db, connectorValueCodec, connectorValueKey(ref), TABLE))?.row ?? null;

  return {
    connection: async (ref) => (await load(db, connectorConnectionCodec, connectorConnectionKey(ref), TABLE))?.row ?? null,
    value: ({ holder_id, connection_id }) => valueOf({ holder_id, target_id: connection_id }),
    app: async (ref) => (await load(db, connectorAppCodec, connectorAppKey(ref), TABLE))?.row ?? null,
    appSecret: ({ holder_id, app_id }) => valueOf({ holder_id, target_id: app_id }),
    confirmation: async (ref) => (await load(db, connectorConfirmationCodec, connectorConfirmationKey(ref), TABLE))?.row ?? null,
    addConfirmation: async (row) => {
      const { ok } = await writeAtomically(db, [putIfAbsent({ table: TABLE, item: rowToCreate(connectorConfirmationCodec, row), onConflict: "fail" })]);
      if (!ok) throw new Error("書き込みの確認の行を足せない");
    },
    replaceConfirmation: (read, next) => replace(connectorConfirmationCodec, connectorConfirmationKey(read), read, next),
    replaceConnection: (read, next) => replace(connectorConnectionWriterOf(next), connectorConnectionKey(read), read, next),
    replaceValue: (read, next) => replace(connectorValueCodec, connectorValueKey(read), read, next),
  };
}
