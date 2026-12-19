import type { InvokeCommand } from "@aws-sdk/client-lambda";
import { describe, expect, it } from "vitest";
import { selfInvoker } from "../src/entries/row-version-deps.ts";

// 表の移しと版の数えの続きの起動（docs/nd-factory/detail/database.md の「行の版を上げる」、#88）

function fakeLambda() {
  const sent: InvokeCommand[] = [];
  return { sent, client: { send: async (command: InvokeCommand) => void sent.push(command) } as never };
}

describe("selfInvoker", () => {
  it("自分の関数を、受けた続きのイベントを載せて Event の呼び出しで起こす", async () => {
    const lambda = fakeLambda();
    const event = { purpose: "teams", migrate_id: "0b6f2f4e-6c1a-4f3e-9d0a-1e2b3c4d5e6f", cursor: { pk: "TEAM#t1", sk: "TEAM" }, refused: 0, refusedByReason: {} };
    await selfInvoker({ AWS_LAMBDA_FUNCTION_NAME: "acme-test-row-migrate" }, lambda.client)(event);
    expect(lambda.sent).toHaveLength(1);
    const input = lambda.sent[0]!.input;
    expect(input.FunctionName).toBe("acme-test-row-migrate");
    expect(input.InvocationType).toBe("Event");
    expect(JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array))).toEqual(event);
  });

  it("自分の関数の名前が無ければ、組む時に投げてほかの関数を起こさない", () => {
    expect(() => selfInvoker({}, fakeLambda().client)).toThrow(expect.objectContaining({ name: "FunctionNameMissing" }));
  });
});
