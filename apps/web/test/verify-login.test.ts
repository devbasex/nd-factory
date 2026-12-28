import { describe, expect, it } from "vitest";
import { LoginFileError, parseVerifyLogin, readVerifyLogin, totp } from "../e2e/verify/login.ts";
import { allowedOrigins } from "../e2e/verify/origins.ts";

// 検証環境のフロントを確かめるときの、試験用アカウントのログインの読みと 2 要素認証のコード（#1003）

// RFC 4648 の Base32 に符号化する（種を文字列のまま書くと、commit の漏れの検査に当たるため、テストの中で作る）
const base32 = (bytes: Uint8Array) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += alphabet[Number.parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
};

// RFC 6238 の付録 B の SHA-1 の種（ASCII の "12345678901234567890"）を Base32 にしたもの
const RFC_SECRET = base32(new TextEncoder().encode("12345678901234567890"));
const VALID = { url: "https://app.example.com/some/path", username: "acme-verify", password: "pw-example-only", totp_secret: "aaaa aaaa aaaa aaaa" };

const messageOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LoginFileError);
    return (error as Error).message;
  }
  throw new Error("止まらなかった");
};

describe("totp", () => {
  // RFC 6238 の付録 B の 8 桁の値の、下 6 桁
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("時刻 %i 秒のコードは %s", (seconds, code) => {
    expect(totp(RFC_SECRET, seconds * 1000)).toBe(code);
  });

  it("同じ 30 秒の間は同じコードで、手で写した小文字と空白も受ける", () => {
    expect(totp(RFC_SECRET.toLowerCase().replace(/(.{4})/g, "$1 "), 30_000)).toBe(totp(RFC_SECRET, 59_000));
  });
});

describe("parseVerifyLogin", () => {
  it("4 つのキーを読み、URL は起点だけにし、種は Base32 の大文字に整える", () => {
    expect(parseVerifyLogin(JSON.stringify(VALID))).toEqual({ url: "https://app.example.com", username: "acme-verify", password: "pw-example-only", totpSecret: "AAAAAAAAAAAAAAAA" });
  });

  it("手元の配信物に向けるときだけ、http を受ける", () => {
    expect(parseVerifyLogin(JSON.stringify({ ...VALID, url: "http://localhost:4173" })).url).toBe("http://localhost:4173");
    expect(messageOf(() => parseVerifyLogin(JSON.stringify({ ...VALID, url: "http://app.example.com" })))).toContain("url");
  });

  it("JSON でなければ、中身を出さずに止める", () => {
    const message = messageOf(() => parseVerifyLogin("pw-example-only acme-verify"));
    expect(message).not.toContain("pw-example-only");
    expect(message).not.toContain("acme-verify");
  });

  it("形が違えば、違うキーの名前だけを出し、値を出さない", () => {
    const message = messageOf(() => parseVerifyLogin(JSON.stringify({ ...VALID, password: "", totp_secret: "not-base32-pw-example", extra: "acme-extra" })));
    expect(message).toContain("password");
    expect(message).toContain("totp_secret");
    for (const value of ["acme-verify", "not-base32-pw-example", "acme-extra"]) expect(message).not.toContain(value);
  });
});

describe("readVerifyLogin", () => {
  it("環境変数が無いセッションでは null を返す", async () => {
    await expect(readVerifyLogin({})).resolves.toBeNull();
  });

  it("ファイルを読めなければ、パスを出さずに止める", async () => {
    const error = await readVerifyLogin({ VERIFY_BROWSER_LOGIN: "/nonexistent/acme-login.json" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LoginFileError);
    expect((error as Error).message).not.toContain("acme-login");
  });
});

describe("allowedOrigins", () => {
  it("フロント・利用者プール・API・GitHub の起点だけを持つ", () => {
    const config = { api_url: "https://api.example.com/v1", authority: "https://acme-test.auth.example.com" };
    expect([...allowedOrigins("https://app.example.com", config, ["https://github.com"])].sort()).toEqual([
      "https://acme-test.auth.example.com",
      "https://api.example.com",
      "https://app.example.com",
      "https://github.com",
    ]);
  });
});
