import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings } from "@nd-factory/contracts/settings";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { publishImage } from "../bin/connector-browser-image.ts";
import { appExecutionPolicy, appLocalExecutionPolicy, appPermissionsBoundary } from "../lib/app-bootstrap-template.ts";
import { checkAssembly } from "../lib/assembly-check.ts";
import { appFunctionNames } from "../lib/naming.ts";
import { guardConfig, PipelineStack } from "../lib/pipeline-stack.ts";
import { functionNamed, newAppStack, variablesOf } from "./app-stack/support.ts";
import { GUARD, mutated, QUALIFIER } from "./guard-support.ts";
import { BASE_SETTINGS, matches, PIPELINE_SETTINGS, resources, TEST_ENV } from "./support.ts";

// ブラウザーの関数（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）を、設定の connector_browser で有効にしたときとしないとき

const on = (s: Settings): Settings => ({ ...s, connector_browser: true });
const NAME = "acme-test-connector-browser";
const REPOSITORY = `cdk-${QUALIFIER}-container-assets-${TEST_ENV.account}-${TEST_ENV.region}`;
const REPOSITORY_ARN = `arn:aws:ecr:${TEST_ENV.region}:${TEST_ENV.account}:repository/${REPOSITORY}`;

type Statement = { Effect: string; Action: string | string[]; Resource?: unknown };
const input = (settings: Settings) => ({ partition: "aws", account: TEST_ENV.account, region: TEST_ENV.region, settings, directRoleArns: [] });
const pipelineOf = (settings: Settings) => new PipelineStack(new App(), "acme-test-pipeline", { env: TEST_ENV, settings, appStackName: "acme-test-app" });

describe("アプリのスタック", () => {
  it("有効にしなければ、関数もイメージも中継の設定も増えない", () => {
    for (const settings of [BASE_SETTINGS, { ...BASE_SETTINGS, connector_browser: false }]) {
      const stack = newAppStack(settings);
      const template = Template.fromStack(stack);
      const functions = Object.values(resources(template)).filter((r) => r.Type === "AWS::Lambda::Function");
      expect(functions.filter((r) => r.Properties?.PackageType === "Image" || r.Properties?.FunctionName === NAME)).toEqual([]);
      expect(imagesOf(stack)).toEqual([]);
      expect(variablesOf(functionNamed(template, "acme-test-connector-fn"))).not.toHaveProperty("CONNECTOR_BROWSER_FUNCTION_NAME");
      expect(appFunctionNames(settings)).not.toContain(NAME);
    }
  });

  describe("有効にすると", () => {
    let template: Template;
    let stack: ReturnType<typeof newAppStack>;
    beforeAll(() => {
      stack = newAppStack(on(BASE_SETTINGS));
      template = Template.fromStack(stack);
    });

    it("ブラウザーの関数と、そのイメージが 1 つ増える。関数は、中継が待つ 60 秒より先に終わる", () => {
      const { props } = functionNamed(template, NAME);
      expect(props).toMatchObject({ PackageType: "Image", Architectures: ["arm64"], MemorySize: 2048 });
      expect(props["Timeout"]).toBeLessThan(60);
      expect(imagesOf(stack)).toEqual([{ platform: "linux/arm64" }]);
      expect(appFunctionNames(on(BASE_SETTINGS))).toContain(NAME);
    });

    it("中継が、関数の名前と、この関数だけを呼ぶ権限を持つ", () => {
      const { id } = functionNamed(template, NAME);
      const relay = functionNamed(template, "acme-test-connector-fn");
      expect(variablesOf(relay)).toMatchObject({ CONNECTOR_BROWSER_FUNCTION_NAME: { Ref: id } });
      const invoking = Object.entries(resources(template)).filter(([, r]) => r.Type === "AWS::IAM::Policy" && statementsOf(r).some((s) => [s.Action].flat().includes("lambda:InvokeFunction") && JSON.stringify(s.Resource).includes(`"${id}"`)));
      const relayRole = (relay.props["Role"] as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
      expect(invoking.map(([, r]) => r.Properties!["Roles"])).toEqual([[{ Ref: relayRole }]]);
    });

    it("ブラウザーの関数のロールは、自分のログへ書くほかの権限を持たない", () => {
      const role = (functionNamed(template, NAME).props["Role"] as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
      const policies = Object.values(resources(template)).filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${role}"`));
      expect(policies).toEqual([]);
    });
  });
});

const statementsOf = (r: { Properties?: Record<string, unknown> }): Statement[] => (r.Properties!["PolicyDocument"] as { Statement: Statement[] }).Statement;

/** スタックが置くイメージのアセット */
function imagesOf(stack: ReturnType<typeof newAppStack>): { platform: string }[] {
  const outdir = App.of(stack)!.synth();
  const manifest = JSON.parse(readFileSync(join(outdir.directory, "acme-test-app.assets.json"), "utf8")) as { dockerImages?: Record<string, { source: { platform: string } }> };
  return Object.values(manifest.dockerImages ?? {}).map(({ source: { platform } }) => ({ platform }));
}

describe("専用の bootstrap の実行の方針", () => {
  const extra = { Effect: "Allow", Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:GetRepositoryPolicy", "ecr:SetRepositoryPolicy"], Resource: REPOSITORY_ARN };

  it("有効にすると、この設置の置き場のイメージから関数を作る権限だけが足され、上限に収まる", () => {
    const [before, after] = [appLocalExecutionPolicy(input(PIPELINE_SETTINGS)), appLocalExecutionPolicy(input(on(PIPELINE_SETTINGS)))];
    expect(after.Statement).toEqual([...before.Statement, extra]);
    expect(JSON.stringify(after).length).toBeLessThanOrEqual(6_144);
    expect(appExecutionPolicy(input(on(PIPELINE_SETTINGS)))).toEqual(appExecutionPolicy(input(PIPELINE_SETTINGS)));
    expect(appPermissionsBoundary(input(on(PIPELINE_SETTINGS)))).toEqual(appPermissionsBoundary(input(PIPELINE_SETTINGS)));
  });

  it("有効にしなければ、ECR の操作を 1 つも許さない", () => {
    for (const policy of [appExecutionPolicy, appLocalExecutionPolicy, appPermissionsBoundary]) {
      const allowed = policy(input(PIPELINE_SETTINGS)).Statement.filter((s) => s.Effect === "Allow").flatMap((s) => s.Action);
      expect(allowed.filter((action) => matches(action, "ecr:PutImage"))).toEqual([]);
    }
  });
});

describe("反映のパイプライン", () => {
  let template: Template;
  beforeAll(() => {
    template = Template.fromStack(pipelineOf(on(PIPELINE_SETTINGS)));
  });
  const stagesOf = (t: Template) => (Object.values(resources(t)).find((r) => r.Type === "AWS::CodePipeline::Pipeline")!.Properties!["Stages"] as { Name: string; Actions: { InputArtifacts: { Name: string }[] }[] }[]);

  it("有効にしなければ、段もプロジェクトも ECR の権限も増えず、検査はイメージを通さない", () => {
    const stack = pipelineOf(PIPELINE_SETTINGS);
    const plain = Template.fromStack(stack);
    expect(stagesOf(plain).map(({ Name }) => Name)).toEqual(["Source", "Prepare", "Deploy"]);
    expect(JSON.stringify(plain.toJSON())).not.toMatch(/"ecr:|browser-image|connector-browser/);
    expect(guardConfig(stack, PIPELINE_SETTINGS, "acme-test-app")).not.toHaveProperty("imageRepository");
  });

  it("準備と反映の間に、準備の合成の結果からイメージを置く段が入る", () => {
    const stages = stagesOf(template);
    expect(stages.map(({ Name }) => Name)).toEqual(["Source", "Prepare", "ConnectorBrowserImage", "Deploy"]);
    expect(stages[2]!.Actions.map(({ InputArtifacts }) => InputArtifacts)).toEqual([[{ Name: "Source" }, { Name: "Assembly" }]]);
  });

  it("イメージの段のロールは、この設置の置き場 1 つへ置く権限を持ち、bootstrap のロールを引き受けない", () => {
    const project = Object.values(resources(template)).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === "acme-test-browser-image")!;
    expect(project.Properties).toMatchObject({ Environment: { Type: "ARM_CONTAINER", PrivilegedMode: true, EnvironmentVariables: [{ Name: "BROWSER_IMAGE_REPOSITORY", Value: REPOSITORY }] } });
    const role = (project.Properties!["ServiceRole"] as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    const statements = Object.values(resources(template)).filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${role}"`)).flatMap(statementsOf);
    const put = statements.filter((s) => [s.Action].flat().includes("ecr:PutImage"));
    expect(JSON.stringify(put.map(({ Resource }) => Resource))).toContain(`:ecr:us-west-2:123456789012:repository/${REPOSITORY}`);
    expect(put).toHaveLength(1);
    expect(statements.filter((s) => s.Resource === "*").map((s) => s.Action)).toEqual(["ecr:GetAuthorizationToken"]);
    expect(statements.flatMap((s) => s.Action)).not.toContain("sts:AssumeRole");
  });

  it("反映のプロジェクトは docker を使えず、イメージを組み立てない", () => {
    const deploy = Object.values(resources(template)).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === "acme-test-deploy")!;
    expect(deploy.Properties).toMatchObject({ Environment: { PrivilegedMode: false } });
  });
});

type Image = { source: Record<string, unknown>; destinations: Record<string, Record<string, unknown>> };
type Assets = { dockerImages?: Record<string, Image>; files: Record<string, { source: { path: string } }> };

describe("反映の直前の検査", () => {
  const guard = { ...GUARD, imageRepository: REPOSITORY };
  // イメージのアセットの元は、合成の結果にあるディレクトリ
  const withImages = (change: (image: Image) => void = () => {}, count = 1) =>
    mutated<Assets>("acme-test-app.assets.json", (assets) => {
      const directory = Object.values(assets.files).map(({ source }) => source.path).find((path) => path.startsWith("asset."))!;
      assets.dockerImages = Object.fromEntries(
        Array.from({ length: count }, (_, n) => {
          const image: Image = { source: { directory, platform: "linux/arm64" }, destinations: { d: { repositoryName: REPOSITORY, imageTag: "a1" } } };
          change(image);
          return [`image-${n}`, image];
        }),
      );
    });

  it("設定で有効なら、アプリ専用の置き場のイメージを 1 つだけ通す", () => {
    expect(checkAssembly(withImages(), guard).templateFile).toBe("acme-test-app.template.json");
    expect(() => checkAssembly(withImages(undefined, 2), guard)).toThrow(/イメージ/);
    expect(() => checkAssembly(withImages(), GUARD)).toThrow(/設定に無い/);
  });

  it.each<[string, (image: Image) => void, RegExp]>([
    ["外部のコマンドを動かす元", (image) => (image.source["executable"] = ["sh"]), /executable/],
    ["合成の結果の外の元", (image) => (image.source["directory"] = "../outside"), /外を指す/],
    ["ほかの置き場", (image) => (image.destinations["d"]!["repositoryName"] = "other"), /アプリ専用の置き場/],
    ["置き先なし", (image) => (image.destinations = {}), /アプリ専用の置き場/],
  ])("%sを拒む", (_label, change, message) => {
    expect(() => checkAssembly(withImages(change), guard)).toThrow(message);
  });
});

describe("イメージを置く手順", () => {
  const assembly = (repositoryName = REPOSITORY) => {
    const dir = mkdtempSync(join(tmpdir(), "nd-browser-image-"));
    writeFileSync(join(dir, "acme-test-app.assets.json"), JSON.stringify({ dockerImages: { a: { source: { directory: "asset.a1", platform: "linux/arm64" }, destinations: { d: { repositoryName, imageTag: "a1" } } } } }));
    return dir;
  };
  const URI = `registry.example.com/${REPOSITORY}`;
  /** 打ったコマンド。found は、置き場にもう有るタグ */
  function recorder(found: string) {
    const commands: string[] = [];
    const exec = (command: string, args: readonly string[]) => {
      commands.push([command, ...args].join(" "));
      if (args[1] === "list-images") return `${found}\n`;
      if (args[1] === "describe-repositories") return `${URI}\n`;
      return "";
    };
    return { commands, exec };
  }

  it("合成の結果の文脈から組み立てて、合成が決めたタグで置く", () => {
    const { commands, exec } = recorder("");
    const dir = assembly();
    expect(publishImage(dir, REPOSITORY, exec)).toBe("published");
    expect(commands.slice(-2)).toEqual([`docker build --platform linux/arm64 --tag ${URI}:a1 ${join(dir, "asset.a1")}`, `docker push ${URI}:a1`]);
  });

  it("同じタグのイメージがあれば、docker を動かさない", () => {
    const { commands, exec } = recorder("a1");
    expect(publishImage(assembly(), REPOSITORY, exec)).toBe("exists");
    expect(commands.filter((command) => command.startsWith("docker"))).toEqual([]);
  });

  it("置き先がこの設置の置き場でなければ、何も打たずに止める", () => {
    const { commands, exec } = recorder("");
    expect(() => publishImage(assembly("other"), REPOSITORY, exec)).toThrow(/アプリ専用の置き場/);
    expect(commands).toEqual([]);
  });
});
