// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 応答キーは KMS の SDK を直に使う（横断の部品に KMS の呼び出しは無い）
import { GetPublicKeyCommand, KMSClient, SignCommand } from "@aws-sdk/client-kms";
import { derToRaw } from "@nd-factory/core/dpop";
import { awsClient } from "@nd-factory/core/outbound";
import type { KeySigner } from "@nd-factory/core/response-signature";
import { createPublicKey } from "node:crypto";

// KMS の応答キー（P-256）。秘密鍵は KMS の外へ出ない。使うのは短命キーを証明するときだけ

export async function kmsResponseKey(keyId: string, client: Pick<KMSClient, "send"> = awsClient(KMSClient, "aws-control")): Promise<KeySigner> {
  const { PublicKey } = await client.send(new GetPublicKeyCommand({ KeyId: keyId }));
  if (PublicKey === undefined) throw new Error("KMS が公開鍵を返さない");
  return {
    jwk: createPublicKey({ key: Buffer.from(PublicKey), format: "der", type: "spki" }).export({ format: "jwk" }),
    sign: async (data) => {
      const { Signature } = await client.send(new SignCommand({ KeyId: keyId, Message: data, MessageType: "RAW", SigningAlgorithm: "ECDSA_SHA_256" }));
      if (Signature === undefined) throw new Error("KMS が署名を返さない");
      return derToRaw(Signature);
    },
  };
}
