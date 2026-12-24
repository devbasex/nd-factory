import { buildClient, CommitmentPolicy, KmsKeyringNode } from "@aws-crypto/client-node";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- シークレットの値は KMS の SDK で直に暗号化する（横断の部品に KMS の呼び出しは無い）
import { DecryptCommand, type DecryptCommandInput, EncryptCommand, type EncryptCommandInput, GenerateDataKeyCommand, type GenerateDataKeyCommandInput, KMSClient } from "@aws-sdk/client-kms";
import { KMS_DIRECT_MAX_BYTES, secretContextOf, type SecretRef } from "@nd-factory/contracts/rows/secrets";
import { awsClient } from "@nd-factory/core/outbound";

// シークレットの値の暗号化と復号（docs/nd-factory/detail/secrets.md の「保管」）。4,096 バイトまでの値は KMS の Encrypt で直に暗号化し、
// 超える値は AWS Encryption SDK でデータキーに包む（envelope: "esdk"）。どちらも文脈（用途・置き場・シークレットの ID）を KMS に渡す

// 暗号文と、包んだかどうか。envelope が無ければ KMS の直の暗号文
export type SealedSecret = { readonly ciphertext: Uint8Array; readonly envelope?: "esdk" };

type Kms = Pick<KMSClient, "send">;
const { encrypt: esdkEncrypt, decrypt: esdkDecrypt } = buildClient(CommitmentPolicy.REQUIRE_ENCRYPT_REQUIRE_DECRYPT);

// AWS Encryption SDK の鍵束が呼ぶ KMS の 3 つの呼び出しを、送り先の決まった KMS のクライアントでつなぐ。
// 設定の鍵は ARN でなく鍵の ID で、SDK は暗号文の中の ARN と ID を突き合わせられないので、復号は暗号文の鍵を問わない形（discovery）で開き、
// KMS へは暗号文に書かれた鍵でなく設定の鍵を指して呼ぶ。別の鍵で包んだ暗号文は KMS が断る
function keyringOf(keyId: string, client: Kms, use: "encrypt" | "decrypt"): KmsKeyringNode {
  const kms = {
    generateDataKey: (input: GenerateDataKeyCommandInput) => client.send(new GenerateDataKeyCommand(input)),
    encrypt: (input: EncryptCommandInput) => client.send(new EncryptCommand(input)),
    decrypt: (input: DecryptCommandInput) => client.send(new DecryptCommand({ ...input, KeyId: keyId })),
  };
  const clientProvider = () => kms as never;
  return use === "encrypt" ? new KmsKeyringNode({ generatorKeyId: keyId, clientProvider }) : new KmsKeyringNode({ discovery: true, clientProvider });
}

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
      const { result } = await esdkEncrypt(keyringOf(key, client, "encrypt"), plaintext, { encryptionContext: secretContextOf(ref) });
      return { ciphertext: new Uint8Array(result), envelope: "esdk" };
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
    if (envelope === "esdk") {
      const { plaintext, messageHeader } = await esdkDecrypt(keyringOf(key, client, "decrypt"), ciphertext);
      // 見出しの文脈は暗号文が持つものなので、別の行から写した暗号文を断るため、この行の文脈と照らす
      const context = messageHeader.encryptionContext;
      if (Object.entries(secretContextOf(ref)).some(([name, value]) => context[name] !== value)) throw new Error("暗号文の文脈がこの行と合わない");
      return plaintext.toString("utf8");
    }
    const { Plaintext } = await client.send(new DecryptCommand({ KeyId: key, CiphertextBlob: ciphertext, EncryptionContext: secretContextOf(ref) }));
    if (Plaintext === undefined) throw new Error("KMS が平文を返さない");
    return Buffer.from(Plaintext).toString("utf8");
  };
}
