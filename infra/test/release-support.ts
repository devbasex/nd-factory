import { generateKeyPairSync, type JsonWebKey, sign as signData } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { type ReleaseDraft, releaseManifestSchema } from "@nd-factory/contracts/release-manifest";
import { Template } from "aws-cdk-lib/assertions";
import { AppStack } from "../lib/app-stack.ts";
import type { AwsCli } from "../lib/deploy-guard.ts";
import { claimRelease } from "../lib/release-claim.ts";
import { releaseManifest, type ReleaseManifestParts } from "../lib/release-manifest.ts";
import { releaseStore } from "../lib/release-store.ts";
import { GUARD } from "./guard-support.ts";
import { type BASE_SETTINGS, newApp, TEST_ENV, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// Release Manifest を作る反映の道具。aws と GitHub は偽で、署名の部品は core の本物を通す

export const BUCKET = "amzn-s3-demo-bucket";
const REPOSITORY = "public.ecr.aws/example/nd-session";
export const DIGEST = `sha256:${"9".repeat(64)}`;
const PROTECTED = [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "check" }] } }];
const claimOf = (n: number) => ({ commit: String(n).repeat(40), created_at: "2026-12-28T05:24:00.000Z" });
const template = (draft: ReleaseDraft) => ({ Parameters: { ReleaseChannelDev: {}, ReleaseChannelDevRuntime: {} }, Metadata: { ReleaseDraft: draft } });

export const synth = (settings: typeof BASE_SETTINGS, bundle?: string): { Metadata: { ReleaseDraft: ReleaseDraft }; Parameters: Record<string, unknown>; Resources: Record<string, unknown> } =>
  Template.fromStack(
    new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle(bundle), sessionImage: `${REPOSITORY}:0123456789ab@${DIGEST}` }),
  ).toJSON() as never;

type Core = ReleaseManifestParts;
// infra は core を import しない決まりなので、部品をパスで読む
const load = async (file: string) => (await import(new URL(`../../packages/core/src/auth/${file}`, import.meta.url).href)) as Partial<Core>;

export const loadCore = async (): Promise<Core> => ({ ...(await load("response-signature.ts")), ...(await load("release-manifest.ts")), ...(await load("dpop.ts")) }) as Core;

// S3・CloudFormation・KMS の代わり。S3 は、条件を付けた書き込みだけを、同じ名前があるときに断る
export function world(core: Core, draft: ReleaseDraft) {
  const objects = new Map<string, string>();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  // previous は、配布キーの世代を上げた設置だけが持つ、前の世代の鍵
  const state = { channel: "", channelRuntime: "", release: "", signing: key, previous: null as typeof key | null, failing: "", now: Date.parse("2026-12-28T04:46:00Z"), refused: (_now: number): Response | null => null };
  const logs: string[] = [];
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const refused = (code: string) => ({ status: 254, stdout: "", stderr: `An error occurred (${code}) when calling the operation` });
  const keyArn = (name: string) => `arn:aws:kms:${TEST_ENV.region}:${TEST_ENV.account}:key/${name}`;
  const aws: AwsCli = async (args) => {
    const value = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[1] === state.failing) return refused("AccessDeniedException");
    switch (args[1]) {
      case "assume-role":
        return ok({ Credentials: { AccessKeyId: "x", SecretAccessKey: "x", SessionToken: "x" } });
      case "describe-stacks":
        return ok({
          Stacks: [{
            Parameters: [{ ParameterKey: "ReleaseChannelDev", ParameterValue: state.channel }, { ParameterKey: "ReleaseChannelDevRuntime", ParameterValue: state.channelRuntime }, { ParameterKey: "RuntimeRelease", ParameterValue: state.release }],
            Outputs: [{ OutputKey: "WebBucketName", OutputValue: BUCKET }, { OutputKey: "DistributionKeyArn", OutputValue: keyArn("distribution") }, ...(state.previous === null ? [] : [{ OutputKey: "PreviousDistributionKeyArn", OutputValue: keyArn("previous") }])],
          }],
        });
      case "get-public-key":
        return ok({ PublicKey: (value("--key-id") === keyArn("previous") ? state.previous! : state.signing).publicKey.export({ format: "der", type: "spki" }).toString("base64") });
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
  const claim = async (n = 1, number = "2026.12.28-0524") => (await claimRelease(store, async () => number, claimOf(n))).sequence;
  const point = (sequence: number | string, given = draft, into: object = template(given)) =>
    releaseManifest(GUARD, into, String(sequence), core, { aws, fetch: async () => state.refused(state.now) ?? Response.json(PROTECTED), sleep: async (ms) => { state.now += ms; }, log: (line) => logs.push(line) });
  const make = async (sequence: number | string, given = draft) => (await point(sequence, given)).sequence;
  return {
    objects, state, logs, aws, store, claim, point, make,
    /** 反映 1 回。cdk deploy が失敗すれば、CloudFormation はパラメーターを前の値へ戻す */
    async deploy({ given = draft, deployFails = false } = {}) {
      const sequence = await claim();
      const pointer = await point(sequence, given);
      if (!deployFails) Object.assign(state, { channel: pointer.sequence, channelRuntime: pointer.runtime });
      return sequence;
    },
    async manifest(sequence: number | string) {
      const jwk = state.signing.publicKey.export({ format: "jwk" }) as JsonWebKey;
      return releaseManifestSchema.parse(await core.openReleaseManifest(objects.get(`releases/${sequence}.jws`)!, [await core.fingerprintOf(jwk)]));
    },
  };
}
