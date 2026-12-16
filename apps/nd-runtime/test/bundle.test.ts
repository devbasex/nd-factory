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

it("bundle は main.ts を ESM の 1 ファイルに束ね、日付と時刻のバージョンを定数と 1 行目に入れる。2 回束ねても同じ中身になる", async () => {
  const outfile = join(out, "nd-runtime.mjs");
  const version = await bundle({ outfile });
  expect(version).toMatch(/^\d{4}\.\d{3,4}\.\d{1,4}$/);
  const text = await readFile(outfile, "utf8");
  expect(text).toContain(`"${version}"`);
  expect(text.startsWith(`// nd-runtime ${version}\n`)).toBe(true);
  await bundle({ outfile: join(out, "again.mjs") });
  expect(await readFile(join(out, "again.mjs"), "utf8")).toBe(text);
  expect(text).not.toContain("__ND_RUNTIME_VERSION__");
  // Swift のヘルパーのソースが文字列として入っている（束ねた後はファイルを読まない）
  expect(text).not.toContain("__ND_SE_HELPER_SOURCE__");
  expect(text).toContain("SecureEnclave.P256.Signing.PrivateKey");
  // 束ねた後は相対の import を持たない（1 ファイルで動く）
  expect(text).not.toMatch(/from\s+["']\.\.?\//);
});
