import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// 現状固定: 漏れの検査の Git の中継（relay.py）が書き換えた出力を、今の実装の出力で固定する（#1077）。
// 本物の Git の出力を通す確かめは leak-scan*.integration.test.ts にある。ここでは、作りにくい形と壊れた出力を、見本を返す偽の Git で通す

const RELAY = join(import.meta.dirname, "../checks/leak_scan/relay.py");
const A = "a".repeat(40);
const B = "b".repeat(40);
const ORIGINAL = "c".repeat(40);

type Result = { readonly status: number | null; readonly out: string; readonly listed: string | null };

function relay(log: string, state: Record<string, unknown> = {}): Result {
  const dir = mkdtempSync(join(tmpdir(), "nd-relay-"));
  const git = join(dir, "git");
  const listed = join(dir, "listed");
  writeFileSync(join(dir, "log"), log);
  writeFileSync(git, `#!/bin/sh\nexec cat '${join(dir, "log")}'\n`);
  chmodSync(git, 0o755);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ real_git: git, marker_prefix: "MARK", listed, ...state }));
  const done = spawnSync("python3", ["-I", "-B", RELAY, "log", "-p"], { env: { ...process.env, LEAK_SCAN_RELAY: join(dir, "state.json") }, encoding: "utf8" });
  return { status: done.status, out: done.stdout, listed: existsSync(listed) ? readFileSync(listed, "utf8") : null };
}

const head = (path: string) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n`;
const commit = (sha: string, from = "") => `commit ${sha}${from}\nAuthor: x <1@leak-scan.invalid>\nDate:   now\n\n    件名\n\n`;

it("ファイルごとの最後の hunk の後に、コミットと親を入れた目印を足し、足したファイルを一覧に残す", () => {
  const log = `${commit(A, ` (from ${B})`)}${head("x.txt")}@@ -1,2 +1,2 @@\n 同じ\n-古い\n+新しい\n@@ -9 +9,2 @@ 見出し\n 行\n+足した\n\\ No newline at end of file\n${head("y z.txt").replace("+++ b/y z.txt", "+++ b/y z.txt\t")}@@ -0,0 +1 @@\n+一\n\n${commit(B)}`;
  expect(relay(log)).toMatchInlineSnapshot(`
    {
      "listed": "["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "x.txt"]
    ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "y z.txt"]
    ",
      "out": "commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (from bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb)
    Author: x <1@leak-scan.invalid>
    Date:   now

        件名

    diff --git a/x.txt b/x.txt
    index 1..2 100644
    --- a/x.txt
    +++ b/x.txt
    @@ -1,2 +1,2 @@
     同じ
    -古い
    +新しい
    @@ -9 +9,2 @@ 見出し
     行
    +足した
    \\ No newline at end of file
    @@ -9,0 +11,1 @@
    +MARK-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-end
    diff --git a/y z.txt b/y z.txt
    index 1..2 100644
    --- a/y z.txt
    +++ b/y z.txt	
    @@ -0,0 +1 @@
    +一
    @@ -0,0 +2,1 @@
    +MARK-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-end

    commit bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
    Author: x <1@leak-scan.invalid>
    Date:   now

        件名

    ",
      "status": 0,
    }
  `);
});

it("消したファイルには目印を足さず、hunk の無いファイル（名前の変更・バイナリ）は見出しをそのまま出す", () => {
  const log = `${commit(A)}diff --git a/old b/old\ndeleted file mode 100644\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-消えた\ndiff --git a/r1 b/r2\nsimilarity index 100%\nrename from r1\nrename to r2\ndiff --git a/p.png b/p.png\nBinary files a/p.png and b/p.png differ\n`;
  expect(relay(log)).toMatchInlineSnapshot(`
    {
      "listed": "",
      "out": "commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    Author: x <1@leak-scan.invalid>
    Date:   now

        件名

    diff --git a/old b/old
    deleted file mode 100644
    --- a/old
    +++ /dev/null
    @@ -1 +0,0 @@
    -消えた
    diff --git a/r1 b/r2
    similarity index 100%
    rename from r1
    rename to r2
    diff --git a/p.png b/p.png
    Binary files a/p.png and b/p.png differ
    ",
      "status": 0,
    }
  `);
});

it("除くパスのファイルは、引用した名前でも、前後のどちらかが当たれば見出しも中身も落とす", () => {
  const quoted = '"a/\\343\\201\\202"';
  const log = `${commit(A)}diff --git ${quoted} b/k\n--- ${quoted}\n+++ b/k\n@@ -1 +1 @@\n-1\n+2\n${head("k")}@@ -1 +1 @@\n-1\n+2\n`;
  expect(relay(log, { exclude: "あ" })).toMatchInlineSnapshot(`
    {
      "listed": "["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "none", "k"]
    ",
      "out": "commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    Author: x <1@leak-scan.invalid>
    Date:   now

        件名

    diff --git a/k b/k
    index 1..2 100644
    --- a/k
    +++ b/k
    @@ -1 +1 @@
    -1
    +2
    @@ -1,0 +2,1 @@
    +MARK-none-end
    ",
      "status": 0,
    }
  `);
});

it("写しの探しでは、番号で元のコミットに書き換え、対応の無い番号はそのまま出す", () => {
  const log = `${commit(A)}${head("x")}@@ -1 +1 @@\n-1\n+2\n\n${commit(B).replace("<1@", "<2@")}${head("x")}@@ -1 +1 @@\n-2\n+3\n`;
  expect(relay(log, { rewrite: { 1: ORIGINAL } })).toMatchInlineSnapshot(`
    {
      "listed": "["cccccccccccccccccccccccccccccccccccccccc", "none", "x"]
    ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "none", "x"]
    ",
      "out": "commit cccccccccccccccccccccccccccccccccccccccc
    Author: x <1@leak-scan.invalid>
    Date:   now

        件名

    diff --git a/x b/x
    index 1..2 100644
    --- a/x
    +++ b/x
    @@ -1 +1 @@
    -1
    +2
    @@ -1,0 +2,1 @@
    +MARK-none-end

    commit bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
    Author: x <2@leak-scan.invalid>
    Date:   now

        件名

    diff --git a/x b/x
    index 1..2 100644
    --- a/x
    +++ b/x
    @@ -1 +1 @@
    -2
    +3
    @@ -1,0 +2,1 @@
    +MARK-none-end
    ",
      "status": 0,
    }
  `);
});

it.each([
  ["改行で終わらない", `${commit(A)}${head("x")}@@ -1 +1 @@\n-1\n+2`],
  ["hunk の途中で終わる", `${commit(A)}${head("x")}@@ -1,2 +1 @@\n-1\n+2\n`],
  ["hunk の行が多い", `${commit(A)}${head("x")}@@ -1 +1 @@\n-1\n+2\n+3\n`],
  ["hunk の片側だけ多い", `${commit(A)}${head("x")}@@ -1 +1,2 @@\n-1\n-2\n+3\n`],
  ["hunk の中に知らない行がある", `${commit(A)}${head("x")}@@ -1 +1 @@\n?\n`],
  ["hunk の見出しが読めない", `${commit(A)}${head("x")}@@ 読めない @@\n`],
  ["ファイルの外に hunk がある", `${commit(A)}@@ -1 +1 @@\n-1\n+2\n`],
  ["commit の行が読めない", "commit 読めない\n"],
  ["見出しのパスが読めない", `${commit(A)}${head("x").replace("--- a/x", "--- x")}`],
])("%s出力は、終了コード 3 にする", (_name, log) => {
  expect(relay(log).status).toBe(3);
});

it.each([
  ["著者の行の形が違う", commit(A).replace("<1@leak-scan.invalid>", "<x@example.com>")],
  ["著者の行が無い", `commit ${A}\n`],
])("写しの探しで%s出力は、終了コード 3 にする", (_name, log) => {
  expect(relay(log, { rewrite: {} }).status).toBe(3);
});
