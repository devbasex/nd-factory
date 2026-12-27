# ---- 相談の材料の写し（docs/nd-factory/detail/work-repository.md の「材料を足す」）。読むのは GitHub のログインのある一時のコンテナ（consult-material）、
# 置き換えるのは相談の作業場所をマウントした一時のコンテナ（consult-materials）、案内を書くのは相談のコンテナ（consult-notes）。どれも GitHub に何も書かない ----

# プロジェクト $2 のリポジトリ $3 を読み、受け渡しのボリュームの materials/$2/<リポジトリ>/ に置く。$4 が yes なら主のリポジトリで、Issue（開いているものと、
# $6 の日から後に閉じたもの。題・本文・状態・ラベル。コメントは入れない。200 件まで）と .ndf/mvv.md も読む。$5 は文書を読むブランチ（空なら既定のブランチ）、
# $7 から後は文書の置き場（文書ビューアと同じ。「.」は根）。超えた分は黙って落とさず、入れなかった件数を残す
consult-material)
  case $2 in prj_*) ;; *) fail 1 "プロジェクトの ID が違います" ;; esac
  python3 -c '
import json, os, shutil, subprocess, sys
root, project, repo, primary, branch, since = sys.argv[1:7]
places = sys.argv[7:]
ISSUES_MAX, DOCS_MAX, DOCS_BYTES = 200, 1000, 20 * 1024 * 1024
SUFFIXES = (".md", ".markdown", ".html", ".htm")
out = os.path.join(root, project, repo)
shutil.rmtree(out, ignore_errors=True)
os.makedirs(out)
def gh(*args):
    r = subprocess.run(["gh", *args], capture_output=True)
    if r.returncode != 0:
        sys.exit("gh が失敗しました: " + r.stderr.decode("utf-8", "replace")[-300:])
    return json.loads(r.stdout)
def search(query, want):
    found, total, page = [], 0, 1
    while True:
        r = gh("api", "-X", "GET", "search/issues", "-f", "q=" + query, "-f", "sort=updated", "-f", "order=desc", "-f", "per_page=" + str(min(max(want, 1), 100)), "-f", "page=" + str(page))
        total = r["total_count"]
        found += r["items"]
        if len(found) >= want or len(r["items"]) == 0 or len(found) >= total:
            return total, found[:want]
        page += 1
def issue(item):
    return {"number": item["number"], "title": item["title"], "state": item["state"], "labels": [l["name"] for l in item.get("labels", [])], "body": item.get("body") or "", "closed_at": item.get("closed_at")}
if primary == "yes":
    open_total, opened = search("repo:" + repo + " is:issue is:open", ISSUES_MAX)
    closed_total, closed = search("repo:" + repo + " is:issue is:closed closed:>=" + since, ISSUES_MAX - len(opened))
    issues = [issue(i) for i in opened + closed]
    with open(os.path.join(out, "issues.json"), "w") as f:
        json.dump({"issues": issues, "omitted": open_total + closed_total - len(issues)}, f, ensure_ascii=False, indent=1)
clone = os.path.join(os.environ.get("TMPDIR", "/tmp"), "material-" + project + "-" + repo.replace("/", "-"))
shutil.rmtree(clone, ignore_errors=True)
git = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]
cloned = subprocess.run([*git, "clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout", "--single-branch", "--no-tags", *(["--branch", branch] if branch else []), "--", "https://github.com/" + repo + ".git", clone], capture_output=True)
if cloned.returncode != 0:
    sys.exit("git clone が失敗しました")
wanted = [p for p in places if p != "."] + [".ndf/mvv.md"]
listed = subprocess.run([*git, "-C", clone, "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", *([] if "." in places else wanted)], capture_output=True)
paths = [p.decode("utf-8", "surrogateescape") for p in listed.stdout.split(b"\0") if p]
inside = lambda p: "." in places or any(p.startswith(place.rstrip("/") + "/") for place in places)
docs = sorted(p for p in paths if p.lower().endswith(SUFFIXES) and inside(p) and ".." not in p.split("/"))
picked = docs[:DOCS_MAX]
mvv = primary == "yes" and ".ndf/mvv.md" in paths
if picked or mvv:
    # 選んだファイルだけを、まとめて取り出す。パスは文字のまま扱う（* や [ を模様として読まない）
    chosen = b"\0".join(p.encode("utf-8", "surrogateescape") for p in picked + ([".ndf/mvv.md"] if mvv else []))
    subprocess.run([*git, "-C", clone, "checkout", "-q", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"], input=chosen, env=dict(os.environ, GIT_LITERAL_PATHSPECS="1"), capture_output=True, check=True)
size, kept = 0, 0
for p in picked:
    src = os.path.join(clone, p)
    if os.path.islink(src) or not os.path.isfile(src):
        continue
    size += os.path.getsize(src)
    if size > DOCS_BYTES:
        break
    dst = os.path.join(out, "docs", p)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copyfile(src, dst)
    kept += 1
if mvv and not os.path.islink(os.path.join(clone, ".ndf/mvv.md")):
    shutil.copyfile(os.path.join(clone, ".ndf/mvv.md"), os.path.join(out, "mvv.md"))
with open(os.path.join(out, "facts.json"), "w") as f:
    json.dump({"documents": kept, "documents_omitted": len(docs) - kept}, f)
shutil.rmtree(clone, ignore_errors=True)' "$exchange/materials" "$2" "$3" "$4" "$5" "$6" "${@:7}" || fail 1 "$3 の材料を読めませんでした"
  ;;
