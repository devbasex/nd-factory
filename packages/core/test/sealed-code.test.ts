import { describe, expect, it } from "vitest";
import { sealedCode } from "@nd-factory/contracts/rows/local";
import { createOpeningKey, sealCode } from "../src/sealed-code.ts";

const CODE = "example-auth-code#example-state";

describe("sealCode と createOpeningKey", () => {
  it("フロントが封じた認証コードを、ログインのキーペアだけが開け、暗号文は形の正本の形に合う", async () => {
    const key = await createOpeningKey();
    const sealed = await sealCode(key.publicKey, CODE);
    expect(sealedCode.safeParse(sealed).success).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain(CODE);
    expect(await key.open(sealed)).toBe(CODE);
  });

  it("ほかのログインのキーペアでは開けない", async () => {
    const key = await createOpeningKey();
    const other = await createOpeningKey();
    const sealed = await sealCode(key.publicKey, CODE);
    await expect(other.open(sealed)).rejects.toThrow();
  });

  it("書き換えた暗号文は開けない", async () => {
    const key = await createOpeningKey();
    const sealed = await sealCode(key.publicKey, CODE);
    const flipped = `${sealed.data.slice(0, -2)}${sealed.data.endsWith("AA") ? "BA" : "AA"}`;
    await expect(key.open({ ...sealed, data: flipped })).rejects.toThrow();
  });

  it("同じ平文でも封じるたびに暗号文が変わる", async () => {
    const key = await createOpeningKey();
    const a = await sealCode(key.publicKey, CODE);
    const b = await sealCode(key.publicKey, CODE);
    expect(a.data).not.toBe(b.data);
    expect(a.epk).not.toBe(b.epk);
  });
});
