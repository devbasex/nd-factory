import { describe, expect, it } from "vitest";
import { awsSso, awsSsoChange, awsSsoConfig } from "../src/aws-sso.ts";
import { valueRefusal } from "../src/secret-rules.ts";

// AWS の開始 URL とリージョンの形と、組み立てる設定ファイル（docs/nd-factory/detail/secrets.md の「AWS の開始 URL とリージョン」）

const VALUES = { start_url: "https://acme.awsapps.example/start", region: "us-west-2" };

describe("AWS の開始 URL とリージョン", () => {
  it.each(["https://acme.awsapps.example/start", "https://acme.awsapps.example/start/#/?tab=accounts", "https://ssoins-0123.portal.us-west-2.app.aws"])("開始 URL %s を受ける", (start_url) => {
    expect(awsSso.safeParse({ ...VALUES, start_url }).success).toBe(true);
  });

  it.each([
    "http://acme.awsapps.example/start",
    "acme.awsapps.example/start",
    "",
    `https://acme.awsapps.example/${"a".repeat(256)}`,
    "https://acme.awsapps.example@evil.example/start",
    "https://acme.awsapps.example\\@evil.example/start",
  ])("https の URL でない・長すぎる・別のホストへ見せかける開始 URL %j を断る", (start_url) => {
    expect(awsSso.safeParse({ ...VALUES, start_url }).success).toBe(false);
  });

  it.each(["us-east-1", "us-gov-west-1", "ap-southeast-7", "eusc-de-east-1"])("リージョン %s を受ける", (region) => {
    expect(awsSso.safeParse({ ...VALUES, region }).success).toBe(true);
  });

  it.each(["", "us-west", "US-WEST-2", "us_west_2", "東京", "us-west-2a"])("リージョンの形でない %j を断る", (region) => {
    expect(awsSso.safeParse({ ...VALUES, region }).success).toBe(false);
  });

  // Python の設定の読み手が行の区切りとみなす文字も含める
  it.each(["\n", "\r", "\r\n", "\t", " ", "\u0000", "\u000b", "\u000c", "\u001c", "\u0085", "\u2028"])("文字 %j を挟んでも後ろに付けても断り、設定ファイルに別の行を足せない", (separator) => {
    for (const tail of [separator, `${separator}credential_process = acme`]) {
      for (const values of [{ ...VALUES, start_url: `${VALUES.start_url}${tail}` }, { ...VALUES, region: `${VALUES.region}${tail}` }]) {
        expect(awsSso.safeParse(values).success).toBe(false);
        expect(() => awsSsoConfig(values)).toThrow();
      }
    }
  });

  it("組み立てを断る例外に、値を載せない", () => {
    let message = "";
    try {
      awsSsoConfig({ ...VALUES, start_url: "http://acme-hidden.example/start" });
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("acme-hidden");
  });

  it("登録は 2 つとも、変更はどちらか 1 つから受ける", () => {
    const [url, region] = [{ start_url: VALUES.start_url }, { region: VALUES.region }];
    for (const part of [url, region]) expect([awsSso.safeParse(part).success, awsSsoChange.safeParse(part).success]).toEqual([false, true]);
    expect(awsSsoChange.safeParse(VALUES).success).toBe(true);
    expect(awsSsoChange.safeParse({}).success).toBe(false);
  });

  it("[sso-session] の区画だけを持つ設定ファイルを組み立てる", () => {
    const config = awsSsoConfig(VALUES);
    expect(config.trimEnd().split("\n")).toEqual(["[sso-session nd-factory]", `sso_start_url = ${VALUES.start_url}`, `sso_region = ${VALUES.region}`, "sso_registration_scopes = sso:account:access"]);
    expect(valueRefusal(config)).toBeNull();
  });
});
