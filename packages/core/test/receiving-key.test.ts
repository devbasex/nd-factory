import { describe, expect, it } from "vitest";
import { signJws } from "../src/auth/dpop.ts";
import { signReceivingKey, verifyReceivingKey } from "../src/auth/receiving-key.ts";
import { fingerprintOf } from "../src/auth/response-signature.ts";
import { makeSigner } from "./fakes/response-keys.ts";

const MACHINE = "mch_01890a5d-ac96-774b-bcce-000000000001";
const OTHER = "mch_01890a5d-ac96-774b-bcce-000000000002";
const PUBLIC = `age1pq1${"q".repeat(1952)}`;

describe("受け取りキーの公開鍵の署名", () => {
  it("その PC の端末キーの署名だけを受け、ほかのキーの署名・ほかの PC の分・書き換えた公開鍵を受けない", async () => {
    const [device, stranger] = [await makeSigner(), await makeSigner()];
    const machine = { machineId: MACHINE, fingerprint: await fingerprintOf(device.jwk) };
    const signed = await signReceivingKey({ machineId: MACHINE, publicKey: PUBLIC }, device.jwk, device.sign);
    expect(await verifyReceivingKey(signed, machine)).toBe(PUBLIC);

    expect(await verifyReceivingKey(await signReceivingKey({ machineId: MACHINE, publicKey: PUBLIC }, stranger.jwk, stranger.sign), machine)).toBeNull();
    expect(await verifyReceivingKey(signed, { ...machine, machineId: OTHER })).toBeNull();
    const [head, , signature] = signed.split(".");
    const forged = Buffer.from(JSON.stringify({ machine_id: MACHINE, public_key: `age1pq1${"p".repeat(1952)}` })).toString("base64url");
    expect(await verifyReceivingKey(`${head}.${forged}.${signature}`, machine)).toBeNull();
    expect(await verifyReceivingKey("壊れた値", machine)).toBeNull();
  });

  it("同じ端末キーの署名でも、ほかの用途のものと、公開鍵の形の違うものを受けない", async () => {
    const device = await makeSigner();
    const machine = { machineId: MACHINE, fingerprint: await fingerprintOf(device.jwk) };
    expect(await verifyReceivingKey(await signJws("dpop+jwt", device.jwk, { machine_id: MACHINE, public_key: PUBLIC }, device.sign), machine)).toBeNull();
    expect(await verifyReceivingKey(await signReceivingKey({ machineId: MACHINE, publicKey: `age1${"q".repeat(58)}` }, device.jwk, device.sign), machine)).toBeNull();
  });
});
