import { describe, expect, it } from "vitest";
import { allowableHostOf, allowedDomain, allowedDomainOf, isAllowedUrl } from "../src/allowed-domain.ts";

// 許可されたドメイン（#770）の照合。紛らわしい URL の見本で、行き先を取り違えて確認を省かないことを照らす

describe("isAllowedUrl（example.com だけを登録した）", () => {
  it.each([
    ["https://example.com/a?b=1#c"],
    ["https://EXAMPLE.com/"],
    ["https://example.com:443/"],
    // 頭と末尾の空白、\ の区切りは、ブラウザーも同じ行き先に読む
    [" https:\\\\example.com\\a "],
    // 全角の文字は、ブラウザーが開くときも example.com になる
    ["https://ｅｘａｍｐｌｅ.com/"],
  ])("%s は確認を省く", (href) => expect(isAllowedUrl(href, ["example.com"])).toBe(true));

  it.each([
    ["https://example.com.evil.test/"],
    ["https://example.com@evil.test/"],
    ["https://example.com:pw@evil.test/"],
    ["https://evil.test/example.com"],
    ["https://evil.test/?https://example.com"],
    ["https://evil.test#example.com"],
    ["https://evil.test\\@example.com/"],
    ["https://notexample.com/"],
    ["https://www.example.com/"],
    // キリル文字の е
    ["https://еxample.com/"],
    ["https://example.com./"],
    ["https://user@example.com/"],
    ["https://example.com:8443/"],
    ["http://example.com/"],
    ["javascript:alert('https://example.com')"],
    ["//example.com/"],
    ["example.com"],
    [""],
  ])("%s は確かめる", (href) => expect(isAllowedUrl(href, ["example.com"])).toBe(false));

  it("一覧が空なら、どれも確かめる", () => expect(isAllowedUrl("https://example.com/", [])).toBe(false));
});

describe("isAllowedUrl（*.example.com を登録した）", () => {
  it.each([["https://example.com/"], ["https://www.example.com/"], ["https://a.b.example.com/"]])("%s は確認を省く", (href) => expect(isAllowedUrl(href, ["*.example.com"])).toBe(true));
  it.each([["https://notexample.com/"], ["https://www.example.com.evil.test/"], ["https://www.example.com@evil.test/"], ["http://www.example.com/"], ["https://www.example.com:8443/"]])("%s は確かめる", (href) =>
    expect(isAllowedUrl(href, ["*.example.com"])).toBe(false),
  );
});

describe("allowableHostOf", () => {
  it.each([["https://192.0.2.1/"], ["https://0xc0000201/"], ["https://[2001:db8::1]/"], ["https://localhost/"], ["https://app.localhost/"], ["https://*.example.com/"], ["http://example.com/"]])("%s は登録できない", (href) =>
    expect(allowableHostOf(href)).toBeNull(),
  );
});

describe("allowedDomainOf", () => {
  it.each([
    [" Example.COM ", "example.com"],
    ["*.example.com", "*.example.com"],
    ["例え.jp", "xn--r8jz45g.jp"],
  ])("%s は %s にする", (input, expected) => {
    expect(allowedDomainOf(input)).toBe(expected);
    expect(allowedDomain.safeParse(expected).success).toBe(true);
  });
  it.each([["*"], ["*."], ["*.com"], ["*.*.example.com"], ["ex*mple.com"], ["https://example.com"], ["example.com/a"], ["example.com:8443"], ["user@example.com"], ["192.0.2.1"], ["*.0.2.1"], ["localhost"], [""]])("%s は断る", (input) => {
    expect(allowedDomainOf(input)).toBeNull();
    // フロントを通さない要求も、形で断る
    expect(allowedDomain.safeParse(input).success).toBe(false);
  });
});
