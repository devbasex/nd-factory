import { resolve } from "node:path";
import { readHelp } from "@nd-factory/contracts/help-docs";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { expect, it } from "vitest";
import { findDummyLeaks, sampleValues } from "../scripts/check-dummy-free.ts";

// フロントのビルドの後の検査と同じ重なりを、ビルドの前に見つける。
// ヘルプの本文は、固定したコミットの ai-plugins を GitHub から取るので、通信をしない単体テストに置かない
it("ヘルプに載せる文書は、例のコードに操作の見本と同じ値を引用符で囲んで書かない", () => {
  const modules = [{ id: "/repo/apps/web/src/main.tsx", renderedExports: [] }];
  const { bodies } = readHelp(resolve(import.meta.dirname, "../../.."));
  const files = Object.entries(bodies).map(([path, text]) => ({ path, text }));
  expect(files.length).toBeGreaterThan(0);
  const samples = sampleValues(OPERATIONS.map((op) => op.examples));
  expect(findDummyLeaks(modules, files, samples, Object.values(bodies).join("\n"))).toEqual([]);
});
