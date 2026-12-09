import { publicJwkOf } from "./keys.ts";
import type { SignerPort } from "./ports.ts";

// 仲介が利用者プールへ渡す ID token。署名は署名のポート（KMS の Sign）で作り、秘密鍵は KMS の外へ出ない

export type IdTokenClaims = {
  readonly iss: string;
  // GitHub の数値の利用者 ID の 10 進の文字列
  readonly sub: string;
  // GitHub の client ID
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
};

const base64url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

// JWS の compact の形を返す。ヘッダーの kid は署名に使う枠の公開鍵の指紋で、公開鍵の端点の kid と一致する。
// 署名のポートが投げたら、そのまま投げる（呼んだ端点が 503 にする）
export async function signIdToken(claims: IdTokenClaims, signer: SignerPort, slot: string): Promise<string> {
  const { kid } = publicJwkOf(await signer.publicKey(slot));
  const header = { alg: "RS256", typ: "JWT", kid };
  const payload = { iss: claims.iss, sub: claims.sub, aud: claims.aud, iat: claims.iat, exp: claims.exp };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = await signer.sign(slot, new TextEncoder().encode(input));
  return `${input}.${base64url(signature)}`;
}
