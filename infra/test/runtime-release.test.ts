import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as signData } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import type { AwsCli } from "../lib/deploy-guard.ts";
import { bundleDeployGuard } from "../lib/pipeline-stack.ts";
import { type ManifestParts, runtimeRelease } from "../lib/runtime-release.ts";
import { GUARD } from "./guard-support.ts";
import { BASE_SETTINGS, ND_RUNTIME_BUNDLE_VERSION, ND_RUNTIME_CONTAINER_CONTENT, newApp, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

const FAKE_ACCOUNT = "123456789012";

// nd ランタイムの配布物の署名（#700・#240）。aws と GitHub は偽で、署名の部品と検証は core の本物を通す

type Manifest = { version: string; sha256: string };
type Core = {
  signRuntimeManifest: ManifestParts["signRuntimeManifest"];
  verifyRuntimeManifest: (manifest: string, key: string) => Promise<Manifest | null>;
  derToRaw: ManifestParts["derToRaw"];
  fingerprintOf: (jwk: unknown) => Promise<string>;
};
// infra は core を import しない決まりなので、部品をパスで読む
const load = async (file: string): Promise<Partial<Core>> => (await import(new URL(`../../packages/core/src/auth/${file}`, import.meta.url).href)) as Partial<Core>;

const MANIFEST: Manifest = { version: "0.5.0", sha256: "ab".repeat(32) };
const TEMPLATE = { Parameters: { RuntimeRelease: {} }, Metadata: { NdRuntime: MANIFEST } };
const PROTECTED = [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "pull_request", parameters: {} }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "check" }] } }];

describe("反映のステージの、nd ランタイムの配布物の署名", () => {
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  let core: Core;
  beforeAll(async () => {
    core = { ...(await load("response-signature.ts")), ...(await load("runtime-manifest.ts")), ...(await load("dpop.ts")) } as Core;
  });

  type Over = { template?: unknown; current?: string; outputs?: boolean; fail?: string; rules?: unknown; status?: number[]; signWith?: typeof key };
  async function run(over: Over = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const requests: string[] = [];
    const waits: number[] = [];
    const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
    const aws: AwsCli = async (args) => {
      const command = args[1] ?? "";
      calls.push(command);
      if (command === over.fail) return { status: 254, stdout: "", stderr: "An error occurred (AccessDeniedException) when calling" };
      if (command === "assume-role") return ok({ Credentials: { AccessKeyId: "x", SecretAccessKey: "x", SessionToken: "x" } });
      if (command === "describe-stacks") {
        const outputs = over.outputs === false ? [] : [{ OutputKey: "DistributionKeyArn", OutputValue: `arn:aws:kms:us-west-2:${FAKE_ACCOUNT}:key/distribution` }];
        return ok({ Stacks: [{ Parameters: [{ ParameterKey: "RuntimeRelease", ParameterValue: over.current ?? "" }], Outputs: outputs }] });
      }
      const signing = over.signWith ?? key;
      if (command === "get-public-key") return ok({ PublicKey: signing.publicKey.export({ format: "der", type: "spki" }).toString("base64") });
      const message = readFileSync(args[args.indexOf("--message") + 1]!.replace("fileb://", ""));
      return ok({ Signature: signData("sha256", message, signing.privateKey).toString("base64") });
    };
    const statuses = [...(over.status ?? [200])];
    const value = await runtimeRelease(GUARD, over.template ?? TEMPLATE, core, {
      aws,
      fetch: async (url) => {
        requests.push(String(url));
        const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
        return new Response(JSON.stringify(over.rules ?? PROTECTED), { status });
      },
      sleep: async (ms) => waits.push(ms),
      log: (line) => logs.push(line),
    });
    return { value, calls, log: logs.join("\n"), requests, waits };
  }

  it("起点のブランチの保護を確かめてから、版と SHA-256 に配布キーで署名し、nd ランタイムの検証が受ける", async () => {
    const { value, requests } = await run();
    expect(requests).toEqual(["https://api.github.com/repos/example-org/example-app/rules/branches/main?per_page=100"]);
    const [version, manifest] = value.split(",");
    expect(version).toBe("0.5.0");
    expect(await core.verifyRuntimeManifest(manifest!, await core.fingerprintOf(key.publicKey.export({ format: "jwk" })))).toEqual(MANIFEST);
    expect(value).toMatch(/^[A-Za-z0-9_.,-]+$/);
  });

  it.each([
    ["保護が無い", []],
    ["Pull Request が必須でない", PROTECTED.filter((r) => r.type !== "pull_request")],
    ["必須の CI が無い", PROTECTED.filter((r) => r.type !== "required_status_checks")],
    ["必須の CI の一覧が空", PROTECTED.map((r) => (r.type === "required_status_checks" ? { type: r.type, parameters: { required_status_checks: [] } } : r))],
    ["強制 push を禁じていない", PROTECTED.filter((r) => r.type !== "non_fast_forward")],
  ])("起点のブランチの%sときは、署名せずに反映を続ける", async (_, rules) => {
    const { value, calls, log } = await run({ rules });
    expect(value).toBe("");
    expect(calls).not.toContain("sign");
    expect(log).toContain("警告: nd ランタイムの配布物に署名しない（起点のブランチの保護に");
  });

  it("保護を読めなければ間を空けて試し直し、読めないままなら署名しない", async () => {
    expect(await run({ status: [403, 200] })).toMatchObject({ value: expect.stringMatching(/^0\.5\.0,/), waits: [2_000] });
    const never = await run({ status: [404] });
    expect(never.value).toBe("");
    expect(never.requests).toHaveLength(4);
    expect(never.calls).not.toContain("sign");
  });

  it("同じ中身に署名済みなら、その値を保つ。中身が変われば署名し直す", async () => {
    const withContainer = { ...MANIFEST, container: { version: "0.5.1", sha256: "ef".repeat(32), protocol: 1 } };
    const { value: signed } = await run({ template: { ...TEMPLATE, Metadata: { NdRuntime: withContainer } } });
    expect(await core.verifyRuntimeManifest(signed.split(",")[1]!, await core.fingerprintOf(key.publicKey.export({ format: "jwk" })))).toEqual(withContainer);
    // コンテナの部分だけが変わっても署名し直す
    const moved = await run({ current: signed, template: { ...TEMPLATE, Metadata: { NdRuntime: { ...withContainer, container: { ...withContainer.container, sha256: "aa".repeat(32) } } } } });
    expect(moved.calls).toContain("sign");

    const { value: current } = await run();
    expect(await run({ current, status: [403] })).toMatchObject({ value: current, requests: [] });
    const changed = await run({ current, template: { ...TEMPLATE, Metadata: { NdRuntime: { ...MANIFEST, sha256: "cd".repeat(32) } } } });
    expect(changed.value).not.toBe(current);
    expect(changed.calls).toContain("sign");
  });

  it("配布キーを替えた後は、同じ中身でも新しい配布キーで署名し直す", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { value: current } = await run({ signWith: other });
    const after = await run({ current });
    expect(after.value).not.toBe(current);
    expect(after.calls).toContain("sign");
    expect(await core.verifyRuntimeManifest(after.value.split(",")[1]!, await core.fingerprintOf(key.publicKey.export({ format: "jwk" })))).toEqual(MANIFEST);
  });

  it.each<[string, Over]>([
    ["テンプレートがマニフェストを受けない（前の版へ戻す）", { template: { Parameters: {} } }],
    ["配布キーがまだ無い（鍵を作る最初の反映）", { outputs: false }],
    ["署名できない", { fail: "sign" }],
    ["今の値を読めない", { fail: "describe-stacks" }],
  ])("%s ときは、空で反映を続ける", async (_, over) => {
    expect((await run(over)).value).toBe("");
  });
});

it("束ねた検査に、配布物の署名の命令がある", () => {
  const dir = mkdtempSync(join(tmpdir(), "nd-release-"));
  writeFileSync(join(dir, "guard.mjs"), brotliDecompressSync(Buffer.from(bundleDeployGuard(), "base64")));
  writeFileSync(join(dir, "acme-test-app.template.json"), "{}");
  const result = spawnSync(process.execPath, [join(dir, "guard.mjs"), dir, "runtime-release"], { encoding: "utf8", env: { ND_GUARD_CONFIG: JSON.stringify(GUARD) } });
  expect(result).toMatchObject({ status: 0, stdout: "" });
  expect(result.stderr).toContain("署名しない");
});

describe("アプリのスタック", () => {
  const build = (settings: typeof BASE_SETTINGS) =>
    Template.fromStack(new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() }));
  const envOf = (template: Template, name: string) =>
    (Object.values(resources(template)).find((r) => r.Properties?.["FunctionName"] === name)!.Properties!["Environment"] as { Variables: Record<string, unknown> }).Variables;

  it("配る版と SHA-256 をテンプレートに書き、マシンの API へマニフェストを、api-fn へ版だけを渡す", () => {
    const template = build(PIPELINE_SETTINGS);
    const machine = envOf(template, "acme-test-machine-api");
    const { Metadata: metadata, Parameters: parameters } = template.toJSON();
    // コンテナの部分の版と SHA-256 と取り決めの版も、束ねたファイルの 1 行目から読んで載せる（#1765）
    expect(metadata.NdRuntime).toEqual({ version: ND_RUNTIME_BUNDLE_VERSION, sha256: machine["ND_RUNTIME_SHA256"], container: { version: "2026.1216.2231", sha256: createHash("sha256").update(ND_RUNTIME_CONTAINER_CONTENT).digest("hex"), protocol: 1 } });
    expect(parameters.RuntimeRelease).toMatchObject({ Type: "String", Default: "" });
    expect(machine["ND_RUNTIME_RELEASE"]).toEqual({ Ref: "RuntimeRelease" });
    expect(envOf(template, "acme-test-api-fn")["ND_RUNTIME_RELEASE"]).toEqual({ "Fn::Select": [0, { "Fn::Split": [",", { Ref: "RuntimeRelease" }] }] });
  });

  it("バージョンの入っていない配布物は、合成で投げる", () => {
    const ndRuntimeBundlePath = tempNdRuntimeBundle("export const main = () => 0;\n");
    expect(() => new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: BASE_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath })).toThrow(/バージョンが無い/);
  });

  it("反映のパイプラインが無い設置は、マニフェストを受けない", () => {
    expect(JSON.stringify(build(BASE_SETTINGS).toJSON())).not.toContain("RuntimeRelease");
  });
});
