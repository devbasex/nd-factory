import { buildClient, CommitmentPolicy, KmsKeyringNode } from "@aws-crypto/client-node";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 包む鍵は KMS の SDK で直に呼ぶ（横断の部品に KMS の呼び出しは無い）
import { DecryptCommand, type DecryptCommandInput, EncryptCommand, type EncryptCommandInput, GenerateDataKeyCommand, type GenerateDataKeyCommandInput, type KMSClient } from "@aws-sdk/client-kms";

// 値を AWS Encryption SDK でデータキーに包む・開く。シークレット（4 KB を超える値）とコネクタの token が使う

export type Kms = Pick<KMSClient, "send">;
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

/** 値を keyId の鍵で包む。context は暗号文の見出しと KMS に渡る */
export async function sealEnvelope(keyId: string, client: Kms, plaintext: Uint8Array, context: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
  const { result } = await esdkEncrypt(keyringOf(keyId, client, "encrypt"), plaintext, { encryptionContext: context });
  return new Uint8Array(result);
}

/** 包んだ値を開く。見出しの文脈は暗号文が持つものなので、別の行から写した暗号文を断るため、呼び手の行の文脈と照らす */
export async function openEnvelope(keyId: string, client: Kms, ciphertext: Uint8Array, context: Record<string, string>): Promise<string> {
  const { plaintext, messageHeader } = await esdkDecrypt(keyringOf(keyId, client, "decrypt"), ciphertext);
  const sealed = messageHeader.encryptionContext;
  if (Object.entries(context).some(([name, value]) => sealed[name] !== value)) throw new Error("暗号文の文脈がこの行と合わない");
  return plaintext.toString("utf8");
}
