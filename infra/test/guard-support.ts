import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { App } from "aws-cdk-lib";
import { onTestFinished } from "vitest";
import { buildApp } from "../bin/app.ts";
import { appExecutionPolicy, appLocalExecutionPolicy, appPermissionsBoundary } from "../lib/app-bootstrap-template.ts";
import { type GuardConfig, policyDigest } from "../lib/assembly-check.ts";
import { appQualifier, usersTableIdentity } from "../lib/naming.ts";
import { tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// 反映の直前の検査にかかわるテストが共有する作り物の値と、実際のアプリの合成の結果

export const QUALIFIER = appQualifier({ prefix: "acme", environment: "test" });
export const ACCOUNT_ARN = "arn:aws:iam::123456789012";
export const cdkRole = (kind: string, qualifier = QUALIFIER) =>
  `${ACCOUNT_ARN}:role/cdk-${qualifier}-${kind}-role-123456789012-us-west-2`;
export const BUCKET = `cdk-${QUALIFIER}-assets-123456789012-us-west-2`;
export const BOUNDARY_ARN = `${ACCOUNT_ARN}:policy/acme-test-app-boundary`;

const POLICY_INPUT = {
  partition: "aws",
  account: "123456789012",
  region: "us-west-2",
  settings: { prefix: "acme", environment: "test" },
  directRoleArns: [],
};

export const GUARD: GuardConfig = {
  partition: "aws",
  account: "123456789012",
  region: "us-west-2",
  appStack: "acme-test-app",
  pipelineName: "acme-test-pipeline",
  pipelineStack: "acme-test-pipeline",
  settingsParameter: "/acme/test/settings",
  recordParameter: "/acme/test/launch-declared",
  qualifier: QUALIFIER,
  repository: "example-org/example-app",
  branch: "main",
  deployRoleName: "acme-test-deploy-us-west-2",
  appArns: {
    executionRole: cdkRole("cfn-exec"),
    deployRole: cdkRole("deploy"),
    filePublishingRole: cdkRole("file-publishing"),
    assetsBucket: `arn:aws:s3:::${BUCKET}`,
    executionPolicy: `${ACCOUNT_ARN}:policy/acme-test-app-cfn-exec`,
    localExecutionPolicy: `${ACCOUNT_ARN}:policy/acme-test-app-cfn-exec-local`,
    boundaryPolicy: BOUNDARY_ARN,
  },
  policyDigests: {
    execution: policyDigest(appExecutionPolicy(POLICY_INPUT)),
    localExecution: policyDigest(appLocalExecutionPolicy(POLICY_INPUT)),
    boundary: policyDigest(appPermissionsBoundary(POLICY_INPUT)),
  },
  usersTable: usersTableIdentity({ prefix: "acme", environment: "test" }),
};

// CDK が esbuild を起こす npx の代わり。--outfile のファイルに短い中身を書く。
// 本物の束ねは関数の数だけ子プロセスを起こして 13 秒ほどかかり、CI の synth の npm run synth が同じスタックで通す
function fakeBundlerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "nd-fake-npx-"));
  const script = `#!/bin/sh\nfor a; do case "$a" in --outfile=*) echo "exports.handler = 0; // $a" > "\${a#--outfile=}"; exit 0;; esac; done\nexit 1\n`;
  writeFileSync(join(dir, "npx"), script, { mode: 0o755 });
  return dir;
}

// 実際のアプリのスタックを、アセットの写しも含めて合成した結果。壊すテストは写しを書き換える
let assemblyDir: string | undefined;
export function realAssembly(): string {
  // モジュールはファイルの間で使い回し、一時ファイルはファイルの終わりに消えるので、無ければ合成し直す
  if (assemblyDir && existsSync(assemblyDir)) return assemblyDir;
  const outdir = mkdtempSync(join(tmpdir(), "nd-assembly-"));
  const path = process.env.PATH;
  process.env.PATH = `${fakeBundlerPath()}${delimiter}${path}`;
  try {
    const app = new App({ outdir });
    buildApp(app, {
      ND_SETTINGS: new URL("./fixtures/settings.json", import.meta.url).pathname,
      ND_STACKS: "app",
      CDK_DEFAULT_ACCOUNT: "123456789012",
      CDK_DEFAULT_REGION: "us-west-2",
      ND_WEB_DIST: tempWebDist(),
      ND_RUNTIME_BUNDLE: tempNdRuntimeBundle(),
    });
    app.synth();
  } finally {
    process.env.PATH = path;
  }
  assemblyDir = outdir;
  return outdir;
}

export type Manifest = { artifacts: Record<string, { type: string; properties: Record<string, unknown>; dependencies?: string[] }> };

export const readJsonFile = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

// 中身を書き換えるので共有せずに写しを取り、溜めないよう、使ったテストの終わりに消す（1 つ約 31 MB）。テストの中で呼ぶ
export function mutated<T>(file: string, mutate: (value: T, dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "nd-assembly-copy-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(realAssembly(), dir, { recursive: true });
  const value = readJsonFile<T>(join(dir, file));
  mutate(value, dir);
  writeFileSync(join(dir, file), JSON.stringify(value));
  return dir;
}

export const stackProps = (m: Manifest) => m.artifacts["acme-test-app"]!.properties;

// 記録に出てはいけない値の代わり
export const HIDDEN = "hidden-value";
export const LIMIT_BODY = `{"message":"API rate limit exceeded for 192.0.2.1. ${HIDDEN}"}`;

/** 認証なしの読み取りを、until（ミリ秒の時刻）まで上限で断る GitHub の応答。過ぎれば null。Infinity なら、いつも 1 時間先に戻ると答える */
export const limitedUntil = (until: number) => (now: number): Response | null =>
  now >= until
    ? null
    : new Response(LIMIT_BODY, {
        status: 403,
        headers: {
          date: new Date(now).toUTCString(),
          "x-ratelimit-limit": "60",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.min(until, now + 3_600_000) / 1000),
        },
      });
