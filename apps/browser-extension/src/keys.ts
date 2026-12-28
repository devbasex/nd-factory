import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { base64url } from "@nd-factory/core/editor-relay";
import { withDatabase } from "./database.ts";

// 拡張機能の鍵の組（P-256）。API が、登録した Chrome と同じ拡張機能かを見分けるのに使う。
// 秘密鍵は取り出せない形で作り、拡張機能の IndexedDB に置く
const STORE = "keys";
const ID = "main";

const loadOrCreate = (): Promise<CryptoKeyPair> =>
  withDatabase(async (db) => {
    const kept = (await db.get(STORE, ID)) as CryptoKeyPair | undefined;
    if (kept !== undefined) return kept;
    const made = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    await db.add(STORE, made, ID);
    return made;
  });

// 続けて呼ばれても、鍵の組を 1 つだけ作る。失敗は覚えず、次に呼ばれたときにやり直す
let pair: Promise<CryptoKeyPair> | undefined;
const keyPair = () =>
  (pair ??= loadOrCreate().catch((error: unknown) => {
    pair = undefined;
    throw error;
  }));

/** 公開鍵（非圧縮の 65 バイトの base64url）。鍵の組が無ければ作る */
export async function publicKey(): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.exportKey("raw", (await keyPair()).publicKey)));
}

/** API の 1 回だけの値への署名。`origin` には、ページの申告でなく Chrome が知らせるオリジンを渡す */
export async function signConnection(origin: string, connectionId: string, challenge: string): Promise<string> {
  const text = new TextEncoder().encode(connectionSignatureText(origin, connectionId, challenge));
  return base64url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (await keyPair()).privateKey, text)));
}
