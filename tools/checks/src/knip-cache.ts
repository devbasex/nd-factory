import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// `npm run knip` の前に打ち、knip の使い回し（`--cache`）を、使えないときに捨てる（#4263）。
// knip はファイルごとに、import の行き先まで含めた読み取りの結果を覚え、そのファイルの大きさと更新の時刻だけで使い回す。
// 行き先のファイルが消えた・解決の設定が変わったときも前の結果を使い、違反を見落とすので、ファイルの一覧か設定が変わったら捨てる

/** knip の既定の置き場。作業場所ごとの node_modules の中なので、Git に入らず、作業場所の間で混ざらない */
const CACHE = "node_modules/.cache/knip";
/** 使い回しを作ったときの、一覧と設定の要約値 */
const KEY = join(CACHE, "nd-factory-key");
/** import の行き先か knip の見方を決めるファイル */
const SETTINGS = /(^|\/)(package|tsconfig[^/]*)\.json$|^knip\.jsonc$/;
/** 入っている依存の一覧（npm が書く） */
const INSTALLED = "node_modules/.package-lock.json";

function keyOf(root: string): string {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files が失敗した: ${listed.error?.message ?? listed.stderr}`);
  const files = listed.stdout.split("\0").filter((path) => path !== "" && existsSync(join(root, path)));
  const hash = createHash("sha256").update(JSON.stringify([process.version, files]));
  for (const path of [...files.filter((file) => SETTINGS.test(file)), INSTALLED]) hash.update(`\0${path}\0`).update(existsSync(join(root, path)) ? readFileSync(join(root, path)) : "");
  return hash.digest("hex");
}

const root = process.cwd();
const key = keyOf(root);
if (!existsSync(join(root, KEY)) || readFileSync(join(root, KEY), "utf8") !== key) {
  rmSync(join(root, CACHE), { recursive: true, force: true });
  mkdirSync(join(root, CACHE), { recursive: true });
  writeFileSync(join(root, KEY), key);
}
