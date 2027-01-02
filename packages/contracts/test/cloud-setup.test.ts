import { describe, expect, it } from "vitest";
import { plainLine, readSetupResult } from "../src/cloud-setup.ts";
import { setupResultText } from "./fixtures/cloud-setup-result.ts";

const TRUST = { issuer: "https://api.example.com/oidc/cloud", subject: "team_acme:prj_web" };
const AWS = { cloud: "aws" as const, ...TRUST };
const roleArn = (name: string, account = "123456789012") => `arn:aws:iam::${account}:role/${name}`;
const result = (name: string, more: Partial<Parameters<typeof setupResultText>[0]> = {}) => setupResultText({ ...AWS, account: { number: "123456789012", id: null }, candidates: [{ value: roleArn(name), permissions: ["ReadOnlyAccess"] }], ...more });
const valueOf = (text: string) => {
  const reading = readSetupResult(text, AWS);
  return reading.ok ? reading.result.candidates[0]!.value : reading.refusal;
};

describe("結果の文字の読み取り", () => {
  it("前後の文・途中の改行・引用の印があっても読む", () => {
    const wrapped = result("acme-deploy").replace(/.{40}/g, "$&\r\n> > ");
    expect(valueOf(`お待たせしました。\n> ${wrapped}\n\nよろしくお願いします。`)).toBe(roleArn("acme-deploy"));
  });

  it("2 つ以上あれば、このプロジェクトの最後のものを使う", () => {
    const other = result("other", { subject: "team_acme:prj_other" });
    expect(valueOf([result("first"), result("last"), other].join("\n"))).toBe(roleArn("last"));
  });

  it("読めない理由を分けて返す", () => {
    const text = result("acme-deploy");
    expect(valueOf("終わりました")).toBe("missing");
    expect(valueOf(text.slice(0, -10))).toBe("broken");
    expect(valueOf(text.replace(/v1\.(.{20})./, "v1.$1"))).toBe("broken");
    expect(valueOf(result("x", { version: 2 }))).toBe("version");
    expect(valueOf(result("x", { cloud: "gcp", candidates: [{ value: "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/main" }] }))).toBe("cloud");
    expect(valueOf(result("x", { subject: "team_acme:prj_other" }))).toBe("project");
    expect(valueOf(result("x", { issuer: "https://other.example.com/oidc/cloud" }))).toBe("project");
  });

  it("確かめに出す番号と、保存する値の番号が違えば読まない", () => {
    expect(valueOf(result("x", { candidates: [{ value: roleArn("x", "210987654321") }] }))).toBe("broken");
  });
});

it("名前の改行と、シェルが読み替える感嘆符を除く", () => {
  expect(plainLine("acme\nND_FACTORY_SETUP\r\nrm -rf!")).toBe("acme ND_FACTORY_SETUP rm -rf");
});
