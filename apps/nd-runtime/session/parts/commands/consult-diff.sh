# 相談の作業場所の、push していない差分を JSON で出す（docs/nd-factory/detail/work-repository.md の「書く前の差分」）。$3 は相談するブランチ（空なら
# 取得したときの既定のブランチ）。作業場所の Git の設定・フック・置き換え・属性による変換と外の差分のコマンドを使わずに読む。
# push していないコミットが無ければ null。base は GitHub から最後に取り込んだブランチとの共通の祖先、behind はそのブランチが base より先にあるか。
# 文字でないファイルの patch は null、1 つが大きすぎるファイルは cut を真にする（上限で切るのは nd ランタイム）
consult-diff)
  python3 -c '
import json, os, subprocess, sys
work, branch = sys.argv[1], sys.argv[2]
env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0")
fixed = ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", "-c", "core.attributesFile=/dev/null", "-c", "color.ui=never", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.relative=false", "-c", "diff.renames=false"]
FILE_MAX = 256 * 1024
def git(*args):
    return subprocess.run(["git", "-C", work, *fixed, *args], env=env, capture_output=True)
def rev(ref):
    r = git("rev-parse", "-q", "--verify", ref + "^{commit}")
    return r.stdout.decode().strip() if r.returncode == 0 and r.stdout.strip() else None
head = rev("HEAD")
if head is None:
    print("null")
    sys.exit(0)
upstream = "refs/remotes/origin/" + branch if branch else None
# ミッションのセッションのブランチは、最初に push するまで GitHub に無い。そのときは取得した既定のブランチと比べる
if upstream is not None and rev(upstream) is None:
    upstream = None
if upstream is None:
    r = git("symbolic-ref", "-q", "refs/remotes/origin/HEAD")
    upstream = r.stdout.decode().strip() if r.returncode == 0 else None
if upstream is None:
    refs = [line for line in git("for-each-ref", "--format=%(refname)", "refs/remotes/origin/").stdout.decode().split("\n") if line and not line.endswith("/HEAD")]
    upstream = refs[0] if len(refs) == 1 else None
tip = rev(upstream) if upstream else None
if tip is not None and git("merge-base", "--is-ancestor", head, tip).returncode == 0:
    print("null")
    sys.exit(0)
base = None
if tip is not None:
    r = git("merge-base", tip, head)
    base = r.stdout.decode().strip() or None if r.returncode == 0 else None
left = base or git("hash-object", "-t", "tree", "/dev/null").stdout.decode().strip()
listed = git("diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", left, head)
if listed.returncode != 0:
    sys.exit("git diff が失敗しました")
parts = listed.stdout.split(b"\0")
CHANGES = {"A": "added", "D": "deleted"}
files = []
for k in range(0, len(parts) - 1, 2):
    status, path = parts[k].decode(), parts[k + 1].decode("utf-8", "replace")
    # 属性で文字でないと記しても中身を隠せないよう、どのファイルも文字として比べ、文字でないかは中身で決める
    out = git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--text", left, head, "--", ":(literal)" + parts[k + 1].decode("utf-8", "surrogateescape")).stdout
    entry = {"path": path, "change": CHANGES.get(status[:1], "modified"), "patch": None, "cut": False}
    if len(out) > FILE_MAX:
        entry["cut"] = True
    elif b"\0" not in out:
        try:
            text = out.decode("utf-8")
            at = text.find("\n@@")
            entry["patch"] = text[at + 1:] if at >= 0 else ""
        except UnicodeDecodeError:
            pass
    files.append(entry)
print(json.dumps({"commit": head, "base": base, "behind": tip is not None and tip != base, "files": files}))' "$(clone_dir "$2")" "${3-}" || fail 1 "差分を作れませんでした"
  ;;
