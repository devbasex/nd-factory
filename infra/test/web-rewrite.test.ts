import { describe, expect, it } from "vitest";
import { WEB_MARK_CODE, WEB_REWRITE_CODE, webMoveCode } from "../lib/web-rewrite.ts";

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
    "フロントのルート %s は /index.html になる（受け入れ条件 1）",
    (uri) => {
      expect(rewrite(uri)).toBe("/index.html");
    },
  );

  it.each(["/me/logins/return", "/signed-out"])("フロントのページではない戻り先 %s は /index.html になる（受け入れ条件 2）", (uri) => {
    expect(rewrite(uri)).toBe("/index.html");
  });

  it("フロントのルートの一覧に無い /foo も /index.html になる（受け入れ条件 3）", () => {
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

// 設定に domain を書いた設置の関数（#693）。同じく載せる文字列を評価する
type Moved = { statusCode: number; headers: { location: { value: string } } };
const moveHandler = new Function(`${webMoveCode("nd.example.com")}; return handler;`)() as (event: { request: Request }) => Request | Moved;

function requestAt(host: string, uri: string, querystring: Request["querystring"] = {}): Request {
  return { method: "GET", uri, querystring, headers: { host: { value: host } }, cookies: {} };
}

describe("webMoveCode", () => {
  const OLD = "EXAMPLE1234.cloudfront.net";

  it("古い名前で開くと、パスとクエリを保ち、移した印のクエリを付けて独自のドメインの同じページへ移す（#718）", () => {
    const got = moveHandler({ request: requestAt(OLD, "/p/prj_x/approvals", { tab: { value: "a%20b" }, ev: { value: "1" } }) }) as Moved;
    expect(got.statusCode).toBe(302);
    expect(got.headers.location.value).toBe("https://nd.example.com/p/prj_x/approvals?tab=a%20b&ev=1&moved=1");
  });

  it("クエリの無い根にも印を付け、値の無いキー・同じキーの複数の値も保つ", () => {
    expect((moveHandler({ request: requestAt(OLD, "/") }) as Moved).headers.location.value).toBe("https://nd.example.com/?moved=1");
    const multi = { k: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] }, flag: { value: "" } } as Request["querystring"];
    expect((moveHandler({ request: requestAt(OLD, "/me", multi) }) as Moved).headers.location.value).toBe("https://nd.example.com/me?k=1&k=2&flag&moved=1");
  });

  it("古い名前でも、nd ランタイムの配布物は移さずにそのまま返す", () => {
    const given = requestAt(OLD, "/downloads/nd-runtime-aaaaaaaaaaaa.mjs");
    expect(moveHandler({ request: structuredClone(given) })).toEqual(given);
  });

  it("独自のドメインで開いた要求は WEB_REWRITE_CODE と同じに書き換える", () => {
    for (const uri of ["/", "/me", "/me/logins/return", "/config.json", "/assets/app.js", "/p/a/b.c"]) {
      const given = requestAt("nd.example.com", uri, { code: { value: "x" } });
      expect(moveHandler({ request: structuredClone(given) })).toEqual(handler({ request: structuredClone(given) }));
    }
  });
});

describe("WEB_MARK_CODE", () => {
  it("応答に nd-factory の印のヘッダーを足し、ほかのヘッダーと状態を変えない", () => {
    type Response = { statusCode: number; headers: Record<string, { value: string }> };
    const mark = new Function(`${WEB_MARK_CODE}; return handler;`)() as (event: { response: Response }) => Response;
    expect(mark({ response: { statusCode: 200, headers: { "content-type": { value: "text/html" } } } })).toEqual({
      statusCode: 200,
      headers: { "content-type": { value: "text/html" }, "nd-factory-app": { value: "1" } },
    });
  });
});
