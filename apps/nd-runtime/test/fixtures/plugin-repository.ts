import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// プラグインと Skill を置いた、手元の Git のリポジトリ。GitHub と同じく、SHA を指した取得と、中身を除いた取得を受ける

/** 中身。リンクは {@link linkTo} で書く */
export type Files = Readonly<Record<string, string | { readonly to: string }>>;
export const linkTo = (to: string) => ({ to });

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } }).trim();

/** `<dir>/<repository>.git` に作り、中身を 1 つのコミットにする関数を返す。関数はコミットの SHA を返す */
export function createPluginRepository(dir: string, repository: string): (files: Files) => string {
  const cwd = join(dir, `${repository}.git`);
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "--quiet");
  for (const [key, value] of [["user.name", "ops"], ["user.email", "ops@example.com"], ["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]] as const) git(cwd, "config", key, value);
  return (files) => {
    git(cwd, "rm", "-r", "--quiet", "--force", "--ignore-unmatch", ".");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      if (typeof content === "string") writeFileSync(join(cwd, path), content);
      else symlinkSync(content.to, join(cwd, path));
    }
    git(cwd, "add", "--all");
    git(cwd, "commit", "--quiet", "--allow-empty", "--message", "中身を替える");
    return git(cwd, "rev-parse", "HEAD");
  };
}
