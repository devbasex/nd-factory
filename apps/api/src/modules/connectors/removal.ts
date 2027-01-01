import { CONNECTORS, customConnectorOf, type OauthConnector } from "@nd-factory/contracts/connectors";
import { connectorConnectionCodec, connectorConnectionKey, type ConnectorConnectionRow, connectorLoginCodec, connectorLoginKey, connectorValueCodec, connectorValueKey, type ConnectorValueRow } from "@nd-factory/contracts/rows/connectors";
import { deleteIfVersion, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import { errorNameOf } from "@nd-factory/core/log";
import { load, type Loaded } from "../projects/rows.ts";
import type { ConnectorCipher, ConnectorTokens } from "./cipher.ts";
import { clientOf, type PeerClient } from "./clients.ts";
import { type PeerDeps, type PeerPolicy, postForm } from "./endpoints.ts";
import { createConnectorStore } from "./store.ts";

// 接続 1 つの取り消しと削除（docs/nd-factory/connectors.md の「消し方」）。本人の切断と、定期の削除（purge.ts）が使う。
// 相手へ取り消しを求めてから消し、届かなくても消す

// policy は、取り消しの要求の期限
export type RemovalDeps = PeerDeps & { readonly db: Db; readonly cipher: Pick<ConnectorCipher, "open" | "openAppSecret">; readonly policy?: PeerPolicy };

const TABLE = "connectors";

export const rowKeyOf = (raw: StoredRow): RowKey => ({ pk: String(raw["pk"]), sk: String(raw["sk"]) });

/** 相手へ取り消しを求める（RFC 7009）。更新用の token と access token の両方を送り、どちらも受けられたときだけ true。1 つの取り消しがすべてに及ぶ相手には、2 つ目が無効な token として断られるので、1 つだけを送る */
export async function revokeTokens(deps: PeerDeps & Pick<RemovalDeps, "policy">, connector: Pick<OauthConnector, "endpoints" | "client_auth" | "flag" | "revokes_all">, client: PeerClient, { access_token, refresh_token }: ConnectorTokens): Promise<boolean> {
  const url = connector.endpoints.find(({ use }) => use === "revoke")?.url;
  if (url === undefined) return false;
  const tokens = [...(refresh_token === undefined ? [] : [{ token: refresh_token, token_type_hint: "refresh_token" }]), { token: access_token, token_type_hint: "access_token" }];
  const forms = connector.revokes_all === true ? tokens.slice(0, 1) : tokens;
  const answers = await Promise.all(forms.map((form) => postForm(deps, connector, url, client, form, true, deps.policy)));
  return answers.every(({ status }) => status === 200);
}

async function revoke(deps: RemovalDeps, connection: ConnectorConnectionRow, value: ConnectorValueRow): Promise<boolean> {
  const connector = customConnectorOf(connection) ?? CONNECTORS.find(({ id }) => id === connection.connector);
  const client = connector === undefined ? null : await clientOf({ store: createConnectorStore(deps.db), cipher: deps.cipher }, connection);
  if (connector?.type !== "oauth" || client === null) return false;
  return revokeTokens(deps, connector, client, await deps.cipher.open(value.ciphertext, { ...value, connector: connection.connector }));
}

const deleteRead = ({ raw, stored }: Loaded<unknown>): TransactItem => deleteIfVersion({ table: TABLE, key: rowKeyOf(raw), expect: stored, onConflict: "fail" });

/** changed は、読んだ後に token が更新されたかつなぎ直されていて、消さなかった */
export type Removal = "revoked" | "unrevoked" | "changed";

/** 取り消しを求めてから、接続と暗号文の行を一緒に消す。ログインの型は、相手に取り消しを求める先が無く、Cookie の行を一緒に消す。取り消していない token を残して、行だけを消さない */
export async function revokeAndDelete(deps: RemovalDeps, connection: Loaded<ConnectorConnectionRow>): Promise<Removal> {
  const { row } = connection;
  const value = await load(deps.db, connectorValueCodec, connectorValueKey({ holder_id: row.holder_id, target_id: row.connection_id }), TABLE);
  const login = row.app.kind === "login" ? await load(deps.db, connectorLoginCodec, connectorLoginKey(row), TABLE) : null;
  let revoked = value === null;
  if (value !== null) {
    try {
      revoked = await revoke(deps, row, value.row);
    } catch (error) {
      deps.log.warn("コネクタの取り消しが相手に届かなかった", { error: errorNameOf(error), connector: row.connector });
    }
  }
  const { ok } = await writeAtomically(deps.db, [deleteRead(connection), ...(value === null ? [] : [deleteRead(value)]), ...(login === null ? [] : [deleteRead(login)])], deps.log);
  if (!ok) return "changed";
  return revoked ? "revoked" : "unrevoked";
}

/** 切断する接続。version と incarnation は、切断してよいと確かめた行のもの */
export type DisconnectTarget = Pick<ConnectorConnectionRow, "holder_id" | "connection_id" | "version" | "incarnation">;

// 取り消す間に token が更新されたら、新しい token の取り消しから 1 回だけやり直す
const DISCONNECT_ATTEMPTS = 2;

/** 本人の接続 1 つを切断する。確かめた後に接続の行が変わったか消えていれば、取り消しも削除もせずに changed を返す */
export async function disconnect(deps: RemovalDeps, { version, incarnation, ...ref }: DisconnectTarget): Promise<Removal> {
  for (let attempt = 0; attempt < DISCONNECT_ATTEMPTS; attempt += 1) {
    const connection = await load(deps.db, connectorConnectionCodec, connectorConnectionKey(ref), TABLE);
    if (connection?.row.version !== version || connection.row.incarnation !== incarnation) return "changed";
    const removal = await revokeAndDelete(deps, connection);
    if (removal !== "changed") return removal;
  }
  return "changed";
}
