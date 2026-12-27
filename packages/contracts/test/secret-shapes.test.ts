import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { secretShapeIn } from "../src/secret-shapes.ts";

// 作り物の値。検査の道具に本物の秘密と見られないよう、頭と中身を分けて組む
const fake = (head: string, body: string): string => `${head}${body}`;

describe("secretShapeIn の url_with_credentials", () => {
  it.each([
    ["空白", "http://shop.localhost:18081 と taro@example.com"],
    ["改行", "http://shop.localhost:18081\n次の行\ntaro@example.com"],
    ["二重引用符", '["http://shop.localhost:18081","@"]'],
    ["一重引用符", "['http://shop.localhost:18081','@']"],
    ["バッククォート", "`http://shop.localhost:18081`,`@`"],
    ["改行と、離れたコロン", "http://shop.localhost\n宛先: taro@example.com"],
  ])("URL の後ろに%sをはさんで @ があっても当たらない", (_why, text) => {
    expect(secretShapeIn(text)).toBeNull();
  });

  it.each([
    ["ふつうのパスワード", fake("postgres://acme:", "example@db.example.com/acme")],
    ["/ の入るパスワード", fake("postgres://acme:", "exa/mple@db.example.com/acme")],
    [": の入るパスワード", fake("postgres://acme:", "exa:mple@db.example.com/acme")],
    ["引用符で囲んだ URL", `"${fake("postgres://acme:", "example@db.example.com/acme")}"`],
  ])("利用者名とパスワードを含む URL に当たる: %s", (_why, url) => {
    expect(secretShapeIn(`http://shop.localhost:18081\n${url}`)).toEqual({ name: "url_with_credentials", line: 2 });
  });

  it("作り物の URL だけを持つ HTML（local-environment のモック）に当たらない", () => {
    const html = readFileSync(new URL("../../../docs/nd-factory/mock/local-environment/index.html", import.meta.url), "utf8");
    expect(secretShapeIn(html)).toBeNull();
  });
});
