import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openOriginProxy, type OriginProxy } from "../../src/modules/connectors/browser/origin-proxy.ts";

// ブラウザーの関数の Chromium が外へ出る口。宣言のオリジンのほかへつながないことを、ブラウザーを起こさずに確かめる

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** 受けた文をそのまま返すサービスと、そこへつなぐプロキシ。asked は、つなごうとした相手 */
async function setup(origin = "https://hr.example.com") {
  const service = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const asked: string[] = [];
  const proxy: OriginProxy = await openOriginProxy(origin, (port, host) => {
    asked.push(`${host}:${port}`);
    return connect((service.address() as AddressInfo).port, "127.0.0.1");
  });
  cleanups.push(proxy.close, () => new Promise((resolve) => service.close(resolve)));
  const client: Socket = connect(Number(new URL(proxy.url).port), "127.0.0.1");
  const answer = (sent: string) =>
    new Promise<string>((resolve) => {
      client.once("data", (data) => resolve(data.toString()));
      client.write(sent);
    });
  return { asked, answer };
}

describe("openOriginProxy", () => {
  it("宣言のオリジンへはつなぎ、中身をそのまま渡す", async () => {
    const { asked, answer } = await setup();
    expect(await answer("CONNECT hr.example.com:443 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 200 /);
    expect(await answer("hello")).toBe("hello");
    expect(asked).toEqual(["hr.example.com:443"]);
  });

  it.each([
    ["ほかのホスト", "CONNECT idp.example.com:443 HTTP/1.1\r\n\r\n"],
    ["サービスの下の別のホスト", "CONNECT sub.hr.example.com:443 HTTP/1.1\r\n\r\n"],
    ["同じホストの別のポート", "CONNECT hr.example.com:8443 HTTP/1.1\r\n\r\n"],
    ["暗号化しない http", "GET http://hr.example.com/ HTTP/1.1\r\nHost: hr.example.com\r\n\r\n"],
  ])("宣言に無いオリジンへはつながずに断る: %s", async (_label, sent) => {
    const { asked, answer } = await setup();
    expect(await answer(sent)).toMatch(/^HTTP\/1\.1 403 /);
    expect(asked).toEqual([]);
  });

  it("宣言のオリジンにポートがあれば、そのポートだけを通す", async () => {
    const { asked, answer } = await setup("https://hr.example.com:8443");
    expect(await answer("CONNECT hr.example.com:8443 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 200 /);
    expect(asked).toEqual(["hr.example.com:8443"]);
  });
});
