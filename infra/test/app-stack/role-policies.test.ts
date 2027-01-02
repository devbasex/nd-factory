import { TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import { beforeAll, describe, expect, it } from "vitest";
import { MACHINE_API_ENV } from "../../../packages/contracts/test/fixtures/machine-env.ts";
import { MACHINE_API_GRANTS, MACHINE_SOCKET_GRANTS, SECRET_INTAKE_GRANTS, SECRET_VIEW_GRANTS } from "../../../packages/contracts/test/fixtures/machine-tables.ts";
import { INFRA_SETTINGS, GOOGLE_CLIENT_ID, resources } from "../support.ts";
import { type Built, type PolicyStatementJson, build, functionNamed, statementsFor, tableNamed, variablesOf, webDistribution } from "./support.ts";

// アプリ専用の実行のロールは管理ポリシーを作れない（app-bootstrap-template.ts が iam:CreatePolicy を拒む）。
// CDK はインラインの方針が 10,000 字を超えると、あふれた文を管理ポリシーに分けるので、反映が失敗する（#590）
describe("AppStack のロールの方針の大きさ（#590）", () => {
  // 参照の長さの見積もりは、CDK があふれを決めるときの値（150 字）に合わせる
  const sizeOf = (document: unknown) =>
    JSON.stringify(document, (_key, v: unknown) =>
      v !== null && typeof v === "object" && ["Ref", "Fn::GetAtt", "Fn::Join"].some((k) => k in v) ? "x".repeat(150) : v,
    ).length;
  // 次の機能の許可を足す余裕を残す上限
  const ROOMY_POLICY_SIZE = 7_500;
  const TABLE_ACTIONS = ["BatchGetItem", "ConditionCheckItem", "DeleteItem", "GetItem", "PutItem", "Query", "UpdateItem"];
  let built: Built;
  let policies: { id: string; document: { Statement: PolicyStatementJson[] } }[];
  beforeAll(() => {
    // 許可の文がいちばん多くなる、使える設定をすべて書いた設置
    built = build({
      ...INFRA_SETTINGS,
      login: { google: { client_id: GOOGLE_CLIENT_ID }, github: { client_id: "example-github-client", signing_keys: ["k1"], active_signing_key: "k1" } },
      github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } },
      web_push: { public_key: `B${"a".repeat(86)}` },
    });
    policies = Object.entries(resources(built.template))
      .filter(([, r]) => r.Type === "AWS::IAM::Policy")
      .map(([id, r]) => ({ id, document: r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] } }));
  });

  // 関数が表に対して持つ操作。索引の ARN だけの許可は数えない
  const tableActions = (fn: string, table: string): string[] => {
    const arn = JSON.stringify({ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${table}`).id, "Arn"] });
    const all = [...TABLE_ACTIONS, "BatchWriteItem", "DescribeTable", "GetRecords", "GetShardIterator", "Scan"];
    return all.filter((action) =>
      statementsFor(built.template, functionNamed(built.template, fn), `dynamodb:${action}`).some((s) => [s["Resource"]].flat().some((r) => JSON.stringify(r) === arn)),
    );
  };

  it("管理ポリシーを 1 つも作らず、どのロールの方針も上限に余裕を持つ", () => {
    built.template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    expect(policies.length).toBeGreaterThan(0);
    expect(policies.map((p) => ({ id: p.id, size: sizeOf(p.document) })).filter((p) => p.size > ROOMY_POLICY_SIZE)).toEqual([]);
  });

  it("api-fn は表ごとに使う操作だけを持ち、索引を引け、操作の記録は追記と一覧だけ", () => {
    for (const table of ["users", "teams", "projects", "decisions", "notices", "idempotency", "local", "saas"]) {
      expect(tableActions("acme-test-api-fn", table), table).toEqual(TABLE_ACTIONS);
    }
    expect(tableActions("acme-test-api-fn", "audit")).toEqual(["PutItem", "Query"]);
    const queries = JSON.stringify(statementsFor(built.template, functionNamed(built.template, "acme-test-api-fn"), "dynamodb:Query"));
    for (const table of ["users", "teams", "projects", "decisions", "local"]) {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${table}`).id, "Arn"] }, "/index/*"]] };
      expect(queries, table).toContain(JSON.stringify(index));
    }
  });

  it("手元のマシンの 3 つの関数も、表 local に同じ操作だけを持ち、鍵を使える", () => {
    for (const fn of ["acme-test-machine-api", "acme-test-machine-socket", "acme-test-local-purge", "acme-test-api-fn"]) {
      expect(tableActions(fn, "local"), fn).toEqual(TABLE_ACTIONS);
      const keys = statementsFor(built.template, functionNamed(built.template, fn), "kms:Decrypt").filter((s) => !JSON.stringify(s["Resource"]).includes("SecretsKey"));
      expect(keys.map((s) => s["Action"]), fn).toEqual([["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]]);
      expect(JSON.stringify(keys[0]!["Resource"]), fn).toContain("LocalKey");
    }
  });

  it("定期ジョブの関数は、アーカイブしたプロジェクトの片付けのために、表 decisions と projects の区切りを読んで行を消せるが、全体の走査とまとめての書き込みはできない（#3346）", () => {
    expect(tableActions("acme-test-local-purge", "decisions")).toEqual(TABLE_ACTIONS);
    // 片付けに足したのは Query と DeleteItem。ほかは、割り当ての移しの片づけとセッションの承認が使う
    expect(tableActions("acme-test-local-purge", "projects")).toEqual(["ConditionCheckItem", "DeleteItem", "GetItem", "PutItem", "Query", "UpdateItem"]);
  });

  it("マシンの API の関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じ（#939）", () => {
    const fn = "acme-test-machine-api";
    const indexes = JSON.stringify(statementsFor(built.template, functionNamed(built.template, fn), "dynamodb:Query"));
    // usage の表は、まだスタックに無い
    const granted = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${purpose}`).id, "Arn"] }, "/index/*"]] };
      return [purpose, [...tableActions(fn, purpose), ...(indexes.includes(JSON.stringify(index)) ? ["QueryIndex"] : [])].sort()];
    });
    const expected = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => [purpose, [...(MACHINE_API_GRANTS[purpose] ?? [])].sort()]);
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(expected));
    expect(MACHINE_API_GRANTS).not.toHaveProperty("usage");
  });

  it("WebSocket の関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じで、利用者のテーブルは書く形を選ぶ読みと置き換えだけを持つ（#3663）", () => {
    const fn = "acme-test-machine-socket";
    const purposes = TABLE_PURPOSES.filter((purpose) => purpose !== "usage");
    const direct = (purpose: (typeof purposes)[number]) => (MACHINE_SOCKET_GRANTS[purpose] ?? []).filter((action) => action !== "QueryIndex").sort();
    expect(Object.fromEntries(purposes.map((purpose) => [purpose, [...tableActions(fn, purpose)].sort()]))).toEqual(Object.fromEntries(purposes.map((purpose) => [purpose, direct(purpose)])));
  });

  it("PC から転送の値を受ける関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じで、起点が読む環境変数だけを受ける（#1505）", () => {
    const fn = "acme-test-secret-intake";
    const indexes = JSON.stringify(statementsFor(built.template, functionNamed(built.template, fn), "dynamodb:Query"));
    const granted = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${purpose}`).id, "Arn"] }, "/index/*"]] };
      return [purpose, [...tableActions(fn, purpose), ...(indexes.includes(JSON.stringify(index)) ? ["QueryIndex"] : [])].sort()];
    });
    const expected = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => [purpose, [...(SECRET_INTAKE_GRANTS[purpose] ?? [])].sort()]);
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(expected));
    const given = Object.keys(variablesOf(functionNamed(built.template, fn)));
    expect(given.filter((name) => ![...MACHINE_API_ENV.required, ...MACHINE_API_ENV.optional].includes(name))).toEqual([]);
    expect(given).toEqual(expect.arrayContaining(["LOCAL_TABLE", "SECRETS_TABLE", "API_URL", "SECRETS_KEY_ID", "WEB_ORIGIN", "ND_RUNTIME_MIN_VERSION"]));
  });

  it("シークレットの値を返す関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じで、チケットの表は 1 行を読むだけ、接続は切れない（#4175）", () => {
    const fn = functionNamed(built.template, "acme-test-secret-view");
    const indexes = JSON.stringify(statementsFor(built.template, fn, "dynamodb:Query"));
    const purposes = TABLE_PURPOSES.filter((purpose) => purpose !== "usage");
    const granted = purposes.map((purpose) => {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${purpose}`).id, "Arn"] }, "/index/*"]] };
      return [purpose, [...tableActions("acme-test-secret-view", purpose), ...(indexes.includes(JSON.stringify(index)) ? ["QueryIndex"] : [])].sort()];
    });
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(purposes.map((purpose) => [purpose, [...(SECRET_VIEW_GRANTS[purpose] ?? [])].sort()])));
    const tickets = { "Fn::GetAtt": [expect.stringMatching(/^EditorTickets/), "Arn"] };
    expect(statementsFor(built.template, fn, "dynamodb:GetItem").map((s) => s["Resource"])).toContainEqual(tickets);
    expect(statementsFor(built.template, fn, "dynamodb:DeleteItem")).toEqual([]);
    expect(statementsFor(built.template, fn, "execute-api:ManageConnections")).toEqual([]);
    // 手元の Chrome の接続を、切れた後もつながっていると読まないよう、チケットの表の 3 つの値をそろえて渡す
    expect(Object.keys(variablesOf(fn))).toEqual(expect.arrayContaining(["EDITOR_TABLE", "EDITOR_RELAY_URL", "EDITOR_RELAY_ENDPOINT", "COGNITO_USER_POOL_ID", "WEB_ORIGIN", "SECRETS_KEY_ID", "LOCAL_TABLE"]));
  });

  it("マシンの API の関数に、起点が読む必須の環境変数をすべて渡し、使わないものを渡さない（#943）", () => {
    const given = Object.keys(variablesOf(functionNamed(built.template, "acme-test-machine-api")));
    expect([...MACHINE_API_ENV.required, ...MACHINE_API_ENV.unread].filter((name) => !given.includes(name))).toEqual([]);
    expect(given.filter((name) => ![...MACHINE_API_ENV.required, ...MACHINE_API_ENV.optional, ...MACHINE_API_ENV.unread].includes(name))).toEqual([]);
  });

  it("マシンの API の関数に渡す WEB_ORIGIN は、フロントの URL と同じ（#943）", () => {
    const webUrl = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] };
    expect(variablesOf(functionNamed(built.template, "acme-test-machine-api"))["WEB_ORIGIN"]).toEqual(webUrl);
  });

  it("ストリームを読む許可は、通知を送る関数だけが持つ", () => {
    const readers = policies.filter((p) => JSON.stringify(p.document).includes("dynamodb:GetRecords")).map((p) => p.id);
    expect(readers).toEqual([expect.stringMatching(/^NotifyFunction/)]);
  });
});
