// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- シークレットの値は KMS の SDK で直に暗号化する（横断の部品に KMS の呼び出しは無い）
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { secretContextOf, type SecretRef } from "@nd-factory/contracts/rows/secrets";
import { awsClient } from "@nd-factory/core/outbound";

// 値を専用の KMS の鍵で暗号化する。この関数は復号の権限を持たない。失敗はそのまま投げる（振り分けが、何も書かずに 503 にする）
export type SecretEncryptor = (value: string, ref: SecretRef) => Promise<Uint8Array>;

export function createSecretEncryptor(keyId: string | undefined, client: Pick<KMSClient, "send"> = awsClient(KMSClient, "aws-control")): SecretEncryptor {
  return async (value, ref) => {
    if (keyId === undefined || keyId === "") throw new Error("シークレットの鍵の設定が無い");
    const { CiphertextBlob } = await client.send(new EncryptCommand({ KeyId: keyId, Plaintext: Buffer.from(value), EncryptionContext: secretContextOf(ref) }));
    if (CiphertextBlob === undefined) throw new Error("KMS が暗号文を返さない");
    return CiphertextBlob;
  };
}

// 暗号文を復号する。権限を持つのはマシンの API の関数だけで、この関数は暗号化の権限を持たない
export type SecretDecryptor = (ciphertext: Uint8Array, ref: SecretRef) => Promise<string>;

export function createSecretDecryptor(keyId: string | undefined, client: Pick<KMSClient, "send"> = awsClient(KMSClient, "aws-control")): SecretDecryptor {
  return async (ciphertext, ref) => {
    if (keyId === undefined || keyId === "") throw new Error("シークレットの鍵の設定が無い");
    const { Plaintext } = await client.send(new DecryptCommand({ KeyId: keyId, CiphertextBlob: ciphertext, EncryptionContext: secretContextOf(ref) }));
    if (Plaintext === undefined) throw new Error("KMS が平文を返さない");
    return Buffer.from(Plaintext).toString("utf8");
  };
}
