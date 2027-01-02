import { describe, expect, it } from "vitest";
import { localEnvReport } from "../src/operations/machine/local-envs.ts";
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

describe("nd ランタイムが知らせる状態", () => {
  const ENV = { name: "shop", state: "running", reason: null, memory_mb: null, storage_mb: null, urls: { local: "http://shop.localhost:18081", tailnet: null }, code_at: null, gate_key: null };
  const passes = (over: object): boolean => localEnvReport.safeParse({ project_id: sample["project_id"], env: { ...ENV, ...over } }).success;

  it.each(["not_installed", "not_logged_in"])("serve を張れなかった理由 %s を受ける", (tailnet_unavailable) => {
    expect(passes({ tailnet_unavailable })).toBe(true);
  });

  it("上限で始められなかった理由と、今の値・上限・減らし方を受け、数の欠けたものは断る", () => {
    const capacity = { now: 4608, limit: 2048, unit: "MB", reduce: "shrink" };
    expect(passes({ refused: { code: "memory_limit", capacity } })).toBe(true);
    expect(passes({ refused: { code: "memory_limit" } })).toBe(false);
    expect(passes({ waiting: { code: "too_many", resumes: true } })).toBe(true);
  });

  it.each([
    ["認証の鍵", { auth_key: "EXAMPLE" }],
    ["アカウント", { tailscale: { login: "ops@example.com" } }],
    ["URL の組に入れた認証の鍵", { urls: { ...ENV.urls, auth_key: "EXAMPLE" } }],
    ["決めていない理由", { tailnet_unavailable: "ops@example.com" }],
  ])("Tailscale のログイン情報（%s）を入れると断る", (_what, over) => {
    expect(passes({})).toBe(true);
    expect(passes(over)).toBe(false);
  });
});
