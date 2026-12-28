import { generateKeyPairSync, type JsonWebKey, sign as signData } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { type ReleaseDraft, releaseManifestSchema } from "@nd-factory/contracts/release-manifest";
import { dirname, join } from "node:path";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import type { AwsCli } from "../lib/deploy-guard.ts";
import { claimSequence } from "../lib/release-claim.ts";
import { contentDigest } from "../lib/release-draft.ts";
import { releaseManifest, type ReleaseManifestParts } from "../lib/release-manifest.ts";
import { releaseStore } from "../lib/release-store.ts";
import { newAppStack } from "./app-stack/support.ts";
import { GUARD, limitedUntil } from "./guard-support.ts";
import { BASE_SETTINGS, newApp, PIPELINE_SETTINGS, TEST_ENV, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// Release Manifest と通し番号（docs/nd-factory/release-channels.md）。aws と GitHub は偽で、署名の部品は core の本物を通す

const BUCKET = "amzn-s3-demo-bucket";
const REPOSITORY = "public.ecr.aws/example/nd-session";
const DIGEST = `sha256:${"9".repeat(64)}`;
const PROTECTED = [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "check" }] } }];
const claimOf = (n: number) => ({ number: "2026.12.28-0524", commit: String(n).repeat(40), created_at: "2026-12-28T05:24:00.000Z" });
const template = (draft: ReleaseDraft) => ({ Parameters: { ReleaseChannelDev: {} }, Metadata: { ReleaseDraft: draft } });

const synth = (settings: typeof BASE_SETTINGS, bundle?: string): { Metadata: { ReleaseDraft: ReleaseDraft }; Parameters: Record<string, unknown>; Resources: Record<string, unknown> } =>
  Template.fromStack(
    new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle(bundle), sessionImage: `${REPOSITORY}:0123456789ab@${DIGEST}` }),
  ).toJSON() as never;

type Core = ReleaseManifestParts;
// infra は core を import しない決まりなので、部品をパスで読む
const load = async (file: string) => (await import(new URL(`../../packages/core/src/auth/${file}`, import.meta.url).href)) as Partial<Core>;

let core: Core;
let draft: ReleaseDraft;
beforeAll(async () => {
  core = { ...(await load("response-signature.ts")), ...(await load("release-manifest.ts")), ...(await load("dpop.ts")) } as Core;
  draft = synth(PIPELINE_SETTINGS).Metadata.ReleaseDraft;
});

// S3・CloudFormation・KMS の代わり。S3 は、条件を付けた書き込みだけを、同じ名前があるときに断る
function world() {
  const objects = new Map<string, string>();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const state = { channel: "", signing: key, failing: "", now: Date.parse("2026-12-28T04:46:00Z"), refused: (_now: number): Response | null => null };
  const logs: string[] = [];
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const refused = (code: string) => ({ status: 254, stdout: "", stderr: `An error occurred (${code}) when calling the operation` });
  const aws: AwsCli = async (args) => {
    const value = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[1] === state.failing) return refused("AccessDeniedException");
    switch (args[1]) {
      case "assume-role":
        return ok({ Credentials: { AccessKeyId: "x", SecretAccessKey: "x", SessionToken: "x" } });
      case "describe-stacks":
        return ok({
          Stacks: [{
            Parameters: [{ ParameterKey: "ReleaseChannelDev", ParameterValue: state.channel }],
            Outputs: [{ OutputKey: "WebBucketName", OutputValue: BUCKET }, { OutputKey: "DistributionKeyArn", OutputValue: `arn:aws:kms:${TEST_ENV.region}:${TEST_ENV.account}:key/distribution` }],
          }],
        });
      case "get-public-key":
        return ok({ PublicKey: state.signing.publicKey.export({ format: "der", type: "spki" }).toString("base64") });
      case "sign":
        return ok({ Signature: signData("sha256", readFileSync(value("--message").replace("fileb://", "")), state.signing.privateKey).toString("base64") });
      case "list-objects-v2":
        return ok([...objects.keys()].filter((name) => name.startsWith(value("--prefix"))));
      case "get-object":
        if (!objects.has(value("--key"))) return refused("NoSuchKey");
        writeFileSync(args[args.indexOf("--key") + 2]!, objects.get(value("--key"))!);
        return ok({});
      case "put-object":
        if (args.includes("--if-none-match") && objects.has(value("--key"))) return refused("PreconditionFailed");
        objects.set(value("--key"), readFileSync(value("--body"), "utf8"));
        return ok({});
      default:
        throw new Error(`知らない命令: ${args.slice(0, 2).join(" ")}`);
    }
  };
  const store = releaseStore({ bucket: BUCKET, account: "123456789012", region: "us-west-2" }, aws);
  const claim = (n = 1) => claimSequence(store, claimOf(n));
  const make = (sequence: number | string, given = draft) =>
    releaseManifest(GUARD, template(given), String(sequence), core, { aws, fetch: async () => state.refused(state.now) ?? Response.json(PROTECTED), sleep: async (ms) => { state.now += ms; }, log: (line) => logs.push(line) });
  return {
    objects, state, logs, claim, make,
    /** 反映 1 回。cdk deploy が失敗すれば、CloudFormation はパラメーターを前の値へ戻す */
    async deploy({ given = draft, deployFails = false } = {}) {
      const sequence = await claim();
      const channel = await make(sequence, given);
      if (!deployFails) state.channel = channel;
      return sequence;
    },
    async manifest(sequence: number | string) {
      const jwk = state.signing.publicKey.export({ format: "jwk" }) as JsonWebKey;
      return releaseManifestSchema.parse(await core.openReleaseManifest(objects.get(`releases/${sequence}.jws`)!, [await core.fingerprintOf(jwk)]));
    },
  };
}

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});

describe("通し番号", () => {
  it("2 つの反映が重なっても、同じ番号が 2 つできず、先に取った印を書き換えない", async () => {
    expect((await Promise.all([1, 2, 3].map((n) => w.claim(n)))).sort()).toEqual([1, 2, 3]);
    const commits = [1, 2, 3].map((n) => (JSON.parse(w.objects.get(`releases/claims/${n}.json`)!) as { commit: string }).commit);
    expect(new Set(commits).size).toBe(3);
  });

  it("桁が増えても、最大の番号の次を取る", async () => {
    for (const n of [2, 9, 10]) w.objects.set(`releases/claims/${n}.json`, "{}");
    expect(await w.claim()).toBe(11);
  });

  it("反映に失敗した番号は欠番になり、指し先は前のまま変わらない", async () => {
    await w.deploy();
    expect(await w.deploy({ deployFails: true })).toBe(2);
    expect(w.state.channel).toBe("1");
    expect(await w.deploy()).toBe(3);
    expect(w.state.channel).toBe("3");
  });
});

describe("Release Manifest", () => {
  it("配布キーの署名が合い、契約の形で、通し番号とコミットと部品を持つ", async () => {
    const sequence = await w.deploy();
    expect(await w.manifest(sequence)).toEqual({
      format: 1, number: "2026.12.28-0524", channel: "dev", sequence: 1, created_at: "2026-12-28T05:24:00.000Z",
      components: { service: { commit: "1".repeat(40) }, ...draft.components },
      accepts: { front: [], runtime: [] }, data: { writes: 1, reads: { from: 1, to: 1 } }, floors: { stable: 0, runtime: 1 },
    });
  });

  it.each([
    ["署名できない", "sign"],
    ["置き場に書けない", "put-object"],
  ])("%s ときは、今の指し先のまま反映を続ける", async (_, failing) => {
    await w.deploy();
    const sequence = await w.claim();
    w.state.failing = failing;
    expect(await w.make(sequence)).toBe("1");
    expect(w.objects.has(`releases/${sequence}.jws`)).toBe(false);
    expect(w.logs.at(-1)).toContain("警告");
  });

  it("認証なしの読み取りの上限で断られたら、上限が戻るまで待って署名する", async () => {
    const reset = Date.parse("2026-12-28T05:30:00Z");
    w.state.refused = limitedUntil(reset);
    const sequence = await w.deploy();
    expect(w.state.channel).toBe(String(sequence));
    expect(w.state.now).toBeGreaterThanOrEqual(reset);
    expect((await w.manifest(sequence)).sequence).toBe(sequence);
  });

  it("上限が戻らず保護を確かめられなければ、署名せず、指し先を変えずに理由を残す", async () => {
    w.state.channel = "1";
    w.state.refused = limitedUntil(Infinity);
    await w.claim();
    expect(await w.make(2)).toBe("1");
    expect([...w.objects.keys()].filter((name) => name.endsWith(".jws"))).toEqual([]);
    expect(w.logs.join("\n")).toContain("警告: Release Manifest を作らない（起点のブランチの保護を読めない（GitHub が 403 を返した。認証なしの読み取りの上限に当たった");
  });

  it("番号を取れなかった反映と、今の指し先より古い番号の反映は、指し先を変えない", async () => {
    w.state.channel = "5";
    for (const claimed of ["0", "", "4", "5"]) expect(await w.make(claimed)).toBe("5");
  });

  it("今の指し先を読めなければ、指し先を消さないよう反映を止める", async () => {
    w.state.failing = "describe-stacks";
    await expect(w.make(1)).rejects.toThrow(/describe-stacks/);
  });

  it("指し先を受けない版へ戻す反映には、何も渡さない", async () => {
    expect(await releaseManifest(GUARD, {}, "1", core, { aws: async () => { throw new Error("呼ばない"); }, fetch, sleep: async () => {}, log: () => {} })).toBe("");
  });

  it("反映のステージだけをやり直すと、前の回が置いたものを使い、中身が違えば使わない", async () => {
    const sequence = await w.claim();
    await w.make(sequence);
    const placed = w.objects.get("releases/1.jws");
    expect(await w.make(sequence)).toBe("1");
    expect(await w.make(sequence, { ...draft, floors: { runtime: 2 } })).toBe("");
    expect(w.objects.get("releases/1.jws")).toBe(placed);
  });
});

describe("中身の同じ部品", () => {
  const bundle = (version: string, body = "0") => `// nd-runtime ${version}\nexport const version = "${version}";\nexport const main = () => ${body};\n`;
  const drafts = (...bundles: string[]) => bundles.map((text) => synth(PIPELINE_SETTINGS, text).Metadata.ReleaseDraft);

  it("版の文字列だけが違えば、前の版と SHA-256 を引き継ぐ。中身が違えば新しくする", async () => {
    const [first, renamed, changed] = drafts(bundle("2026.1228.524"), bundle("2026.1228.600"), bundle("2026.1228.700", "1"));
    expect(renamed!.components.runtime.sha256).not.toBe(first!.components.runtime.sha256);
    await w.deploy({ given: first! });
    await w.deploy({ given: renamed! });
    expect((await w.manifest(2)).components.runtime).toEqual(first!.components.runtime);
    await w.deploy({ given: changed! });
    expect((await w.manifest(3)).components.runtime).toEqual(changed!.components.runtime);
  });

  it("前の Release Manifest の署名が配布キーと合わなければ、引き継がない", async () => {
    const [first, renamed] = drafts(bundle("2026.1228.524"), bundle("2026.1228.600"));
    await w.deploy({ given: first! });
    w.state.signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
    await w.deploy({ given: renamed! });
    expect((await w.manifest(2)).components.runtime).toEqual(renamed!.components.runtime);
  });

  it("要約値は、版の文字列が違っても同じで、中身が違えば変わる", () => {
    expect(contentDigest(bundle("1.0.0"), "1.0.0")).toBe(contentDigest(bundle("1.0.10"), "1.0.10"));
    expect(contentDigest(bundle("1.0.0", "1"), "1.0.0")).not.toBe(contentDigest(bundle("1.0.0"), "1.0.0"));
  });
});

describe("アプリのスタック", () => {
  it("インフラの値を載せない。イメージはダイジェストだけを載せる", async () => {
    const sequence = await w.deploy();
    const manifest = await w.manifest(sequence);
    expect(manifest.components.session_image).toEqual({ digest: DIGEST });
    const text = JSON.stringify(manifest);
    for (const value of ["public.ecr.aws", "nd-session", BUCKET, "123456789012", "us-west-2", "arn:", "acme", "example"]) expect(text).not.toContain(value);
  });

  it("NDF の版とコミットは、固定の値のファイルから取る", () => {
    const pin = readFileSync(new URL("../../ndf-pin.json", import.meta.url), "utf8");
    const { version, tag, commit } = draft.components.ndf;
    expect(tag).toBe(`ndf--v${version}`);
    expect(pin).toContain(`"${tag}"`);
    expect(pin).toContain(`"${commit}"`);
  });

  it("データの形の番号は、NDF の配布物の番号と照らしてから載せる", async () => {
    const form = JSON.parse(readFileSync(new URL("../../packages/contracts/data/data-form.json", import.meta.url), "utf8")) as ReleaseDraft["data"];
    expect((await w.manifest(await w.deploy())).data).toEqual({ writes: form.writes, reads: form.reads });

    const bundle = tempNdRuntimeBundle();
    writeFileSync(join(dirname(bundle), "ndf-record-format.json"), JSON.stringify({ writes: 99, reads: { from: 1, to: 99 } }));
    expect(() => newAppStack(PIPELINE_SETTINGS, undefined, bundle)).toThrow(/data-form\.json の ndf を合わせ/);
  });

  it("今の stable が読める番号の口は、行を書く関数へ、既定の空（制限なし）で渡る", () => {
    const { Parameters, Resources } = synth(PIPELINE_SETTINGS);
    expect(Parameters.StableDataReadsTo).toMatchObject({ Default: "" });
    const functions = Object.values(Resources as Record<string, { Type: string; Properties: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } } }>).filter(({ Type }) => Type === "AWS::Lambda::Function");
    for (const name of ["api-fn", "machine-api", "machine-socket", "row-migrate", "notify-fn", "local-purge"]) {
      const fn = functions.find(({ Properties }) => Properties.FunctionName?.endsWith(`-${name}`));
      expect(fn?.Properties.Environment?.Variables.STABLE_DATA_READS_TO, name).toEqual({ Ref: "StableDataReadsTo" });
    }
  });

  it("反映のパイプラインが無い設置は、指し先も中身も持たない", () => {
    const { Metadata, Parameters } = synth(BASE_SETTINGS);
    expect(Metadata).not.toHaveProperty("ReleaseDraft");
    expect(Parameters).not.toHaveProperty("ReleaseChannelDev");
    expect(Parameters).not.toHaveProperty("StableDataReadsTo");
  });

  it("指し先のパラメーターを、まだどの資源にも渡さない（今の PC の更新の動きを変えない）", () => {
    const stack = synth(PIPELINE_SETTINGS);
    expect(stack.Parameters).toHaveProperty("ReleaseChannelDev");
    expect(JSON.stringify(stack.Resources)).not.toContain("ReleaseChannelDev");
  });
});
