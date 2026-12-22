import { describe, expect, it } from "vitest";
import { hourlyCostResources, resources, stackRuleViolations } from "../support.ts";
import { type TemplateResource, buildLocal, functionNamed, soleResource, statementsFor, tableNamed, variablesOf, webDistribution } from "./support.ts";

// セッションのエディター（#681。docs/nd-factory/detail/session-editor.md の「要る権限と月額」）
describe("AppStack のセッションのエディターの中継", () => {
  const built = buildLocal();
  const relay = () => functionNamed(built.template, "acme-test-editor-relay");
  const relayApi = () => soleResource(built.template, "中継の API", (r) => r.Type === "AWS::ApiGatewayV2::Api" && r.Properties?.["Name"] === "acme-test-editor-relay");

  it("足したロールの許可は、中継の API の接続の管理とチケットの表の読み書きだけである", () => {
    const fn = relay();
    const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const roleResource = resources(built.template)[role]!;
    // 管理の方針はログを書く基本の方針だけ
    expect(JSON.stringify(roleResource.Properties?.["ManagedPolicyArns"])).toContain("AWSLambdaBasicExecutionRole");
    expect((roleResource.Properties?.["ManagedPolicyArns"] as unknown[]).length).toBe(1);
    expect(roleResource.Properties?.["Policies"]).toBeUndefined();
    const statements = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::IAM::Policy" && ((r.Properties?.["Roles"] ?? []) as { Ref?: string }[]).some((x) => x.Ref === role))
      .flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown; Effect: string }[] }).Statement);
    const { id: tableId } = tableNamed(built.template, "acme-test-editor-tickets");
    const actions = statements.flatMap((st) => [st.Action].flat()).sort();
    expect(actions).toEqual(["dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "execute-api:ManageConnections"]);
    for (const st of statements) {
      expect(st.Effect).toBe("Allow");
      const resource = JSON.stringify(st.Resource);
      if ([st.Action].flat().includes("execute-api:ManageConnections")) {
        expect(resource).toContain(relayApi().id);
        expect(resource).not.toContain("MachineSocketApi");
      } else {
        expect(st.Resource).toEqual({ "Fn::GetAtt": [tableId, "Arn"] });
      }
    }
  });

  it("チケットを出し切る api-fn・マシンの API の関数・定期ジョブの関数に、チケットの表の読み書きと中継の API の接続の管理と、中継の値の環境変数を足す", () => {
    const { id: tableId } = tableNamed(built.template, "acme-test-editor-tickets");
    for (const name of ["acme-test-api-fn", "acme-test-machine-api", "acme-test-local-purge"]) {
      const fn = functionNamed(built.template, name);
      const table = statementsFor(built.template, fn, "dynamodb:ConditionCheckItem").filter((st) => JSON.stringify(st["Resource"]) === JSON.stringify({ "Fn::GetAtt": [tableId, "Arn"] }));
      expect([name, [table[0]?.["Action"]].flat().sort()]).toEqual([name, ["dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]]);
      const manage = statementsFor(built.template, fn, "execute-api:ManageConnections").filter((st) => JSON.stringify(st["Resource"]).includes(relayApi().id));
      expect([name, manage.length]).toEqual([name, 1]);
      const variables = variablesOf(fn);
      expect([name, Object.keys(variables).filter((key) => key.startsWith("EDITOR_")).sort()]).toEqual([name, ["EDITOR_RELAY_ENDPOINT", "EDITOR_RELAY_URL", "EDITOR_TABLE"]]);
      expect(variables["EDITOR_TABLE"]).toEqual({ Ref: tableId });
    }
  });

  it("中継の API は $connect・$disconnect・$default を中継の関数へつなぎ、ステージの名前は起こす合図の API と同じ形にする", () => {
    const api = relayApi();
    expect(api.props["ProtocolType"]).toBe("WEBSOCKET");
    const ofApi = (r: TemplateResource) => JSON.stringify(r.Properties?.["ApiId"]) === JSON.stringify({ Ref: api.id });
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route" && ofApi(r));
    expect(routes.map((r) => r.Properties?.["RouteKey"]).sort()).toEqual(["$connect", "$default", "$disconnect"]);
    for (const route of routes) {
      expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
      const integrationId = JSON.stringify(route.Properties?.["Target"]).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(JSON.stringify(resources(built.template)[integrationId]?.Properties?.["IntegrationUri"])).toContain("EditorRelayFunction");
    }
    const stage = Object.values(resources(built.template)).find((r) => r.Type === "AWS::ApiGatewayV2::Stage" && ofApi(r));
    expect(stage?.Properties?.["StageName"]).toBe("acme-test-ws");
  });

  it("チケットの表はオンデマンドで TTL を持ち、索引を持たない", () => {
    const { resource } = tableNamed(built.template, "acme-test-editor-tickets");
    const props = resource.Properties as Record<string, unknown>;
    expect(props["BillingMode"]).toBe("PAY_PER_REQUEST");
    expect(props["TimeToLiveSpecification"]).toEqual({ AttributeName: "expire_at", Enabled: true });
    expect(props["GlobalSecondaryIndexes"]).toBeUndefined();
    expect(props["KeySchema"]).toEqual([{ AttributeName: "pk", KeyType: "HASH" }]);
  });

  it("エディターのオリジンは既定のドメインの別の配信で、フロントの置き場と別の置き場を読み、中継の関数はフロントのオリジンを受ける", () => {
    const editor = soleResource(built.template, "エディターの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown }).Comment === "acme-test-editor");
    const config = editor.props["DistributionConfig"] as { Aliases?: unknown; Origins: { DomainName: unknown }[]; DefaultCacheBehavior: { ViewerProtocolPolicy: string } };
    expect(config.Aliases).toBeUndefined();
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
    const web = webDistribution(built.template).props["DistributionConfig"] as { Origins: { DomainName: unknown }[] };
    expect(JSON.stringify(config.Origins[0]?.DomainName)).not.toBe(JSON.stringify(web.Origins[0]?.DomainName));
    // エディターのパネルはフロントのオリジンから中継へつなぐ（session-editor.md の「決めたこと」のオリジン）
    expect(variablesOf(relay())["WEB_ORIGIN"]).toEqual({ "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] });
    expect(variablesOf(relay())["EDITOR_ORIGIN"]).toBeUndefined();
  });

  it("エディターのオリジンの応答には、viewer response の関数がフロントのオリジンと中継の URL を入れた CSP を付ける", () => {
    const editor = soleResource(built.template, "エディターの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown }).Comment === "acme-test-editor");
    const associations = (editor.props["DistributionConfig"] as { DefaultCacheBehavior: { FunctionAssociations?: { EventType: string; FunctionARN: unknown }[] } }).DefaultCacheBehavior.FunctionAssociations ?? [];
    const fn = soleResource(built.template, "ヘッダーの関数", (r) => r.Type === "AWS::CloudFront::Function" && r.Properties?.["Name"] === "acme-test-editor-headers");
    expect(associations).toEqual([{ EventType: "viewer-response", FunctionARN: { "Fn::GetAtt": [fn.id, "FunctionARN"] } }]);
    const code = JSON.stringify(fn.props["FunctionCode"]);
    expect(code).toContain("frame-ancestors https://");
    expect(code).toContain(webDistribution(built.template).id);
    expect(code).toContain(relayApi().id);
    expect(code).toContain("https://open-vsx.org");
  });

  it("エディターのオリジンの置き場には何も載せない", () => {
    const deployments = Object.values(resources(built.template)).filter((r) => r.Type === "Custom::CDKBucketDeployment");
    expect(deployments.length).toBeGreaterThan(0);
    expect(deployments.filter((r) => JSON.stringify(r.Properties).includes("EditorBucket"))).toEqual([]);
  });

  it("中継の関数は VPC の外で動き、決まりと費用の検査に当たらない", () => {
    expect(relay().props["VpcConfig"]).toBeUndefined();
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});
