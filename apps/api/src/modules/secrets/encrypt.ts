// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- シークレットの値は KMS の SDK で直に暗号化する（横断の部品に KMS の呼び出しは無い）
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { KMS_DIRECT_MAX_BYTES, secretContextOf, type SecretRef } from "@nd-factory/contracts/rows/secrets";
import { awsClient } from "@nd-factory/core/outbound";
import { type Kms, openEnvelope, sealEnvelope } from "./envelope.ts";

// シークレットの値の暗号化と復号（docs/nd-factory/detail/secrets.md の「保管」）。4,096 バイトまでの値は KMS の Encrypt で直に暗号化し、
// 超える値は AWS Encryption SDK でデータキーに包む（envelope: "esdk"）。どちらも文脈（用途・置き場・シークレットの ID）を KMS に渡す

// 暗号文と、包んだかどうか。envelope が無ければ KMS の直の暗号文
export type SealedSecret = { readonly ciphertext: Uint8Array; readonly envelope?: "esdk" };

const keyOf = (keyId: string | undefined): string => {
  if (keyId === undefined || keyId === "") throw new Error("シークレットの鍵の設定が無い");
  return keyId;
};

// 値を専用の KMS の鍵で暗号化する。この関数は復号の権限を持たない。失敗はそのまま投げる（振り分けが、何も書かずに 503 にする）
export type SecretEncryptor = (value: string, ref: SecretRef) => Promise<SealedSecret>;

export function createSecretEncryptor(keyId: string | undefined, client: Kms = awsClient(KMSClient, "aws-control")): SecretEncryptor {
  return async (value, ref) => {
    const key = keyOf(keyId);
    const plaintext = Buffer.from(value);
    if (plaintext.byteLength > KMS_DIRECT_MAX_BYTES) {
      return { ciphertext: await sealEnvelope(key, client, plaintext, secretContextOf(ref)), envelope: "esdk" };
    }
    const { CiphertextBlob } = await client.send(new EncryptCommand({ KeyId: key, Plaintext: plaintext, EncryptionContext: secretContextOf(ref) }));
    if (CiphertextBlob === undefined) throw new Error("KMS が暗号文を返さない");
    return { ciphertext: CiphertextBlob };
  };
}

// 暗号文を復号する。権限を持つのはマシンの API の関数だけで、この関数は暗号化の権限を持たない
export type SecretDecryptor = (sealed: SealedSecret, ref: SecretRef) => Promise<string>;

export function createSecretDecryptor(keyId: string | undefined, client: Kms = awsClient(KMSClient, "aws-control")): SecretDecryptor {
  return async ({ ciphertext, envelope }, ref) => {
    const key = keyOf(keyId);
    if (envelope === "esdk") return openEnvelope(key, client, ciphertext, secretContextOf(ref));
    const { Plaintext } = await client.send(new DecryptCommand({ KeyId: key, CiphertextBlob: ciphertext, EncryptionContext: secretContextOf(ref) }));
    if (Plaintext === undefined) throw new Error("KMS が平文を返さない");
    return Buffer.from(Plaintext).toString("utf8");
  };
}
