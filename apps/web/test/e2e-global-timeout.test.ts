// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

// e2e の実行全体の上限（#1954）。ジョブの上限に収まることは、tools/test/ci-definition.test.ts が確かめる

/** e2e の 2 つの設定を、環境変数 CI の値を決めて読み直す */
async function e2eConfigs(ci: string | undefined) {
  vi.stubEnv("CI", ci);
  vi.resetModules();
  const front = await import("../playwright.config.ts");
  const speed = await import("../playwright.speed.config.ts");
  return { front: front.default, speed: speed.default };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("e2e の実行全体の上限", () => {
  it("CI では、フロントの e2e に 8 分、表示の速さの e2e に 2 分が掛かる", async () => {
    const { front, speed } = await e2eConfigs("true");
    expect([front.globalTimeout, speed.globalTimeout]).toEqual([8 * 60_000, 2 * 60_000]);
  });

  it("CI でない実行では、どちらの設定にも掛からない", async () => {
    const { front, speed } = await e2eConfigs(undefined);
    expect([front.globalTimeout, speed.globalTimeout]).toEqual([0, 0]);
  });

  it("CI のフロントの e2e は、実行した一覧を成果物に上げる場所へ書く", async () => {
    const { front } = await e2eConfigs("true");
    expect(front.reporter).toContainEqual(["json", { outputFile: "test-results/e2e-report.json" }]);
  });
});
