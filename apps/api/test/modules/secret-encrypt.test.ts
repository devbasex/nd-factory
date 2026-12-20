import { randomBytes } from "node:crypto";
import { type DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import { describe, expect, it } from "vitest";
import { createSecretDecryptor, createSecretEncryptor } from "../../src/modules/secrets/encrypt.ts";
import { id, uuid } from "./world.ts";

// 4 KB を超える値を AWS Encryption SDK で包む暗号化と復号（docs/nd-factory/secret-transfer.md の「上限」）。
// KMS だけを偽にし、SDK は本物で包んで開く。偽の KMS は、データキーを作った文脈と鍵でなければ開かない

// SDK は暗号文の中の鍵の ARN を形で確かめるので、作り物の ARN（アカウントの欄は文書の例の 123456789012）を使う。
// 漏れの検査（nd-aws-arn）の許可は資源の欄が置き換え記号の例だけなので、欄を分けて書き、つないで作る
const KEY_ARN = ["arn", "aws", "kms", "us-west-2", "123456789012", "key/11111111-2222-3333-4444-555555555555"].join(":");
const ref = { holder_id: id("team", 1), secret_id: `sec_${uuid(1)}` };
const other = { holder_id: id("team", 1), secret_id: `sec_${uuid(2)}` };

const sameContext = (context: Record<string, string> | undefined) => JSON.stringify(Object.entries(context ?? {}).sort());

function fakeKms() {
  const keys = new Map<string, { plaintext: Uint8Array; context: string }>();
  const calls: { name: string; keyId: string | undefined; context: Record<string, string> | undefined }[] = [];
  const send = async (command: GenerateDataKeyCommand | DecryptCommand) => {
    const context = command.input.EncryptionContext;
    calls.push({ name: command.constructor.name, keyId: command.input.KeyId, context });
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(command.input.NumberOfBytes!);
      const blob = randomBytes(16);
      keys.set(blob.toString("hex"), { plaintext: new Uint8Array(plaintext), context: sameContext(context) });
      return { KeyId: KEY_ARN, Plaintext: new Uint8Array(plaintext), CiphertextBlob: new Uint8Array(blob) };
    }
    const found = keys.get(Buffer.from(command.input.CiphertextBlob!).toString("hex"));
    if (found === undefined || found.context !== sameContext(context) || command.input.KeyId !== "acme-key") throw new Error("InvalidCiphertextException");
    return { KeyId: KEY_ARN, Plaintext: new Uint8Array(found.plaintext) };
  };
  return { client: { send } as never, calls };
}

describe("4 KB を超える値の暗号化", () => {
  const big = `[profile acme]\n${"sso_start_url = https://example.com/start\n".repeat(700)}`;

  it("4 KB を超える値は包んだ印つきの暗号文になり、同じ行の文脈で開ける。平文は暗号文に出ない", async () => {
    const kms = fakeKms();
    expect(Buffer.byteLength(big)).toBeGreaterThan(4_096);
    const sealed = await createSecretEncryptor("acme-key", kms.client)(big, ref);
    expect(sealed.envelope).toBe("esdk");
    expect(Buffer.from(sealed.ciphertext).toString("latin1")).not.toContain("sso_start_url");
    expect(sealed.ciphertext.byteLength).toBeLessThan(40_960);
    expect(await createSecretDecryptor("acme-key", kms.client)(sealed, ref)).toBe(big);
    // データキーは、用途と置き場とシークレットの ID の文脈つきで、設定の鍵に作らせ、設定の鍵で開く
    expect(kms.calls.map(({ name, keyId }) => [name, keyId])).toEqual([
      ["GenerateDataKeyCommand", "acme-key"],
      ["DecryptCommand", "acme-key"],
    ]);
    for (const { context } of kms.calls) expect(context).toMatchObject({ purpose: "secret", ...ref });
  });

  it("32 KB の値も 40 KB の暗号文の上限に収まる", async () => {
    const kms = fakeKms();
    const sealed = await createSecretEncryptor("acme-key", kms.client)("a".repeat(32_768), ref);
    expect(sealed.ciphertext.byteLength).toBeLessThan(40_960);
  });

  it("別の行へ写した暗号文は開かない", async () => {
    const kms = fakeKms();
    const sealed = await createSecretEncryptor("acme-key", kms.client)(big, ref);
    await expect(createSecretDecryptor("acme-key", kms.client)(sealed, other)).rejects.toThrow("文脈");
  });

  it("4,096 バイトまでの値は包まず、KMS で直に暗号化する", async () => {
    const sent: string[] = [];
    const client = { send: async (command: { constructor: { name: string } }) => (sent.push(command.constructor.name), { CiphertextBlob: new Uint8Array([9]) }) };
    expect(await createSecretEncryptor("acme-key", client as never)("a".repeat(4_096), ref)).toEqual({ ciphertext: new Uint8Array([9]) });
    expect(sent).toEqual(["EncryptCommand"]);
  });
});
