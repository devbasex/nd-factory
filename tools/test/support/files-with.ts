import { spawnSync } from "node:child_process";

/**
 * `words` のどれかを含む、`root` の Git のファイル（まだ足していないものを含み、無視するものを除く）のパス。
 * リポジトリの全ファイルを Node で 1 つずつ読むと、混んだマシンでテストの時間の上限を超えるので、`git grep` で先に絞る
 */
export function filesWith(root: string, words: readonly string[]): string[] {
  const args = ["grep", "-l", "-z", "--text", "--fixed-strings", "--untracked", "--full-name", ...words.flatMap((word) => ["-e", word])];
  const got = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // 終了コード 1 は、当たるファイルが無いこと
  if (got.status !== 0 && got.status !== 1) throw new Error(`git grep が終了コード ${String(got.status)} で失敗した: ${got.stderr}`);
  return got.stdout.split("\0").filter((path) => path !== "");
}
