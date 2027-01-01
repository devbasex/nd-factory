import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitVersions, serviceVersion } from "../scripts/git-version.ts";
import { dateVersion, displayVersion, isDatedVersion } from "../src/version.ts";

const minute = (iso: string): number => Date.parse(iso) / 60_000;

describe("日付と時刻のバージョンの形", () => {
  it.each([
    ["2026-12-16T22:30+09:00", "2026.1216.2230", "2026.12.16-2230"],
    ["2027-01-05T09:03+09:00", "2027.105.903", "2027.01.05-0903"],
    ["2027-01-01T00:03+09:00", "2027.101.3", "2027.01.01-0003"],
    ["2027-01-01T00:00+09:00", "2027.101.0", "2027.01.01-0000"],
    // UTC では前の年の時刻
    ["2026-12-31T15:00Z", "2027.101.0", "2027.01.01-0000"],
  ])("%s は、比べる値が %s、見せる形が %s", (iso, version, display) => {
    expect(dateVersion(minute(iso))).toBe(version);
    expect(displayVersion(version)).toBe(display);
  });

  it("日付でないバージョンは、そのまま見せる", () => {
    for (const version of ["0.13.3", "0.0.0-dev", "unknown", "13.0.1-dev.4"]) {
      expect(displayVersion(version)).toBe(version);
      expect(isDatedVersion(version)).toBe(false);
    }
    expect(isDatedVersion("2026.1216.2230")).toBe(true);
  });
});

describe("Git の履歴から決めるバージョン", () => {
  let root: string;
  const git = (args: readonly string[], at = "2026-12-16T22:30:00+09:00"): string =>
    execFileSync("git", ["-c", "user.name=acme", "-c", "user.email=ops@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: at } }).trim();
  const commit = (file: string, at: string): void => {
    writeFileSync(join(root, file), at + file);
    git(["add", "."], at);
    git(["commit", "-q", "-m", file], at);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nd-version-"));
    git(["init", "-q", "-b", "main"]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("同じコミットからは、いつ決めても同じバージョンになる。書いた時刻でなくコミットの時刻を使う", () => {
    commit("a", "2026-12-16T22:30:40+09:00");
    const version = `2026.12.16-2230+${git(["rev-parse", "HEAD"]).slice(0, 12)}`;
    expect(serviceVersion(root)).toBe(version);
    writeFileSync(join(root, "a"), "コミットしていない変更");
    expect(serviceVersion(root)).toBe(version);
  });

  it("同じ分のコミットと、時刻の戻ったコミットも、前のものより新しくなる", () => {
    commit("a", "2026-12-31T23:59:01+09:00");
    commit("b", "2026-12-31T23:59:02+09:00");
    commit("c", "2026-12-31T23:58:00+09:00");
    expect(commitVersions(root).map((c) => c.version)).toEqual(["2027.101.1", "2027.101.0", "2026.1231.2359"]);
  });

  it("並べたブランチのマージは、ブランチの中の時刻でなくマージの時刻になり、paths の外のマージは数えない", () => {
    commit("a", "2026-12-16T10:00:00+09:00");
    for (const name of ["x", "y"]) {
      git(["switch", "-q", "-c", name, "main"]);
      commit(name, "2026-12-16T11:00:00+09:00");
    }
    git(["switch", "-q", "main"]);
    git(["merge", "-q", "--no-ff", "-m", "x", "x"], "2026-12-16T12:00:00+09:00");
    git(["merge", "-q", "--no-ff", "-m", "y", "y"], "2026-12-16T12:00:30+09:00");
    expect(commitVersions(root).map((c) => c.version)).toEqual(["2026.1216.1201", "2026.1216.1200", "2026.1216.1000"]);
    expect(commitVersions(root, ["x"]).map((c) => c.version)).toEqual(["2026.1216.1200"]);
  });

  it("Git の履歴が無ければ、誤ったバージョンを作らずに投げる", () => {
    rmSync(join(root, ".git"), { recursive: true });
    const before = process.env["CODEBUILD_RESOLVED_SOURCE_VERSION"];
    delete process.env["CODEBUILD_RESOLVED_SOURCE_VERSION"];
    try {
      expect(() => serviceVersion(root)).toThrow("Git の履歴が無い");
    } finally {
      if (before !== undefined) process.env["CODEBUILD_RESOLVED_SOURCE_VERSION"] = before;
    }
  });
});
