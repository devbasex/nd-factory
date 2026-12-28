import { type ReleaseManifest, releaseManifestSchema } from "@nd-factory/contracts/release-manifest";
import { beforeAll, describe, expect, it } from "vitest";
import { openReleaseManifest, signReleaseManifest } from "../src/auth/release-manifest.ts";
import { fingerprintOf } from "../src/auth/response-signature.ts";
import { signRuntimeManifest } from "../src/auth/runtime-manifest.ts";

// Release Manifest の署名と、読む側の形（docs/nd-factory/release-channels.md の「Release Manifest」）

const SHA = "ab".repeat(32);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const MANIFEST: ReleaseManifest = {
  format: 1, number: "12.21.1-dev.5", channel: "dev", sequence: 1042, created_at: "2027-01-05T00:03:00Z",
  components: {
    service: { commit: COMMIT },
    runtime: { version: "12.21.1-dev.3", content: SHA, sha256: SHA },
    runtime_container: { version: "12.21.1-dev.5", content: SHA, sha256: SHA, protocol: 7 },
    session_image: { digest: `sha256:${SHA}` },
    ndf: { version: "12.21.4", tag: "ndf--v12.21.4", commit: COMMIT },
    browser_extension: { version: "2027.105.903.41234" },
  },
  accepts: { front: [1040, 1041], runtime: [1038, 1040, 1041] },
  data: { writes: 4, reads: { from: 2, to: 4 } },
  floors: { stable: 1031, runtime: 1 },
};

async function signerOf() {
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  const sign = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data as Uint8Array<ArrayBuffer>));
  return { signer: { jwk, sign } as Parameters<typeof signReleaseManifest>[0], key: await fingerprintOf(jwk as never) };
}

describe("Release Manifest", () => {
  let one: Awaited<ReturnType<typeof signerOf>>;
  beforeAll(async () => {
    one = await signerOf();
  });

  it("設計書の例の形を、署名して読み戻せる", async () => {
    const jws = await signReleaseManifest(one.signer, MANIFEST);
    expect(releaseManifestSchema.parse(await openReleaseManifest(jws, [one.key]))).toEqual(MANIFEST);
  });

  it("読む側は、知らない項目を無視する", async () => {
    const later = {
      ...MANIFEST,
      added: 1,
      components: { ...MANIFEST.components, added: { version: "x" }, runtime: { ...MANIFEST.components.runtime, added: 1 } },
      floors: { ...MANIFEST.floors, added: 1 },
    };
    const jws = await signReleaseManifest(one.signer, later);
    expect(releaseManifestSchema.parse(await openReleaseManifest(jws, [one.key]))).toEqual(MANIFEST);
  });

  it("ほかの鍵の署名・書き換えた中身・ほかの用途の署名を受けない", async () => {
    const jws = await signReleaseManifest(one.signer, MANIFEST);
    expect(await openReleaseManifest(jws, [(await signerOf()).key])).toBeNull();
    const [header, , signature] = jws.split(".");
    const forged = Buffer.from(JSON.stringify({ ...MANIFEST, sequence: 9999 })).toString("base64url");
    expect(await openReleaseManifest(`${header}.${forged}.${signature}`, [one.key])).toBeNull();
    expect(await openReleaseManifest(await signRuntimeManifest(one.signer, { version: "1.0.0", sha256: SHA }), [one.key])).toBeNull();
  });
});
