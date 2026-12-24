import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { TIMEOUT, which } from "./support/leak-scan.ts";

// NOTE: 現状固定。#1092 で中継の rewrite_log を簡単にする前の、場合ごとの出力・並べた行・誤りを固定する。
// Python の関数は同じプロセスで呼べないので、場合を 1 つのプロセスにまとめて流す（tools/test/fixtures/leak-scan-relay-cases.py）

const ROOT = join(import.meta.dirname, "..", "..");
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

type Outcome = { out: string; listed: string | null; error: string | null };

const EXPECTED: Record<string, Outcome> = {
  plain: {
    out: `commit ${A} (from ${B})\nAuthor: x <x@example.com>\n\n    msg\n\ndiff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n@@ -3,0 +4,1 @@\n+MARK-${B}-end\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+p\n+q\n\\ No newline at end of file\n@@ -0,0 +3,1 @@\n+MARK-${B}-end\ndiff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-z\ndiff --git a/m.sh b/m.sh\nold mode 100644\nnew mode 100755\ndiff --git "a/sp ace\\303\\251\\t.txt" "b/sp ace\\303\\251\\t.txt"\n--- "a/sp ace\\303\\251\\t.txt"\n+++ "b/sp ace\\303\\251\\t.txt"\n@@ -2,0 +3 @@\n+w\n@@ -2,0 +4,1 @@\n+MARK-${B}-end\n\ncommit ${C}\nAuthor: y\n\n`,
    listed: `["${A}", "${B}", "f.txt"]\n["${A}", "${B}", "new.txt"]\n["${A}", "${B}", "sp ace\\u00e9\\t.txt"]\n`,
    error: null,
  },
  tabbed: {
    out: `commit ${A}\n\ndiff --git a/a b b/a b\n--- a/a b\t\n+++ b/a b\t\n@@ -1 +1 @@\n-1\n+2\n@@ -1,0 +2,1 @@\n+MARK-none-end\n`,
    listed: `["${A}", "none", "a b"]\n`,
    error: null,
  },
  rewrite: {
    out: `commit ${C}\nAuthor: n <7@leak-scan.invalid>\n\n    m\n\ndiff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n+2\n@@ -1,0 +2,1 @@\n+MARK-none-end\n\ncommit ${B} (from ${A})\nAuthor: n <8@leak-scan.invalid>\n\n`,
    listed: `["${C}", "none", "f"]\n`,
    error: null,
  },
  truncated: {
    out: "",
    listed: "",
    error: "途中で切れた出力",
  },
  hunk_mismatch: {
    out: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n+2\n",
    listed: "",
    error: "hunk の行の数が合わない",
  },
  hunk_bad_line: {
    out: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-1\n",
    listed: "",
    error: "hunk の行の数が合わない",
  },
  hunk_overflow: {
    out: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n",
    listed: "",
    error: "hunk の行の数が合わない",
  },
  hunk_header_bad: {
    out: "diff --git a/f b/f\n--- a/f\n+++ b/f\n",
    listed: "",
    error: "読めない hunk の見出し",
  },
  hunk_without_file: {
    out: "",
    listed: "",
    error: "読めない hunk の見出し",
  },
  commit_bad: {
    out: "",
    listed: "",
    error: "読めない commit の行",
  },
  held_unfinished: {
    out: "",
    listed: "",
    error: "途中で切れた出力",
  },
  author_bad: {
    out: "",
    listed: "",
    error: "写しの番号を引けない",
  },
  hunk_left: {
    out: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-1\n",
    listed: "",
    error: "途中で切れた出力",
  },
  quote_bad: {
    out: "",
    listed: "",
    error: "読めない引用",
  },
  prefix_bad: {
    out: "",
    listed: "",
    error: "読めない見出し",
  },
  nohunk_excluded: {
    out: "\n",
    listed: "",
    error: null,
  },
  backslash_outside: {
    out: "\\ stray\n",
    listed: "",
    error: null,
  },
  no_listed: {
    out: `commit ${A}\n\ndiff --git a/a b b/a b\n--- a/a b\t\n+++ b/a b\t\n@@ -1 +1 @@\n-1\n+2\n@@ -1,0 +2,1 @@\n+MARK-none-end\n`,
    listed: null,
    error: null,
  },
};

describe("中継の rewrite_log", () => {
  let got: Record<string, Outcome>;
  beforeAll(() => {
    const run = spawnSync(which("python3"), ["-I", "-B", join(ROOT, "tools/test/fixtures/leak-scan-relay-cases.py"), join(ROOT, "tools/checks/leak_scan")], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
    got = JSON.parse(run.stdout) as Record<string, Outcome>;
  }, TIMEOUT);

  it("場合の集まりが同じ", () => {
    expect(Object.keys(got).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.keys(EXPECTED))("%s の出力・並べた行・誤りが今と同じ", (name) => {
    expect(got[name]).toEqual(EXPECTED[name]);
  });
});

// 現状固定: 漏れの検査の Git の中継（relay.py）が書き換えた出力を、今の実装の出力で固定する（#1077）。
// 本物の Git の出力を通す確かめは leak-scan*.integration.test.ts にある。ここでは、作りにくい形と壊れた出力を、見本を返す偽の Git で通す

const RELAY = join(import.meta.dirname, "../checks/leak_scan/relay.py");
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
