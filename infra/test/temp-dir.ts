import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 一時ディレクトリの置き場を新しい 1 つのディレクトリへ替え、まとめて消す関数を返す。
// CDK の既定の合成の出力（cdk.out*）も os.tmpdir() の下にできるので、ここに入る
export function redirectTmpdir(): () => void {
  const before = process.env.TMPDIR;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nd-infra-test-")));
  process.env.TMPDIR = root;
  return () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(root, { recursive: true, force: true });
  };
}
