import type { SealedCode } from "@nd-factory/contracts/rows/local";

// NDF の認証の認証コードを、マシンだけが読める形にする（machines.md の「認証コードの渡し方」）。
// nd ランタイムがログイン 1 回だけの P-256 のキーペアを作り、公開鍵をサーバーへ送る。画面は使い捨てのキーペアで ECDH をし、
// HKDF-SHA-256 で AES-256-GCM の鍵を作って暗号化する。サーバーは暗号文だけを置き、平文を受けない。
// 画面でも動くよう node: の組み込みを読まず、Web Crypto だけを使う（決定 6）

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
// 鍵の導出の用途の印。ほかの用途の鍵と混ざらないようにする
const INFO = new TextEncoder().encode("nd-factory/ndf-auth-code/v1");
const IV_BYTES = 12;

type Subtle = typeof globalThis.crypto.subtle;
type Key = Awaited<ReturnType<Subtle["importKey"]>>;
const subtle = (): Subtle => globalThis.crypto.subtle;

function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 共有の秘密から AES-256-GCM の鍵を作る。塩には両方の公開鍵をつなぐ（すり替えた公開鍵で作った暗号文を、別のログインで開けない）
async function aesKey(privateKey: Key, peer: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<Key> {
  const peerKey = await subtle().importKey("raw", peer, CURVE, false, []);
  const shared = await subtle().deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256);
  const base = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: INFO }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
}

function saltOf(senderPublic: Uint8Array, receiverPublic: Uint8Array): Uint8Array<ArrayBuffer> {
  const salt = new Uint8Array(senderPublic.length + receiverPublic.length);
  salt.set(senderPublic, 0);
  salt.set(receiverPublic, senderPublic.length);
  return salt;
}

export type OpeningKey = {
  /** サーバーへ送る公開鍵（非圧縮の 65 バイトの base64url） */
  readonly publicKey: string;
  /** 暗号文を開く。鍵が違うか、改ざんされていれば投げる */
  open(sealed: SealedCode): Promise<string>;
};

/** ログイン 1 回だけのキーペアを作る。秘密鍵は取り出せない形で持ち、ファイルにも書かない */
export async function createOpeningKey(): Promise<OpeningKey> {
  const pair = await subtle().generateKey(CURVE, false, ["deriveBits"]);
  const receiverPublic = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  return {
    publicKey: toBase64url(receiverPublic),
    async open(sealed) {
      const senderPublic = fromBase64url(sealed.epk);
      const key = await aesKey(pair.privateKey, senderPublic, saltOf(senderPublic, receiverPublic), "decrypt");
      const plain = await subtle().decrypt({ name: "AES-GCM", iv: fromBase64url(sealed.iv) }, key, fromBase64url(sealed.data));
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    },
  };
}

/** 平文を、マシンの公開鍵だけが開ける暗号文にする。画面が呼ぶ */
export async function sealCode(publicKey: string, plain: string): Promise<SealedCode> {
  const receiverPublic = fromBase64url(publicKey);
  const pair = await subtle().generateKey(CURVE, false, ["deriveBits"]);
  const senderPublic = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  const key = await aesKey(pair.privateKey, receiverPublic, saltOf(senderPublic, receiverPublic), "encrypt");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)));
  return { epk: toBase64url(senderPublic), iv: toBase64url(iv), data: toBase64url(data) };
}
