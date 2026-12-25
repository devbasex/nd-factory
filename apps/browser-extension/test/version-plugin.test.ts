// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sourceVersion } from "../scripts/version-plugin.ts";

const SOURCE = "apps/browser-extension/src/background.ts";
const MODULES = [SOURCE, "node_modules/zod/index.js"];

let root: string;
/** ファイルを書き、日本時間の 12 月 `day` 日 10 時 0 分にコミットする */
function commit(day: number, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=acme", "-c", "user.email=ops@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: `2026-12-${day}T10:00:00+09:00` } });
  git("add", ".");
  git("commit", "-q", "-m", file);
}
const lock = (versions: Record<string, string>) => Object.entries(versions).map(([name, version]) => `"resolved": "https://registry.npmjs.org/${name}/-/${name}-${version}.tgz"\n`).join("");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nd-extension-version-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  commit(10, "package-lock.json", lock({ zod: "4.0.0", vite: "8.0.0", react: "19.0.0" }));
  commit(11, SOURCE, "1");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("束ねた元・マニフェスト・束ねた依存・束ねる道具が変わったコミットの時刻になる", () => {
  expect(sourceVersion(root, MODULES)).toBe("2026.1211.1000");
  commit(12, "apps/browser-extension/public/manifest.json", "{}");
  expect(sourceVersion(root, MODULES)).toBe("2026.1212.1000");
  commit(13, "package-lock.json", lock({ zod: "4.0.1", vite: "8.0.0", react: "19.0.0" }));
  expect(sourceVersion(root, MODULES)).toBe("2026.1213.1000");
  commit(14, "package-lock.json", lock({ zod: "4.0.1", vite: "8.0.1", react: "19.0.0" }));
  expect(sourceVersion(root, MODULES)).toBe("2026.1214.1000");
});

it("束ねていないファイルと依存の変更では、変わらない", () => {
  commit(12, "apps/web/src/main.tsx", "1");
  commit(13, "package-lock.json", lock({ zod: "4.0.0", vite: "8.0.0", react: "19.0.1" }));
  expect(sourceVersion(root, MODULES)).toBe("2026.1211.1000");
});
