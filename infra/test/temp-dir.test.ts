import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { App } from "aws-cdk-lib";
import { expect, it } from "vitest";
import { workerTmpdir } from "./temp-dir.ts";

it("outdir を渡さない App の合成の出力がワーカーの置き場の下にでき、後始末で中身だけが消える", () => {
  const root = tmpdir();
  expect(basename(root)).toMatch(/^nd-infra-test-/);
  const cleanup = workerTmpdir();
  expect(tmpdir()).toBe(root);
  const { directory } = new App().synth();
  expect(dirname(directory)).toBe(root);
  expect(existsSync(directory)).toBe(true);
  cleanup();
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(root)).toBe(true);
});
