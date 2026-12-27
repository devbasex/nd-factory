# クラウドの 1 時間の証明（docs/nd-factory/detail/secrets.md の「渡し方」）を、メモリの上の置き場の cloud/ に置く。$2 が write なら、
# 標準入力の証明（machine-endpoint.ts の cloudTokens）でファイルを書き替え、CLI と SDK が読む環境変数を env.json に書く。書き替えは置き換えで行い、
# 読んでいる途中のファイルを壊さない。empty は期限の過ぎた証明を空にし（パスは残す）、remove は前に渡した分を消す
cloud)
  python3 -c '
import json, os, shutil, sys
root, how = sys.argv[1] + "/cloud", sys.argv[2]
os.umask(0o077)
if how == "remove":
    shutil.rmtree(root, ignore_errors=True)
    sys.exit(0)
os.makedirs(root, exist_ok=True)
def put(name, text):
    with open(root + "/" + name + ".new", "w", newline="") as out:
        out.write(text)
    os.replace(root + "/" + name + ".new", root + "/" + name)
if how == "empty":
    for name in ("aws-token", "gcp-token"):
        if os.path.exists(root + "/" + name):
            put(name, "")
    sys.exit(0)
given, env = json.load(sys.stdin), {}
if "aws" in given:
    put("aws-token", given["aws"]["token"])
    env.update(AWS_ROLE_ARN=given["aws"]["role_arn"], AWS_WEB_IDENTITY_TOKEN_FILE=root + "/aws-token", AWS_ROLE_SESSION_NAME=given["aws"]["session_name"])
if "gcp" in given:
    put("gcp-token", given["gcp"]["token"])
    put("gcp-credentials.json", given["gcp"]["credentials"])
    env.update(GOOGLE_APPLICATION_CREDENTIALS=root + "/gcp-credentials.json", CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=root + "/gcp-credentials.json")
put("env.json", json.dumps(env))' "$secrets" "$2" || fail 1 "クラウドの証明の置き場に書けません"
  ;;
