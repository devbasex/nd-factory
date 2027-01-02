import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localMaxWorkers } from "./support/max-workers.ts";

/** 環境変数 `CI` を決めて 2 つの設定を読み込み直し、ワーカーの数を返す */
async function workersWith(ci: string | undefined) {
  vi.stubEnv("CI", ci);
  const unit = (await import("../../vitest.config.ts")).default;
  const integration = (await import("../../vitest.integration.config.ts")).default;
  return { unit: unit.test?.maxWorkers, integration: integration.test?.maxWorkers };
}

describe("1 回の vitest が使うワーカーの数（#4248）", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [1, 1],
    [4, 3],
    [5, 4],
    [64, 4],
  ])("手元では、%i コアのマシンで %i 本までにする", (cores, workers) => {
    expect(localMaxWorkers(cores)).toBe(workers);
  });

  it("手元では、単体と結合のどちらの設定も上限を使う", async () => {
    expect(await workersWith(undefined)).toEqual({ unit: localMaxWorkers(), integration: localMaxWorkers() });
  });

  it("CI では、単体はコアの数だけ並べ、結合は Vitest の既定のままにする", async () => {
    expect(await workersWith("true")).toEqual({ unit: "100%", integration: undefined });
  });
});
