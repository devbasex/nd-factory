import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string | undefined;

// 一時ディレクトリの置き場をワーカーごとの 1 つのディレクトリへ替え、中身をまとめて消す関数を返す。
// CDK の既定の合成の出力（cdk.out*）も os.tmpdir() の下にできるので、ここに入る。
// infra のテストはモジュールをファイルの間で使い回し、CDK は一時ディレクトリの場所を覚えるので、置き場そのものは替えず、消さない
export function workerTmpdir(): () => void {
  const dir = (root ??= realpathSync(mkdtempSync(join(tmpdir(), "nd-infra-test-"))));
  process.env.TMPDIR = dir;
  return () => {
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
  };
}
