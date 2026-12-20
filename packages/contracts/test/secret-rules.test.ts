import { describe, expect, it } from "vitest";
import { readRow, writeRow } from "../src/row-codec.ts";
import { SECRET_VALUE_MAX_BYTES, secretEnvelopeValueCodec, secretValueCodec } from "../src/rows/secrets.ts";
import { nameRefusal, secretValueBytes, valueRefusal } from "../src/secret-rules.ts";
import { id } from "./fixtures/rows.ts";

const INC = "3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a";

// 登録できない名前と値の決まり（フロントからの登録と PC からの転送で 1 つ）と、包んだ暗号文の行の版

describe("断る名前と値", () => {
  it.each([
    ["AWS_SECRET_ACCESS_KEY", "cloud_key_not_allowed"],
    ["GH_TOKEN", "name_not_allowed"],
    ["GIT_ASKPASS", "name_not_allowed"],
    ["PATH", "name_not_allowed"],
    ["NPM_TOKEN", null],
    ["PATHS", null],
  ] as const)("%s は %s", (name, expected) => {
    expect(nameRefusal(name)).toBe(expected);
  });

  it("値は UTF-8 のバイトで 32,768 までを受け、長く使えるクラウドのキーの中身を断る", () => {
    expect(SECRET_VALUE_MAX_BYTES).toBe(32_768);
    expect(secretValueBytes("あ")).toBe(3);
    expect(valueRefusal("a".repeat(32_768))).toBeNull();
    expect(valueRefusal("あ".repeat(10_923))).toBe("value_too_long");
    expect(valueRefusal(JSON.stringify({ type: "service_account" }))).toBe("cloud_key_not_allowed");
    expect(valueRefusal("[default]\naws_secret_access_key = acme")).toBe("cloud_key_not_allowed");
  });
});

describe("暗号文の行の版", () => {
  const base = { version: 1, incarnation: INC, secret_id: id("sec", 1), holder_id: id("team", 1) };

  it("包んでいない行は版 1 で書き、版 1 の行は包んでいない行として読む", () => {
    const written = writeRow(secretValueCodec, { ...base, schema_version: 2, ciphertext: new Uint8Array([1]) });
    expect(written).toMatchObject({ schema_version: 1 });
    expect(readRow(secretValueCodec, written)).toMatchObject({ ok: true, from: 1, row: { schema_version: 2, ciphertext: new Uint8Array([1]) } });
  });

  it("包んだ行は版 1 の書き手では書けず、版 2 の書き手で書いて読める", () => {
    const wrapped = { ...base, schema_version: 2, ciphertext: new Uint8Array(20_000).fill(7), envelope: "esdk" as const };
    expect(() => writeRow(secretValueCodec, wrapped)).toThrow();
    const written = writeRow(secretEnvelopeValueCodec, wrapped);
    expect(readRow(secretValueCodec, written)).toMatchObject({ ok: true, from: 2, row: { envelope: "esdk" } });
  });
});
