"""中継（relay.py）の rewrite_log を、1 つのプロセスで場合ごとに流し、出力と並べた行と誤りを JSON で出す。

tools/test/leak-scan-relay.integration.test.ts が、引数に tools/checks/leak_scan の置き場を渡して打つ。
"""

import io, json, os, sys, tempfile
sys.path.insert(0, sys.argv[1])
from relay import rewrite_log, RelayError

A = "a" * 40
B = "b" * 40
C = "c" * 40
cases = {
 "plain": (f"commit {A} (from {B})\nAuthor: x <x@example.com>\n\n    msg\n\n"
   "diff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n"
   "diff --git a/skip.txt b/skip.txt\n--- a/skip.txt\n+++ b/skip.txt\n@@ -1 +1 @@\n-x\n+y\n"
   "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+p\n+q\n\\ No newline at end of file\n"
   "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-z\n"
   "diff --git a/m.sh b/m.sh\nold mode 100644\nnew mode 100755\n"
   "diff --git \"a/sp ace\\303\\251\\t.txt\" \"b/sp ace\\303\\251\\t.txt\"\n--- \"a/sp ace\\303\\251\\t.txt\"\n+++ \"b/sp ace\\303\\251\\t.txt\"\n@@ -2,0 +3 @@\n+w\n"
   f"\ncommit {C}\nAuthor: y\n\n", {"exclude": "skip.txt"}),
 "tabbed": ("commit " + A + "\n\ndiff --git a/a b b/a b\n--- a/a b\t\n+++ b/a b\t\n@@ -1 +1 @@\n-1\n+2\n", {}),
 "rewrite": (f"commit {A}\nAuthor: n <7@leak-scan.invalid>\n\n    m\n\ndiff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n+2\n"
   f"\ncommit {B} (from {A})\nAuthor: n <8@leak-scan.invalid>\n\n", {"rewrite": {"7": C}}),
 "truncated": (f"commit {A}", {}),
 "hunk_mismatch": ("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n+2\n+3\n", {}),
 "hunk_bad_line": ("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-1\nx\n", {}),
 "hunk_overflow": ("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n-2\n", {}),
 "hunk_header_bad": ("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ nope @@\n", {}),
 "hunk_without_file": ("@@ -1 +1 @@\n", {}),
 "commit_bad": ("commit xyz\n", {}),
 "held_unfinished": (f"commit {A}\n", {"rewrite": {}}),
 "author_bad": (f"commit {A}\nAuthor: n <n@example.com>\n", {"rewrite": {}}),
 "hunk_left": ("diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-1\n", {}),
 "quote_bad": ("diff --git a/f b/f\n--- \"a/\\q\"\n", {}),
 "prefix_bad": ("diff --git a/f b/f\n--- c/f\n", {}),
 "nohunk_excluded": ("diff --git a/f b/f\n--- a/f\n+++ b/f\nBinary files differ\n\n", {"exclude": "f"}),
 "backslash_outside": ("\\ stray\n", {}),
}
result = {}
with tempfile.TemporaryDirectory() as tmp:
    for name, (text, extra) in cases.items():
        listed = os.path.join(tmp, name + ".jsonl")
        state = {"marker_prefix": "MARK", "listed": listed, **extra}
        sink = io.BytesIO()
        try:
            rewrite_log(io.BytesIO(text.encode()), sink, state)
            error = None
        except RelayError as e:
            error = str(e)
        with open(listed, "rb") as f:
            got = f.read().decode()
        result[name] = {"out": sink.getvalue().decode("utf-8", "replace"), "listed": got, "error": error}
    # listed を持たない状態でも書ける
    sink = io.BytesIO()
    rewrite_log(io.BytesIO(cases["tabbed"][0].encode()), sink, {"marker_prefix": "MARK"})
    result["no_listed"] = {"out": sink.getvalue().decode(), "listed": None, "error": None}
print(json.dumps(result, ensure_ascii=False, indent=1))
