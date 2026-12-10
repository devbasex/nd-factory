import { readFileSync } from "node:fs";
import { App, type CfnElement, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Topic } from "aws-cdk-lib/aws-sns";
import { Tags } from "aws-cdk-lib";
import { describe, expect, it } from "vitest";
import {
  API_ENV_NAMES,
  TAG_KEYS,
  USERS_TABLE_CONSTRUCT_ID,
  appBootstrapNames,
  appQualifier,
  appResourceNames,
  applyTags,
  cdkRoleArn,
  deployRoleName,
  googleRedirectUri,
  idpResponseUrl,
  launchDeclaredParameterName,
  pipelineResourceNames,
  resourceName,
  secretName,
  settingsParameterName,
  stackName,
  usersTableIdentity,
} from "../lib/naming.ts";
import { ServiceTable } from "../lib/service-table.ts";
import { BASE_SETTINGS, TEST_ENV, untaggedResources } from "./support.ts";

// 漏れの検査が ARN の直書きを当てるので、作り物のアカウントは定数から組み立てる
const FAKE_ACCOUNT = "123456789012";

describe("resourceName", () => {
  it("<prefix>-<environment>-<用途> を返す", () => {
    expect(resourceName(BASE_SETTINGS, "accounts")).toBe("acme-test-accounts");
    expect(resourceName(BASE_SETTINGS, "pipeline-failed")).toBe("acme-test-pipeline-failed");
  });

  it("用途が小文字の英数字とハイフンでなければ投げる", () => {
    expect(() => resourceName(BASE_SETTINGS, "Accounts")).toThrow(/用途/);
    expect(() => resourceName(BASE_SETTINGS, "")).toThrow(/用途/);
  });
});

describe("secretName", () => {
  it("<prefix>/<environment>/<用途> を返す", () => {
    expect(secretName(BASE_SETTINGS, "google-oauth")).toBe("acme/test/google-oauth");
  });
});

describe("settingsParameterName と stackName", () => {
  it("パラメーターは / で始まり、スタックは用途の名前を使う", () => {
    expect(settingsParameterName(BASE_SETTINGS)).toBe("/acme/test/settings");
    expect(stackName(BASE_SETTINGS, "app")).toBe("acme-test-app");
    expect(stackName(BASE_SETTINGS, "pipeline")).toBe("acme-test-pipeline");
  });
});

describe("反映に使う資源の名前", () => {
  it("パイプラインの資源の名前に、承認の方針の名前が無い", () => {
    expect(Object.keys(pipelineResourceNames(BASE_SETTINGS)).sort()).toEqual(
      ["connection", "deployProject", "failedRule", "notifyTopic", "pipeline", "prepareProject", "settingsParameter"].sort(),
    );
  });

  it("qualifier は nd と SHA-256 の先頭 8 桁の 10 文字で、組が違えば違う", () => {
    expect(appQualifier(BASE_SETTINGS)).toMatch(/^nd[0-9a-f]{8}$/);
    expect(appQualifier(BASE_SETTINGS)).not.toBe(appQualifier({ prefix: "acme", environment: "prod" }));
    expect(appQualifier(BASE_SETTINGS)).not.toBe(appQualifier({ prefix: "acme2", environment: "test" }));
  });

  it("8 桁に縮めるので、違う設置が同じ qualifier になることがある（衝突の確認で止める）", () => {
    expect(appQualifier({ prefix: "acme-58885", environment: "dev" })).toBe("nd09bda190");
    expect(appQualifier({ prefix: "acme-91474", environment: "dev" })).toBe("nd09bda190");
  });

  it("宣言の記録・bootstrap・CDK のロールの名前", () => {
    expect(launchDeclaredParameterName(BASE_SETTINGS)).toBe("/acme/test/launch-declared");
    expect(appBootstrapNames(BASE_SETTINGS)).toEqual({
      stack: "acme-test-bootstrap",
      executionPolicy: "acme-test-app-cfn-exec",
      boundaryPolicy: "acme-test-app-boundary",
    });
    expect(cdkRoleArn({ partition: "aws", account: "123456789012", region: "us-west-2" }, "nd09bda190", "deploy")).toBe(
      `arn:aws:iam::${FAKE_ACCOUNT}:role/cdk-nd09bda190-deploy-role-123456789012-us-west-2`,
    );
  });

  it("反映のプロジェクトのロールの名前は、prefix と environment が最長でも 64 文字に収まる", () => {
    expect(deployRoleName(BASE_SETTINGS, "us-west-2")).toBe("acme-test-deploy-us-west-2");
    const longest = deployRoleName({ prefix: "a".repeat(20), environment: "b".repeat(10) }, "ap-southeast-2");
    expect(longest.length).toBeLessThanOrEqual(64);
  });
});

describe("appResourceNames", () => {
  it("インフラの資源の名前は <prefix>-<environment>-<用途>、秘密の器は <prefix>/<environment>/<用途>", () => {
    expect(appResourceNames(BASE_SETTINGS)).toMatchObject({
      vpc: "acme-test-vpc",
      taskSecurityGroup: "acme-test-task-sg",
      dbSecurityGroup: "acme-test-db-sg",
      runnerCluster: "acme-test-runner",
      runnerLogGroup: "acme-test-runner",
      imageRepositories: "acme-test-*",
      progressDb: "acme-test-progress-db",
      progressDbAdminSecret: "acme/test/progress-db-admin",
      dbPrepFunction: "acme-test-db-prep",
      dbPrepLogGroup: "acme-test-db-prep",
      opsTopic: "acme-test-ops",
      budget: "acme-test-budget",
    });
  });

  it("書き換えの関数の名前は <prefix>-<environment>- で始まり、最長でも 64 文字に収まる（#177 の受け入れ条件 13）", () => {
    expect(appResourceNames(BASE_SETTINGS).webRewriteFunction).toBe("acme-test-web-rewrite");
    const longest = { prefix: "a".repeat(20), environment: "b".repeat(10) };
    const name = appResourceNames(longest).webRewriteFunction;
    expect(name.startsWith(`${longest.prefix}-${longest.environment}-`)).toBe(true);
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it("API の関数は api-fn。古い表 accounts と骨組みの関数 users-api の名前は #15 が消すまで残す", () => {
    expect(appResourceNames(BASE_SETTINGS)).toMatchObject({
      apiFunction: "acme-test-api-fn",
      accountsTable: "acme-test-accounts",
      usersApiFunction: "acme-test-users-api",
    });
    expect(appResourceNames(BASE_SETTINGS)).not.toHaveProperty("jwtAuthorizer");
  });

  it("GitHub の仲介の関数と秘密の入れ物の名前", () => {
    expect(appResourceNames(BASE_SETTINGS)).toMatchObject({
      githubIdpFunction: "acme-test-github-idp",
      githubSecret: "acme/test/github-oauth",
    });
  });
});

describe("usersTableIdentity", () => {
  it("db-users の表の名前と論理 ID は、構成の ID DbUsers で作ったサービスの表の部品と同じ", () => {
    const stack = new Stack(new App(), "acme-test-app", { env: TEST_ENV });
    const users = new ServiceTable(stack, USERS_TABLE_CONSTRUCT_ID, { purpose: "users", names: BASE_SETTINGS });
    const id = stack.getLogicalId(users.table.node.defaultChild as CfnElement);
    expect(USERS_TABLE_CONSTRUCT_ID).toBe("DbUsers");
    expect(usersTableIdentity(BASE_SETTINGS)).toEqual({ logicalId: id, tableName: "acme-test-db-users" });
    expect(Template.fromStack(stack).toJSON().Resources[id].Properties.TableName).toBe("acme-test-db-users");
  });
});

describe("API_ENV_NAMES", () => {
  it("api-fn の環境変数の名前を 1 か所に持つ", () => {
    expect(API_ENV_NAMES).toEqual({
      userPoolId: "COGNITO_USER_POOL_ID",
      appClientId: "COGNITO_APP_CLIENT_ID",
      authorizeUrl: "COGNITO_AUTHORIZE_URL",
      tokenUrl: "COGNITO_TOKEN_URL",
      webOrigin: "WEB_ORIGIN",
      idpNames: "IDP_NAMES",
      enabledIdps: "ENABLED_IDPS",
    });
  });

  // infra は apps/* を import しない（依存の向きの規則）ので、API の起点のファイルを文字として読んで写しと比べる
  it("API の起点が写した環境変数の名前（API_ENV）は、API_ENV_NAMES と同じ（region と loginPrompts は Lambda と任意の設定の分）", () => {
    const source = readFileSync(new URL("../../apps/api/src/entries/api-fn.ts", import.meta.url), "utf8");
    const block = /export const API_ENV = \{([^}]*)\} as const;/.exec(source)?.[1] ?? "";
    const copied = Object.fromEntries([...block.matchAll(/(\w+):\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]));
    expect(copied).toEqual({
      ...API_ENV_NAMES,
      region: "AWS_REGION",
      loginPrompts: "LOGIN_PROMPTS",
    });
  });
});

describe("idpResponseUrl", () => {
  it("利用者プールのドメインの /oauth2/idpresponse で、Google に登録する戻り先と同じ", () => {
    // 端点の文字列は名前から組み立てる（ソースに書くと漏れの検査に当たる。#98）
    const domain = "acme-test-login";
    expect(idpResponseUrl(BASE_SETTINGS, "us-west-2")).toBe(`https://${domain}.auth.us-west-2.amazoncognito.com/oauth2/idpresponse`);
    expect(googleRedirectUri(BASE_SETTINGS, "us-west-2")).toBe(idpResponseUrl(BASE_SETTINGS, "us-west-2"));
  });
});

describe("applyTags", () => {
  function stackWithTwoResources(): Stack {
    const stack = new Stack(new App(), "T", { env: TEST_ENV });
    new Bucket(stack, "B");
    new Topic(stack, "N");
    return stack;
  }

  it("すべての資源に 2 つのタグが付く", () => {
    const stack = stackWithTwoResources();
    applyTags(stack, BASE_SETTINGS);
    const template = Template.fromStack(stack);
    expect(TAG_KEYS).toEqual(["app-prefix", "app-env"]);
    expect(untaggedResources(stack, BASE_SETTINGS)).toEqual([]);
    template.hasResourceProperties("AWS::S3::Bucket", {
      Tags: [
        { Key: "app-env", Value: "test" },
        { Key: "app-prefix", Value: "acme" },
      ],
    });
  });

  it("1 つの資源からタグを 1 つ外すと、欠けた資源として見つかる", () => {
    const stack = stackWithTwoResources();
    applyTags(stack, BASE_SETTINGS);
    Tags.of(stack.node.findChild("N")).remove("app-env");
    Template.fromStack(stack);
    const bad = untaggedResources(stack, BASE_SETTINGS);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain("AWS::SNS::Topic");
  });
});
