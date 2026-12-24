import { receivingPublicKey } from "@nd-factory/contracts/rows/local";
import type { JWK } from "jose";
import { type DpopSigner, signJws } from "./dpop.ts";
import { openJws } from "./response-signature.ts";

// 受け取りキーの公開鍵への署名（docs/nd-factory/detail/machine-security.md の「受け取りキー」）。nd ランタイムが端末キーで署名し、
// API は登録のときに、ほかの PC の nd ランタイムは使う前に確かめる。nd ランタイムでも動くよう node: の組み込みを読まない

// 要求の署名（dpop+jwt）などを、公開鍵の署名として使えないようにする用途の印
const RECEIVING_KEY_TYP = "nd-receiving-key+jwt";

export type ReceivingKey = { readonly machineId: string; readonly publicKey: string };

export const signReceivingKey = (key: ReceivingKey, deviceJwk: JWK, sign: DpopSigner): Promise<string> =>
  signJws(RECEIVING_KEY_TYP, deviceJwk, { machine_id: key.machineId, public_key: key.publicKey }, sign);

/** fingerprint（登録した端末キーのフィンガープリント）のキーが、machineId のマシンの分として署名した公開鍵。合わなければ null */
export async function verifyReceivingKey(signedKey: string, machine: { readonly machineId: string; readonly fingerprint: string }): Promise<string | null> {
  try {
    const { signer, claims } = await openJws(signedKey, RECEIVING_KEY_TYP);
    if (signer !== machine.fingerprint || claims["machine_id"] !== machine.machineId) return null;
    return receivingPublicKey.safeParse(claims["public_key"]).data ?? null;
  } catch {
    return null;
  }
}
