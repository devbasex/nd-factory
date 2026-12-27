import { describe, expect, it } from "vitest";
import { localEnvRow } from "../src/rows/local/local-envs.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// フロントは合言葉を urls へ送るので、本人の PC と本人の tailnet のほかを指す行は受けない（docs/nd-factory/local-environment.md の「守り」）
const sample = ROW_CASES["local_env"]!.sample;
const accepts = (over: object): boolean => localEnvRow.safeParse({ ...sample, ...over }).success;

describe("検証環境の行", () => {
  it("localhost の名前と、tailnet の名前の URL を受ける", () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ urls: { local: null, tailnet: "https://acme-pc.tail1234.ts.net:18081" } })).toBe(true);
  });

  it.each([
    ["名前の後ろに別のドメインが続く URL", { urls: { local: "http://shop.localhost.example.com:80", tailnet: null } }],
    ["利用者の部分に localhost を書いた URL", { urls: { local: "http://shop.localhost:80@example.com", tailnet: null } }],
    ["tailnet でない https の URL", { urls: { local: null, tailnet: "https://example.com:443" } }],
    ["ホスト名にならない名前", { name: "Shop_1" }],
    ["短い合言葉", { gate_key: "short" }],
  ])("%s は受けない", (_what, over) => {
    expect(accepts(over)).toBe(false);
  });
});
