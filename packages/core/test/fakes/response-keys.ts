import type { JWK } from "jose";
import type { Clock } from "../../src/clock.ts";
import { certifyKey, createResponseSigner, declareSwitch, fingerprintOf, type KeySigner, type ResponseSigner } from "../../src/auth/response-signature.ts";

// 応答の署名のテストの道具。KMS の代わりに WebCrypto の P-256 のキーを作り、本物の証明を組む

export async function makeSigner(): Promise<KeySigner> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    jwk: (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK,
    sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data as Uint8Array<ArrayBuffer>)),
  };
}

export type Installation = { distribution: KeySigner; key: string; chain: string; declarations: string; sign: ResponseSigner };

/**
 * 配布キーと応答キーを持つ設置。from を渡すと、その配布キーからの切り替えの宣言を付ける。
 * declarations を渡すと、その前に積んだ宣言（古い順）を先に付ける
 */
export async function makeInstallation(
  clock: Clock,
  over: { from?: KeySigner; distribution?: KeySigner; expiresAt?: number; declarations?: string } = {},
): Promise<Installation> {
  const distribution = over.distribution ?? (await makeSigner());
  const responseKey = await makeSigner();
  const year = Math.floor(clock.epochMs() / 1000) + 365 * 86_400;
  const declarations = [...(over.declarations === undefined ? [] : [over.declarations]), ...(over.from === undefined ? [] : [await declareSwitch(over.from, distribution)])].join(",");
  const chain = await certifyKey(distribution, "response_key", responseKey.jwk, over.expiresAt ?? year);
  return {
    distribution,
    key: await fingerprintOf(distribution.jwk),
    chain,
    declarations,
    sign: createResponseSigner({ chain, declarations: async () => declarations, responseKey: async () => responseKey, clock }),
  };
}
