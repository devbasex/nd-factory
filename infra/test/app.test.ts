import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../bin/app.ts";
import { appQualifier } from "../lib/naming.ts";
import { newApp, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

const EXAMPLE = new URL("../settings.example.json", import.meta.url).pathname;
const FIXTURE = new URL("./fixtures/settings.json", import.meta.url).pathname;

function env(settings: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ND_SETTINGS: settings,
    CDK_DEFAULT_ACCOUNT: "123456789012",
    CDK_DEFAULT_REGION: "us-west-2",
    ND_WEB_DIST: tempWebDist(),
    ND_RUNTIME_BUNDLE: tempNdRuntimeBundle(),
    ...extra,
  };
}

const assemblies = new Map<string, CloudAssembly>();

// 同じ設定と環境変数の合成は 1 回だけ行って使い回す
function synth(settings: string, extra: Record<string, string> = {}): CloudAssembly {
  const key = JSON.stringify([settings, extra]);
  const known = assemblies.get(key);
  if (known) return known;
  const app = newApp();
  buildApp(app, env(settings, extra));
  const assembly = app.synth();
  assemblies.set(key, assembly);
  return assembly;
}

const stackNames = (assembly: CloudAssembly): string[] => assembly.stacks.map((s) => s.stackName).sort();

describe("buildApp", () => {
  it("見本の設定ではアプリのスタックだけ", () => {
    const assembly = synth(EXAMPLE);
    expect(stackNames(assembly)).toEqual(["acme-test-app"]);
  });

  it("使わなくなったキー（progress_db・network.vpc_cidr）を持つ設定も合成でき、読み飛ばした知らせを出す（#2730）", () => {
    const path = join(mkdtempSync(join(tmpdir(), "nd-retired-")), "settings.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(FIXTURE, "utf8")), network: { vpc_cidr: "10.80.0.0/16" }, progress_db: { max_acu: 2 } }));
    const notice = vi.spyOn(console, "error").mockImplementation(() => {});
    const assembly = synth(path);
    expect(stackNames(assembly)).toEqual(["acme-test-app", "acme-test-pipeline"]);
    const lines = notice.mock.calls.map(([line]) => String(line));
    notice.mockRestore();
    expect(lines).toEqual([expect.stringContaining("network は使わなくなった"), expect.stringContaining("progress_db は使わなくなった")]);
  });

  it("pipeline のある設定では 2 つのスタック", () => {
    const assembly = synth(FIXTURE);
    expect(stackNames(assembly)).toEqual(["acme-test-app", "acme-test-pipeline"]);
  });

  it("ND_STACKS=pipeline ではパイプラインのスタックだけ", () => {
    const assembly = synth(FIXTURE, { ND_STACKS: "pipeline" });
    expect(stackNames(assembly)).toEqual(["acme-test-pipeline"]);
  });

  it("ND_STACKS=app ではパイプラインのある設定でもアプリのスタックだけ", () => {
    const assembly = synth(FIXTURE, { ND_STACKS: "app" });
    expect(stackNames(assembly)).toEqual(["acme-test-app"]);
  });

  it("人の API とマシンの API の関数に、HEAD のサービスのバージョンとコミットの番号を渡す", () => {
    const assembly = synth(EXAMPLE);
    const functions = Object.values((assembly.stacks[0]!.template as { Resources: Record<string, { Properties?: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } } }> }).Resources);
    for (const name of ["acme-test-api-fn", "acme-test-machine-api"]) {
      expect(functions.find((r) => r.Properties?.FunctionName === name)!.Properties!.Environment!.Variables["SERVICE_VERSION"]).toMatch(/^\d{4}\.\d{2}\.\d{2}-\d{4}\+[0-9a-f]{12}$/);
    }
  });

  it("反映の準備が dev の番号を取れば、関数のサービスのバージョンをその番号にする（#3497）", () => {
    const { Resources } = synth(EXAMPLE, { ND_RELEASE_NUMBER: "13.0.1-dev.4" }).stacks[0]!.template as { Resources: Record<string, { Properties?: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } } }> };
    for (const name of ["acme-test-api-fn", "acme-test-machine-api"]) {
      expect(Object.values(Resources).find((r) => r.Properties?.FunctionName === name)!.Properties!.Environment!.Variables["SERVICE_VERSION"]).toMatch(/^13\.0\.1-dev\.4\+[0-9a-f]{12}$/);
    }
  });

  it("スタックは作り物のアカウントとリージョンへ向く", () => {
    const assembly = synth(EXAMPLE);
    const stack = assembly.stacks[0]!;
    expect(stack.environment).toMatchObject({ account: "123456789012", region: "us-west-2" });
  });

  it("pipeline の無い設定のアプリのスタックは、既定の qualifier で合成する", () => {
    const assembly = synth(EXAMPLE);
    const artifact = assembly.getStackByName("acme-test-app");
    expect(artifact.assumeRoleArn).toContain("cdk-hnb659fds-deploy-role-");
    expect(artifact.cloudFormationExecutionRoleArn).toContain("cdk-hnb659fds-cfn-exec-role-");
    expect(JSON.stringify(artifact.template)).not.toContain("PermissionsBoundary");
  });

  describe("pipeline のある設定のアプリのスタック", () => {
    const QUALIFIER = appQualifier({ prefix: "acme", environment: "test" });
    const BOUNDARY = ":policy/acme-test-app-boundary";

    it.each([{}, { ND_STACKS: "app" }] as Array<Record<string, string>>)(
      "アプリ専用の qualifier で合成し、すべてのロールが境界を持つ（%j）",
      (extra) => {
        const assembly = synth(FIXTURE, extra);
        const artifact = assembly.getStackByName("acme-test-app");
        expect(artifact.assumeRoleArn).toContain(`cdk-${QUALIFIER}-deploy-role-`);
        expect(artifact.cloudFormationExecutionRoleArn).toContain(`cdk-${QUALIFIER}-cfn-exec-role-`);
        expect(JSON.stringify(artifact.template)).not.toContain("hnb659fds");
        const roles = Object.values(artifact.template.Resources as Record<string, { Type: string; Properties?: Record<string, unknown> }>).filter(
          (r) => r.Type === "AWS::IAM::Role",
        );
        expect(roles.length).toBeGreaterThanOrEqual(6);
        for (const role of roles) expect(JSON.stringify(role.Properties?.PermissionsBoundary)).toContain(BOUNDARY);
      },
    );

    it("パイプラインのスタックは既定の qualifier のままで、境界を付けない", () => {
      const assembly = synth(FIXTURE);
      const artifact = assembly.getStackByName("acme-test-pipeline");
      expect(artifact.assumeRoleArn).toContain("cdk-hnb659fds-deploy-role-");
      expect(JSON.stringify(artifact.template)).not.toContain("PermissionsBoundary");
    });
  });

  it("pipeline の無い設定で ND_STACKS に pipeline があれば止める", () => {
    expect(() => buildApp(newApp(), env(EXAMPLE, { ND_STACKS: "pipeline" }))).toThrow(/pipeline/);
  });

  it("ND_STACKS に知らない名前があれば止める", () => {
    expect(() => buildApp(newApp(), env(FIXTURE, { ND_STACKS: "app,db" }))).toThrow(/ND_STACKS/);
  });

  it.each(["ND_SETTINGS", "CDK_DEFAULT_ACCOUNT", "CDK_DEFAULT_REGION"])("%s が無ければ止める", (name) => {
    const e = env(FIXTURE);
    delete e[name];
    expect(() => buildApp(newApp(), e)).toThrow(name);
  });

  it("設定のファイルが形に合わなければ止める", () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-app-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ prefix: "acme" }));
    expect(() => buildApp(newApp(), env(path))).toThrow(/environment/);
  });
});
