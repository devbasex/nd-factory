import { createHash, createPublicKey } from "node:crypto";
import type { SignerPort, SigningKeySlot } from "./ports.ts";

// KMS の公開鍵を、ID token の署名を検証する側が読む JWK にする。
// kid は公開鍵の指紋にし、鍵の資源の ID（ARN）を公開しない

export type PublicJwk = {
  readonly kty: "RSA";
  readonly use: "sig";
  readonly alg: "RS256";
  readonly n: string;
  readonly e: string;
  readonly kid: string;
};

// KMS の公開鍵（DER の SubjectPublicKeyInfo）を RSA の JWK にする。kid は DER の SHA-256 の base64url
export function publicJwkOf(spkiDer: Uint8Array): PublicJwk {
  const { n, e } = createPublicKey({ key: Buffer.from(spkiDer), format: "der", type: "spki" }).export({ format: "jwk" });
  if (typeof n !== "string" || typeof e !== "string") throw new Error("RSA の公開鍵ではない");
  return { kty: "RSA", use: "sig", alg: "RS256", n, e, kid: createHash("sha256").update(spkiDer).digest("base64url") };
}

// 公開鍵の端点の本文（JWK Set）。枠のすべての公開鍵を並べ、差し替えの間はどちらの kid の ID token も検証できるようにする。
// KMS の失敗はそのまま投げる（呼んだ端点が 503 にする）
export async function publicJwks(signer: Pick<SignerPort, "publicKey">, slots: readonly SigningKeySlot[]): Promise<{ keys: PublicJwk[] }> {
  return { keys: await Promise.all(slots.map(async (key) => publicJwkOf(await signer.publicKey(key.slot)))) };
}
