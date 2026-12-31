import { receivingKeysCreateResponse } from "@nd-factory/contracts/machine-endpoint";
import { signReceivingKey } from "@nd-factory/core/receiving-key";
import type { JWK } from "jose";
import { SigningError } from "../../keystore.ts";
import { ensureReceivingKey } from "../../receiving-keys.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, type Step } from "../link.ts";

/** 受け取りキーの公開鍵の登録。起動ごとに 1 回送る（API の側の行が無くなっていても戻る）。フィーチャートグル session_move が Off の間は、鍵も作らない */
export function createArea({ base: { ctx, dir, initial, machineId }, link: { finish, handleFailure, mark, request }, featureFlags }: RunContext): RunArea {
  let isDone = false;

  const doReceivingKey = async (): Promise<Step> => {
    mark("receiving_key");
    let signed_key: string;
    try {
      signed_key = await signReceivingKey({ machineId, publicKey: await ensureReceivingKey(dir) }, initial.key_jwk as JWK, ctx.signer);
    } catch (error) {
      if (error instanceof SigningError) throw error;
      // 鍵のファイルを読み書きできない。この種類だけを待たせて試し直し、ほかの要求は止めない
      return handleFailure({ kind: "retry", reason: `receiving_key_${error instanceof Error && "code" in error ? String(error.code) : "error"}` });
    }
    // 断られても、ここでは何もしない: 同じ鍵を送り直しても通らないので、下で送り終えたものにする。起き直すとまた送る
    const { failed } = await request("receiving_keys/create", { signed_key }, receivingKeysCreateResponse, undefined, () => undefined);
    isDone = isSettled(failed);
    return await finish(failed);
  };

  return {
    steps: { receiving_key: doReceivingKey },
    due: () => ({ receivingKeyDue: !isDone && featureFlags.isOn("session_move") }),
    heard: () => {
      if (!featureFlags.isOn("session_move")) isDone = false;
    },
  };
}
