import type { LookupAddress } from "node:dns";
import { type LookupFunction, Socket } from "node:net";
import tls from "node:tls";
import { MockAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPublicFetch, RefusedDestinationError, ResponseTooLargeError } from "../src/public-fetch.ts";

// 利用者が入れた URL への送信の守り（docs/nd-factory/plugins.md の「URL を自分で足すコネクタの守り」）。外へは繋がない。
// 宛先の確かめは本物の接続の部品に偽の名前の解決を渡し、応答の扱いは undici の偽の相手で見る

const URL_HERE = "https://peer.example.com/mcp";
const PUBLIC = "93.184.215.14";

/** 呼ばれるたびに、次の答えを返す名前の解決 */
function resolver(...answers: string[][]) {
  const asked: string[] = [];
  const lookup = ((hostname, _options, callback) => {
    const addresses = answers[Math.min(asked.length, answers.length - 1)]!;
    asked.push(hostname);
    callback(null, addresses.map((address): LookupAddress => ({ address, family: address.includes(":") ? 6 : 4 })));
  }) as LookupFunction;
  return { lookup, asked };
}

/** TLS の接続の代わり。渡された名前の解決を使って、つなごうとしたアドレスだけを残し、外へは出ない */
function captureConnections() {
  const connected: unknown[] = [];
  vi.spyOn(tls, "connect").mockImplementation(((options: { host: string; lookup: LookupFunction }) => {
    const socket = new Socket();
    options.lookup(options.host, { all: true }, (error, addresses) => {
      if (error === null) connected.push(addresses);
      queueMicrotask(() => socket.destroy(error ?? new Error("stopped by the test")));
    });
    return socket;
  }) as never);
  return connected;
}

afterEach(() => vi.restoreAllMocks());

describe("宛先の守り", () => {
  it.each([
    ["私的なアドレス", ["10.0.0.1"]],
    ["私的なアドレス", ["172.16.0.1"]],
    ["私的なアドレス", ["192.168.1.1"]],
    ["ループバック", ["127.0.0.1"]],
    ["IPv6 のループバック", ["::1"]],
    ["リンクローカル（クラウドのメタデータ）", ["169.254.169.254"]],
    ["IPv6 のリンクローカル", ["fe80::1"]],
    ["IPv6 のクラウドのメタデータ", ["fd00:ec2::254"]],
    ["共有のアドレス", ["100.64.0.1"]],
    ["宛先の無いアドレス", ["0.0.0.0"]],
    ["IPv6 に写した私的なアドレス", ["::ffff:10.0.0.1"]],
    ["IPv6 へ変換した私的なアドレス", ["64:ff9b::a00:1"]],
    ["公開のものに混ざった私的なアドレス", [PUBLIC, "10.0.0.1"]],
  ])("名前を解決した先が%s（%s）なら、つながずに断る", async (_name, addresses) => {
    const connected = captureConnections();
    await expect(createPublicFetch({ lookup: resolver(addresses).lookup })(URL_HERE)).rejects.toThrow(RefusedDestinationError);
    expect(connected).toEqual([]);
  });

  it.each(["https://127.0.0.1/mcp", "https://2130706433/mcp", "https://169.254.169.254/latest", "https://[::1]/mcp", "https://[::ffff:10.0.0.1]/mcp", "http://peer.example.com/mcp", "https://peer.example.com:8443/mcp", "https://user:pass@peer.example.com/mcp"])("%s へは、名前も解決せずに断る", async (url) => {
    const { lookup, asked } = resolver([PUBLIC]);
    await expect(createPublicFetch({ lookup })(url)).rejects.toThrow(RefusedDestinationError);
    expect(asked).toEqual([]);
  });

  it("確かめたアドレスにそのままつなぐ。次に別のアドレスを答える名前でも、調べ直さない", async () => {
    const connected = captureConnections();
    const { lookup, asked } = resolver([PUBLIC], ["10.0.0.1"]);
    await expect(createPublicFetch({ lookup })(URL_HERE)).rejects.toThrow();
    expect(connected).toEqual([[{ address: PUBLIC, family: 4 }]]);
    expect(asked).toEqual(["peer.example.com"]);
  });
});

describe("応答の守り", () => {
  function peer() {
    const dispatcher = new MockAgent();
    dispatcher.disableNetConnect();
    return { dispatcher, on: dispatcher.get("https://peer.example.com").intercept({ path: "/mcp", method: "POST" }) };
  }
  const post = { method: "POST", headers: new Headers({ "content-type": "application/json" }), body: "{}" };

  it("転送に従わず、転送の応答をそのまま返す", async () => {
    const { dispatcher, on } = peer();
    on.reply(307, "", { headers: { location: "https://169.254.169.254/latest" } });
    const response = await createPublicFetch({ dispatcher })(URL_HERE, post);
    expect([response.status, response.headers.get("location")]).toEqual([307, "https://169.254.169.254/latest"]);
  });

  it("上限ちょうどの本文は読め、1 バイトでも超えたら失敗にする", async () => {
    const { dispatcher, on } = peer();
    on.reply(200, "x".repeat(10)).times(2);
    expect(await (await createPublicFetch({ dispatcher, maxBytes: 10 })(URL_HERE, post)).text()).toBe("x".repeat(10));
    await expect((await createPublicFetch({ dispatcher, maxBytes: 9 })(URL_HERE, post)).text()).rejects.toThrow(ResponseTooLargeError);
  });

  it("期限を過ぎた要求を切る", async () => {
    const { dispatcher, on } = peer();
    on.reply(200, "late").delay(60_000);
    await expect(createPublicFetch({ dispatcher, timeoutMs: 0 })(URL_HERE, post)).rejects.toThrow(expect.objectContaining({ name: "TimeoutError" }));
  });
});
