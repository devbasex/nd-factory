import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { WEB_FILES_KEY, webFilesSchema } from "@nd-factory/contracts/web-files";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { expect, it } from "vitest";
import { AppStack } from "../../lib/app-stack.ts";
import { BASE_SETTINGS, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist } from "../support.ts";
import { build, functionNamed, type PolicyStatementJson, soleResource } from "./support.ts";

// フロントの置き場の古い版のファイルを消す関数と、今の版の一覧（docs/nd-factory/detail/app-stack.md の「フロントの古い版のファイルを消す」）

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [relative(dir, join(e.parentPath, e.name))] : []));

it("今の版の一覧は、フロントの置き場へ反映するすべてのファイル（配布物と切り替えの宣言を含む）と同じ（#2710）", () => {
  const dist = tempWebDist();
  writeFileSync(join(dist, "icon.svg"), "<svg/>");
  // アセットの写しを見るので、写しを飛ばす newApp は使わない
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  const stack = new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: PIPELINE_SETTINGS, webDistPath: dist, ndRuntimeBundlePath: tempNdRuntimeBundle() });
  const out = app.synth().directory;
  const deployed = Object.values(resources(Template.fromStack(stack)))
    .filter((r) => r.Type === "Custom::CDKBucketDeployment" && JSON.stringify(r.Properties?.["DestinationBucketName"]).includes("WebBucket"))
    .flatMap((r) => r.Properties?.["SourceObjectKeys"] as string[])
    .map((key) => join(out, `asset.${key.replace(/\.zip$/, "")}`));
  const list = deployed.map((dir) => join(dir, WEB_FILES_KEY)).flatMap((path) => { try { return [readFileSync(path, "utf8")]; } catch { return []; } });
  expect(list).toHaveLength(1);
  const { files } = webFilesSchema.parse(JSON.parse(list[0]!));
  expect(files).toEqual(deployed.flatMap(filesIn).sort());
  expect(files).toEqual(expect.arrayContaining(["index.html", "icon.svg", "config.json", "downloads/nd-response-chain.txt", expect.stringMatching(/^downloads\/nd-runtime-[0-9a-f]{12}\.mjs$/)]));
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
  expect(JSON.stringify(statements.find((s) => s.Action === "s3:PutObject")?.Resource)).toContain("/superseded-web-files.json");
});
