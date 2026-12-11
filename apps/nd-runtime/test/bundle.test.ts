import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.ts";

let out: string;
beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-runtime-bundle-"));
});
afterEach(async () => {
  await rm(out, { recursive: true, force: true });
});

it("bundle は main.ts を ESM の 1 ファイルに束ね、package.json の版を入れる", async () => {
  const outfile = join(out, "nd-runtime.mjs");
  await bundle({ outfile });
  const text = await readFile(outfile, "utf8");
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  expect(text).toContain(`"${pkg.version}"`);
  expect(text).not.toContain("__ND_RUNTIME_VERSION__");
  // Swift のヘルパーのソースが文字列として入っている（束ねた後はファイルを読まない）
  expect(text).not.toContain("__ND_SE_HELPER_SOURCE__");
  expect(text).toContain("SecureEnclave.P256.Signing.PrivateKey");
  // 束ねた後は相対の import を持たない（1 ファイルで動く）
  expect(text).not.toMatch(/from\s+["']\.\.?\//);
});
