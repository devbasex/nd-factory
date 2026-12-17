import { spawnSync } from "node:child_process";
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
