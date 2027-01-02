import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restrictBootstrapTemplate } from "../lib/app-bootstrap-template.ts";
import type { GuardConfig } from "../lib/assembly-check.ts";
import {
  type AwsCli,
  approvedDataLoss,
  checkBootstrapVersion,
  checkExecutionRole,
  checkPolicyDocuments,
  checkSettings,
  checkSimulations,
  checkTemplateObject,
  checkTrigger,
  checkUsersTableEmpty,
  crowdedIndexChanges,
  main as guardMain,
  recreatedUsersTables,
  replacedDataResources,
  runDeployGuard,
} from "../lib/deploy-guard.ts";
import { BUCKET, GUARD, type Manifest, QUALIFIER, mutated, realAssembly, stackProps } from "./guard-support.ts";
import { TEST_ENV, matches, standardBootstrapTemplate } from "./support.ts";

type Statement = {
  Effect: "Allow" | "Deny";
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

// 生成した bootstrap の方針を、アクションと資源と条件で評価する小さなシミュレーター
function evaluate(statements: Statement[], action: string, resource: string, context: Record<string, string>): string {
  const applies = (s: Statement) => {
    const resources = typeof s.Resource === "string" ? [s.Resource] : Array.isArray(s.Resource) ? (s.Resource as string[]) : [];
    // Fn::Sub の資源（アプリ専用の実行のロール）は、その名前にだけ当たる
    const target = resources.length > 0 ? resources : [GUARD.appArns.executionRole];
    if (![s.Action].flat().some((a) => matches(a, action)) || !target.some((r) => matches(r, resource))) return false;
    return Object.entries(s.Condition ?? {}).every(([operator, entries]) =>
      Object.entries(entries).every(([key, value]) => {
        const found = context[key] !== undefined && [value].flat().includes(context[key]);
        return operator === "StringNotEquals" ? !found : found;
      }),
    );
  };
  const found = statements.filter(applies);
  if (found.some((s) => s.Effect === "Deny")) return "explicitDeny";
  return found.length > 0 ? "allowed" : "implicitDeny";
}

const BOOTSTRAP = JSON.parse(
  restrictBootstrapTemplate(standardBootstrapTemplate(), {
    ...TEST_ENV,
    partition: "aws",
    settings: { prefix: "acme", environment: "test" },
    directRoleArns: [],
  }),
) as { Resources: Record<string, { Properties: Record<string, unknown> }> };

const DEPLOY_ROLE_STATEMENTS = (
  BOOTSTRAP.Resources.DeploymentActionRole!.Properties.Policies as Array<{ PolicyDocument: { Statement: Statement[] } }>
)[0]!.PolicyDocument.Statement;
// 実行のロールには 2 つの実行の管理ポリシーが付く。実効の権限は両方の文で評価する
const EXECUTION_STATEMENTS = ["NdExecutionPolicy", "NdLocalExecutionPolicy"].flatMap(
  (id) => (BOOTSTRAP.Resources[id]!.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
);
const POLICY_RESOURCES: Record<string, string> = {
  [GUARD.appArns.executionPolicy]: "NdExecutionPolicy",
  [GUARD.appArns.localExecutionPolicy]: "NdLocalExecutionPolicy",
  [GUARD.appArns.boundaryPolicy]: "NdAppBoundary",
};

const SETTINGS_VALUE = '{\n  "prefix": "acme",\n  "environment": "test"\n}\n';
const SETTINGS_SHA = createHash("sha256").update(SETTINGS_VALUE, "utf8").digest("hex");

type Reply = { status: number; stdout: string; stderr: string };
const ok = (value: unknown): Reply => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const fail = (code: string): Reply => ({ status: 254, stdout: "", stderr: `An error occurred (${code}) when calling: 作り物` });

type Call = { args: string[]; env: Record<string, string> | undefined };
type Query = { role: string; action: string; resource: string; roleArn: string | undefined };
type World = {
  trigger?: string;
  value?: string;
  version?: number;
  settings?: Reply;
  record?: Reply;
  attached?: string[];
  inline?: string[];
  // 管理ポリシーのデフォルトのバージョンの本文の差し替え
  documents?: Record<string, unknown>;
  decide?: (query: Query) => string | undefined;
  bootstrap?: Reply;
  assume?: Reply;
  object?: string | Reply;
  put?: Reply;
  // 反映済みのアプリのスタックのテンプレート（get-template の応答）。既定は合成の結果と同じテンプレート
  deployed?: Reply;
  // db-users の IdP の主体の一意の行を数えた応答
  scan?: Reply;
};

const option = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

// 期待どおりの AWS を偽る。実効の権限は、生成した bootstrap の方針で評価する
function fakeAws(world: World = {}) {
  const calls: Call[] = [];
  let stored = world.object;
  const aws: AwsCli = async (args, env) => {
    calls.push({ args, env });
    const command = `${args[0]} ${args[1]}`;
    switch (command) {
      case "codepipeline get-pipeline-execution":
        return ok({ pipelineExecution: { trigger: world.trigger === "" ? {} : { triggerType: world.trigger ?? "WebhookV2" } } });
      case "ssm get-parameter": {
        const name = option(args, "--name")!;
        if (name === GUARD.recordParameter) return world.record ?? fail("ParameterNotFound");
        if (name.startsWith("/cdk-bootstrap/")) return world.bootstrap ?? ok({ Parameter: { Value: "33" } });
        return world.settings ?? ok({ Parameter: { Value: world.value ?? SETTINGS_VALUE, Version: world.version ?? 3 } });
      }
      case "iam list-attached-role-policies":
        return ok({
          AttachedPolicies: (world.attached ?? [GUARD.appArns.executionPolicy, GUARD.appArns.localExecutionPolicy]).map((PolicyArn) => ({
            PolicyArn,
          })),
        });
      case "iam list-role-policies":
        return ok({ PolicyNames: world.inline ?? [] });
      case "iam get-policy":
        return ok({ Policy: { DefaultVersionId: "v1" } });
      case "iam get-policy-version": {
        const arn = option(args, "--policy-arn")!;
        const Document = world.documents?.[arn] ?? BOOTSTRAP.Resources[POLICY_RESOURCES[arn]!]!.Properties.PolicyDocument;
        return ok({ PolicyVersion: { Document } });
      }
      case "iam simulate-principal-policy": {
        const role = option(args, "--policy-source-arn")!;
        const entry = option(args, "--context-entries");
        const query = {
          role,
          action: option(args, "--action-names")!,
          resource: option(args, "--resource-arns")!,
          roleArn: entry ? /ContextKeyValues=([^,]+)/.exec(entry)![1] : undefined,
        };
        const statements = role === GUARD.appArns.deployRole ? DEPLOY_ROLE_STATEMENTS : EXECUTION_STATEMENTS;
        const context: Record<string, string> = query.roleArn ? { "cloudformation:RoleArn": query.roleArn } : {};
        const decision = world.decide?.(query) ?? evaluate(statements, query.action, query.resource, context);
        return ok({ EvaluationResults: [{ EvalDecision: decision }] });
      }
      case "sts assume-role":
        return world.assume ?? ok({ Credentials: { AccessKeyId: "id", SecretAccessKey: "secret", SessionToken: "token" } });
      case "s3api get-object": {
        if (stored === undefined) return fail("NoSuchKey");
        if (typeof stored !== "string") return stored;
        writeFileSync(args[args.indexOf("--output") - 1]!, stored);
        return ok({});
      }
      case "s3api put-object": {
        if (world.put) return world.put;
        stored = readFileSync(option(args, "--body")!, "utf8");
        return ok({});
      }
      case "cloudformation get-template":
        return world.deployed ?? ok({ TemplateBody: JSON.parse(templateText()) as unknown });
      case "dynamodb scan":
        return world.scan ?? ok({ Count: 0, ScannedCount: 0 });
      default:
        return fail("UnknownCommand");
    }
  };
  const commands = () => calls.map((c) => `${c.args[0]} ${c.args[1]}`);
  return { aws, calls, commands };
}

const GUARD_ENV = {
  ND_GUARD_CONFIG: JSON.stringify(GUARD),
  PIPELINE_EXECUTION_ID: "00000000-0000-0000-0000-210987654321",
  SETTINGS_VERSION: "3",
  SETTINGS_SHA256: SETTINGS_SHA,
};

const templateText = () => readFileSync(join(realAssembly(), "acme-test-app.template.json"), "utf8");

describe("runDeployGuard", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it("すべて通れば正常に返り、通った検査を記録に出し、設定の値と資格情報は出さない", async () => {
    const fake = fakeAws({ object: templateText() });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).resolves.toBeUndefined();
    const log = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(log).toContain("段階 human");
    expect(log).toContain("設定の版 3");
    expect(log).not.toContain("prefix");
    expect(log).not.toContain("secret");
    expect(fake.commands()).not.toContain("s3api put-object");
  });

  it.each(["ND_GUARD_CONFIG", "PIPELINE_EXECUTION_ID", "SETTINGS_VERSION", "SETTINGS_SHA256"])(
    "%s が無ければ AWS を呼ばずに止まる",
    async (name) => {
      const fake = fakeAws();
      await expect(runDeployGuard(realAssembly(), { ...GUARD_ENV, [name]: "" }, fake.aws)).rejects.toThrow(name);
      expect(fake.calls).toEqual([]);
    },
  );

  it("ND_GUARD_CONFIG を解析できなければ止まる", async () => {
    await expect(runDeployGuard(realAssembly(), { ...GUARD_ENV, ND_GUARD_CONFIG: "{" }, fakeAws().aws)).rejects.toThrow(
      /ND_GUARD_CONFIG/,
    );
  });

  const declared = JSON.stringify({ launch_declared: true, environment_kind: "production" });
  const development = JSON.stringify({ launch_declared: false, environment_kind: "development" });
  const withValue = (value: string) => ({ ...GUARD_ENV, SETTINGS_SHA256: createHash("sha256").update(value).digest("hex") });

  it.each([
    ["始まり方", { trigger: "StartPipelineExecution" }, GUARD_ENV, "ssm get-parameter"],
    ["設定の版", { version: 4 }, GUARD_ENV, "iam list-attached-role-policies"],
    ["宣言した本番", { value: declared }, withValue(declared), "iam list-attached-role-policies"],
    ["宣言の記録", { record: ok({ Parameter: { Value: "x" } }) }, GUARD_ENV, "iam list-attached-role-policies"],
    ["読めない宣言の記録", { record: fail("AccessDeniedException") }, GUARD_ENV, "iam list-attached-role-policies"],
    ["段階の値（ai を期待して未設定）", { value: development }, withValue(development), "iam list-attached-role-policies"],
    ["実行のロール", { attached: [] }, GUARD_ENV, "iam simulate-principal-policy"],
    ["実効の権限", { decide: () => "allowed" }, GUARD_ENV, "sts assume-role"],
    ["bootstrap の版", { bootstrap: ok({ Parameter: { Value: "1" } }) }, GUARD_ENV, "s3api get-object"],
    ["テンプレートの中身", { object: "{}" }, GUARD_ENV, "s3api put-object"],
  ] as Array<[string, World, Record<string, string>, string]>)(
    "%sの検査に失敗すれば止まり、後の検査を打たない",
    async (_name, world, env, later) => {
      const fake = fakeAws(world);
      await expect(runDeployGuard(realAssembly(), env, fake.aws)).rejects.toThrow();
      expect(fake.commands()).not.toContain(later);
    },
  );

  it("合成の結果の形が違えば、実効の権限の検査へ進まない", async () => {
    const dir = mutated<Manifest>("manifest.json", (m) => (stackProps(m).stackName = "acme-test-pipeline"));
    const fake = fakeAws();
    await expect(runDeployGuard(dir, GUARD_ENV, fake.aws)).rejects.toThrow(/アプリのスタックでない/);
    expect(fake.commands()).not.toContain("iam list-attached-role-policies");
  });

  // 反映済みのテンプレートで、db-users の表を別の論理 ID に置いたもの（次の反映が論理 ID を変える場面）
  const movedUsersTable = () => {
    const template = JSON.parse(templateText()) as { Resources: Record<string, unknown> };
    const { [GUARD.usersTable.logicalId]: table, ...rest } = template.Resources;
    expect(table).toBeDefined();
    return ok({ TemplateBody: { ...template, Resources: { ...rest, OldDbUsersTable: table } } });
  };
  const stackMissing: Reply = {
    status: 254,
    stdout: "",
    stderr: "An error occurred (ValidationError) when calling the GetTemplate operation: Stack with id acme-test-app does not exist",
  };

  it("db-users を作り直さない反映は、反映済みのテンプレートを読み、db-users を数えずに通る（#4 の受け入れ条件 45）", async () => {
    const fake = fakeAws({ object: templateText(), scan: ok({ Count: 3 }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).resolves.toBeUndefined();
    expect(fake.commands()).toContain("cloudformation get-template");
    expect(fake.commands()).not.toContain("dynamodb scan");
    const read = fake.calls.find((c) => c.args[0] === "cloudformation")!;
    expect(option(read.args, "--stack-name")).toBe("acme-test-app");
    // 反映のプロジェクトのロールで読む（引き受けた資格情報を渡さない）
    expect(read.env).toBeUndefined();
  });

  it("アプリのスタックがまだ無い最初の反映は、db-users を数えずに通る", async () => {
    const fake = fakeAws({ object: templateText(), deployed: stackMissing });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).resolves.toBeUndefined();
    expect(fake.commands()).not.toContain("dynamodb scan");
  });

  it("反映済みのテンプレートを読めなければ止まる", async () => {
    const fake = fakeAws({ object: templateText(), deployed: fail("AccessDenied") });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(/cloudformation get-template.*AccessDenied/);
    expect(fake.commands()).not.toContain("dynamodb scan");
  });

  it("db-users を作り直す反映は、IdP の主体の一意の行が 1 行でもあれば止まる（#4 の受け入れ条件 45）", async () => {
    const fake = fakeAws({ object: templateText(), deployed: movedUsersTable(), scan: ok({ Count: 1, ScannedCount: 5 }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(/db-users.*利用者の行がある/);
    expect(fake.commands()).toContain("dynamodb scan");
  });

  it("論理 ID と名前を両方変える反映は、置き換える前の表を反映済みの名前で数え、行があれば止まる（#367）", async () => {
    const template = JSON.parse(templateText()) as { Resources: Record<string, { Properties: Record<string, unknown> }> };
    const { [GUARD.usersTable.logicalId]: table, ...rest } = template.Resources;
    const old = { ...table!, Properties: { ...table!.Properties, TableName: "acme-test-db-users-old" } };
    const deployed = ok({ TemplateBody: { ...template, Resources: { ...rest, OldDbUsersTable: old } } });
    const fake = fakeAws({ object: templateText(), deployed, scan: ok({ Count: 2, ScannedCount: 5 }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(/db-users（acme-test-db-users-old）に利用者の行がある/);
    const scan = fake.calls.find((c) => c.args[0] === "dynamodb")!;
    expect(option(scan.args, "--table-name")).toBe("acme-test-db-users-old");
  });

  it("反映済みの db-users の名前がこの設置の接頭辞で始まらなければ、数えずに理由を出して止まる（#595）", async () => {
    const template = JSON.parse(templateText()) as { Resources: Record<string, { Properties: Record<string, unknown> }> };
    template.Resources[GUARD.usersTable.logicalId]!.Properties.TableName = "acme-test2-db-users";
    const fake = fakeAws({ object: templateText(), deployed: ok({ TemplateBody: template }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(
      /db-users（acme-test2-db-users）の名前がこの設置の接頭辞 acme-test- で始まらず/,
    );
    expect(fake.commands()).not.toContain("dynamodb scan");
  });

  it("db-users を作り直す反映でも、行が無ければ通り、通ったことを記録に出す", async () => {
    const fake = fakeAws({ object: templateText(), deployed: movedUsersTable(), scan: ok({ Count: 0, ScannedCount: 2 }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).resolves.toBeUndefined();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("db-users が空");
  });

  // 反映済みのテンプレートに、次のテンプレートに無いデータを持つ資源を足したもの（次の反映がそれを消す場面）
  const deployedWith = (resources: Record<string, unknown>) => {
    const template = JSON.parse(templateText()) as { Resources: Record<string, unknown> };
    return ok({ TemplateBody: { ...template, Resources: { ...template.Resources, ...resources } } });
  };

  it("データを持つ資源を消す反映は、自動では反映せず、資源の論理 ID と種類を示して止まる（#187）", async () => {
    const fake = fakeAws({ object: templateText(), deployed: deployedWith({ OldBucket: { Type: "AWS::S3::Bucket", DeletionPolicy: "Retain" } }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(
      /データを持つ資源を置き換えるか消す反映は、自動では反映しない（OldBucket（AWS::S3::Bucket））/,
    );
    expect(fake.commands()).not.toContain("dynamodb scan");
  });

  describe("持ち主が承認した資源（#1982）", () => {
    const NOW = Date.parse("2026-01-10T00:00:00Z");
    const OLD_BUCKET = { Type: "AWS::S3::Bucket", DeletionPolicy: "Delete" };
    const guardWith = (approved: unknown[], world: World) => {
      const value = JSON.stringify({ prefix: "acme", environment: "test", pipeline: { approved_data_loss: approved } });
      const fake = fakeAws({ object: templateText(), value, ...world });
      return { fake, run: runDeployGuard(realAssembly(), withValue(value), fake.aws, NOW) };
    };
    const approval = { id: "OldBucket", type: "AWS::S3::Bucket", until: "2026-01-12T00:00:00Z" };

    it("期限の内の承認がある資源を消す反映を通し、通した資源を記録に出す", async () => {
      await expect(guardWith([approval], { deployed: deployedWith({ OldBucket: OLD_BUCKET }) }).run).resolves.toBeUndefined();
      expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("承認で通すもの: OldBucket（AWS::S3::Bucket）");
    });

    it("承認した資源と一緒に、承認の無い資源を消す反映は止め、承認の無い資源だけを示す", async () => {
      const deployed = deployedWith({ OldBucket: OLD_BUCKET, OtherBucket: OLD_BUCKET });
      await expect(guardWith([approval], { deployed }).run).rejects.toThrow(/自動では反映しない（OtherBucket（AWS::S3::Bucket））/);
    });

    it("期限の過ぎた承認では止める", async () => {
      const deployed = deployedWith({ OldBucket: OLD_BUCKET });
      await expect(guardWith([{ ...approval, until: "2026-01-09T00:00:00Z" }], { deployed }).run).rejects.toThrow(/OldBucket/);
    });

    it("db-users は、承認があれば利用者の行を数えずに通す", async () => {
      const users = { id: "OldDbUsersTable", type: "AWS::DynamoDB::GlobalTable", until: approval.until };
      const { fake, run } = guardWith([users], { deployed: movedUsersTable(), scan: ok({ Count: 1 }) });
      await expect(run).resolves.toBeUndefined();
      expect(fake.commands()).not.toContain("dynamodb scan");
    });
  });

  it("db-users でない表を置き換える反映は、利用者の行を数えずに止まる（#187）", async () => {
    const template = JSON.parse(templateText()) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    const [id, table] = Object.entries(template.Resources).find(
      ([key, r]) => r.Type === "AWS::DynamoDB::GlobalTable" && key !== GUARD.usersTable.logicalId,
    )!;
    table.Properties.TableName = `${String(table.Properties.TableName)}-old`;
    const fake = fakeAws({ object: templateText(), deployed: ok({ TemplateBody: template }), scan: ok({ Count: 0 }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(new RegExp(`自動では反映しない（${id}（AWS::DynamoDB::GlobalTable））`));
    expect(fake.commands()).not.toContain("dynamodb scan");
  });

  it("版を飛ばして索引が 2 つ重なる反映は、表と索引の名前を示して止まる（#2950）", async () => {
    type Indexed = { Properties?: { GlobalSecondaryIndexes?: Array<{ IndexName: string }> } };
    const template = JSON.parse(templateText()) as { Resources: Record<string, Indexed> };
    // container-sessions をまだ持たない版（2026.12.27-2359 まで）を反映済みとする
    const local = Object.values(template.Resources).find((r) => r.Properties?.GlobalSecondaryIndexes?.some((i) => i.IndexName === "listed-sessions"))!;
    const added = ["container-sessions", "listed-sessions"];
    local.Properties!.GlobalSecondaryIndexes = local.Properties!.GlobalSecondaryIndexes!.filter((i) => !added.includes(i.IndexName));
    const fake = fakeAws({ object: templateText(), deployed: ok({ TemplateBody: template }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).rejects.toThrow(
      /索引を 2 つ以上変えられない（\S+（container-sessions・listed-sessions））.*間の版を古い順に 1 つずつ/,
    );
  });

  it("署名の鍵を消す反映は、データを失わないので止めない", async () => {
    const key = { Type: "AWS::KMS::Key", Properties: { KeySpec: "RSA_2048", KeyUsage: "SIGN_VERIFY" } };
    const fake = fakeAws({ object: templateText(), deployed: deployedWith({ OldSigningKey: key }) });
    await expect(runDeployGuard(realAssembly(), GUARD_ENV, fake.aws)).resolves.toBeUndefined();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("データを持つ資源を置き換えず、消さない");
  });

  it("main は、失敗すれば理由の 1 行を出して終了コード 1 にする", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const argv = process.argv;
    const before = process.exitCode;
    for (const [key, value] of Object.entries(GUARD_ENV)) vi.stubEnv(key, value);
    try {
      process.argv = ["node", "guard", realAssembly()];
      await guardMain(fakeAws({ object: templateText() }).aws);
      expect(process.exitCode).toBe(before);
      await guardMain(fakeAws({ trigger: "CreatePipeline" }).aws);
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]![0]).toMatch(/^反映しない: .*CreatePipeline/);
    } finally {
      process.argv = argv;
      process.exitCode = before;
      vi.unstubAllEnvs();
    }
  });
});

type Table = { Type: string; Properties: Record<string, unknown> };

const KEYS = [
  { AttributeName: "pk", KeyType: "HASH" },
  { AttributeName: "sk", KeyType: "RANGE" },
];
const USERS = { logicalId: "DbUsersTableA852859C", tableName: "acme-test-db-users" };
const usersTable = (props: Record<string, unknown> = {}, type = "AWS::DynamoDB::GlobalTable"): Table => ({
  Type: type,
  Properties: { TableName: USERS.tableName, KeySchema: KEYS, ...props },
});
const templateOf = (resources: Record<string, unknown>) => ({ Resources: { Bucket: { Type: "AWS::S3::Bucket" }, ...resources } });
const DEPLOYED = templateOf({ [USERS.logicalId]: usersTable() });

describe("recreatedUsersTables", () => {
  const OLD = [USERS.tableName];

  it("同じ論理 ID・名前・鍵・索引の表が次のテンプレートにあれば空", () => {
    expect(recreatedUsersTables(DEPLOYED, templateOf({ [USERS.logicalId]: usersTable({ Tags: [] }) }), USERS)).toEqual([]);
  });

  it("論理 ID だけを変えると、名前で見つけた反映済みの表を返す", () => {
    const next = templateOf({ DbUsersTableNEW00000: usersTable() });
    expect(recreatedUsersTables(DEPLOYED, next, { ...USERS, logicalId: "DbUsersTableNEW00000" })).toEqual(OLD);
  });

  it("名前だけを変えると、論理 ID で見つけた反映済みの表を、新しい名前でなく反映済みの名前で返す", () => {
    const next = templateOf({ [USERS.logicalId]: usersTable({ TableName: "acme-test-db-users2" }) });
    expect(recreatedUsersTables(DEPLOYED, next, { ...USERS, tableName: "acme-test-db-users2" })).toEqual(OLD);
  });

  it("論理 ID と名前を両方変えると、型と鍵が同じ反映済みの表を、反映済みの名前で返す（#367）", () => {
    const moved = { logicalId: "DbUsersTableNEW00000", tableName: "acme-test-db-users2" };
    const other = { OtherTable: usersTable({ TableName: "acme-test-db-other", KeySchema: [KEYS[0]] }) };
    const deployed = templateOf({ [USERS.logicalId]: usersTable(), ...other });
    const next = templateOf({ [moved.logicalId]: usersTable({ TableName: moved.tableName }), ...other });
    expect(recreatedUsersTables(deployed, next, moved)).toEqual(OLD);
    // 型が違う表は db-users としない
    const table = templateOf({ [USERS.logicalId]: usersTable({}, "AWS::DynamoDB::Table") });
    expect(recreatedUsersTables(table, next, moved)).toEqual([]);
  });

  it("鍵か索引の定義が変わると返す", () => {
    const keys = templateOf({ [USERS.logicalId]: usersTable({ KeySchema: [KEYS[0]] }) });
    expect(recreatedUsersTables(DEPLOYED, keys, USERS)).toEqual(OLD);
    const lsi = [{ IndexName: "by-time", KeySchema: KEYS, Projection: { ProjectionType: "KEYS_ONLY" } }];
    const indexed = templateOf({ [USERS.logicalId]: usersTable({ LocalSecondaryIndexes: lsi }) });
    expect(recreatedUsersTables(DEPLOYED, indexed, USERS)).toEqual(OLD);
    expect(recreatedUsersTables(indexed, indexed, USERS)).toEqual([]);
  });

  it("表を消すか、表の種類を変えると返す", () => {
    expect(recreatedUsersTables(DEPLOYED, templateOf({}), USERS)).toEqual(OLD);
    expect(recreatedUsersTables(DEPLOYED, templateOf({ [USERS.logicalId]: usersTable({}, "AWS::DynamoDB::Table") }), USERS)).toEqual(OLD);
  });

  it("反映済みのテンプレートに論理 ID の表も名前の表も無く、次に db-users も無ければ空（失う行が無い）", () => {
    const other = templateOf({ UsersTable9725E9C8: usersTable({ TableName: "acme-test-accounts" }) });
    expect(recreatedUsersTables(other, templateOf({}), USERS)).toEqual([]);
    // 論理 ID が同じでも表でない資源は db-users でない
    expect(recreatedUsersTables(templateOf({ [USERS.logicalId]: { Type: "AWS::S3::Bucket" } }), templateOf({}), USERS)).toEqual([]);
  });

  it("形の違うテンプレートか、名前の無い反映済みの表は、安全側で空にせず投げる", () => {
    expect(() => recreatedUsersTables("{}", DEPLOYED, USERS)).toThrow(/テンプレート/);
    expect(() => recreatedUsersTables(DEPLOYED, { Resources: [] }, USERS)).toThrow(/テンプレート/);
    expect(() => recreatedUsersTables(templateOf({ [USERS.logicalId]: { Type: "AWS::DynamoDB::GlobalTable" } }), DEPLOYED, USERS)).toThrow(/テンプレート/);
    const unnamed = templateOf({ [USERS.logicalId]: { Type: "AWS::DynamoDB::GlobalTable", Properties: { KeySchema: KEYS } } });
    expect(() => recreatedUsersTables(unnamed, templateOf({}), USERS)).toThrow(/名前が無い/);
  });
});

describe("crowdedIndexChanges", () => {
  const withIndexes = (names: string[], props: Record<string, unknown> = {}) =>
    templateOf({ Local: usersTable({ TableName: "acme-test-db-local", GlobalSecondaryIndexes: names.map((IndexName) => ({ IndexName })), ...props }) });

  it("索引を 1 つだけ足すか消すか、変えないなら空", () => {
    expect(crowdedIndexChanges(withIndexes(["a"]), withIndexes(["a", "b"]))).toEqual([]);
    expect(crowdedIndexChanges(withIndexes(["a", "b"]), withIndexes(["b"]))).toEqual([]);
    expect(crowdedIndexChanges(withIndexes(["a", "b"]), withIndexes(["b", "a"]))).toEqual([]);
  });

  it("2 つ以上足すか、2 つ以上消すか、足して消すと、表と索引の名前を返す", () => {
    expect(crowdedIndexChanges(withIndexes([]), withIndexes(["a", "b"]))).toEqual(["Local（a・b）"]);
    expect(crowdedIndexChanges(withIndexes(["a", "b"]), withIndexes([]))).toEqual(["Local（a・b）"]);
    expect(crowdedIndexChanges(withIndexes(["a"]), withIndexes(["b"]))).toEqual(["Local（b・a）"]);
  });

  it("新しく作る表と、作り直す表は、索引を一度に作れるので数えない", () => {
    expect(crowdedIndexChanges(templateOf({}), withIndexes(["a", "b"]))).toEqual([]);
    expect(crowdedIndexChanges(withIndexes([]), withIndexes(["a", "b"], { TableName: "acme-test-db-local2" }))).toEqual([]);
  });

  it("索引の形が違えば、安全側で投げる", () => {
    expect(() => crowdedIndexChanges(DEPLOYED, templateOf({ [USERS.logicalId]: usersTable({ GlobalSecondaryIndexes: [{}] }) }))).toThrow(/索引の形/);
  });
});

describe("replacedDataResources", () => {
  const BUCKET_NAMED = { Type: "AWS::S3::Bucket", Properties: { BucketName: "amzn-s3-demo-bucket" } };

  it("同じ論理 ID で、置き換えにならない定義だけを変えるなら空", () => {
    const tagged = templateOf({ Data: { ...BUCKET_NAMED, Properties: { ...BUCKET_NAMED.Properties, Tags: [{ Key: "a", Value: "b" }] } } });
    expect(replacedDataResources(templateOf({ Data: BUCKET_NAMED }), tagged, USERS)).toEqual([]);
    expect(replacedDataResources(DEPLOYED, templateOf({ [USERS.logicalId]: usersTable({ BillingMode: "PAY_PER_REQUEST" }) }), USERS)).toEqual([]);
  });

  it("消すか、論理 ID か種類を変えると、反映済みの論理 ID と種類を返す", () => {
    const deployed = templateOf({ Data: BUCKET_NAMED });
    expect(replacedDataResources(deployed, templateOf({}), USERS)).toEqual(["Data（AWS::S3::Bucket）"]);
    expect(replacedDataResources(deployed, templateOf({ Data2: BUCKET_NAMED }), USERS)).toEqual(["Data（AWS::S3::Bucket）"]);
    expect(replacedDataResources(deployed, templateOf({ Data: { Type: "AWS::S3::AccessPoint" } }), USERS)).toEqual(["Data（AWS::S3::Bucket）"]);
  });

  it.each([
    ["AWS::DynamoDB::Table", { TableName: "acme-test-db-teams" }, { TableName: "acme-test-db-teams2" }],
    ["AWS::S3::Bucket", { BucketName: "amzn-s3-demo-bucket" }, { BucketName: "amzn-s3-demo-bucket2" }],
    ["AWS::Cognito::UserPool", { UsernameAttributes: ["email"] }, { AliasAttributes: ["email"] }],
    ["AWS::RDS::DBCluster", { DBClusterIdentifier: "acme-test-progress" }, { DBClusterIdentifier: "acme-test-progress2" }],
    ["AWS::SecretsManager::Secret", { Name: "acme/test/a" }, { Name: "acme/test/b" }],
    ["AWS::KMS::Key", { KeySpec: "SYMMETRIC_DEFAULT" }, { KeySpec: "RSA_2048" }],
  ])("%s の置き換えになる定義を変えると返す", (type, before, after) => {
    const of = (props: Record<string, unknown>) => templateOf({ Data: { Type: type, Properties: props } });
    expect(replacedDataResources(of(before), of(after), USERS)).toEqual([`Data（${type}）`]);
    expect(replacedDataResources(of(before), of(before), USERS)).toEqual([]);
  });

  describe("利用者プールの Schema（#4214）", () => {
    const TEAM = { AttributeDataType: "String", Mutable: true, Name: "team" };
    const RANK = { AttributeDataType: "Number", Mutable: true, Name: "rank" };
    const EMAIL = { Mutable: true, Name: "email", Required: true };
    const lost = (before: Record<string, unknown>, after: Record<string, unknown>) => {
      const of = (props: Record<string, unknown>) => templateOf({ Pool: { Type: "AWS::Cognito::UserPool", Properties: props } });
      return replacedDataResources(of(before), of(after), USERS);
    };

    it.each([
      ["末尾に足す", [EMAIL, TEAM], [EMAIL, TEAM, RANK]],
      ["今ある属性の間に足す", [EMAIL, TEAM], [EMAIL, RANK, TEAM]],
      ["Required を false と書いて足す", [TEAM], [TEAM, { ...RANK, Required: false }]],
      ["2 つ足す", [EMAIL], [EMAIL, TEAM, RANK]],
      ["Schema の無い利用者プールに初めて足す", undefined, [TEAM]],
    ])("任意の属性を足すだけなら空（%s）", (_name, before, after) => {
      expect(lost({ Schema: before }, { Schema: after })).toEqual([]);
    });

    it.each([
      ["今ある属性を消す", [EMAIL, TEAM], [EMAIL]],
      ["Schema ごと消す", [TEAM], undefined],
      ["今ある属性を消して別の属性を足す", [TEAM], [RANK]],
      ["今ある属性を変える", [TEAM], [{ ...TEAM, Mutable: false }]],
      ["今ある属性を変えて別の属性を足す", [TEAM], [{ ...TEAM, Mutable: false }, RANK]],
      ["今ある属性の順を変える", [EMAIL, TEAM], [TEAM, EMAIL]],
      ["今ある属性と同じものを重ねる", [TEAM], [TEAM, TEAM]],
      ["今ある属性と名前が重なる", [TEAM], [TEAM, { ...RANK, Name: "team" }]],
      ["今ある属性と接頭辞だけが違う", [TEAM], [TEAM, { ...TEAM, Name: "custom:team" }]],
      ["足す属性どうしの名前が重なる", [EMAIL], [EMAIL, TEAM, { ...RANK, Name: "team" }]],
      ["Schema に無かった標準の属性を書く", undefined, [{ ...EMAIL, Required: false }]],
      ["必須の属性を足す", [EMAIL], [EMAIL, { ...TEAM, Required: true }]],
      ["Schema の無い利用者プールに必須の属性を足す", undefined, [{ ...TEAM, Required: true }]],
    ])("足すだけでない変更は返す（%s）", (_name, before, after) => {
      expect(lost({ Schema: before }, { Schema: after })).toEqual(["Pool（AWS::Cognito::UserPool）"]);
    });

    it.each([
      ["次の Schema が配列でない", [TEAM], { "Fn::If": ["A", [TEAM], [TEAM, RANK]] }],
      ["反映済みの Schema が配列でない", { Ref: "A" }, [TEAM]],
      ["足す属性がオブジェクトでない", [TEAM], [TEAM, "rank"]],
      ["足す属性が null", [TEAM], [TEAM, null]],
      ["足す属性の名前が無い", [TEAM], [TEAM, { AttributeDataType: "String" }]],
      ["今ある属性の名前が文字列でない", [{ Name: { Ref: "A" } }], [{ Name: { Ref: "A" } }, TEAM]],
      ["Required が真偽値でない", [TEAM], [TEAM, { ...RANK, Required: { Ref: "A" } }]],
    ])("形を読めなければ、安全側で返す（%s）", (_name, before, after) => {
      expect(lost({ Schema: before }, { Schema: after })).toEqual(["Pool（AWS::Cognito::UserPool）"]);
    });

    it.each([
      ["AliasAttributes", ["email"], ["email", "phone_number"]],
      ["UsernameAttributes", ["email"], ["email", "phone_number"]],
      ["UsernameConfiguration", { CaseSensitive: false }, { CaseSensitive: true }],
    ])("%s を変えると、任意の属性を足す変更と一緒でも返す", (key, before, after) => {
      expect(lost({ [key]: before }, { [key]: after })).toEqual(["Pool（AWS::Cognito::UserPool）"]);
      expect(lost({ [key]: before }, { [key]: after, Schema: [TEAM] })).toEqual(["Pool（AWS::Cognito::UserPool）"]);
    });
  });

  it("暗号の鍵は消すと返し、署名の鍵は消しても返さない", () => {
    const key = (KeyUsage: string) => templateOf({ Key: { Type: "AWS::KMS::Key", Properties: { KeyUsage } } });
    expect(replacedDataResources(key("ENCRYPT_DECRYPT"), templateOf({}), USERS)).toEqual(["Key（AWS::KMS::Key）"]);
    expect(replacedDataResources(templateOf({ Key: { Type: "AWS::KMS::Key" } }), templateOf({}), USERS)).toEqual(["Key（AWS::KMS::Key）"]);
    expect(replacedDataResources(key("SIGN_VERIFY"), templateOf({}), USERS)).toEqual([]);
  });

  it("db-users と見分けた置き換えの表が 1 つなら、行を数える検査に任せて返さない", () => {
    const moved = templateOf({ DbUsersNew: usersTable() });
    expect(replacedDataResources(DEPLOYED, moved, { ...USERS, logicalId: "DbUsersNew" })).toEqual([]);
  });

  it("db-users の候補が 2 つ以上置き換えになるなら、どれも返す", () => {
    const deployed = templateOf({ A: usersTable({ TableName: "acme-test-a" }), B: usersTable({ TableName: "acme-test-b" }) });
    const next = templateOf({ DbUsersNew: usersTable({ TableName: "acme-test-db-users-new" }) });
    expect(replacedDataResources(deployed, next, { logicalId: "DbUsersNew", tableName: "acme-test-db-users-new" })).toEqual([
      "A（AWS::DynamoDB::GlobalTable）",
      "B（AWS::DynamoDB::GlobalTable）",
    ]);
  });

  it("形の違うテンプレートは、安全側で空にせず投げる", () => {
    expect(() => replacedDataResources("{}", DEPLOYED, USERS)).toThrow(/テンプレート/);
    expect(() => replacedDataResources(templateOf({ Data: { Type: "AWS::S3::Bucket", Properties: [] } }), DEPLOYED, USERS)).toThrow(/テンプレート/);
  });
});

describe("approvedDataLoss", () => {
  const NOW = Date.parse("2026-01-10T00:00:00Z");
  const settingsOf = (until: unknown) => ({ pipeline: { approved_data_loss: [{ id: "Data", type: "AWS::S3::Bucket", until }] } });

  it.each([
    ["ちょうど 7 日後", "2026-01-17T00:00:00Z", 1],
    ["7 日より後", "2026-01-17T00:00:01Z", 0],
    ["今と同じ", "2026-01-10T00:00:00Z", 0],
    ["日時でない", "いつまでも", 0],
    ["無い", undefined, 0],
  ])("期限が%sなら、承認は %s → %i 件", (_name, until, count) => {
    expect(approvedDataLoss(settingsOf(until), NOW)).toHaveLength(count);
  });

  it("設定に承認が無ければ空", () => {
    expect(approvedDataLoss({ prefix: "acme" }, NOW)).toEqual([]);
  });

  it("論理 ID が同じでも、種類が違う承認では通さない", () => {
    const deployed = templateOf({ Data: { Type: "AWS::S3::Bucket" } });
    expect(replacedDataResources(deployed, templateOf({}), USERS, [{ id: "Data", type: "AWS::KMS::Key" }])).toEqual(["Data（AWS::S3::Bucket）"]);
  });
});

describe("checkUsersTableEmpty", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it("IdP の主体の一意の行だけを数え、0 行なら通り、表の名前と件数だけを記録に出す", async () => {
    const fake = fakeAws({ scan: ok({ Count: 0, ScannedCount: 7, Items: [{ pk: { S: "LOGIN#x" } }] }) });
    await expect(checkUsersTableEmpty(GUARD, "acme-test-db-users", fake.aws)).resolves.toBeUndefined();
    const [call] = fake.calls;
    expect(call!.args.slice(0, 2)).toEqual(["dynamodb", "scan"]);
    expect(option(call!.args, "--table-name")).toBe("acme-test-db-users");
    expect(option(call!.args, "--select")).toBe("COUNT");
    expect(option(call!.args, "--filter-expression")).toBe("sk = :sk AND begins_with(pk, :pk)");
    expect(JSON.parse(option(call!.args, "--expression-attribute-values")!)).toEqual({ ":sk": { S: "LOGIN" }, ":pk": { S: "LOGIN#" } });
    expect(option(call!.args, "--region")).toBe("us-west-2");
    const log = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(log).toContain("db-users が空");
    expect(log).toContain("acme-test-db-users");
    expect(log).not.toContain("LOGIN#x");
  });

  it("表が無ければ 0 行として通る", async () => {
    await expect(checkUsersTableEmpty(GUARD, "acme-test-db-users", fakeAws({ scan: fail("ResourceNotFoundException") }).aws)).resolves.toBeUndefined();
  });

  it("1 行でもあれば止める", async () => {
    await expect(checkUsersTableEmpty(GUARD, "acme-test-db-users", fakeAws({ scan: ok({ Count: 1, ScannedCount: 1 }) }).aws)).rejects.toThrow(
      /db-users（acme-test-db-users）に利用者の行がある（1 行）/,
    );
  });

  it("読めないか件数の無い応答なら止め、エラーの種類だけを出す", async () => {
    await expect(checkUsersTableEmpty(GUARD, "acme-test-db-users", fakeAws({ scan: fail("AccessDeniedException") }).aws)).rejects.toThrow(
      /dynamodb scan に失敗した（AccessDeniedException）/,
    );
    await expect(checkUsersTableEmpty(GUARD, "acme-test-db-users", fakeAws({ scan: ok({}) }).aws)).rejects.toThrow(/件数/);
  });
});

describe("checkTrigger", () => {
  it("WebhookV2 だけを通す", async () => {
    await expect(checkTrigger(GUARD, "id", fakeAws().aws)).resolves.toBeUndefined();
  });

  it.each(["CreatePipeline", "StartPipelineExecution", "ManualRollback", "Webhook", ""])("%j は拒む", async (trigger) => {
    await expect(checkTrigger(GUARD, "id", fakeAws({ trigger }).aws)).rejects.toThrow(/push/);
  });
});

describe("checkSettings", () => {
  const expected = { version: "3", sha256: SETTINGS_SHA };

  it("版と値が一致し、記録が無ければ absent（末尾の改行も値のまま数える）", async () => {
    expect(await checkSettings(GUARD, expected, fakeAws().aws)).toEqual({
      settings: { prefix: "acme", environment: "test" },
      record: "absent",
    });
  });

  it.each([
    ["版だけが違う", { version: 4 }],
    ["値だけが違う", { value: SETTINGS_VALUE.trimEnd() }],
    ["読めない", { settings: fail("AccessDeniedException") }],
  ] as Array<[string, World]>)("%sと拒む", async (_name, world) => {
    await expect(checkSettings(GUARD, expected, fakeAws(world).aws)).rejects.toThrow();
  });

  it("JSON でない値は拒む", async () => {
    const sha256 = createHash("sha256").update("x").digest("hex");
    await expect(checkSettings(GUARD, { version: "3", sha256 }, fakeAws({ value: "x" }).aws)).rejects.toThrow(/JSON/);
  });
});

describe("checkExecutionRole", () => {
  const admin = "arn:aws:iam::aws:policy/AdministratorAccess";

  it("アプリ専用の 2 つの実行の管理ポリシーだけなら、順によらず通る", async () => {
    await expect(checkExecutionRole(GUARD, fakeAws().aws)).resolves.toBeUndefined();
    const reversed = { attached: [GUARD.appArns.localExecutionPolicy, GUARD.appArns.executionPolicy] };
    await expect(checkExecutionRole(GUARD, fakeAws(reversed).aws)).resolves.toBeUndefined();
  });

  it.each([
    ["AdministratorAccess の追加", { attached: [GUARD.appArns.executionPolicy, GUARD.appArns.localExecutionPolicy, admin] }],
    ["2 つ目の実行の管理ポリシーの AdministratorAccess への置き換え", { attached: [GUARD.appArns.executionPolicy, admin] }],
    ["実行の管理ポリシーの片方だけ", { attached: [GUARD.appArns.executionPolicy] }],
    ["同じ実行の管理ポリシーの重複", { attached: [GUARD.appArns.executionPolicy, GUARD.appArns.executionPolicy] }],
    ["AdministratorAccess への置き換え", { attached: [admin] }],
    ["インラインポリシー", { inline: ["extra"] }],
  ] as Array<[string, World]>)("%sは拒む", async (_name, world) => {
    await expect(checkExecutionRole(GUARD, fakeAws(world).aws)).rejects.toThrow(/実行のロール/);
  });
});

describe("checkPolicyDocuments", () => {
  it("bootstrap のテンプレートの本文なら通る", async () => {
    await expect(checkPolicyDocuments(GUARD, fakeAws().aws)).resolves.toBeUndefined();
  });

  const widened = { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "*", Resource: "*" }] };
  it.each([
    ["実行の管理ポリシー", GUARD.appArns.executionPolicy],
    ["2 つ目の実行の管理ポリシー", GUARD.appArns.localExecutionPolicy],
    ["権限の境界", GUARD.appArns.boundaryPolicy],
  ])("%sの本文が違えば、ARN を出さずに拒む", async (what, arn) => {
    const error = await checkPolicyDocuments(GUARD, fakeAws({ documents: { [arn]: widened } }).aws).catch((e: Error) => e);
    expect((error as Error).message).toBe(`${what}の本文が、承認したものと違う`);
  });
});

describe("checkSimulations", () => {
  const appStack = (q: Query) => q.resource.includes("stack/acme-test-app/");
  const when = (condition: (q: Query) => boolean, decision: string) => (q: Query) => (condition(q) ? decision : undefined);

  it("生成した bootstrap の方針は、期待の表のとおりになる", async () => {
    const fake = fakeAws();
    await expect(checkSimulations(GUARD, fake.aws)).resolves.toBeUndefined();
    const executed = fake.calls.filter((c) => option(c.args, "--action-names") === "cloudformation:ExecuteChangeSet");
    expect(executed).toHaveLength(4);
    for (const c of executed) expect(c.args).not.toContain("--context-entries");
    const updates = fake.calls.filter(
      (c) =>
        option(c.args, "--policy-source-arn") === GUARD.appArns.deployRole &&
        option(c.args, "--action-names") === "cloudformation:UpdateStack",
    );
    expect(updates.filter((c) => c.args.includes("--context-entries"))).toHaveLength(4);
    expect(updates.filter((c) => !c.args.includes("--context-entries"))).toHaveLength(4);
    const targets = updates.map((c) => option(c.args, "--resource-arns")!.split("/")[1]);
    expect(new Set(targets)).toEqual(new Set(["acme-test-app", "acme-test-pipeline", "acme-nd-other-app", "nd-other-test-app"]));
  });

  it.each([
    [
      "値を渡した対象のアプリの UpdateStack が拒否",
      when((q) => q.action === "cloudformation:UpdateStack" && appStack(q) && q.roleArn !== undefined, "implicitDeny"),
    ],
    [
      "値を渡さない対象のアプリの UpdateStack が許可",
      when((q) => q.action === "cloudformation:UpdateStack" && appStack(q) && q.roleArn === undefined, "allowed"),
    ],
    ["対象のアプリの ExecuteChangeSet が拒否", when((q) => q.action === "cloudformation:ExecuteChangeSet" && appStack(q), "implicitDeny")],
    ["パイプラインが許可", when((q) => q.resource.includes("stack/acme-test-pipeline/"), "allowed")],
    ["別の設置が許可", when((q) => q.resource.includes("stack/nd-other-test-app/"), "allowed")],
    ["既定の実行のロールの PassRole が許可", when((q) => q.action === "iam:PassRole" && q.resource.includes("hnb659fds"), "allowed")],
    ["実行のロールの設定の書き込みが許可", when((q) => q.action === "ssm:PutParameter", "allowed")],
    ["判定が無い", () => ""],
  ] as Array<[string, (q: Query) => string | undefined]>)("%sと拒む", async (_name, decide) => {
    await expect(checkSimulations(GUARD, fakeAws({ decide }).aws)).rejects.toThrow();
  });

  it("失敗の理由は操作とケースを示し、アカウント ID と ARN を出さない", async () => {
    const decide = when((q) => q.action === "ssm:PutParameter", "allowed");
    const error = await checkSimulations(GUARD, fakeAws({ decide }).aws).catch((e: Error) => e);
    const { message } = error as Error;
    expect(message).toMatch(/ケース \d+（実行のロールから設定のパラメーター）の ssm:PutParameter/);
    expect(message).not.toContain("123456789012");
    expect(message).not.toContain("arn:");
  });
});

// 期待の表の全部のケースを、打つ順に固定する。失敗の理由の番号は、この順の 1 始まり
type Row = [role: string, action: string, resource: string, roleArn: string | undefined, label: string, want: "許可" | "拒否"];

function expectedTable(config: GuardConfig, otherQualifier: string): Row[] {
  const { executionRole, deployRole, boundaryPolicy, executionPolicy, localExecutionPolicy } = config.appArns;
  const at = (service: string, resource: string, region = "us-west-2") => `arn:aws:${service}:${region}:123456789012:${resource}`;
  const iam = (resource: string) => at("iam", resource, "");
  const stack = (name: string) => at("cloudformation", `stack/${name}/nd-guard`);

  const stacks: Array<[name: string, label: string]> = [
    ["my-acme-test-app", "アプリのスタック"],
    ["acme-test-pipeline", "パイプラインのスタック"],
    ["my-acme-nd-other-app", "環境が違う別の設置のスタック"],
    ["nd-other-test-app", "接頭辞が違う別の設置のスタック"],
  ];
  const writes: Array<[action: string, roleArn: string | undefined, app: "許可" | "拒否"]> = [
    ["UpdateStack", executionRole, "許可"],
    ["CreateChangeSet", executionRole, "許可"],
    ["UpdateStack", undefined, "拒否"],
    ["CreateChangeSet", undefined, "拒否"],
    ["ExecuteChangeSet", undefined, "許可"],
    ["DeleteStack", executionRole, "拒否"],
    ["DeleteStack", undefined, "拒否"],
    ["UpdateTerminationProtection", undefined, "拒否"],
  ];
  const stackRows = writes.flatMap(([action, roleArn, app]) =>
    stacks.map(([name, label], i): Row => [
      deployRole,
      `cloudformation:${action}`,
      stack(name),
      roleArn,
      `反映のロールから${label}`,
      i === 0 ? app : "拒否",
    ]),
  );

  const passRole = (qualifier: string, label: string): Row => [
    deployRole,
    "iam:PassRole",
    iam(`role/cdk-${qualifier}-cfn-exec-role-123456789012-us-west-2`),
    undefined,
    `反映のロールから${label}`,
    "拒否",
  ];

  const deployProjectRole = iam("role/acme-test-deploy-us-west-2");
  const pipelineStackRole = iam("role/acme-test-pipeline-nd-guard");
  const appRole = iam("role/my-acme-test-app-nd-guard");
  const record = at("ssm", "parameter/acme/test/launch-declared");
  const denied: Array<[action: string, resource: string, label: string]> = [
    ["cloudformation:UpdateStack", stack("acme-test-pipeline"), "パイプラインのスタック"],
    ["iam:UpdateAssumeRolePolicy", deployProjectRole, "反映のプロジェクトのロール"],
    ["iam:PutRolePolicy", deployProjectRole, "反映のプロジェクトのロール"],
    ["iam:AttachRolePolicy", deployProjectRole, "反映のプロジェクトのロール"],
    ["iam:UpdateAssumeRolePolicy", pipelineStackRole, "パイプラインのスタックのロール"],
    ["iam:PutRolePolicy", pipelineStackRole, "パイプラインのスタックのロール"],
    ["iam:AttachRolePolicy", pipelineStackRole, "パイプラインのスタックのロール"],
    ["codepipeline:UpdatePipeline", at("codepipeline", "acme-test-pipeline"), "パイプライン"],
    ["ssm:PutParameter", at("ssm", "parameter/acme/test/settings"), "設定のパラメーター"],
    ["ssm:PutParameter", record, "宣言の記録"],
    ["ssm:DeleteParameter", record, "宣言の記録"],
    ["iam:CreateRole", appRole, "境界を指定しないアプリのロール"],
    ["iam:DeleteRolePermissionsBoundary", appRole, "アプリのロール"],
    ["iam:CreatePolicyVersion", boundaryPolicy, "権限の境界"],
    ["iam:CreatePolicyVersion", executionPolicy, "実行の管理ポリシー"],
    ["iam:CreatePolicyVersion", localExecutionPolicy, "2 つ目の実行の管理ポリシー"],
  ];

  return [
    ...stackRows,
    passRole("hnb659fds", "既定の qualifier の実行のロール"),
    passRole(otherQualifier, "別の設置の実行のロール"),
    ...denied.map(([action, resource, label]): Row => [executionRole, action, resource, undefined, `実行のロールから${label}`, "拒否"]),
  ];
}

describe("checkSimulations の期待の表", () => {
  // 接頭辞がハイフンを持つ設置。environment は最後のハイフンの後ろ
  const config: GuardConfig = { ...GUARD, appStack: "my-acme-test-app" };

  // ケースの順に判定を返す。flipped の番目だけ、期待と逆の判定にする
  const answering = (table: Row[], flipped?: number) => {
    const calls: string[][] = [];
    const aws: AwsCli = async (args) => {
      const index = calls.push(args) - 1;
      const allowed = (table[index]![5] === "許可") !== (index === flipped);
      return ok({ EvaluationResults: [{ EvalDecision: allowed ? "allowed" : "implicitDeny" }] });
    };
    return { aws, calls };
  };

  const argsOf = ([role, action, resource, roleArn]: Row) => [
    "iam",
    "simulate-principal-policy",
    "--policy-source-arn",
    role,
    "--action-names",
    action,
    "--resource-arns",
    resource,
    ...(roleArn
      ? ["--context-entries", `ContextKeyName=cloudformation:RoleArn,ContextKeyValues=${roleArn},ContextKeyType=string`]
      : []),
    "--output",
    "json",
  ];

  it.each([
    [QUALIFIER, "nd00000000"],
    ["nd00000000", "nd00000001"],
  ])("qualifier が %s なら、別の設置は %s として、全部のケースをこの順で打つ", async (qualifier, otherQualifier) => {
    const table = expectedTable(config, otherQualifier);
    const fake = answering(table);
    await expect(checkSimulations({ ...config, qualifier }, fake.aws)).resolves.toBeUndefined();
    expect(table).toHaveLength(50);
    expect(fake.calls).toEqual(table.map(argsOf));
  });

  it("どのケースも、期待と逆の判定なら、番号・名前・期待を示してそこで止まる", async () => {
    const table = expectedTable(config, "nd00000000");
    for (const [index, [, action, , roleArn, label, want]] of table.entries()) {
      const fake = answering(table, index);
      const error = await checkSimulations(config, fake.aws).catch((e: Error) => e);
      const got = want === "許可" ? "implicitDeny" : "allowed";
      expect((error as Error).message).toBe(
        `実効の権限が期待と違う: ケース ${index + 1}（${label}）の ${action}（RoleArn ${roleArn ? "あり" : "なし"}）は${want}のはずが ${got}`,
      );
      expect(fake.calls).toHaveLength(index + 1);
    }
  });
});

describe("checkBootstrapVersion", () => {
  const version = (value: string) => ({ bootstrap: ok({ Parameter: { Value: value } }) });

  it.each(["6", "7"])("版 %s は求める版 6 に足り、引き受けた資格情報で読む", async (value) => {
    const fake = fakeAws(version(value));
    await expect(checkBootstrapVersion(GUARD, 6, fake.aws)).resolves.toBeUndefined();
    expect(option(fake.calls[0]!.args, "--role-arn")).toBe(GUARD.appArns.deployRole);
    expect(fake.calls[0]!.env).toBeUndefined();
    expect(fake.calls[1]!.env).toMatchObject({ AWS_SESSION_TOKEN: "token" });
  });

  it.each([
    ["足りない", version("5")],
    ["数でない", version("x")],
    ["無い", { bootstrap: fail("ParameterNotFound") }],
    ["引き受けられない", { assume: fail("AccessDenied") }],
  ] as Array<[string, World]>)("%sと拒む", async (_name, world) => {
    await expect(checkBootstrapVersion(GUARD, 6, fakeAws(world).aws)).rejects.toThrow();
  });
});

describe("checkTemplateObject", () => {
  const template = () => ({ file: join(realAssembly(), "acme-test-app.template.json"), key: "template.json" });

  it("同じ中身なら、ファイルの公開のロールで読んで通る", async () => {
    const fake = fakeAws({ object: templateText() });
    await expect(checkTemplateObject(GUARD, template(), fake.aws)).resolves.toBeUndefined();
    expect(fake.commands()).toEqual(["sts assume-role", "s3api get-object"]);
    expect(option(fake.calls[0]!.args, "--role-arn")).toBe(GUARD.appArns.filePublishingRole);
    expect(option(fake.calls[1]!.args, "--bucket")).toBe(BUCKET);
  });

  it("オブジェクトが無ければ、置いて読み直す", async () => {
    const fake = fakeAws();
    await expect(checkTemplateObject(GUARD, template(), fake.aws)).resolves.toBeUndefined();
    expect(fake.commands()).toEqual(["sts assume-role", "s3api get-object", "s3api put-object", "s3api get-object"]);
  });

  it.each([
    ["違う中身", { object: "{}" }],
    ["読めない", { object: fail("AccessDenied") }],
    ["置けない", { put: fail("AccessDenied") }],
    ["引き受けられない", { assume: fail("AccessDenied") }],
  ] as Array<[string, World]>)("%sと拒む", async (_name, world) => {
    await expect(checkTemplateObject(GUARD, template(), fakeAws(world).aws)).rejects.toThrow();
  });
});
