import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reportOf, unapprovedLosses } from "../bin/data-loss-check.ts";
import { usersTableIdentity } from "../lib/naming.ts";

const CLI = fileURLToPath(new URL("../bin/data-loss-check.ts", import.meta.url));
const SETTINGS = { prefix: "acme", environment: "test", login: { google: {} } };
const APPROVAL = { id: "Data", type: "AWS::S3::Bucket", approval: "https://github.com/example-org/example-app/issues/1" };
const BUCKET = { Type: "AWS::S3::Bucket", Properties: { BucketName: "amzn-s3-demo-bucket" } };

// 合成を終えた木の代わり。approvals を省くと、承認の記録のファイルが無い
function tree(resources: Record<string, unknown>, approvals?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "nd-data-loss-"));
  mkdirSync(join(dir, "infra/test/fixtures"), { recursive: true });
  mkdirSync(join(dir, "infra/cdk.out"));
  writeFileSync(join(dir, "infra/test/fixtures/settings.json"), JSON.stringify(SETTINGS));
  writeFileSync(join(dir, "infra/cdk.out/acme-test-app.template.json"), JSON.stringify({ Resources: resources }));
  if (approvals !== undefined) writeFileSync(join(dir, "infra/data-loss-approvals.json"), JSON.stringify(approvals));
  return dir;
}

describe("data-loss-check", () => {
  it("コマンドは、記録の無い資源を消すと論理 ID と種類と A7 の手順の場所を出して 1 で終わる", () => {
    // CI と同じくコマンドとして打つ。起動に 1 秒ほどかかるので 1 回だけにし、判定の場合分けは下で関数を直に呼ぶ
    const { status, stderr } = spawnSync(process.execPath, [CLI, tree({ Data: BUCKET }), tree({}, [])], { encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr.trim()).toBe(reportOf([{ id: "Data", type: "AWS::S3::Bucket" }]));
    expect(stderr).toContain("Data（AWS::S3::Bucket）");
    expect(stderr).toContain("A7");
    expect(stderr).toContain("pipeline.approved_data_loss");
    expect(stderr).toContain("docs/operations/pipeline-approval.md#データを持つ資源を置き換えるか消す反映");
  });

  it("データを持つ資源を足すだけか、データを持たない資源を消すなら通る", () => {
    const base = tree({ Data: BUCKET, Fn: { Type: "AWS::Lambda::Function" } });
    expect(unapprovedLosses(base, tree({ Data: BUCKET, More: { Type: "AWS::S3::Bucket" } }, []))).toEqual([]);
  });

  it("データを持つ資源を置き換えると当たる", () => {
    const next = { Data: { ...BUCKET, Properties: { BucketName: "amzn-s3-demo-bucket2" } } };
    expect(unapprovedLosses(tree({ Data: BUCKET }), tree(next, []))).toEqual([{ id: "Data", type: "AWS::S3::Bucket" }]);
  });

  it("db-users は、行を数えられないので、1 つだけ消えるときも当たる", () => {
    const { logicalId, tableName } = usersTableIdentity(SETTINGS);
    const users = { Type: "AWS::DynamoDB::GlobalTable", Properties: { TableName: tableName, KeySchema: [] } };
    expect(unapprovedLosses(tree({ [logicalId]: users }), tree({}, [])).map(({ id }) => id)).toEqual([logicalId]);
  });

  it("先端で承認の記録を足した資源だけを通す", () => {
    const base = tree({ Data: BUCKET, Other: BUCKET }, []);
    expect(unapprovedLosses(base, tree({ Other: BUCKET }, [APPROVAL]))).toEqual([]);
    expect(unapprovedLosses(base, tree({}, [APPROVAL]))).toEqual([{ id: "Other", type: "AWS::S3::Bucket" }]);
  });

  it("マージ先に既にある承認の記録では、同じ論理 ID の次の削除を通さない", () => {
    expect(unapprovedLosses(tree({ Data: BUCKET }, [APPROVAL]), tree({}, [APPROVAL]))).toHaveLength(1);
  });

  it("承認の URL の無い記録と、合成の結果の無い木では投げる", () => {
    const base = tree({ Data: BUCKET });
    expect(() => unapprovedLosses(base, tree({}, [{ ...APPROVAL, approval: "承認済み" }]))).toThrow(/形が違う/);
    expect(() => unapprovedLosses(base, mkdtempSync(join(tmpdir(), "nd-data-loss-")))).toThrow();
  });
});
