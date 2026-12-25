import { beforeAll, describe, expect, it } from "vitest";
import { build, type Built, functionNamed, soleResource, statementsFor, tableNamed } from "./app-stack/support.ts";
import { BASE_SETTINGS, resources } from "./support.ts";

// コネクタの保管（docs/nd-factory/connectors.md の「保管と更新」）の鍵とテーブル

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

  it("復号も暗号化も、まだどの関数にも許さない", () => {
    expect(policiesUsing(keyOf("ConnectorsKey")[0])).toEqual([]);
    // 鍵を名指ししない許可（すべての資源）でも、使える関数を作らない
    const broad = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => (r.Properties!["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement)
      .filter((s) => [s.Action].flat().some((action) => action === "*" || action.startsWith("kms:")) && [s.Resource].flat().some((r) => typeof r === "string" && r.includes("*")));
    expect(broad).toEqual([]);
  });

  it("テーブルに触れるのは、証明の行を足すだけのマシンの API の関数と、行の版の移行・数え上げだけである", () => {
    const { id } = tableNamed(built.template, "acme-test-db-connectors");
    const actionsOf = (name: string) =>
      ["Scan", "GetItem", "BatchGetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"].filter((action) =>
        statementsFor(built.template, functionNamed(built.template, name), `dynamodb:${action}`).some((s) => JSON.stringify(s["Resource"]).includes(`"${id}"`)),
      );
    expect(actionsOf("acme-test-machine-api")).toEqual(["PutItem"]);
    expect(actionsOf("acme-test-row-migrate")).toEqual(["Scan", "GetItem", "PutItem"]);
    expect(actionsOf("acme-test-row-census")).toEqual(["Scan"]);
    expect(policiesUsing(id)).toHaveLength(3);
  });

  it("マシンの API の関数に、テーブルの名前を渡す", () => {
    const { props } = soleResource(built.template, "acme-test-machine-api", (r) => r.Properties?.["FunctionName"] === "acme-test-machine-api");
    expect(props["Environment"]).toMatchObject({ Variables: { CONNECTORS_TABLE: "acme-test-db-connectors" } });
  });
});
