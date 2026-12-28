import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readNdfRecordFormat, takeNdfRecordFormat } from "../lib/ndf-record-format.ts";

// 組み立てのときに、固定の点の NDF から記録の形の番号を取る（#3070）。手元に作った作り物のリポジトリを相手にする

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nd-ndf-record-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("先端が進んでいても、固定の点の番号を束ねた nd ランタイムの隣に置く", () => {
  const repository = join(dir, "ndf");
  mkdirSync(join(repository, "plugins/ndf/contracts"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=t", "-c", "user.email=ops@example.com", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("config", "uploadpack.allowFilter", "true");
  const commit = (writes: number) => {
    writeFileSync(join(repository, "plugins/ndf/contracts/record-format.json"), JSON.stringify({ writes, reads: { from: 1, to: writes } }));
    git("add", ".");
    git("commit", "-q", "--no-verify", "-m", String(writes));
    return git("rev-parse", "HEAD");
  };
  const pinned = commit(1);
  commit(2);

  const bundle = join(dir, "nd-runtime.mjs");
  expect(() => readNdfRecordFormat(bundle)).toThrow(/npm run build:web/);
  takeNdfRecordFormat(bundle, pinned, `file://${repository}`);
  expect(readNdfRecordFormat(bundle)).toEqual({ writes: 1, reads: { from: 1, to: 1 } });
});
