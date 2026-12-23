import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

// 検証環境のフロントを確かめるときの、試験用アカウントのログイン（docs/nd-factory/verification-browser.md の「渡すもの」）。
// オーナーがシークレット VERIFY_BROWSER_LOGIN（ファイルの型）で渡し、環境変数にはファイルのパスだけが入る。
// 中身は url・username・password・totp_secret（Base32）の 4 つのキーの JSON。
// どの失敗の文にも、ファイルの中身を出さない（JSON の読みの失敗の文は、中身の一部をそのまま含む）

/** シークレットの名前。ファイルの型なので、この環境変数の値はファイルのパス */
export const LOGIN_ENV = "VERIFY_BROWSER_LOGIN";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// 手で写したときの空白・小文字・末尾の = は受ける
const normalizeBase32 = (value: string) => value.replace(/[\s=]/g, "").toUpperCase();

// 試験は手元の配信物（http://localhost）に向けるので、http はループバックだけ許す
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const appUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
});

const loginSchema = z.strictObject({
  url: appUrl,
  username: z.string().min(1),
  password: z.string().min(1),
  totp_secret: z.string().refine((value) => {
    const text = normalizeBase32(value);
    return text.length >= 16 && [...text].every((c) => BASE32.includes(c));
  }),
});

export type VerifyLogin = {
  // フロントの起点（origin）。パスとクエリは持たない
  url: string;
  username: string;
  password: string;
  totpSecret: string;
};

/** ログインを読めなかった。message は決まった文だけで、ファイルの中身を含まない */
export class LoginFileError extends Error {
  override name = "LoginFileError";
}

/** 中身の文字列を読む。形の誤りは、どのキーが違うかだけを返す */
export function parseVerifyLogin(text: string): VerifyLogin {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new LoginFileError(`${LOGIN_ENV} のファイルが JSON ではない`);
  }
  const parsed = loginSchema.safeParse(json);
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map((issue) => (issue.path.length === 0 ? "(全体)" : String(issue.path[0]))))];
    throw new LoginFileError(`${LOGIN_ENV} のキーの形が違う: ${keys.join(", ")}`);
  }
  const { url, username, password, totp_secret } = parsed.data;
  return { url: new URL(url).origin, username, password, totpSecret: normalizeBase32(totp_secret) };
}

/** 環境変数が指すファイルを読む。変数が無ければ null（確かめをしないセッション） */
export async function readVerifyLogin(env: Record<string, string | undefined>): Promise<VerifyLogin | null> {
  const path = env[LOGIN_ENV];
  if (path === undefined || path === "") return null;
  const text = await readFile(path, "utf8").catch(() => {
    throw new LoginFileError(`${LOGIN_ENV} のファイルを読めない`);
  });
  return parseVerifyLogin(text);
}

function decodeBase32(text: string): Buffer {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of text) {
    value = (value << 5) | BASE32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** 2 要素認証のコード（RFC 6238。SHA-1・30 秒・6 桁。GitHub の認証アプリの形） */
export function totp(secret: string, nowMs: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30)));
  const mac = createHmac("sha1", decodeBase32(normalizeBase32(secret))).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}
