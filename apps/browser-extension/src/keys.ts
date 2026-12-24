import { base64url } from "@nd-factory/core/editor-relay";
import { openDB } from "idb";

// 拡張機能の鍵の組（P-256）。API が、登録した Chrome と同じ拡張機能かを見分けるのに使う。
// 秘密鍵は取り出せない形で作り、拡張機能の IndexedDB に置く
const STORE = "keys";
const ID = "main";

async function loadOrCreate(): Promise<CryptoKeyPair> {
  const db = await openDB("nd-browser-extension", 1, { upgrade: (created) => void created.createObjectStore(STORE) });
  try {
    const kept = (await db.get(STORE, ID)) as CryptoKeyPair | undefined;
    if (kept !== undefined) return kept;
    const made = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    await db.add(STORE, made, ID);
    return made;
  } finally {
    db.close();
  }
}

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
