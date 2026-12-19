import { describe, expect, it } from "vitest";
import { DEPLOY_STALL_CODE, STALL_THRESHOLD, STALL_TOPIC_ENV } from "../lib/deploy-stall.ts";

// 反映が止まっている知らせの関数の単体テスト。Lambda へ載せるものと同じ文字列を評価し、SDK の部品だけを作り物に差し替える

type Sent = { name: string; input: Record<string, unknown> };
type Handler = (event: { detail: { pipeline: string } }) => Promise<{ notified: boolean; failedInRow: number }>;

const TOPIC = "<知らせのトピックの ARN>";

// 新しい順の実行の状態を返す作り物の CodePipeline と、送ったものを残す作り物の SNS で、載せる文字列を評価する
function load(statuses: string[]): { handler: Handler; published: Sent[]; listed: Sent[] } {
  const published: Sent[] = [];
  const listed: Sent[] = [];
  class Command {
    readonly name: string;
    readonly input: Record<string, unknown>;
    constructor(name: string, input: Record<string, unknown>) {
      this.name = name;
      this.input = input;
    }
  }
  const modules: Record<string, unknown> = {
    "@aws-sdk/client-codepipeline": {
      CodePipelineClient: class {
        async send(c: Command) {
          listed.push(c);
          return { pipelineExecutionSummaries: statuses.map((status, i) => ({ status, pipelineExecutionId: `exec-${i}` })) };
        }
      },
      ListPipelineExecutionsCommand: class extends Command {
        constructor(input: Record<string, unknown>) {
          super("list", input);
        }
      },
    },
    "@aws-sdk/client-sns": {
      SNSClient: class {
        async send(c: Command) {
          published.push(c);
          return {};
        }
      },
      PublishCommand: class extends Command {
        constructor(input: Record<string, unknown>) {
          super("publish", input);
        }
      },
    },
  };
  const exports: { handler?: Handler } = {};
  const env = { [STALL_TOPIC_ENV]: TOPIC };
  new Function("require", "exports", "process", DEPLOY_STALL_CODE)((name: string) => modules[name], exports, { env });
  return { handler: exports.handler!, published, listed };
}

async function run(statuses: string[]) {
  const loaded = load(statuses);
  const result = await loaded.handler({ detail: { pipeline: "acme-test-pipeline" } });
  return { result, ...loaded };
}

describe("DEPLOY_STALL_CODE", () => {
  it("止まっているとみなすのは 2 回続いた失敗", () => {
    expect(STALL_THRESHOLD).toBe(2);
  });

  it("このパイプラインの実行の一覧を読む", async () => {
    const { listed } = await run(["Failed"]);
    expect(listed[0]?.input.pipelineName).toBe("acme-test-pipeline");
  });

  it("失敗が 2 回続いたら、知らせのトピックへ「反映が止まっている」を 1 通送り、失敗した 2 つの実行を書く", async () => {
    const { result, published } = await run(["Failed", "Failed", "Succeeded"]);
    expect(result).toEqual({ notified: true, failedInRow: 2 });
    expect(published).toHaveLength(1);
    expect(published[0]?.input.TopicArn).toBe(TOPIC);
    expect(published[0]?.input.Subject).toBe("反映が止まっている: acme-test-pipeline");
    expect(published[0]?.input.Message).toContain("exec-0, exec-1");
    expect(published[0]?.input.Message).toContain("UPDATE_ROLLBACK_FAILED");
  });

  it("1 回目の失敗では送らない（1 回ごとの失敗は失敗の知らせが送る）", async () => {
    const { result, published } = await run(["Failed", "Succeeded", "Failed"]);
    expect(result).toEqual({ notified: false, failedInRow: 1 });
    expect(published).toEqual([]);
  });

  it("3 回目より後の失敗では送り直さない", async () => {
    const { result, published } = await run(["Failed", "Failed", "Failed"]);
    expect(result).toEqual({ notified: false, failedInRow: 3 });
    expect(published).toEqual([]);
  });

  it("動いている・置き換えられた・止めた実行は数えずに飛ばす", async () => {
    const { result, published } = await run(["InProgress", "Failed", "Superseded", "Stopped", "Failed", "Succeeded", "Failed"]);
    expect(result).toEqual({ notified: true, failedInRow: 2 });
    expect(published[0]?.input.Message).toContain("exec-1, exec-4");
  });

  it("載せるコードは、CloudFormation がインラインで受ける 4,096 バイトに収まる", () => {
    expect(Buffer.byteLength(DEPLOY_STALL_CODE, "utf8")).toBeLessThanOrEqual(4096);
  });
});
