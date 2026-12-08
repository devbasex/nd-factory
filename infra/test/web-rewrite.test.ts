import { describe, expect, it } from "vitest";
import { WEB_REWRITE_CODE } from "../lib/web-rewrite.ts";

// 書き換えの関数の単体テスト。配信に載せるものと同じ文字列を評価して関数を取り出し、直に呼ぶ（#177 の決定 1）

type Request = {
  method: string;
  uri: string;
  querystring: Record<string, { value: string }>;
  headers: Record<string, { value: string }>;
  cookies: Record<string, { value: string }>;
};

// 載せる文字列そのものを評価する
const handler = new Function(`${WEB_REWRITE_CODE}; return handler;`)() as (event: { request: Request }) => Request;

function requestOf(uri: string, querystring: Record<string, string> = {}): Request {
  const qs: Record<string, { value: string }> = {};
  for (const [k, v] of Object.entries(querystring)) qs[k] = { value: v };
  return { method: "GET", uri, querystring: qs, headers: { host: { value: "example.com" } }, cookies: {} };
}

function rewrite(uri: string, querystring: Record<string, string> = {}): string {
  return handler({ request: requestOf(uri, querystring) }).uri;
}

describe("WEB_REWRITE_CODE", () => {
  it.each(["/", "/me", "/signin", "/t/team_x/usage", "/p/prj_x/approvals/apr_y"])(
    "画面のルート %s は /index.html になる（受け入れ条件 1）",
    (uri) => {
      expect(rewrite(uri)).toBe("/index.html");
    },
  );

  it.each(["/me/logins/return", "/signed-out"])("画面ではない戻り先 %s は /index.html になる（受け入れ条件 2）", (uri) => {
    expect(rewrite(uri)).toBe("/index.html");
  });

  it("画面マップに無い /foo も /index.html になる（受け入れ条件 3）", () => {
    expect(rewrite("/foo")).toBe("/index.html");
  });

  it.each(["/config.json", "/sw.js", "/assets/app.js"])("%s は変わらない（受け入れ条件 4）", (uri) => {
    expect(rewrite(uri)).toBe(uri);
  });

  it(". は最後の区切りだけで判定する（受け入れ条件 5）", () => {
    expect(rewrite("/me/")).toBe("/index.html");
    expect(rewrite("/p/a.b/approvals")).toBe("/index.html");
    expect(rewrite("/p/a/b.c")).toBe("/p/a/b.c");
  });

  it("検索の値に . があっても判定は変わらない（受け入れ条件 6）", () => {
    expect(rewrite("/approvals", { next: "a.b" })).toBe("/index.html");
  });

  it("path のほか（検索の値・ヘッダー・リクエストの方法）は渡したときと同じ（受け入れ条件 7）", () => {
    const given = requestOf("/me/logins/return", { code: "x", state: "y" });
    const expected = { ...structuredClone(given), uri: "/index.html" };
    const got = handler({ request: given });
    expect(got).toEqual(expected);
    expect(got.querystring).toEqual({ code: { value: "x" }, state: { value: "y" } });
    expect(got.method).toBe("GET");
  });
});
