import { TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import { beforeAll, describe, expect, it } from "vitest";
import { API_FN_CONNECTOR_GRANTS, CONNECTOR_FN_GRANTS } from "../../packages/contracts/test/fixtures/machine-tables.ts";
import { build, type Built, functionNamed, soleResource, statementsFor, tableNamed, variablesOf } from "./app-stack/support.ts";
import { BASE_SETTINGS, resources } from "./support.ts";

// コネクタの保管（docs/nd-factory/connectors.md の「保管と更新」）の鍵とテーブル

// 方針の文のうち、その論理 ID の資源を指すもの
const statementsOn = (policy: { readonly Properties?: Record<string, unknown> }, id: string) =>
  (policy.Properties!["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement.filter((s) => JSON.stringify(s.Resource).includes(`"${id}"`));

describe("コネクタの保管", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });
  const keyOf = (idPrefix: string) => Object.entries(resources(built.template)).find(([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith(idPrefix))!;
  // 方針の文のうち、資源の論理 ID を指すもの
  const policiesUsing = (id: string) =>
    Object.values(resources(built.template)).filter((r) => r.Type.startsWith("AWS::IAM::") && JSON.stringify(r.Properties).includes(`"${id}"`));

  it("鍵はシークレットとは別の対称の鍵で、毎年入れ替わり、スタックを消しても残る", () => {
    const [id, key] = keyOf("ConnectorsKey");
    expect(id).not.toBe(keyOf("SecretsKey")[0]);
    expect(key).toMatchObject({ DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain", Properties: { EnableKeyRotation: true } });
    expect(key.Properties).not.toHaveProperty("KeySpec");
    expect(key.Properties).not.toHaveProperty("KeyUsage");
  });

  it("鍵の側の方針は、反映の実行のロールによる削除の予約と無効化を拒み、許すのは同じアカウントの IAM の方針への委任だけである", () => {
    const { Statement } = keyOf("ConnectorsKey")[1].Properties!["KeyPolicy"] as { Statement: { Effect: string; Action: unknown; Principal: unknown }[] };
    expect(Statement).toMatchObject([
      { Effect: "Allow", Action: "kms:*", Principal: { AWS: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":iam::123456789012:root"]] } } },
      { Effect: "Deny", Action: ["kms:ScheduleKeyDeletion", "kms:DisableKey"] },
    ]);
  });

  it("復号は中継の関数だけに、データキーの作成は中継の関数と api-fn だけに、用途がコネクタの文脈で許す", () => {
    const [id] = keyOf("ConnectorsKey");
    const Condition = { StringEquals: { "kms:EncryptionContext:purpose": "connector" } };
    // 鍵を指す文を、どのロールの方針からも集める。ほかの関数に復号を足すと、ここで増える
    const statements = policiesUsing(id).flatMap((policy) => statementsOn(policy, id).map((s) => ({ role: (policy.Properties!["Roles"] as { Ref: string }[])[0]!.Ref, ...s })));
    const roleOf = (name: string) => (functionNamed(built.template, name).props["Role"] as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    const Resource = { "Fn::GetAtt": [id, "Arn"] };
    expect(statements).toHaveLength(2);
    expect(statements).toEqual(
      expect.arrayContaining([
        { role: roleOf("acme-test-connector-fn"), Effect: "Allow", Action: ["kms:Decrypt", "kms:GenerateDataKey"], Resource, Condition },
        { role: roleOf("acme-test-api-fn"), Effect: "Allow", Action: "kms:GenerateDataKey", Resource, Condition },
      ]),
    );
    const relay = functionNamed(built.template, "acme-test-connector-fn");
    const uses = statementsFor(built.template, relay, "kms:Decrypt").filter((s) => JSON.stringify(s["Resource"]).includes(`"${id}"`));
    expect(uses).toEqual([
      { Effect: "Allow", Action: ["kms:Decrypt", "kms:GenerateDataKey"], Resource: { "Fn::GetAtt": [id, "Arn"] }, Condition: { StringEquals: { "kms:EncryptionContext:purpose": "connector" } } },
    ]);
    // シークレットの鍵は使えない
    expect(JSON.stringify(statementsFor(built.template, relay, "kms:Decrypt"))).not.toContain("SecretsKey");
    // 鍵を名指ししない許可（すべての資源）でも、使える関数を作らない
    const broad = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => (r.Properties!["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement)
      .filter((s) => [s.Action].flat().some((action) => action === "*" || action.startsWith("kms:")) && [s.Resource].flat().some((r) => typeof r === "string" && r.includes("*")));
    expect(broad).toEqual([]);
  });

  it("テーブルに触れるのは、証明の行を足すだけのマシンの API の関数と、接続の行を読み書きする api-fn と、中継の関数と、行の版の移行・数え上げだけである", () => {
    const { id } = tableNamed(built.template, "acme-test-db-connectors");
    const actionsOf = (name: string) =>
      ["Scan", "GetItem", "BatchGetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"].filter((action) =>
        statementsFor(built.template, functionNamed(built.template, name), `dynamodb:${action}`).some((s) => JSON.stringify(s["Resource"]).includes(`"${id}"`)),
      );
    expect(actionsOf("acme-test-machine-api")).toEqual(["PutItem"]);
    expect(actionsOf("acme-test-api-fn").toSorted()).toEqual([...API_FN_CONNECTOR_GRANTS].toSorted());
    expect(actionsOf("acme-test-row-migrate")).toEqual(["Scan", "GetItem", "PutItem"]);
    expect(actionsOf("acme-test-row-census")).toEqual(["Scan"]);
    expect(actionsOf("acme-test-connector-fn")).toEqual(["Scan", "GetItem", "Query", "PutItem", "DeleteItem"]);
    expect(policiesUsing(id)).toHaveLength(5);
  });

  it("マシンの API の関数に、テーブルの名前を渡す", () => {
    const { props } = soleResource(built.template, "acme-test-machine-api", (r) => r.Properties?.["FunctionName"] === "acme-test-machine-api");
    expect(props["Environment"]).toMatchObject({ Variables: { CONNECTORS_TABLE: "acme-test-db-connectors" } });
  });
});

describe("コネクタの中継の関数", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });
  const relay = () => functionNamed(built.template, "acme-test-connector-fn");
  const ofRelay = (type: string, column: string) =>
    Object.values(resources(built.template)).filter((r) => r.Type === type && JSON.stringify(r.Properties?.[column]).includes(`"${relay().id}"`)).map((r) => r.Properties!);

  it("関数の URL を持ち、応答を流し、1 回を 5 分までにする", () => {
    expect(relay().props["Timeout"]).toBe(300);
    expect(ofRelay("AWS::Lambda::Url", "TargetFunctionArn")).toMatchObject([{ AuthType: "NONE", InvokeMode: "RESPONSE_STREAM" }]);
    built.template.resourceCountIs("AWS::Lambda::Url", 1);
  });

  it("マシンの API の関数に、この関数の URL を渡す", () => {
    const [[urlId] = []] = Object.entries(resources(built.template)).filter(([, r]) => r.Type === "AWS::Lambda::Url");
    expect(variablesOf(functionNamed(built.template, "acme-test-machine-api"))["CONNECTOR_RELAY_URL"]).toEqual({ "Fn::GetAtt": [urlId, "FunctionUrl"] });
  });

  it("切断のために、api-fn だけがこの関数を呼べる。関数の名前と、暗号化する鍵を渡す", () => {
    const user = functionNamed(built.template, "acme-test-api-fn");
    const [role] = (user.props["Role"] as { "Fn::GetAtt": string[] })["Fn::GetAtt"];
    const named = ofRelay("AWS::Lambda::Permission", "FunctionName").filter((p) => p["Principal"] !== "*");
    expect(named).toMatchObject([{ Action: "lambda:InvokeFunction", Principal: { "Fn::GetAtt": [role, "Arn"] } }]);
    // ロールの方針で呼べるのは、定期の削除のスケジュールだけ
    const byRole = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::IAM::Policy" && statementsOn(r, relay().id).some((s) => JSON.stringify(s.Action).includes("lambda:InvokeFunction")));
    expect(byRole.map((r) => (r.Properties!["Roles"] as { Ref: string }[])[0]!.Ref)).toEqual([expect.stringContaining("Schedule")]);
    expect(variablesOf(user)).toMatchObject({ CONNECTOR_FUNCTION_NAME: { Ref: relay().id }, CONNECTORS_KEY_ID: { Ref: expect.stringMatching(/^ConnectorsKey/) } });
  });

  it("関数の URL からの呼び出しだけを、だれにでも許す", () => {
    const open = ofRelay("AWS::Lambda::Permission", "FunctionName").filter((p) => p["Principal"] === "*");
    expect(open.map((p) => [p["Action"], p["FunctionUrlAuthType"] ?? p["InvokedViaFunctionUrl"]]).sort()).toEqual([
      ["lambda:InvokeFunction", true],
      ["lambda:InvokeFunctionUrl", "NONE"],
    ]);
  });

  it("触れる表と操作は、apps/api のテストが触ってよいとするものと同じ", () => {
    const granted = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").flatMap((purpose) => {
      const { id } = tableNamed(built.template, `acme-test-db-${purpose}`);
      const actions = ["BatchGetItem", "ConditionCheckItem", "DeleteItem", "GetItem", "PutItem", "Query", "Scan", "UpdateItem"].filter((action) =>
        statementsFor(built.template, relay(), `dynamodb:${action}`).some((s) => JSON.stringify(s["Resource"]).includes(`{"Fn::GetAtt":["${id}","Arn"]}`) && !JSON.stringify(s["Resource"]).includes("/index/")),
      );
      // 索引は、席の索引だけを引ける
      const index = JSON.stringify({ "Fn::Join": ["", [{ "Fn::GetAtt": [id, "Arn"] }, "/index/user-seats"]] });
      if (statementsFor(built.template, relay(), "dynamodb:Query").some((s) => JSON.stringify(s["Resource"]).includes(index))) actions.push("QueryIndex");
      return actions.length === 0 ? [] : [[purpose, actions]];
    });
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(Object.entries(CONNECTOR_FN_GRANTS).map(([purpose, actions]) => [purpose, [...actions].sort()])));
  });

  it("残せない接続を消すスケジュールが、起点の見分ける入力で 10 分ごとに呼ぶ", () => {
    const [schedule, ...rest] = ofRelay("AWS::Scheduler::Schedule", "Target");
    expect(rest).toEqual([]);
    expect(schedule).toMatchObject({ Name: "acme-test-connector-purge", ScheduleExpression: "rate(10 minutes)", Target: { Input: JSON.stringify({ scheduled: "purge" }) } });
  });
});
