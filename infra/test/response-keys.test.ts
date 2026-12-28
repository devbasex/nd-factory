import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign as signData } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Settings } from "@nd-factory/contracts/settings";
import type { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { bundleDeployGuard } from "../lib/pipeline-stack.ts";
import { MAX_CHAIN_BYTES, mainChain, withinLimit } from "../lib/response-key-chain.ts";
import { GUARD } from "./guard-support.ts";
import { BASE_SETTINGS, newApp, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist, untaggedResources } from "./support.ts";

function build(settings: Settings, app: App = newApp()) {
  const stack = new AppStack(app, "acme-test-app", { env: TEST_ENV, settings, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
  return { stack, template: Template.fromStack(stack) };
}

const DEPLOY_ROLE = { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":iam::123456789012:role/acme-test-deploy-us-west-2"]] };
const CALLER = { StringEquals: { "kms:CallerAccount": "123456789012" }, ArnEquals: { "aws:PrincipalArn": DEPLOY_ROLE } };

type Statement = { Effect: string; Action: string | string[]; Principal?: unknown; Resource: unknown; Condition?: unknown };

describe("応答の署名の鍵（反映のパイプラインがある設置）", () => {
  let built: ReturnType<typeof build>;
  beforeAll(() => {
    built = build(PIPELINE_SETTINGS);
  });
  const all = () => Object.entries(resources(built.template));
  const key = (prefix: string) => all().find(([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith(prefix))!;
  const keyStatements = (prefix: string) => (key(prefix)[1].Properties!["KeyPolicy"] as { Statement: Statement[] }).Statement;
  const fnOf = (name: string) => all().find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === name)!;
  const envOf = (name: string) => (fnOf(name)[1].Properties!["Environment"] as { Variables: Record<string, unknown> }).Variables;

  it("配布キーと応答キーは P-256 の署名の鍵で、スタックを消しても残り、タグが付く", () => {
    for (const prefix of ["DistributionKey", "ResponseKey"]) {
      expect(key(prefix)[1]).toMatchObject({
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: { KeySpec: "ECC_NIST_P256", KeyUsage: "SIGN_VERIFY" },
      });
    }
    expect(untaggedResources(built.stack, PIPELINE_SETTINGS)).toEqual([]);
  });

  // 論理 ID が変わると鍵が作り直され、固定したマシンがすべて登録のやり直しになる
  it("鍵の論理 ID を変えない", () => {
    expect([key("DistributionKey")[0], key("ResponseKey")[0]]).toMatchInlineSnapshot(`
      [
        "DistributionKey9ED16CB8",
        "ResponseKey15300F86",
      ]
    `);
  });

  it("配布キーで署名できるのは反映のステージの役割だけで、ほかの主体の署名を拒む", () => {
    const [root, ...rest] = keyStatements("DistributionKey");
    expect(root).toMatchObject({ Effect: "Allow", Action: "kms:*", Principal: { AWS: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":iam::123456789012:root"]] } } });
    expect(rest).toEqual([
      { Effect: "Allow", Action: ["kms:Sign", "kms:GetPublicKey"], Principal: { AWS: "*" }, Resource: "*", Condition: CALLER },
      { Effect: "Deny", Action: "kms:Sign", Principal: { AWS: "*" }, Resource: "*", Condition: { ArnNotEquals: { "aws:PrincipalArn": DEPLOY_ROLE } } },
    ]);
  });

  it("反映のステージの役割は、応答キーの公開鍵だけを読める", () => {
    expect(keyStatements("ResponseKey").slice(1)).toEqual([
      { Effect: "Allow", Action: "kms:GetPublicKey", Principal: { AWS: "*" }, Resource: "*", Condition: CALLER },
    ]);
  });

  it("ロールの方針で署名を許すのは、マシンの API の関数と受け取りの関数へ、応答キーだけ。配布キーを指すロールの方針は無い", () => {
    const signing = all().flatMap(([, r]) =>
      r.Type !== "AWS::IAM::Policy"
        ? []
        : (r.Properties!["PolicyDocument"] as { Statement: Statement[] }).Statement.filter((s) => [s.Action].flat().some((a) => /^kms:(Sign|GetPublicKey|\*)/.test(a))).map((s) => ({ s, roles: r.Properties!["Roles"] })),
    );
    const roleOf = (name: string) => (fnOf(name)[1].Properties!["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const sign = { Effect: "Allow", Action: ["kms:Sign", "kms:GetPublicKey"], Resource: { "Fn::GetAtt": [key("ResponseKey")[0], "Arn"] } };
    expect(signing).toEqual([
      { s: sign, roles: [{ Ref: roleOf("acme-test-machine-api") }] },
      { s: sign, roles: [{ Ref: roleOf("acme-test-secret-intake") }] },
    ]);
    const policies = JSON.stringify(all().filter(([, r]) => r.Type.startsWith("AWS::IAM::")));
    expect(policies).not.toContain(key("DistributionKey")[0]);
  });

  it("証明のパラメーターの既定は空で、マシンの API と受け取りの関数へ鍵と証明を、api-fn へ証明だけを渡し、ほかの関数へ渡さない", () => {
    expect(built.template.toJSON().Parameters.ResponseKeyChain).toMatchObject({ Type: "String", Default: "" });
    // 切り替えの宣言は環境変数に入れず、先頭の応答キーの証明だけを渡す
    const certificate = { "Fn::Select": [0, { "Fn::Split": [",", { Ref: "ResponseKeyChain" }] }] };
    expect(envOf("acme-test-machine-api")).toMatchObject({
      RESPONSE_KEY_ARN: { "Fn::GetAtt": [key("ResponseKey")[0], "Arn"] },
      RESPONSE_KEY_CHAIN: certificate,
    });
    expect(envOf("acme-test-secret-intake")).toMatchObject({ RESPONSE_KEY_ARN: { "Fn::GetAtt": [key("ResponseKey")[0], "Arn"] }, RESPONSE_KEY_CHAIN: certificate });
    expect(envOf("acme-test-api-fn")["RESPONSE_KEY_CHAIN"]).toEqual(certificate);
    expect(envOf("acme-test-api-fn")).not.toHaveProperty("RESPONSE_KEY_ARN");
    expect(envOf("acme-test-api-fn")).not.toHaveProperty("RESPONSE_CHAIN_BUCKET");
    const given = all().filter(([, r]) => r.Type === "AWS::Lambda::Function" && JSON.stringify(r.Properties?.["Environment"] ?? {}).includes("RESPONSE_KEY_"));
    expect(given.map(([, r]) => r.Properties!["FunctionName"]).sort()).toEqual(["acme-test-api-fn", "acme-test-machine-api", "acme-test-secret-intake"]);
  });
  it("切り替えの宣言はパラメーターの値ごと配信の置き場へ置き、マシンの API と受け取りの関数だけが、置いた後に読む", () => {
    const deployments = all().filter(([id, r]) => r.Type === "Custom::CDKBucketDeployment" && id.startsWith("ResponseChainDeployment"));
    expect(deployments).toHaveLength(1);
    const [deploymentId, deployment] = deployments[0]!;
    expect(deployment.Properties).toMatchObject({ Prune: false, SourceMarkers: [expect.objectContaining({ ["<<marker:0xbaba:0>>"]: { Ref: "ResponseKeyChain" } })] });
    for (const name of ["acme-test-machine-api", "acme-test-secret-intake"]) {
      expect(envOf(name)["RESPONSE_CHAIN_BUCKET"]).toBeDefined();
      expect(fnOf(name)[1].DependsOn).toContain(deploymentId);
    }
    const reads = all().flatMap(([, r]) =>
      r.Type !== "AWS::IAM::Policy" ? [] : (r.Properties!["PolicyDocument"] as { Statement: Statement[] }).Statement.filter((st) => JSON.stringify(st.Resource ?? "").includes("nd-response-chain.txt")),
    );
    expect(reads.map((st) => st.Action)).toEqual(["s3:GetObject", "s3:GetObject"]);
  });

  it("世代 1 は前の世代の鍵と出力を持たない", () => {
    expect(all().flatMap(([id, r]) => (r.Type === "AWS::KMS::Key" && /^(Distribution|Response)Key/.test(id) ? [id.replace(/[0-9A-F]{8}$/, "")] : []))).toEqual(["DistributionKey", "ResponseKey"]);
    expect(built.template.toJSON().Outputs).not.toHaveProperty("PreviousDistributionKeyArn");
  });
});

describe("配布キーの世代を上げた設置", () => {
  const generation = (n: number) => build({ ...PIPELINE_SETTINGS, pipeline: { ...PIPELINE_SETTINGS.pipeline!, distribution_key_generation: n } }).template.toJSON() as {
    Resources: Record<string, { Type: string; Properties?: { KeyPolicy?: { Statement: Statement[] } } }>;
    Outputs: Record<string, { Value: unknown }>;
  };

  it("今の世代と前の世代の鍵を持ち、世代 1 の論理 ID を変えない。どちらも反映のステージの役割だけが署名できる", () => {
    const json = generation(2);
    const keys = Object.entries(json.Resources).filter(([id, r]) => r.Type === "AWS::KMS::Key" && /^(Distribution|Response)Key/.test(id));
    const current = keys.find(([id]) => /^DistributionKey2[0-9A-F]{8}$/.test(id))![0];
    expect(keys.map(([id]) => id).sort()).toEqual([current, "DistributionKey9ED16CB8", "ResponseKey15300F86"].sort());
    for (const id of [current, "DistributionKey9ED16CB8"]) {
      expect(keys.find(([k]) => k === id)![1].Properties!.KeyPolicy!.Statement.slice(1).map((st) => st.Effect)).toEqual(["Allow", "Deny"]);
    }
    expect(json.Outputs["DistributionKeyArn"]!.Value).toEqual({ "Fn::GetAtt": [current, "Arn"] });
    expect(json.Outputs["PreviousDistributionKeyArn"]!.Value).toEqual({ "Fn::GetAtt": ["DistributionKey9ED16CB8", "Arn"] });
  });

  it("3 へ上げると、世代 1 の鍵はスタックから外れる（鍵そのものは残す設定で消えない）", () => {
    const ids = Object.entries(generation(3).Resources).flatMap(([id, r]) => (r.Type === "AWS::KMS::Key" && /^(Distribution|Response)Key/.test(id) ? [id.replace(/[0-9A-F]{8}$/, "")] : []));
    expect(ids.sort()).toEqual([...[2, 3].map((n) => `DistributionKey${n}`), "ResponseKey"]);
  });
});

it("反映のパイプラインが無い設置は、鍵・パラメーター・環境変数・宣言の置き場を持たない", () => {
  const text = JSON.stringify(build(BASE_SETTINGS).template.toJSON());
  for (const part of ["DistributionKey", "ResponseKey", "RESPONSE_KEY_", "RESPONSE_CHAIN_", "ResponseChainDeployment"]) expect(text).not.toContain(part);
});

describe("反映のステージの、応答キーの証明", () => {
  // 束ねた本物のコードを、作り物の aws コマンドで打つ
  const keys = {
    "key/distribution": generateKeyPairSync("ec", { namedCurve: "P-256" }),
    "key/previous": generateKeyPairSync("ec", { namedCurve: "P-256" }),
    "key/response": generateKeyPairSync("ec", { namedCurve: "P-256" }),
  };
  const arn = (id: string) => `arn:aws:kms:us-west-2:123456789012:${id}`;
  let guard: string;
  beforeAll(() => {
    guard = join(mkdtempSync(join(tmpdir(), "nd-chain-bundle-")), "guard.mjs");
    writeFileSync(guard, brotliDecompressSync(Buffer.from(bundleDeployGuard(), "base64")));
  });

  type Over = { chain?: string; outputs?: boolean; previous?: boolean; parameter?: boolean; stack?: "missing" | "denied"; fail?: string; signWith?: keyof typeof keys; distribution?: keyof typeof keys };
  function run(over: Over = {}) {
    const work = mkdtempSync(join(tmpdir(), "nd-chain-run-"));
    const dir = join(work, "cdk.out");
    mkdirSync(dir);
    writeFileSync(join(dir, "acme-test-app.template.json"), JSON.stringify({ Parameters: over.parameter === false ? {} : { ResponseKeyChain: {} } }));
    const stack = {
      Stacks: [
        {
          Parameters: over.chain === undefined ? [] : [{ ParameterKey: "ResponseKeyChain", ParameterValue: over.chain }],
          Outputs: over.outputs === false ? [] : [
            { OutputKey: "DistributionKeyArn", OutputValue: arn(over.distribution ?? "key/distribution") },
            { OutputKey: "ResponseKeyArn", OutputValue: arn("key/response") },
            ...(over.previous === true ? [{ OutputKey: "PreviousDistributionKeyArn", OutputValue: arn("key/previous") }] : []),
          ],
        },
      ],
    };
    const spki = Object.fromEntries(Object.entries(keys).map(([id, k]) => [arn(id), k.publicKey.export({ format: "der", type: "spki" }).toString("base64")]));
    // 署名する鍵は、要求の鍵の ID で選ぶ。signWith があれば、どの鍵の ID でもその鍵で署名する（合わない署名を作る）
    const pkcs8 = Object.fromEntries(Object.entries(keys).map(([id, k]) => [arn(id), (over.signWith === undefined ? k : keys[over.signWith]).privateKey.export({ format: "pem", type: "pkcs8" })]));
    const state = { stack, spki, pkcs8, mode: over.stack, fail: over.fail };
    writeFileSync(join(work, "state.json"), JSON.stringify(state));
    const aws = join(work, "aws");
    writeFileSync(
      aws,
      `#!${process.execPath}
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(work, "state.json"))}, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(work, "calls"))}, a.slice(0, 2).join(" ") + " " + (a[a.indexOf("--key-id") + 1] ?? "") + "\\n");
const die = (m) => { console.error(m); process.exit(254); };
const out = (v) => console.log(JSON.stringify(v));
if (a[1] === s.fail) die("An error occurred (AccessDeniedException) when calling");
if (a[1] === "assume-role") out({ Credentials: { AccessKeyId: "x", SecretAccessKey: "x", SessionToken: "x" } });
if (a[1] === "describe-stacks") {
  if (s.mode === "missing") die("An error occurred (ValidationError) when calling: Stack with id x does not exist");
  if (s.mode === "denied") die("An error occurred (AccessDenied) when calling");
  out(s.stack);
}
const keyId = a[a.indexOf("--key-id") + 1];
if (a[1] === "get-public-key") out({ PublicKey: s.spki[keyId] });
if (a[1] === "sign") out({ Signature: require("node:crypto").sign("sha256", fs.readFileSync(a[a.indexOf("--message") + 1].replace("fileb://", "")), s.pkcs8[keyId]).toString("base64") });
`,
    );
    chmodSync(aws, 0o755);
    const result = spawnSync(process.execPath, [guard, dir, "response-key-chain"], {
      encoding: "utf8",
      env: { PATH: `${work}${delimiter}${process.env["PATH"]}`, ND_GUARD_CONFIG: JSON.stringify(GUARD), TMPDIR: work },
    });
    let calls: string[] = [];
    try {
      calls = readFileSync(join(work, "calls"), "utf8").trim().split("\n");
    } catch {
      // aws を 1 度も呼んでいない
    }
    return { ...result, calls };
  }

  type Core = {
    createResponseSigner: (deps: unknown) => (response: unknown) => Promise<Record<string, string>>;
    verifyResponse: (response: unknown, trust: null, nowMs: number) => Promise<{ ok: boolean }>;
  };

  it("作った証明で API が署名した応答を、nd ランタイムの検証が受ける。期限は 1 年", async () => {
    const { status, stdout, calls } = run();
    expect(status).toBe(0);
    const claims = JSON.parse(Buffer.from(stdout.split(".")[1]!, "base64url").toString()) as { exp: number };
    expect(Math.abs(claims.exp - (Date.now() / 1000 + 365 * 86_400))).toBeLessThan(60);
    // 配布キーで署名し、応答キーは公開鍵を読むだけ
    expect(calls.filter((c) => c.startsWith("kms"))).toEqual([
      `kms get-public-key ${arn("key/distribution")}`,
      `kms get-public-key ${arn("key/response")}`,
      `kms sign ${arn("key/distribution")}`,
    ]);

    // infra は core を import しない決まりなので、実際の検証の部品をパスで読む
    const core = (await import(new URL("../../packages/core/src/auth/response-signature.ts", import.meta.url).href)) as Core;
    const { privateKey, publicKey } = keys["key/response"];
    const signer = core.createResponseSigner({
      chain: stdout,
      clock: { epochMs: () => Date.now() },
      responseKey: async () => ({
        jwk: publicKey.export({ format: "jwk" }),
        sign: async (data: Uint8Array) => new Uint8Array(signData("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" })),
      }),
    });
    const response = { url: "https://api.example.com/v1/machine", requestNonce: "n", status: 200, body: new TextEncoder().encode("{}") };
    const headers = await signer({ ...response, header: () => null });
    const verdict = await core.verifyResponse({ ...response, header: (name: string) => headers[name] ?? null }, null, Date.now());
    expect(verdict).toMatchObject({ ok: true });
  });

  it("証明は反映のたびに作り直す", () => {
    const { stdout: current } = run();
    const { stdout } = run({ chain: current });
    expect(stdout).not.toBe(current);
    expect(stdout.split(".")).toHaveLength(3);
  });

  it.each<[string, Over]>([
    ["スタックがまだ無い", { stack: "missing" }],
    ["鍵がまだ無い（鍵を作る最初の反映）", { outputs: false }],
    ["テンプレートが証明を受けない（署名を知らない版へ戻す）", { parameter: false, chain: "old.chain.value" }],
    ["始める前に、公開鍵を読めない", { fail: "get-public-key" }],
    ["始める前に、署名できない", { fail: "sign" }],
    ["始める前に、署名が配布キーと合わない", { signWith: "key/response" }],
  ])("%s ときは、空（署名なし）で反映を続ける", (_, over) => {
    expect(run(over)).toMatchObject({ status: 0, stdout: "" });
  });

  it("始めた後に作れないときは、今の証明を保って反映を続け、警告を出す", () => {
    const result = run({ chain: "old.chain.value", fail: "sign" });
    expect(result).toMatchObject({ status: 0, stdout: "old.chain.value" });
    expect(result.stderr).toContain("警告: 応答キーの証明を作れない");
  });

  // infra は core を import しない決まりなので、実際の検証の部品をパスで読む
  const verifyWith = async (chain: string, trust: { key: string } | null) => {
    const core = (await import(new URL("../../packages/core/src/auth/response-signature.ts", import.meta.url).href)) as Core & { fingerprintOf: (jwk: unknown) => Promise<string> };
    const { privateKey, publicKey } = keys["key/response"];
    const [certificate, ...declarations] = chain.split(",");
    const signer = core.createResponseSigner({
      chain: certificate,
      declarations: async () => declarations.join(","),
      clock: { epochMs: () => Date.now() },
      responseKey: async () => ({
        jwk: publicKey.export({ format: "jwk" }),
        sign: async (data: Uint8Array) => new Uint8Array(signData("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" })),
      }),
    });
    const response = { url: "https://api.example.com/v1/machine", requestNonce: "n", status: 200, body: new TextEncoder().encode("{}") };
    const headers = await signer({ ...response, header: () => null });
    return await (core.verifyResponse as (r: unknown, t: unknown, n: number) => Promise<unknown>)({ ...response, header: (name: string) => headers[name] ?? null }, trust, Date.now());
  };
  const fingerprint = async (id: keyof typeof keys) => {
    const core = (await import(new URL("../../packages/core/src/auth/response-signature.ts", import.meta.url).href)) as { fingerprintOf: (jwk: unknown) => Promise<string> };
    return await core.fingerprintOf(keys[id].publicKey.export({ format: "jwk" }));
  };

  it("配布キーの世代が替わったら、前の鍵と今の鍵で宣言を作って積み、前の鍵を固定したマシンが登録し直さずに受ける", async () => {
    const { stdout: before } = run({ distribution: "key/previous" });
    const { status, stdout, stderr } = run({ chain: before, previous: true });
    expect(status).toBe(0);
    expect(stderr).toContain("配布キー: 前の世代の鍵から今の世代の鍵へ切り替えの宣言を作った（積んだ宣言 1 組）");
    expect(stdout.split(",")).toHaveLength(3);
    const [previousKey, currentKey] = [await fingerprint("key/previous"), await fingerprint("key/distribution")];
    expect(await verifyWith(stdout, { key: previousKey })).toMatchObject({ ok: true, trust: { key: currentKey, previous: { key: previousKey } } });
    // 次の反映は宣言を引き継ぎ、作り直さない
    const next = run({ chain: stdout, previous: true });
    expect(next.stdout.split(",").slice(1)).toEqual(stdout.split(",").slice(1));
    expect(next.stderr).not.toContain("切り替えの宣言を作った");
  });

  it("前の世代の鍵が分からないか合わないときは、今の値を保って反映を続け、警告を出す", () => {
    const { stdout: before } = run({ distribution: "key/response" });
    for (const over of [{}, { previous: true }]) {
      const result = run({ chain: before, ...over });
      expect(result).toMatchObject({ status: 0, stdout: before });
      expect(result.stderr).toContain("警告: 応答キーの証明を作れない（今の証明に署名した配布キーが、今の世代の鍵とも前の世代の鍵とも合わない");
    }
  });

  it("宣言は上限のバイト数に収まるまで、古い組から外す", () => {
    const pair = ["a".repeat(420), "b".repeat(420)];
    const five = Array.from({ length: 5 }, () => pair).flat();
    const { kept, dropped } = withinLimit(five, 450);
    expect(dropped).toBe(1);
    expect(kept).toHaveLength(8);
    expect([450, ...kept.map((d) => d.length + 1)].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_CHAIN_BYTES);
    expect(withinLimit(pair, 450)).toEqual({ kept: pair, dropped: 0 });
  });

  it("検査へ渡す値が無ければ、AWS を呼ばずに反映を止める", async () => {
    const aws = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { argv } = process;
    process.argv = ["node", "guard.mjs", "cdk.out"];
    vi.stubEnv("ND_GUARD_CONFIG", "");
    try {
      await mainChain({ certifyKey: vi.fn(), declareSwitch: vi.fn(), distributionKeyOf: vi.fn(), fingerprintOf: vi.fn(), derToRaw: vi.fn() }, aws);
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith("反映しない: 環境変数 ND_GUARD_CONFIG が無い");
      expect(aws).not.toHaveBeenCalled();
    } finally {
      process.argv = argv;
      process.exitCode = 0;
      vi.unstubAllEnvs();
      error.mockRestore();
    }
  });

  it("今の証明を読めないときは、署名を外さないよう反映を止める", () => {
    expect(run({ chain: "old.chain.value", stack: "denied" })).toMatchObject({ status: 1, stdout: "" });
  });
});
