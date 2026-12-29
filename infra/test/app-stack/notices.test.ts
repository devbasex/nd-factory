import { beforeAll, describe, expect, it } from "vitest";
import { BASE_SETTINGS, resources } from "../support.ts";
import { type Built, type PolicyStatementJson, apiFunction, build, functionNamed, onlyResource, secretNamed, secretReads, soleResource, statementsFor, tableNamed } from "./support.ts";

describe("AppStack の通知（#286）", () => {
  const PRIVATE_KEY = "acme/test/web-push-private-key";
  const PUBLIC_KEY = `B${"a".repeat(86)}`;
  const notifyFunction = (b: Built) => soleResource(b.template, "NotifyFunction", (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-notify-fn");
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });
  const variablesOf = (props: Record<string, unknown>) => (props["Environment"] as { Variables: Record<string, unknown> }).Variables;

  it("通知の表のストリームが、通知の行ができたときだけ送る関数を呼ぶ", () => {
    const table = tableNamed(built.template, "acme-test-db-notices");
    expect(table.resource.Properties?.StreamSpecification).toEqual({ StreamViewType: "KEYS_ONLY" });
    const mapping = onlyResource(built.template, "AWS::Lambda::EventSourceMapping").props;
    expect(mapping).toMatchObject({ FunctionName: { Ref: notifyFunction(built).id }, EventSourceArn: { "Fn::GetAtt": [table.id, "StreamArn"] }, MaximumRetryAttempts: 3, MaximumRecordAgeInSeconds: 3600 });
    expect(JSON.parse((mapping["FilterCriteria"] as { Filters: { Pattern: string }[] }).Filters[0]!.Pattern)).toEqual({ eventName: ["INSERT"], dynamodb: { Keys: { sk: { S: [{ prefix: "NOTICE#" }] } } } });
  });

  it("api-fn は通知先の値の器を作り・読み・消せるが、名前の頭がこの設置の notify の器だけで、送る関数は読むだけ", () => {
    const ofNotify = (s: PolicyStatementJson) => JSON.stringify(s.Resource ?? "").includes("secret:acme/test/notify/*");
    const policies = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::IAM::Policy").flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
    expect(policies.filter(ofNotify).map((s) => [s.Action].flat().sort()).sort((a, b) => b.length - a.length)).toEqual([
      ["secretsmanager:CreateSecret", "secretsmanager:DeleteSecret", "secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"],
      ["secretsmanager:GetSecretValue"],
      ["secretsmanager:GetSecretValue"],
    ]);
  });

  it("まとめて受け取る通知先へ送る関数を 5 分ごとに呼び、送る 2 つの関数は承認の依頼とセッションのキューを 1 行ずつ読める（#814）", () => {
    const all = resources(built.template);
    const [digestId] = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === "acme-test-notify-digest") ?? [];
    expect(digestId).toBeDefined();
    const schedule = Object.values(all).find((r) => r.Type === "AWS::Scheduler::Schedule" && r.Properties?.["Name"] === "acme-test-notify-digest")?.Properties ?? {};
    expect(schedule["ScheduleExpression"]).toBe("rate(5 minutes)");
    expect((schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] } }).Arn["Fn::GetAtt"][0]).toBe(digestId);
    const roleOf = (id: string) => ((all[id]?.Properties?.["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0]);
    const statementsOf = (role: string) =>
      Object.values(all)
        .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.["Roles"]).includes(role))
        .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
    for (const id of [notifyFunction(built).id, digestId!]) {
      const text = JSON.stringify(statementsOf(roleOf(id)));
      for (const table of ["DbDecisions", "DbLocal"]) expect(text).toContain(table);
      expect(text).toContain("kms:Decrypt");
      expect(text).not.toMatch(/dynamodb:(UpdateItem|DeleteItem|BatchWriteItem)/);
    }
    expect(JSON.stringify(statementsOf(roleOf(digestId!)))).toContain("/index/digest-pending");
    // 受け取る人の通知のトグルを読むだけで、値は変えられない（#1753）
    const saasId = tableNamed(built.template, "acme-test-db-saas").id;
    for (const id of [notifyFunction(built).id, digestId!]) {
      expect(statementsOf(roleOf(id)).filter((s) => JSON.stringify(s.Resource).includes(saasId)).map((s) => s.Action)).toEqual(["dynamodb:Query"]);
    }
  });

  it("送る 2 つの関数は、送る直前に一覧と同じ判定をするため、待っている依頼の索引・承認資料・登録したリポジトリを引け、GitHub App は値と秘密鍵の器だけを読める（#2288）", () => {
    const full = build({ ...BASE_SETTINGS, github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } } });
    const arnOf = (name: string) => ({ "Fn::GetAtt": [tableNamed(full.template, name).id, "Arn"] });
    const decisions = arnOf("acme-test-db-decisions");
    const privateKey = { Ref: secretNamed(full.template, "acme/test/github-app-private-key").id };
    const clientSecret = { Ref: secretNamed(full.template, "acme/test/github-app-client-secret").id };
    for (const name of ["acme-test-notify-fn", "acme-test-notify-digest"]) {
      const fn = functionNamed(full.template, name);
      const queried = statementsFor(full.template, fn, "dynamodb:Query").flatMap((s) => [s["Resource"]].flat());
      expect(queried, name).toEqual(expect.arrayContaining([decisions, { "Fn::Join": ["", [decisions, "/index/waiting"]] }, arnOf("acme-test-db-projects")]));
      expect(variablesOf(fn.props), name).toMatchObject({ GITHUB_APP_ID: "1234", GITHUB_APP_PRIVATE_KEY_ID: privateKey });
      const secrets = statementsFor(full.template, fn, "secretsmanager:GetSecretValue").flatMap((s) => [s["Resource"]].flat());
      expect(secrets, name).toContainEqual(privateKey);
      expect(secrets, name).not.toContainEqual(clientSecret);
      // App を設定していない設置には渡さない
      expect(Object.keys(variablesOf(functionNamed(built.template, name).props)).filter((k) => k.startsWith("GITHUB_APP_")), name).toEqual([]);
    }
  });

  it("GitHub App の秘密鍵を読めるのは、API の関数・通知を送る 2 つの関数・マシンの API の関数・コネクタの中継の関数だけ（#2303・#3158・#3413）", () => {
    const full = build({ ...BASE_SETTINGS, github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } } });
    const privateKey = secretNamed(full.template, "acme/test/github-app-private-key").id;
    const roles = Object.values(resources(full.template))
      .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.PolicyDocument).includes(privateKey))
      .flatMap((r) => (r.Properties?.["Roles"] as { Ref: string }[]).map((role) => role.Ref));
    const roleOf = (name: string) => (functionNamed(full.template, name).props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    expect(roles.sort()).toEqual(["acme-test-api-fn", "acme-test-connector-fn", "acme-test-machine-api", "acme-test-notify-fn", "acme-test-notify-digest"].map(roleOf).sort());
  });

  // 渡し忘れると、警告も残さずに、承認のチェックが付かなくなり、コネクタが選んでいないプロジェクトのどれでも使えなくなる
  it.each(["acme-test-machine-api", "acme-test-connector-fn"])("%s に、GitHub App の値を渡し、秘密の器は秘密鍵の 1 つだけを読ませる（#3158・#3413）", (name) => {
    const full = build({ ...BASE_SETTINGS, github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } } });
    const reader = functionNamed(full.template, name);
    const privateKey = { Ref: secretNamed(full.template, "acme/test/github-app-private-key").id };
    const clientSecret = { Ref: secretNamed(full.template, "acme/test/github-app-client-secret").id };
    // 起点は 5 つの値がそろったときだけ GitHub App を組む（apps/api の githubAppConfigOf）
    expect(variablesOf(reader.props)).toMatchObject({ GITHUB_APP_ID: "1234", GITHUB_APP_CLIENT_ID: "example-app-client", GITHUB_APP_SLUG: "acme-app", GITHUB_APP_CLIENT_SECRET_ID: clientSecret, GITHUB_APP_PRIVATE_KEY_ID: privateKey });
    expect(statementsFor(full.template, reader, "secretsmanager:GetSecretValue").flatMap((s) => [s["Resource"]].flat())).toEqual([privateKey]);
    // App を設定していない設置には渡さない
    expect(Object.keys(variablesOf(functionNamed(built.template, name).props)).filter((k) => k.startsWith("GITHUB_APP_"))).toEqual([]);
  });

  it("運用の知らせのメールは、設定に書いた宛先のまま SNS が直に送り、通知のトグルを読む関数を通らない（#1753）", () => {
    const full = build({ ...BASE_SETTINGS, ops: { notify_emails: ["ops@example.com", "ops-2@example.com"] } });
    const subscriptions = Object.values(resources(full.template)).filter((r) => r.Type === "AWS::SNS::Subscription");
    expect(subscriptions.map((r) => [r.Properties?.["Protocol"], r.Properties?.["Endpoint"]])).toEqual([["email", "ops@example.com"], ["email", "ops-2@example.com"]]);
    for (const name of ["acme-test-notify-fn", "acme-test-notify-digest"]) {
      const fn = soleResource(full.template, name, (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === name);
      expect(JSON.stringify(fn.props)).not.toContain("ops@example.com");
    }
  });

  it("web_push: {} では秘密鍵の器だけを作り、公開鍵を書くと送る 2 つの関数とフロントの設定へ渡す", () => {
    const empty = build({ ...BASE_SETTINGS, web_push: {} });
    secretNamed(empty.template, PRIVATE_KEY);
    expect(variablesOf(notifyFunction(empty).props)).not.toHaveProperty("VAPID_PUBLIC_KEY");
    expect(empty.stack.webConfig).not.toHaveProperty("web_push_public_key");
    const full = build({ ...BASE_SETTINGS, web_push: { public_key: PUBLIC_KEY } });
    const vapid = { VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY_ID: { Ref: secretNamed(full.template, PRIVATE_KEY).id } };
    expect(variablesOf(notifyFunction(full).props)).toMatchObject(vapid);
    expect(variablesOf(apiFunction(full.template).props)).toMatchObject(vapid);
    expect(full.stack.webConfig.web_push_public_key).toBe(PUBLIC_KEY);
    expect(secretReads(full)).toEqual([vapid.VAPID_PRIVATE_KEY_ID]);
  });
});
