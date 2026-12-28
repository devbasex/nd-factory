# root で打つ。標準入力の {名前: 印} に無いか、印の違うプラグインを消し、残したものを JSON で出す。"all" なら消さず、"none" なら置き場も管理の設定も消す。
# 置いたフォルダは書けなくしてあるので、消す前に書けるように戻す（root も --cap-drop ALL を受ける）。Claude Code に消しかけを読ませないよう、先に . で始まる名前へ変える
plugins-keep)
  umask 022
  python3 -I -c '
import json, os, shutil, sys, tempfile
root, marks, settings = sys.argv[1:]
wanted = json.load(sys.stdin)
placed, removed = [], False

def drop(path):
    for folder, _, _ in os.walk(path):
        os.chmod(folder, 0o755)
    shutil.rmtree(path)

for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
    path, mark = os.path.join(root, name), os.path.join(marks, name)
    if name.startswith("."):
        drop(path)
        continue
    text = open(mark).read() if os.path.exists(mark) else None
    if wanted == "all" or (wanted != "none" and text is not None and wanted.get(name) == text):
        placed.append(name)
        continue
    gone = tempfile.mkdtemp(prefix=".", dir=root)
    os.rename(path, gone)
    drop(gone)
    removed = True
if wanted == "none":
    for path in (root, marks):
        if os.path.isdir(path):
            drop(path)
    if os.path.exists(settings):
        os.remove(settings)
else:
    for path in (root, marks, os.path.dirname(settings)):
        os.makedirs(path, exist_ok=True)
    with open(settings, "w") as out:
        json.dump({"enabledPlugins": {"ndf@ai-plugins": True}}, out)
print(json.dumps({"placed": placed, "removed": removed}))' "$plugins" "$plugin_marks" "$plugin_settings" || fail 1 "プラグインの置き場を用意できません"
  ;;
