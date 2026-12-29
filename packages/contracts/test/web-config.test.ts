import { describe, expect, it } from "vitest";
import { IDP_PROVIDER_NAMES, webConfigSchema } from "../src/web-config.ts";

const valid = {
  api_url: "https://api.example.com",
  authority: "https://acme-test.auth.example.com",
  client_id: "example-app-client",
  login_ready: false,
  idps: ["google"],
};

describe("webConfigSchema", () => {
  it("5 つのキーを受ける", () => {
    expect(webConfigSchema.parse(valid)).toEqual(valid);
    expect(webConfigSchema.parse({ ...valid, idps: ["google", "github"] }).idps).toEqual(["google", "github"]);
  });

  it("キーが欠けるか URL でないと拒む", () => {
    expect(webConfigSchema.safeParse({ ...valid, login_ready: undefined }).success).toBe(false);
    expect(webConfigSchema.safeParse({ ...valid, api_url: "not a url" }).success).toBe(false);
    expect(webConfigSchema.safeParse({ ...valid, client_id: "" }).success).toBe(false);
    expect(webConfigSchema.safeParse({ ...valid, idps: undefined }).success).toBe(false);
  });

  it("web_push_public_key は任意で、VAPID の公開鍵の形だけを受ける（#286）", () => {
    const web_push_public_key = `B${"a".repeat(86)}`;
    expect(webConfigSchema.parse({ ...valid, web_push_public_key })).toEqual({ ...valid, web_push_public_key });
    expect(webConfigSchema.safeParse({ ...valid, web_push_public_key: "a".repeat(43) }).success).toBe(false);
  });

  it("idps は 1 つ以上で、重複せず、google と github だけを受ける", () => {
    expect(webConfigSchema.safeParse({ ...valid, idps: [] }).success).toBe(false);
    expect(webConfigSchema.safeParse({ ...valid, idps: ["google", "google"] }).success).toBe(false);
    expect(webConfigSchema.safeParse({ ...valid, idps: ["gitlab"] }).success).toBe(false);
  });

  it("厳密な形で、知らないキーを拒む", () => {
    expect(webConfigSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
  });

  it("サービスのバージョンは、あれば読み、無くても通す。空の値は断る", () => {
    const service_version = "2026.12.16-2230+0123456789ab";
    expect(webConfigSchema.parse({ ...valid, service_version }).service_version).toBe(service_version);
    expect(webConfigSchema.parse(valid)).not.toHaveProperty("service_version");
    expect(webConfigSchema.safeParse({ ...valid, service_version: "" }).success).toBe(false);
  });
});

describe("IDP_PROVIDER_NAMES", () => {
  it("Cognito での IdP の名前を持つ", () => {
    expect(IDP_PROVIDER_NAMES).toEqual({ google: "Google", github: "github" });
  });
});
