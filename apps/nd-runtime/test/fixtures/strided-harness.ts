import { createHarness, type Harness } from "./run-harness.ts";

/** 1 歩に進める長さの下限。`run` が数秒ごとに起きる所を飛ばして、1 歩ごとの本物の待ちを減らす。粗くすると、ハートビートの順を見るテストが落ちる */
const STRIDE_MS = 10_000;

/** `run` の途中の 1 回ごとを見ないテストの `createHarness`。時計を 10 秒以上の刻みで進める */
export async function createStridedHarness(opts?: Parameters<typeof createHarness>[0]): Promise<Harness> {
  const harness = await createHarness(opts);
  const { runUntil, runFor } = harness;
  harness.runUntil = async (condition, maxSteps, strideMs = STRIDE_MS) => await runUntil(condition, maxSteps, strideMs);
  harness.runFor = async (ms, strideMs = STRIDE_MS) => await runFor(ms, strideMs);
  return harness;
}
