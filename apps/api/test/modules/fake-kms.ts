import { DecryptCommand, type EncryptCommand } from "@aws-sdk/client-kms";
import type { Kms } from "../../src/modules/secrets/envelope.ts";

/** 直の暗号化と復号だけの偽の KMS。暗号化と同じ鍵と文脈でだけ復号できる。contexts は、受けた文脈の全部 */
export function fakeKms() {
  const sealed = new Map<string, { readonly plaintext: Uint8Array; readonly use: string }>();
  const contexts: { readonly name: string; readonly context: Record<string, string> | undefined }[] = [];
  const send = async (command: EncryptCommand | DecryptCommand) => {
    const { KeyId, EncryptionContext } = command.input;
    const use = JSON.stringify([KeyId, Object.entries(EncryptionContext ?? {}).toSorted()]);
    contexts.push({ name: command.constructor.name, context: EncryptionContext });
    if (command instanceof DecryptCommand) {
      const found = sealed.get(Buffer.from(command.input.CiphertextBlob ?? []).toString());
      if (found?.use !== use) throw new Error("InvalidCiphertextException");
      return { Plaintext: found.plaintext };
    }
    const blob = `sealed-${sealed.size}`;
    sealed.set(blob, { plaintext: command.input.Plaintext ?? new Uint8Array(), use });
    return { CiphertextBlob: new Uint8Array(Buffer.from(blob)) };
  };
  return { client: { send } as unknown as Kms, contexts };
}
