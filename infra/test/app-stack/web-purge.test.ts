import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { STEPPING_STONE_KEY } from "@nd-factory/contracts/release-files";
import { steppingStoneSchema, WEB_FILES_KEY, webFilesSchema } from "@nd-factory/contracts/web-files";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { expect, it } from "vitest";
import { BASE_SETTINGS, PIPELINE_SETTINGS, resources, tempNdRuntimeBundle, tempWebDist } from "../support.ts";
import { build, functionNamed, newAppStack, type PolicyStatementJson, soleResource } from "./support.ts";

// フロントの置き場の古い版のファイルを消す関数と、今の版の一覧（docs/nd-factory/detail/app-stack.md の「フロントの古い版のファイルを消す」）

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [relative(dir, join(e.parentPath, e.name))] : []));

// アセットの写しを見るので、写しを飛ばす newApp は使わない
function deployedDirs(dist: string, bundle?: string): string[] {
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  const stack = newAppStack(PIPELINE_SETTINGS, app, tempNdRuntimeBundle(bundle), dist);
  const out = app.synth().directory;
  return Object.values(resources(Template.fromStack(stack)))
    .filter((r) => r.Type === "Custom::CDKBucketDeployment" && JSON.stringify(r.Properties?.["DestinationBucketName"]).includes("WebBucket"))
    .flatMap((r) => r.Properties?.["SourceObjectKeys"] as string[])
    .map((key) => join(out, `asset.${key.replace(/\.zip$/, "")}`));
}
const readIn = (dirs: readonly string[], key: string) => dirs.map((dir) => join(dir, key)).flatMap((path) => { try { return [readFileSync(path, "utf8")]; } catch { return []; } });

it("今の版の一覧は、フロントの置き場へ反映するすべてのファイル（配布物と切り替えの宣言を含む）と同じ（#2710）", () => {
  const dist = tempWebDist();
  writeFileSync(join(dist, "icon.svg"), "<svg/>");
  const deployed = deployedDirs(dist);
  const list = readIn(deployed, WEB_FILES_KEY);
  expect(list).toHaveLength(1);
  const { files } = webFilesSchema.parse(JSON.parse(list[0]!));
  expect(files).toEqual(deployed.flatMap(filesIn).sort());
  expect(files).toEqual(expect.arrayContaining(["index.html", "icon.svg", "config.json", "downloads/nd-response-chain.txt", expect.stringMatching(/^downloads\/nd-runtime-[0-9a-f]{12}\.mjs$/)]));
});

it("年月日の番号の版だけが、踏み台の一覧に自分のファイルを書く。SemVer の版は書かず、最後の一覧を残す（#3069）", () => {
  const stones = (version: string) => readIn(deployedDirs(tempWebDist(), `// nd-runtime ${version}\n`), STEPPING_STONE_KEY);
  const [dated] = stones("2026.1228.524");
  expect(steppingStoneSchema.parse(JSON.parse(dated!)).files).toEqual([expect.stringMatching(/^downloads\/nd-runtime-[0-9a-f]{12}\.mjs$/), expect.stringMatching(/^downloads\/nd-runtime-container-[0-9a-f]{12}\.mjs$/)]);
  expect(stones("12.21.0")).toEqual([]);
  expect(stones("12.21.1-dev.5")).toEqual([]);
});

it("反映のパイプラインがある設置では、配っている 2 つのマニフェストを受け、Release Manifest を読める（#3497）", () => {
  const { template } = build(PIPELINE_SETTINGS);
  const { props } = functionNamed(template, "acme-test-web-purge");
  expect((props["Environment"] as { Variables: object }).Variables).toMatchObject({ ND_RUNTIME_RELEASE: { Ref: "RuntimeRelease" }, RELEASE_CHANNEL_DEV: { Ref: "ReleaseChannelDev" } });
  const policies = Object.entries(resources(template)).filter(([id, r]) => r.Type === "AWS::IAM::Policy" && id.startsWith("WebPurge"));
  expect(JSON.stringify(policies)).toContain("/releases/*.jws");
});

it("1 日 1 回だけ起き、書けるのは置き換わった時刻の一覧だけ（#2710）", () => {
  const { template } = build(BASE_SETTINGS);
  const fn = functionNamed(template, "acme-test-web-purge");
  const schedule = soleResource(template, "スケジュール", (r) => r.Type === "AWS::Scheduler::Schedule" && r.Properties?.["Name"] === "acme-test-web-purge").props;
  expect(schedule["ScheduleExpression"]).toBe("cron(0 2 * * ? *)");
  expect((schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] } }).Arn["Fn::GetAtt"][0]).toBe(fn.id);
  const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  const policy = soleResource(template, "権限", (r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.["Roles"]).includes(`"${role}"`)).props;
  const statements = (policy["PolicyDocument"] as { Statement: PolicyStatementJson[] }).Statement;
  expect(statements.map((s) => s.Action)).toEqual(["s3:ListBucket", "s3:GetObject", "s3:PutObject", "s3:DeleteObject"]);
  expect(JSON.stringify(statements.find((s) => s.Action === "s3:GetObject")?.Resource)).toContain(`/${STEPPING_STONE_KEY}`);
  expect(JSON.stringify(statements.find((s) => s.Action === "s3:PutObject")?.Resource)).toContain("/superseded-web-files.json");
});
