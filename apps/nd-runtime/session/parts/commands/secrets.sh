# このセッションに渡されたシークレットの一覧（JSON）を標準入力で受け、メモリの上の置き場に書く。前に渡された分は残さない。
# 動いているセッションへ後から渡すときも同じ手順で、読んでいる途中のファイルを壊さないよう、新しい組を files.<版>/ に書いてから、
# 一覧（secrets.json）とシェルが読む env.sh と版（revision）を置き換えで入れ替える。古い組は 1 つ前の版まで残す（secrets.md の「コンテナの中の置き場と読み込み」）
secrets)
  python3 -c "$aws_profiles_py"'
import shlex, shutil
root = sys.argv[1]
os.umask(0o077)
given = json.load(sys.stdin)
lock_secrets(root)
def put(name, text):
    with open(root + "/" + name + ".new", "w", newline="") as out:
        out.write(text)
    os.replace(root + "/" + name + ".new", root + "/" + name)
try:
    with open(root + "/revision") as current:
        revision = int(current.read().strip() or 0) + 1
except (OSError, ValueError):
    revision = 1
files = root + "/files." + str(revision)
shutil.rmtree(files, ignore_errors=True)
os.mkdir(files)
lines, names = ["ND_SECRETS_REVISION=" + str(revision)], []
for s in given:
    if not re.fullmatch(r"[A-Z_][A-Z0-9_]*", s["name"]):
        continue
    value = s["value"]
    if s["kind"] == "file":
        value = files + "/" + s["name"]
        with open(value, "w", newline="") as out:
            out.write(aws_with_profiles(s["value"], aws_chosen(sys.argv[2])) if s["name"] == AWS_CONFIG else s["value"])
    names.append(s["name"])
    # 読み取りだけの名前（UID など）は bash では代入できないので、飛ばす
    lines.append("export " + s["name"] + "=" + shlex.quote(value) + " 2> /dev/null || true")
# gcloud は GOOGLE_APPLICATION_CREDENTIALS を読まないので、同じファイルを gcloud の設定にも渡す。前の組のファイルを指していれば、今の組へ替えるか消す。利用者が決めた値は変えない
sdk, ours = "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE", shlex.quote(root + "/files.") + "*/GOOGLE_APPLICATION_CREDENTIALS"
if "GOOGLE_APPLICATION_CREDENTIALS" in names:
    lines.append("case \"${" + sdk + "-}\" in \"\" | " + ours + ") export " + sdk + "=\"$GOOGLE_APPLICATION_CREDENTIALS\" ;; esac")
else:
    lines.append("case \"${" + sdk + "-}\" in " + ours + ") unset " + sdk + " ;; esac")
lines += ["export ND_SECRETS_REVISION", "export ND_SECRET_NAMES=" + shlex.quote(" ".join(names))]
put("secrets.json", json.dumps(given))
put("env.sh", "\n".join(lines) + "\n")
put("revision", str(revision) + "\n")
keep = {"files." + str(revision), "files." + str(revision - 1)}
for entry in os.listdir(root):
    if (entry == "files" or entry.startswith("files.")) and entry not in keep:
        shutil.rmtree(root + "/" + entry, ignore_errors=True)' "$secrets" "$aws_profiles" || fail 1 "シークレットの置き場に書けません"
  ;;
