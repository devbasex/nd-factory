import { describe, expect, it } from "vitest";
import { editorHeadersCode } from "../lib/editor-headers.ts";

// エディターのオリジンのヘッダーの関数の単体テスト。配信に載せるものと同じ文字列を評価して関数を取り出し、直に呼ぶ

type Response = { statusCode: number; headers: Record<string, { value: string }> };

const APP = "https://app.example.com";
const RELAY = "wss://relay.example.com/acme-test-ws";
const handler = new Function(`${editorHeadersCode({ appOrigin: APP, relayUrl: RELAY })}; return handler;`)() as (event: { response: Response }) => Response;

function headersOf(): Record<string, string> {
  const response = handler({ response: { statusCode: 200, headers: { "content-type": { value: "text/html" } } } });
  return Object.fromEntries(Object.entries(response.headers).map(([name, { value }]) => [name, value]));
}

describe("editorHeadersCode", () => {
  it("接続先を中継と Open VSX に限り、枠に入れてよいのをフロントのオリジンだけにする CSP を付ける", () => {
    const csp = headersOf()["content-security-policy"] ?? "";
    const directives = Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
    expect(directives["connect-src"]).toEqual(["'self'", RELAY, "https://open-vsx.org"]);
    expect(directives["frame-ancestors"]).toEqual([APP]);
    expect(directives["default-src"]).toEqual(["'none'"]);
    expect(directives["script-src"]).toEqual(["'self'"]);
  });

  it("Referer を送らせず、種類の推測を止め、もとのヘッダーを残す", () => {
    const headers = headersOf();
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["content-type"]).toBe("text/html");
  });
});
