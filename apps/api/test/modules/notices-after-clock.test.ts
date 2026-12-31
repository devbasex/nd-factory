import { beforeAll, describe, vi } from "vitest";
import { T0 } from "./world.ts";

// notices.test.ts の全体を、ID の単調性の状態を先に進めたワーカーと同じ条件で流す。
// 進めた状態をほかのファイルへ残さないよう、モジュールを読み込み直す（vitest.config.ts がこのファイルを分けて打つ）
describe.each([31, 365, 3_650])("先に流れたテストが時計を %d 日進めた後（#3857）", async (days) => {
  vi.resetModules();
  const { createClock } = await import("@nd-factory/core/clock");
  const { newId } = await import("@nd-factory/core/ids");
  beforeAll(() => {
    newId("ntc", createClock(() => T0 + days * 86_400_000));
  });
  await import("./notices.test.ts");
});
