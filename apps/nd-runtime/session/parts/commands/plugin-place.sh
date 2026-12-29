# root で打つ。標準入力の pack（base64）から、コミット $4 のフォルダ $3 をプラグイン $2 として置く。$5 は置いたものの印、$6 は中身の大きさの上限（バイト）。
# pack は中の利用者が取得したものなので信じない。Git の ID は中身から計算し直されるので、コミットからたどれたものは、選んだ SHA の中身である。
# 決まりに合わない中身なら終了コード 3（取り直しても変わらない）。利用者の Git の設定は読まない。書きかけは . で始まるフォルダに置き、最後に名前を変える。
# 名前は <プラグインの名前>@<印のハッシュ> にする。動いている Claude Code が見張るのはフォルダの一覧だけで、同じ名前のまま中身を替えると、古い中身を使い続けることがある
# plugin-place-listed は、フォルダに plugin.json が無ければ、$7（marketplace.json の側だけにある中身の一覧）を plugin.json にする
plugin-place | plugin-place-listed)
  umask 022
  export HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  store=$(mktemp -d)
  trap 'rm -rf "$store"' EXIT
  git init -q --bare "$store"
  base64 -d | git -C "$store" index-pack --stdin > /dev/null || fail 1 "プラグインの pack を読めません"
  code=0
  python3 -I -c '
import hashlib, json, os, shutil, subprocess, sys, tempfile
store, root, marks, name, path, sha, mark, limit, listed = sys.argv[1:]

def refuse(why):
    print(why, file=sys.stderr)
    sys.exit(3)

def git(*args, data=None):
    return subprocess.run(["git", "-C", store, *args], input=data, stdout=subprocess.PIPE, check=True).stdout

def write(target, data, mode):
    with open(target, "xb") as out:
        out.write(data)
    os.chmod(target, mode)

if git("cat-file", "-t", sha).strip() != b"commit":
    refuse("選んだ SHA がコミットでない")
entries = []
for line in filter(None, git("ls-tree", "-r", "-l", "-z", f"{sha}:{path}").split(b"\0")):
    meta, file = line.split(b"\t", 1)
    mode, kind, oid, size = meta.split()
    if any(part in (b"", b".", b"..") for part in file.split(b"/")):
        refuse("フォルダの外を指す名前がある")
    entries.append((mode, kind, oid, 0 if kind == b"commit" else int(size), file))
if sum(entry[3] for entry in entries) > int(limit):
    refuse("中身が大きすぎる")

stage = tempfile.mkdtemp(prefix=".", dir=root)
try:
    blobs = git("cat-file", "--batch", data=b"".join(oid + b"\n" for _, kind, oid, _, _ in entries if kind == b"blob"))
    at, links = 0, []
    for mode, kind, oid, size, file in entries:
        target = os.path.join(os.fsencode(stage), file)
        if kind == b"commit":
            os.makedirs(target)
            continue
        at = blobs.index(b"\n", at) + 1
        data = blobs[at:at + size]
        at += size + 1
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if mode == b"120000":
            links.append((target, data))
        else:
            write(target, data, 0o555 if mode == b"100755" else 0o444)
    # リンクは、ほかをすべて書いた後に作る。先に作ると、リンクの先へ書きうる
    for target, to in links:
        os.symlink(to, target)
    inside = os.fsencode(os.path.realpath(stage))
    for target, _ in links:
        if os.path.commonpath([inside, os.path.realpath(target)]) != inside:
            refuse("フォルダの外を指すリンクがある")

    manifest = os.path.join(stage, ".claude-plugin", "plugin.json")
    if listed and not os.path.lexists(manifest):
        os.makedirs(os.path.dirname(manifest), exist_ok=True)
        write(manifest, listed.encode(), 0o444)
    if os.path.lexists(manifest):
        try:
            with open(manifest, encoding="utf-8") as text:
                found = json.load(text)
        except (OSError, ValueError):
            refuse("plugin.json を読めない")
        if not isinstance(found, dict) or found.get("name") != name:
            refuse("plugin.json の名前が、選んだ名前と違う")
    elif os.path.isfile(os.path.join(stage, "SKILL.md")):
        # 単独の Skill は、同じ名前のプラグインに包む
        skill, stage = stage, tempfile.mkdtemp(prefix=".", dir=root)
        os.makedirs(os.path.join(stage, "skills"))
        os.rename(skill, os.path.join(stage, "skills", name))
        os.makedirs(os.path.join(stage, ".claude-plugin"))
        write(os.path.join(stage, ".claude-plugin", "plugin.json"), json.dumps({"name": name}).encode(), 0o444)
    else:
        refuse("plugin.json も SKILL.md も無い")

    with open(os.path.join(marks, name), "w") as out:
        out.write(mark)
    for folder, _, _ in os.walk(stage, topdown=False):
        os.chmod(folder, 0o555)
    os.rename(stage, os.path.join(root, f"{name}@{hashlib.sha256(mark.encode()).hexdigest()[:12]}"))
except BaseException:
    shutil.rmtree(stage, ignore_errors=True)
    raise' "$store" "$plugins" "$plugin_marks" "$2" "$3" "$4" "$5" "$6" "${7-}" || code=$?
  [ "$code" = 0 ] || fail "$([ "$code" = 3 ] && echo 3 || echo 1)" "プラグイン $2 を置けません"
  ;;
