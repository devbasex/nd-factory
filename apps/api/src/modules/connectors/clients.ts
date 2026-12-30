import type { ConnectorConnectionRow } from "@nd-factory/contracts/rows/connectors";
import type { ConnectorCipher } from "./cipher.ts";
import type { ConnectorStore } from "./ports.ts";

// 相手へ送る、接続を結んだアプリの ID と秘密（docs/nd-factory/connectors.md の「保管と更新」）。token の更新と取り消しが使う

/** フォームに添える値。秘密を持つのは、チームのアプリで結んだ接続だけ */
export type PeerClient = { readonly client_id: string; readonly client_secret?: string };

/** 接続を結んだアプリ。チームのアプリの登録が消えたか、別の登録に替わっているか、アプリを使わないログインの型なら null。登録だけが残って秘密の行が無ければ、秘密を持たずに返す */
export async function clientOf({ store, cipher }: { readonly store: Pick<ConnectorStore, "app" | "appSecret">; readonly cipher: Pick<ConnectorCipher, "openAppSecret"> }, { app, connector }: ConnectorConnectionRow): Promise<PeerClient | null> {
  if (app.kind === "auto") return { client_id: app.client_id };
  if (app.kind === "login") return null;
  const registered = await store.app({ holder_id: app.team_id, connector });
  if (registered?.app_id !== app.app_id) return null;
  const secret = await store.appSecret(registered);
  return { client_id: registered.client_id, ...(secret === null ? {} : { client_secret: await cipher.openAppSecret(secret.ciphertext, { ...secret, connector }) }) };
}
