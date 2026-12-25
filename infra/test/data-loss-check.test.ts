import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { usersTableIdentity } from "../lib/naming.ts";

// CI と同じくコマンドとして打ち、終了コードと出力を見る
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

function check(base: string, head: string) {
  const { status, stderr } = spawnSync(process.execPath, [CLI, base, head], { encoding: "utf8" });
  return { status, stderr };
}

describe("data-loss-check", () => {
  it("データを持つ資源を足すだけか、データを持たない資源を消すなら通る", () => {
    const base = tree({ Data: BUCKET, Fn: { Type: "AWS::Lambda::Function" } });
    expect(check(base, tree({ Data: BUCKET, More: { Type: "AWS::S3::Bucket" } }, []))).toEqual({ status: 0, stderr: "" });
  });

  it.each([
    ["消す", {}],
    ["置き換える", { Data: { ...BUCKET, Properties: { BucketName: "amzn-s3-demo-bucket2" } } }],
  ])("データを持つ資源を%sと落ち、論理 ID と種類と A7 の手順の場所を出す", (_, next) => {
    const { status, stderr } = check(tree({ Data: BUCKET }), tree(next, []));
    expect(status).toBe(1);
    expect(stderr).toContain("Data（AWS::S3::Bucket）");
    expect(stderr).toContain("A7");
    expect(stderr).toContain("pipeline.approved_data_loss");
    expect(stderr).toContain("docs/operations/pipeline-approval.md#データを持つ資源を置き換えるか消す反映");
  });

  it("db-users は、行を数えられないので、1 つだけ消えるときも落とす", () => {
    const { logicalId, tableName } = usersTableIdentity(SETTINGS);
    const users = { Type: "AWS::DynamoDB::GlobalTable", Properties: { TableName: tableName, KeySchema: [] } };
    const { status, stderr } = check(tree({ [logicalId]: users }), tree({}, []));
    expect(status).toBe(1);
    expect(stderr).toContain(logicalId);
  });

  it("先端で承認の記録を足した資源だけを通す", () => {
    const base = tree({ Data: BUCKET, Other: BUCKET }, []);
    expect(check(base, tree({ Other: BUCKET }, [APPROVAL])).status).toBe(0);
    const { status, stderr } = check(base, tree({}, [APPROVAL]));
    expect(status).toBe(1);
    expect(stderr).toContain("Other（AWS::S3::Bucket）");
    expect(stderr).not.toContain("Data（");
  });

  it("マージ先に既にある承認の記録では、同じ論理 ID の次の削除を通さない", () => {
    expect(check(tree({ Data: BUCKET }, [APPROVAL]), tree({}, [APPROVAL])).status).toBe(1);
  });

  it("承認の URL の無い記録と、合成の結果の無い木では落ちる", () => {
    const base = tree({ Data: BUCKET });
    expect(check(base, tree({}, [{ ...APPROVAL, approval: "承認済み" }])).status).toBe(1);
    expect(check(base, mkdtempSync(join(tmpdir(), "nd-data-loss-"))).status).toBe(1);
  });
});
