import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

// パスキーを持つ端末の代わり（docs/nd-factory/mfa.md の「どのテストで確かめるか」）。作った鍵で、ブラウザーが返すのと同じ形の応答を組む

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest();
const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64url");

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_KEY = 0x40;

type Ask = { readonly origin?: string; readonly isVerified?: boolean };

export function fakePasskey(host = "app.example.com") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = randomBytes(16);
  let count = 0;

  const clientData = (type: string, optionsJson: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge: (JSON.parse(optionsJson) as { challenge: string }).challenge, origin, crossOrigin: false }));
  const head = (flags: number, isVerified: boolean) => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE((count += 1));
    return Buffer.concat([sha256(host), Buffer.from([flags | USER_PRESENT | (isVerified ? USER_VERIFIED : 0)]), counter]);
  };
  const envelope = (response: object) => JSON.stringify({ id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response });

  return {
    id: b64(id),
    /** navigator.credentials.create の応答 */
    register(optionsJson: string, { origin = `https://${host}`, isVerified = true }: Ask = {}): string {
      const { x, y } = publicKey.export({ format: "jwk" });
      const key = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(x!, "base64url"))], [-3, new Uint8Array(Buffer.from(y!, "base64url"))]]);
      const authData = Buffer.concat([head(HAS_KEY, isVerified), Buffer.alloc(16), Buffer.from([0, id.length]), id, isoCBOR.encode(key)]);
      const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, never>>().set("fmt", "none").set("attStmt", new Map<string, never>()).set("authData", new Uint8Array(authData)));
      return envelope({ clientDataJSON: b64(clientData("webauthn.create", optionsJson, origin)), attestationObject: b64(attestationObject) });
    },
    /** navigator.credentials.get の応答 */
    confirm(optionsJson: string, { origin = `https://${host}`, isVerified = true }: Ask = {}): string {
      const authData = head(0, isVerified);
      const data = clientData("webauthn.get", optionsJson, origin);
      return envelope({ clientDataJSON: b64(data), authenticatorData: b64(authData), signature: b64(sign("sha256", Buffer.concat([authData, sha256(data)]), privateKey)) });
    },
  };
}
