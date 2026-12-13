import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { App } from "aws-cdk-lib";
import { expect, it } from "vitest";
import { redirectTmpdir } from "./temp-dir.ts";

it("infra のテストの一時ディレクトリは、ファイルごとの置き場に替わっている", () => {
  expect(basename(tmpdir())).toMatch(/^nd-infra-test-/);
});

it("outdir を渡さない App の合成の出力が置き場の下にでき、後始末で消える", () => {
  const before = tmpdir();
  const cleanup = redirectTmpdir();
  const root = tmpdir();
  try {
    const { directory } = new App().synth();
    expect(dirname(directory)).toBe(root);
    expect(existsSync(directory)).toBe(true);
  } finally {
    cleanup();
  }
  expect(existsSync(root)).toBe(false);
  expect(tmpdir()).toBe(before);
});
