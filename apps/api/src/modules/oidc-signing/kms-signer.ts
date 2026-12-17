// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 署名のポートの中身は KMS の SDK を直に使う（#86 の詳細設計・#1017。横断の部品に KMS の呼び出しは無い）
import { GetPublicKeyCommand, SignCommand, type KMSClient } from "@aws-sdk/client-kms";
import type { SignerPort, SigningKeySlot } from "./ports.ts";

// 署名のポートの中身。枠の名前から KMS の鍵を引き、Sign と GetPublicKey を呼ぶ。秘密鍵は KMS の外へ出ない。
// SDK の失敗はそのまま投げる（呼んだ端点が 503 にする）

export function createKmsSigner(client: KMSClient, keys: readonly SigningKeySlot[]): SignerPort {
  const arns = new Map(keys.map((key) => [key.slot, key.keyArn]));
  // 公開鍵は鍵ごとに変わらないため、実行環境の寿命のあいだ持つ。読みの Promise を持ち、並んだ読みも KMS を 1 回だけ呼ぶ
  const publicKeys = new Map<string, Promise<Uint8Array>>();

  const arnOf = (slot: string): string => {
    const arn = arns.get(slot);
    if (arn === undefined) throw new Error(`知らない署名の枠: ${slot}`);
    return arn;
  };

  const readPublicKey = async (keyId: string): Promise<Uint8Array> => {
    const { PublicKey } = await client.send(new GetPublicKeyCommand({ KeyId: keyId }));
    if (PublicKey === undefined) throw new Error("KMS が公開鍵を返さない");
    return PublicKey;
  };

  return {
    async sign(slot, message) {
      const { Signature } = await client.send(
        new SignCommand({ KeyId: arnOf(slot), Message: message, MessageType: "RAW", SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256" }),
      );
      if (Signature === undefined) throw new Error("KMS が署名を返さない");
      return Signature;
    },
    async publicKey(slot) {
      let reading = publicKeys.get(slot);
      if (reading === undefined) {
        // 失敗した読みは控えから消し、次の呼び出しで読み直す
        reading = readPublicKey(arnOf(slot)).catch((error: unknown) => {
          publicKeys.delete(slot);
          throw error;
        });
        publicKeys.set(slot, reading);
      }
      return reading;
    },
  };
}
