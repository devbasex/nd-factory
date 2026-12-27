# 入口は nd-aws-profile。会話で選んだ AWS のアカウントとロールを控えに書き、今の組の AWS の設定にプロファイルとして足す。同じロールとアカウントなら置き換える。
# 登録した値（secrets.json）は変えない。設定は毎回、登録した値から組み立て直す
aws-profile)
  shift
  python3 -c "$aws_profiles_py"'
import argparse
root, held = sys.argv[1:3]
parser = argparse.ArgumentParser(prog="nd-aws-profile", description="選んだ AWS のアカウントとロールのプロファイルを、このセッションの AWS の設定に足す", allow_abbrev=False)
parser.add_argument("--sso-session", required=True, help="設定の [sso-session] の名前")
parser.add_argument("--account", required=True, help="アカウント ID（12 桁）")
parser.add_argument("--role", required=True, help="ロール名")
parser.add_argument("--region", default="", help="プロファイルで使うリージョン")
wanted = vars(parser.parse_args(sys.argv[3:]))
if not aws_valid(wanted):
    parser.error("sso-session の名前・アカウント ID（12 桁）・ロール名・リージョンのどれかの形が違います")
os.umask(0o077)
def put(path, text):
    with open(path + ".new", "w", newline="") as out:
        out.write(text)
    os.replace(path + ".new", path)
try:
    lock_secrets(root)
    with open(root + "/secrets.json") as given:
        registered = next(s["value"] for s in json.load(given) if s["name"] == AWS_CONFIG and s["kind"] == "file")
    with open(root + "/revision") as current:
        placed = root + "/files." + current.read().strip() + "/" + AWS_CONFIG
except (OSError, StopIteration):
    sys.exit("このセッションには、AWS の設定ファイル（" + AWS_CONFIG + "）が渡されていません")
sections, name = aws_sections(registered), aws_name(wanted)
if "sso-session " + wanted["sso_session"] not in sections:
    sys.exit("AWS の設定に [sso-session " + wanted["sso_session"] + "] がありません")
if "profile " + name in sections:
    sys.exit("登録した AWS の設定に、同じ名前のプロファイル " + name + " があります。足さずに、--profile " + name + " でそのまま使ってください")
chosen = [p for p in aws_chosen(held) if aws_name(p) != name] + [wanted]
put(held, json.dumps(chosen))
put(placed, aws_with_profiles(registered, chosen))
print("プロファイル " + name + " を足しました。--profile " + name + " を付けて使います")' "$secrets" "$aws_profiles" "$@"
  ;;
