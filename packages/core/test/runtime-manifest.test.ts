import { describe, expect, it } from "vitest";
import { signJws } from "../src/auth/dpop.ts";
import { certifyKey, fingerprintOf } from "../src/auth/response-signature.ts";
import { signRuntimeManifest, verifyRuntimeManifest } from "../src/auth/runtime-manifest.ts";
import { makeSigner } from "./fakes/response-keys.ts";

const MANIFEST = { version: "0.5.0", sha256: "ab".repeat(32) };

describe("配布のマニフェスト", () => {
  it("固定した配布キーの署名だけを受け、ほかのキーの署名と書き換えた中身を受けない", async () => {
    const [key, other] = [await makeSigner(), await makeSigner()];
    const pinned = await fingerprintOf(key.jwk);
    const signed = await signRuntimeManifest(key, MANIFEST);
    expect(await verifyRuntimeManifest(signed, pinned)).toEqual(MANIFEST);
    expect(await verifyRuntimeManifest(await signRuntimeManifest(other, MANIFEST), pinned)).toBeNull();
    const [head, , signature] = signed.split(".");
    const forged = Buffer.from(JSON.stringify({ ...MANIFEST, version: "9.9.9" })).toString("base64url");
    expect(await verifyRuntimeManifest(`${head}.${forged}.${signature}`, pinned)).toBeNull();
    expect(await verifyRuntimeManifest("", pinned)).toBeNull();
  });

  it("同じ配布キーの署名でも、ほかの用途のものと、版か要約値の形の違うものを受けない", async () => {
    const key = await makeSigner();
    const pinned = await fingerprintOf(key.jwk);
    expect(await verifyRuntimeManifest(await certifyKey(key, "response_key", key.jwk, 4_000_000_000), pinned)).toBeNull();
    expect(await verifyRuntimeManifest(await signJws("nd-response+jwt", key.jwk, MANIFEST, key.sign), pinned)).toBeNull();
    expect(await verifyRuntimeManifest(await signRuntimeManifest(key, { ...MANIFEST, version: "latest" }), pinned)).toBeNull();
    expect(await verifyRuntimeManifest(await signRuntimeManifest(key, { ...MANIFEST, sha256: "ab" }), pinned)).toBeNull();
  });
});
