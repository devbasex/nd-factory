import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// NDF は個人設定を書くとき、`.ndf/.gitignore` に行が無ければ足す。行がコミットに無いとメインディレクトリに変更が残り、main の早送りが止まる（#2856）
const root = fileURLToPath(new URL("../../", import.meta.url));

describe(".ndf/.gitignore", () => {
  it.each(["settings.local.json", "worktree.local.json"])("NDF の個人設定 %s を、このファイルの行で無視する", (file) => {
    const out = execFileSync("git", ["check-ignore", "-v", "--no-index", `.ndf/${file}`], { cwd: root, encoding: "utf8" });
    expect(out).toMatch(/^\.ndf\/\.gitignore:/);
  });
});
