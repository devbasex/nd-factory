import { createHash, createPublicKey } from "node:crypto";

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
