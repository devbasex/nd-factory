import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runtimeVersion } from "../scripts/bundle.ts";
import { gitConfigEnv } from "./support.ts";

// nd ランタイムのバージョンは、束ねた中身が最後に変わったマージの時刻で決まる。今のソースの写しに、変更を 1 つずつ重ねて確かめる

const REPO = join(import.meta.dirname, "..", "..", "..");
let repo: string;
let hour = 0;

const git = (...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=acme", "-c", "user.email=ops@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, env: { ...process.env, ...gitConfigEnv(), GIT_COMMITTER_DATE: `2026-12-16T${String(hour).padStart(2, "0")}:00:00+09:00` } });
};
/** 次の時刻に、ファイルを書き換えてコミットする */
async function change(file: string, edit: (text: string) => string): Promise<void> {
  hour += 1;
  await writeFile(join(repo, file), edit(await readFile(join(repo, file), "utf8").catch(() => "")));
  git("add", ".");
  git("commit", "-q", "-m", file);
}

beforeEach(async () => {
  hour = 9;
  repo = await mkdtemp(join(tmpdir(), "nd-runtime-version-"));
  for (const path of ["apps/nd-runtime", "packages/contracts", "packages/core"]) await cp(join(REPO, path), join(repo, path), { recursive: true, filter: (source) => !/\/(node_modules|dist|test|generated)$/.test(source) });
  for (const file of ["package-lock.json", "tsconfig.base.json", ".node-version"]) await cp(join(REPO, file), join(repo, file));
  await symlink(join(REPO, "node_modules"), join(repo, "node_modules"));
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "最初");
});
afterEach(() => rm(repo, { recursive: true, force: true }));

it("束ねた中身の変わらない変更ではバージョンが変わらず、変わる変更ではその時刻になる", { timeout: 60_000 }, async () => {
  expect(await runtimeVersion(repo)).toBe("2026.1216.900");
  // フロントだけの変更、nd ランタイムのテスト、nd ランタイムが読む契約の注釈、使わない依存
  await change("apps/web.ts", () => "フロント");
  await change("apps/nd-runtime/example.test.ts", () => "テスト");
  await change("packages/contracts/src/operations/machine-endpoint.ts", (text) => `${text}\n// 注釈\nexport const UNUSED_BY_RUNTIME = 1;\n`);
  await change("package-lock.json", (text) => JSON.stringify({ ...JSON.parse(text), example: 1 }));
  expect(await runtimeVersion(repo)).toBe("2026.1216.900");

  await change("packages/contracts/src/operations/machine-endpoint.ts", (text) => text.replace('"ND-Runtime-Features"', '"ND-Runtime-Example"'));
  expect(await runtimeVersion(repo)).toBe("2026.1216.1400");
  await change("apps/nd-runtime/session/tmux.conf", (text) => `${text}\n# 変更\n`);
  expect(await runtimeVersion(repo)).toBe("2026.1216.1500");
  // 束ねる依存のバージョン
  await change("package-lock.json", (text) => {
    const lock = JSON.parse(text) as { packages: Record<string, { version: string }> };
    lock.packages["node_modules/zod"]!.version = "99.0.0";
    return JSON.stringify(lock);
  });
  expect(await runtimeVersion(repo)).toBe("2026.1216.1600");
  // 同梱する Node.js のバージョン
  await change(".node-version", () => "99.0.0\n");
  expect(await runtimeVersion(repo)).toBe("2026.1216.1700");
  await change("apps/web.ts", () => "フロントの直し");
  expect(await runtimeVersion(repo)).toBe("2026.1216.1700");
  // コンテナの部分だけの変更では、本体の版は変わらず、コンテナの部分の版だけが変わる（#1765）
  await change("apps/nd-runtime/src/container-main.ts", (text) => text.replace('"知らない頼みです"', '"知らない頼み"'));
  expect(await runtimeVersion(repo)).toBe("2026.1216.1700");
  expect(await runtimeVersion(repo, "container")).toBe("2026.1216.1900");
});
