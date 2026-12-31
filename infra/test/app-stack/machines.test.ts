import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { ND_RUNTIME_MIN_VERSION } from "@nd-factory/contracts/machine-endpoint";
import { type Settings, localValues } from "@nd-factory/contracts/settings";
import { describe, expect, it } from "vitest";
import { BASE_SETTINGS, hourlyCostResources, nameViolations, resources, stackRuleViolations, tempNdRuntimeBundle, untaggedResources } from "../support.ts";
import { type FoundResource, type TemplateResource, apiFunction, build, functionNamed, newAppStack, soleResource, statementsFor, tableNamed, variablesOf, webDistribution } from "./support.ts";

const built = build(BASE_SETTINGS);

// 手元のマシンと手元の会話（#399 の Task 15）
describe("AppStack の手元のマシンと手元の会話の資源", () => {
  it("表 local は TTL と索引 purge-pending・local-sessions・container-sessions・listed-sessions を持ち、専用のカスタマーマネージドキーで暗号化し、残る", () => {
    const { id, resource } = tableNamed(built.template, "acme-test-db-local");
    expect(id.startsWith("DbLocal")).toBe(true);
    expect(resource.DeletionPolicy).toBe("Retain");
    const props = resource.Properties as Record<string, unknown>;
    expect(props["TimeToLiveSpecification"]).toEqual({ AttributeName: "expire_at", Enabled: true });
    const indexes = props["GlobalSecondaryIndexes"] as { IndexName: string }[];
    expect(indexes.map((i) => i.IndexName)).toEqual(["purge-pending", "local-sessions", "container-sessions", "listed-sessions"]);
    const replica = (props["Replicas"] as { SSESpecification?: { KMSMasterKeyId: unknown } }[])[0]!;
    expect(JSON.stringify(replica.SSESpecification?.KMSMasterKeyId)).toContain("LocalKey");
    expect(props["SSESpecification"]).toEqual({ SSEEnabled: true, SSEType: "KMS" });
  });

  it("キーは自動の入れ替えを有効にし、スタックを消しても残る。ほかの表は暗号化のキーを持たない", () => {
    const key = soleResource(built.template, "LocalKey", (r) => r.Type === "AWS::KMS::Key" && JSON.stringify(r.Properties).includes("手元のマシン"));
    expect(key.props["EnableKeyRotation"]).toBe(true);
    const r = Object.values(resources(built.template)).find((x) => x.Type === "AWS::KMS::Key" && JSON.stringify(x.Properties).includes("手元のマシン"))!;
    expect(r.DeletionPolicy).toBe("Retain");
    expect(r.UpdateReplacePolicy).toBe("Retain");
    const users = tableNamed(built.template, "acme-test-db-users").resource.Properties as Record<string, unknown>;
    expect(JSON.stringify(users["Replicas"])).not.toContain("KMSMasterKeyId");
  });

  it("API の関数と WebSocket の関数は、照合と同じトランザクションで書く操作の記録の行を、表 audit へ追加できる（定期ジョブの関数は記録を書かない）", () => {
    const { id } = tableNamed(built.template, "acme-test-db-audit");
    expect(id.startsWith("DbAudit")).toBe(true);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const puts = statementsFor(built.template, functionNamed(built.template, name), "dynamodb:PutItem");
      expect(puts.some((st) => JSON.stringify(st["Resource"]).includes(id)), name).toBe(true);
    }
    const purge = statementsFor(built.template, functionNamed(built.template, "acme-test-local-purge"), "dynamodb:PutItem");
    expect(purge.some((st) => JSON.stringify(st["Resource"]).includes(id))).toBe(false);
  });

  it("API の関数と定期ジョブの関数は、承認の表を読み書きでき、チームの表は読むだけ、プロジェクトの表は行の更新まで（#6）。移しを片づける定期ジョブだけが、プロジェクトの行を置き換え、移しの索引を引ける（#285）。退会とチームの削除の残りを消す定期ジョブだけが、チームの行を消せる（#131）。アーカイブしたプロジェクトを片付ける定期ジョブだけが、プロジェクトの行を消せる（#3346）", () => {
    for (const name of ["acme-test-machine-api", "acme-test-local-purge"]) {
      const can = (action: string, table: string) =>
        statementsFor(built.template, functionNamed(built.template, name), `dynamodb:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${tableNamed(built.template, `acme-test-db-${table}`).id}"`));
      for (const action of ["GetItem", "Query", "PutItem", "UpdateItem", "DeleteItem"]) expect(can(action, "decisions"), `${name} ${action}`).toBe(true);
      expect(["GetItem", "PutItem", "UpdateItem", "DeleteItem"].map((a) => can(a, "teams"))).toEqual([true, false, false, name.endsWith("local-purge")]);
      expect(["GetItem", "UpdateItem", "ConditionCheckItem", "PutItem", "DeleteItem"].map((a) => can(a, "projects"))).toEqual([true, true, true, name.endsWith("local-purge"), name.endsWith("local-purge")]);
      const queries = statementsFor(built.template, functionNamed(built.template, name), "dynamodb:Query").some((st) => JSON.stringify(st["Resource"]).includes("/index/transfers"));
      expect(queries, name).toBe(name.endsWith("local-purge"));
    }
  });

  it("定期ジョブの関数は、退会とチームの削除の残りを消すために、表 users・notices・teams・secrets を引いて行を消せるが、行を書けない（#131）", () => {
    const purge = functionNamed(built.template, "acme-test-local-purge");
    const can = (action: string, table: string) => statementsFor(built.template, purge, `dynamodb:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${tableNamed(built.template, `acme-test-db-${table}`).id}"`));
    for (const table of ["users", "notices", "teams", "secrets"]) expect(["Query", "DeleteItem", "UpdateItem"].map((a) => can(a, table)), table).toEqual([true, true, false]);
    expect(["Query", "DeleteItem"].map((a) => can(a, "users")).concat(can("PutItem", "users"))).toEqual([true, true, false]);
  });

  it("本文の S3 の保存先を作らない（置き場はフロントの配信と、画像の一時置き場・再開用のコピーの置き場・プラグインの検索の元の写しの置き場だけ）", () => {
    built.template.resourceCountIs("AWS::S3::Bucket", 4);
  });

  it("WebSocket API は $connect と $default を machine-socket-fn の関数へつなぎ、認可を付けない", () => {
    const api = soleResource(built.template, "WebSocket API", (r) => r.Type === "AWS::ApiGatewayV2::Api" && r.Properties?.ProtocolType === "WEBSOCKET" && r.Properties?.["Name"] === "acme-test-machine-socket");
    const ofApi = (r: TemplateResource) => JSON.stringify(r.Properties?.["ApiId"]) === JSON.stringify({ Ref: api.id });
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route" && ofApi(r) && String(r.Properties?.["RouteKey"]).startsWith("$"));
    expect(routes.map((r) => r.Properties?.["RouteKey"]).sort()).toEqual(["$connect", "$default"]);
    for (const route of routes) expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
    const stage = Object.values(resources(built.template)).find((r) => r.Type === "AWS::ApiGatewayV2::Stage" && ofApi(r) && r.Properties?.["StageName"] === "acme-test-ws");
    expect(stage?.Properties?.["AutoDeploy"]).toBe(true);
  });

  it("エンドポイント machine の経路は JWT の認可を持たず、api-fn でなく machine の関数へつながる。PC から転送の値の受け取りだけは受け取りの関数へつながる", () => {
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route");
    const machine = routes.filter((r) => String(r.Properties?.["RouteKey"]).startsWith("POST /v1/machine/"));
    expect(machine.length).toBeGreaterThan(0);
    const targets = machine.map((route) => {
      expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
      expect(route.Properties?.["AuthorizerId"]).toBeUndefined();
      const integrationId = JSON.stringify(route.Properties?.["Target"]).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      const uri = JSON.stringify(resources(built.template)[integrationId]?.Properties?.["IntegrationUri"]);
      return [String(route.Properties?.["RouteKey"]), uri.includes("SecretIntakeFunction") ? "intake" : uri.includes("MachineApiFunction") ? "machine" : "other"];
    });
    expect(targets.filter(([, to]) => to !== "machine")).toEqual([["POST /v1/machine/secret_transfers/deliver", "intake"]]);
  });

  it("人が呼ぶ操作を受ける api-fn は、表 local の読み書き・キーの使用・接続の管理の権限を持つ", () => {
    const fn = functionNamed(built.template, "acme-test-api-fn");
    const { id } = tableNamed(built.template, "acme-test-db-local");
    expect(statementsFor(built.template, fn, "dynamodb:PutItem").some((st) => JSON.stringify(st["Resource"]).includes(id))).toBe(true);
    expect(JSON.stringify(statementsFor(built.template, fn, "kms:Decrypt"))).toContain("LocalKey");
    expect(JSON.stringify(statementsFor(built.template, fn, "execute-api:ManageConnections")[0]?.["Resource"])).toContain("MachineSocketApi");
  });

  it("API の関数は接続を管理する権限と、表・WebSocket・配布物の環境変数を持つ", () => {
    const fn = functionNamed(built.template, "acme-test-machine-api");
    const variables = variablesOf(fn);
    expect(Object.keys(variables)).toEqual(
      expect.arrayContaining(["LOCAL_TABLE", "MACHINE_SOCKET_URL", "MACHINE_SOCKET_ENDPOINT", "ND_RUNTIME_DOWNLOAD_URL", "ND_RUNTIME_SHA256", "API_URL"]),
    );
    expect(variables["LOCAL_TABLE"]).toBe("acme-test-db-local");
    const manage = statementsFor(built.template, fn, "execute-api:ManageConnections");
    // 起こす合図の API と、セッションのエディターの中継の API（チケットを渡し、切る）
    expect(manage).toHaveLength(2);
    expect(JSON.stringify(manage.map((st) => st["Resource"]))).toContain("MachineSocketApi");
    expect(JSON.stringify(manage.map((st) => st["Resource"]))).toContain("EditorRelayApi");
  });

  it("WebSocket の関数は表 local を読み書きでき、表の名前の環境変数を持つ（URL は循環を避けて持たない）", () => {
    const fn = functionNamed(built.template, "acme-test-machine-socket");
    const variables = variablesOf(fn);
    expect(variables["LOCAL_TABLE"]).toBe("acme-test-db-local");
    expect(variables["MACHINE_SOCKET_URL"]).toBeUndefined();
    expect(statementsFor(built.template, fn, "dynamodb:PutItem").length).toBeGreaterThan(0);
    expect(statementsFor(built.template, fn, "kms:Decrypt").length).toBeGreaterThan(0);
  });

  it("名前・タグ・費用・スタックの決まりを守る", () => {
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(built.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

describe("AppStack の画像の一時置き場", () => {
  // 会話の文に添える画像（#1045）。docs/nd-factory/detail/machine-messages.md の「画像で守ること」
  const imagesBucket = () => soleResource(built.template, "InputImagesBucket", (r) => r.Type === "AWS::S3::Bucket" && JSON.stringify(r.Properties).includes("expire-input-images"));

  it("画像の一時置き場は公開せず SSE-S3 で暗号化し、バージョニングを使わず、1 日の後に画像と途中の送信を、30 日の後に待たせる文の画像の写しを消す", () => {
    const { props } = imagesBucket();
    expect(props["PublicAccessBlockConfiguration"]).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(props["BucketEncryption"]).toEqual({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] });
    expect(props["VersioningConfiguration"]).toBeUndefined();
    expect(props["LifecycleConfiguration"]).toEqual({
      Rules: [
        { Id: "expire-input-images", Status: "Enabled", Prefix: "mch_", ExpirationInDays: 1, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } },
        { Id: "expire-held-input-images", Status: "Enabled", Prefix: "held/", ExpirationInDays: 30, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } },
      ],
    });
  });

  it("画像の一時置き場の CORS は、フロントのオリジンからの POST だけを許す", () => {
    const webOrigin = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] };
    expect(imagesBucket().props["CorsConfiguration"]).toEqual({ CorsRules: [{ AllowedOrigins: [webOrigin], AllowedMethods: ["POST"], MaxAge: 3600 }] });
  });

  it("画像の一時置き場は HTTPS でない要求を拒む", () => {
    const { id } = imagesBucket();
    const policy = Object.values(resources(built.template)).find((r) => r.Type === "AWS::S3::BucketPolicy" && JSON.stringify(r.Properties?.["Bucket"]).includes(id));
    expect(JSON.stringify(policy?.Properties?.["PolicyDocument"])).toContain('"aws:SecureTransport":"false"');
  });

  it("画像の一時置き場へ、api-fn は置く・読む・消す、マシンの API の関数は読む・消すだけができ、ほかの関数は触れない", () => {
    const { id } = imagesBucket();
    const can = (fn: FoundResource, action: string) => statementsFor(built.template, fn, `s3:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${id}"`));
    const actions = ["PutObject", "GetObject", "DeleteObject", "ListBucket"];
    expect(actions.map((a) => can(apiFunction(built.template), a))).toEqual([true, true, true, false]);
    expect(actions.map((a) => can(functionNamed(built.template, "acme-test-machine-api"), a))).toEqual([false, true, true, false]);
    for (const name of ["acme-test-machine-socket", "acme-test-local-purge"]) expect(actions.map((a) => can(functionNamed(built.template, name), a)), name).toEqual([false, false, false, false]);
  });
});

describe("AppStack の再開用のコピーの置き場", () => {
  // docs/nd-factory/session-move.md の「置き場と消える時」（#2255）
  const carriesBucket = () => soleResource(built.template, "SessionCarriesBucket", (r) => r.Type === "AWS::S3::Bucket" && JSON.stringify(r.Properties).includes("expire-session-carries"));

  it("消す処理がどれも動かなくても、3 日の後にライフサイクルが置き場の全部と途中の送信を消し、古い版を残さない", () => {
    const { props } = carriesBucket();
    expect(props["LifecycleConfiguration"]).toEqual({ Rules: [{ Id: "expire-session-carries", Status: "Enabled", ExpirationInDays: 3, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 3 } }] });
    expect(props["VersioningConfiguration"]).toBeUndefined();
  });

  it("公開せず SSE-S3 で暗号化し、ブラウザーから触れさせず、HTTPS でない要求を拒む", () => {
    const { id, props } = carriesBucket();
    expect(props["PublicAccessBlockConfiguration"]).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(props["BucketEncryption"]).toEqual({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] });
    expect(props["CorsConfiguration"]).toBeUndefined();
    const policy = soleResource(built.template, "SessionCarriesBucket の方針", (r) => r.Type === "AWS::S3::BucketPolicy" && JSON.stringify(r.Properties?.["Bucket"]) === JSON.stringify({ Ref: id }));
    const arn = { "Fn::GetAtt": [id, "Arn"] };
    expect((policy.props["PolicyDocument"] as { Statement: unknown[] }).Statement).toEqual([
      { Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } }, Effect: "Deny", Principal: { AWS: "*" }, Resource: [arn, { "Fn::Join": ["", [arn, "/*"]] }] },
    ]);
  });

  it("マシンの API の関数は置く・読む・消す、api-fn と定期ジョブの関数は消すだけができ、ほかのロールは触れない。名前は 3 つの関数だけが受ける", () => {
    const { id } = carriesBucket();
    const all = Object.values(resources(built.template));
    const granted = all
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => {
        const statements = (r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement;
        const roles = (r.Properties?.["Roles"] as { Ref: string }[]).map((role) => role.Ref);
        return statements.filter((st) => JSON.stringify(st.Resource).includes(`"${id}"`)).map((st) => ({ roles, actions: [st.Action].flat(), resource: st.Resource }));
      });
    const roleOf = (fn: FoundResource) => (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const objects = { "Fn::Join": ["", [{ "Fn::GetAtt": [id, "Arn"] }, "/*"]] };
    const [machine, user, purge] = [functionNamed(built.template, "acme-test-machine-api"), apiFunction(built.template), functionNamed(built.template, "acme-test-local-purge")];
    expect(granted).toHaveLength(3);
    expect(granted).toEqual(
      expect.arrayContaining([
        { roles: [roleOf(machine)], actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], resource: objects },
        { roles: [roleOf(user)], actions: ["s3:DeleteObject"], resource: objects },
        { roles: [roleOf(purge)], actions: ["s3:DeleteObject"], resource: objects },
      ]),
    );
    for (const fn of [machine, user, purge]) expect(variablesOf(fn)["SESSION_CARRIES_BUCKET"]).toEqual({ Ref: id });
    expect(all.filter((r) => r.Type === "AWS::Lambda::Function" && JSON.stringify(r.Properties?.["Environment"] ?? {}).includes(`"${id}"`))).toHaveLength(3);
  });
});

describe("AppStack のプラグインの検索の元の写しの置き場", () => {
  // docs/nd-factory/plugin-catalog.md（#2963）
  const catalogBucket = () => {
    const { Ref: id } = variablesOf(apiFunction(built.template))["PLUGIN_CATALOG_BUCKET"] as { Ref: string };
    return { id, props: resources(built.template)[id]?.Properties ?? {} };
  };

  it("公開せず SSE-S3 で暗号化し、古い版を残さず、HTTPS でない要求を拒む", () => {
    const { id, props } = catalogBucket();
    expect(props["PublicAccessBlockConfiguration"]).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(props["BucketEncryption"]).toEqual({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] });
    expect(props["VersioningConfiguration"]).toBeUndefined();
    const policy = soleResource(built.template, "PluginCatalogBucket の方針", (r) => r.Type === "AWS::S3::BucketPolicy" && JSON.stringify(r.Properties?.["Bucket"]) === JSON.stringify({ Ref: id }));
    expect(JSON.stringify(policy.props["PolicyDocument"])).toContain('"aws:SecureTransport":"false"');
  });

  it("api-fn と MCP Registry を取得する関数だけが読む・置く・写しの有無を見ることができ、消せない。ほかの関数は触れない", () => {
    const { id } = catalogBucket();
    const can = (fn: FoundResource, action: string) => statementsFor(built.template, fn, `s3:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${id}"`));
    const actions = ["GetObject", "PutObject", "ListBucket", "DeleteObject"];
    for (const fn of [apiFunction(built.template), functionNamed(built.template, "acme-test-registry-fetch")]) expect(actions.map((a) => can(fn, a))).toEqual([true, true, true, false]);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket", "acme-test-local-purge"]) expect(actions.map((a) => can(functionNamed(built.template, name), a)), name).toEqual([false, false, false, false]);
  });

  it("MCP Registry を取得する関数は、15 分の期限で、api-fn だけが起こせる。失敗しても Lambda に繰り返させない（#3753）", () => {
    const api = apiFunction(built.template);
    const fetcher = functionNamed(built.template, "acme-test-registry-fetch");
    expect(fetcher.props["Timeout"]).toBe(900);
    expect(variablesOf(api)["REGISTRY_FETCH_FUNCTION_NAME"]).toEqual({ Ref: fetcher.id });
    const targets = (type: string) => Object.values(resources(built.template)).filter((r) => r.Type === type && JSON.stringify(r.Properties?.["FunctionName"]).includes(`"${fetcher.id}"`));
    expect(targets("AWS::Lambda::Permission").map((r) => r.Properties)).toMatchObject([{ Action: "lambda:InvokeFunction", Principal: api.props["Role"] }]);
    expect(targets("AWS::Lambda::EventInvokeConfig").map((r) => r.Properties)).toMatchObject([{ MaximumRetryAttempts: 0 }]);
  });
});

describe("AppStack の nd ランタイムの配布物", () => {
  it("配布物は /downloads/ に、名前へ SHA-256 の先頭 12 字を入れて置き、URL と値を API の関数へ渡す", () => {
    const content = "// nd-runtime 2026.1216.2230\nexport const main = () => 7;\n";
    const sha = createHash("sha256").update(content).digest("hex");
    // 置く名前は、アセットのディレクトリの中の相対パスに現れる（テンプレートにはアセットの ID だけが入る）。
    // アセットの写しを見るので、写しを飛ばす newApp は使わない
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    const template = Template.fromStack(newAppStack(BASE_SETTINGS, app, tempNdRuntimeBundle(content)));
    const out = app.synth().directory;
    const variables = variablesOf(functionNamed(template, "acme-test-machine-api"));
    expect(variables["ND_RUNTIME_SHA256"]).toBe(sha);
    expect(JSON.stringify(variables["ND_RUNTIME_DOWNLOAD_URL"])).toContain(`/downloads/nd-runtime-${sha.slice(0, 12)}.mjs`);
    const file = join(out, readdirSync(out).find((d) => d.startsWith("asset.") && existsSync(join(out, d, "downloads", `nd-runtime-${sha.slice(0, 12)}.mjs`)))!, "downloads", `nd-runtime-${sha.slice(0, 12)}.mjs`);
    expect(readFileSync(file, "utf8")).toBe(content);
    // 登録のスクリプト nd-setup.sh も同じ決まりで置き、URL と値を渡す（#1718）
    const setup = readFileSync(join(dirname(tempNdRuntimeBundle(content)), "nd-setup.sh"));
    const setupSha = createHash("sha256").update(setup).digest("hex");
    expect(variables["ND_SETUP_SHA256"]).toBe(setupSha);
    expect(JSON.stringify(variables["ND_SETUP_URL"])).toContain(`/downloads/nd-setup-${setupSha.slice(0, 12)}.sh`);
    const setupFile = join(out, readdirSync(out).find((d) => existsSync(join(out, d, "downloads", `nd-setup-${setupSha.slice(0, 12)}.sh`)))!, "downloads", `nd-setup-${setupSha.slice(0, 12)}.sh`);
    expect(readFileSync(setupFile)).toEqual(setup);
    // コンテナの部分も同じ決まりで置く（#1765）
    const containerSha = createHash("sha256").update(readFileSync(join(dirname(tempNdRuntimeBundle(content)), "nd-runtime-container.mjs"))).digest("hex");
    expect(readdirSync(out).some((d) => existsSync(join(out, d, "downloads", `nd-runtime-container-${containerSha.slice(0, 12)}.mjs`)))).toBe(true);
    // フロント・nd ランタイムの配布物の 2 つ
    const deployments = Object.values(resources(template)).filter((r) => r.Type === "Custom::CDKBucketDeployment");
    expect(deployments).toHaveLength(2);
    // 古い版のファイルを消さない
    expect(deployments.every((d) => d.Properties?.["Prune"] === false)).toBe(true);
  });

  it("束ねた nd ランタイムが無いと合成で投げる", () => {
    expect(() => newAppStack(BASE_SETTINGS, undefined, "/nonexistent-dir/nd-runtime.mjs")).toThrow(/npm run build:web/);
  });
});

describe("AppStack の量の上限と最小の版", () => {
  const FIELDS = ["LOCAL_MAX_STORED_BYTES", "LOCAL_MAX_REQUESTS_PER_MINUTE", "LOCAL_MAX_MACHINES_PER_USER", "ND_RUNTIME_MIN_VERSION"] as const;

  it("設置の設定に local が無ければ、API の関数と WebSocket の関数の環境変数が既定の値になる", () => {
    const built = build(BASE_SETTINGS);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const variables = variablesOf(functionNamed(built.template, name));
      expect(variables["LOCAL_MAX_STORED_BYTES"], name).toBe(String(localValues(BASE_SETTINGS).maxStoredBytes));
      expect(variables["LOCAL_MAX_REQUESTS_PER_MINUTE"], name).toBe(String(localValues(BASE_SETTINGS).maxRequestsPerMinute));
      expect(variables["LOCAL_MAX_MACHINES_PER_USER"], name).toBe(String(localValues(BASE_SETTINGS).maxMachinesPerUser));
      expect(variables["ND_RUNTIME_MIN_VERSION"], name).toBe(ND_RUNTIME_MIN_VERSION);
    }
  });

  it.each([
    { max_stored_mb_per_machine: 1, max_requests_per_minute: 30, max_machines_per_user: 1 },
    { max_stored_mb_per_machine: 102_400, max_requests_per_minute: 6_000, max_machines_per_user: 100, min_runtime_version: "9.9.9" },
  ])("local の値（%j）を 2 つの関数の環境変数へ入れる", (local) => {
    const settings: Settings = { ...BASE_SETTINGS, local };
    const expected = localValues(settings);
    const built = build(settings);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const variables = variablesOf(functionNamed(built.template, name));
      expect(FIELDS.map((f) => variables[f]), name).toEqual([
        String(expected.maxStoredBytes),
        String(expected.maxRequestsPerMinute),
        String(expected.maxMachinesPerUser),
        expected.minRuntimeVersion,
      ]);
    }
  });
});
