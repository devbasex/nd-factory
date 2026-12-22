import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bundle } from "../scripts/bundle.ts";
import { FAKE_NODE_DIST } from "./support.ts";

// 1 回の bundle は、バージョンを決めるために前のコミットの木も取り出して束ねるので、混んだ CI で数秒かかる。
// 1 回目の結果を全部のテストで使い回し、2 回目は「同じ中身になる」を見るテストだけが束ねる
const BUNDLE_TIMEOUT_MS = 30_000;

let out: string;
let version: string;
let text: string;
beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-runtime-bundle-"));
  const outfile = join(out, "nd-runtime.mjs");
  version = await bundle({ outfile, nodeDist: FAKE_NODE_DIST });
  text = await readFile(outfile, "utf8");
}, BUNDLE_TIMEOUT_MS);
afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});

it("bundle は main.ts を ESM の 1 ファイルに束ね、日付と時刻のバージョンを定数と 1 行目に入れる", () => {
  expect(version).toMatch(/^\d{4}\.\d{3,4}\.\d{1,4}$/);
  expect(text).toContain(`"${version}"`);
  expect(text.startsWith(`// nd-runtime ${version}\n`)).toBe(true);
  expect(text).not.toContain("__ND_RUNTIME_VERSION__");
  // Swift のヘルパーのソースが文字列として入っている（束ねた後はファイルを読まない）
  expect(text).not.toContain("__ND_SE_HELPER_SOURCE__");
  expect(text).toContain("SecureEnclave.P256.Signing.PrivateKey");
  // 束ねた後は相対の import を持たない（1 ファイルで動く）
  expect(text).not.toMatch(/from\s+["']\.\.?\//);
});

it("2 回束ねても同じ中身になる", { timeout: BUNDLE_TIMEOUT_MS }, async () => {
  const again = join(out, "again", "nd-runtime.mjs");
  await bundle({ outfile: again, nodeDist: FAKE_NODE_DIST });
  expect(await readFile(again, "utf8")).toBe(text);
});

it("bundle は、同梱の Node.js の版と SHA-256 を nd-runtime.mjs に入れ、その隣に、値を埋めた nd-setup.sh を書く（#1718）", async () => {
  expect(text).toContain(FAKE_NODE_DIST.sha256["darwin-arm64"]);
  const script = await readFile(join(out, "nd-setup.sh"), "utf8");
  expect(script).toContain(`NODE_VERSION='${FAKE_NODE_DIST.version}'`);
  expect(script).toContain(`RUNTIME_SHA256='${createHash("sha256").update(text).digest("hex")}'`);
  for (const sum of Object.values(FAKE_NODE_DIST.sha256)) expect(script).toContain(`echo '${sum}'`);
  expect(script).not.toMatch(/__[A-Z0-9_-]+__/);
});
