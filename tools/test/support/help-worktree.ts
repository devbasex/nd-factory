import { execFileSync } from "node:child_process";
import { ROOT, WORKTREE } from "./docs-text.ts";
import type { HelpRepository } from "./help-check.ts";

/** 今の作業の木（Git で追わない新しいファイルを含む） */
export const helpWorktree = (): HelpRepository => ({
  ...WORKTREE,
  files: execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((path) => path !== ""),
});
