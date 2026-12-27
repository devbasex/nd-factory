# ミッションの証明（docs/nd-factory/detail/mission-tokens.md）を、メモリの上の置き場の mission/ に置く。$2 が write なら、標準入力の
# {api, token} から、curl が読むヘッダ header と、Claude Code に nd-factory の MCP を登録する形 mcp.json を書く。ヘッダは headersHelper がつなぐたびに
# headers.json から読むので、差し替えても登録は変わらない。token が空なら、呼び方だけを置いて前の証明を消す。remove は置き場ごと消す
mission-token)
  python3 -c '
import json, os, shlex, shutil, sys
root, how = sys.argv[1] + "/mission", sys.argv[2]
os.umask(0o077)
if how == "remove":
    shutil.rmtree(root, ignore_errors=True)
    sys.exit(0)
given = json.load(sys.stdin)
os.makedirs(root, exist_ok=True)
def put(name, text):
    with open(root + "/" + name + ".new", "w") as out:
        out.write(text)
    os.replace(root + "/" + name + ".new", root + "/" + name)
put("api", given["api"])
put("mcp.json", json.dumps({"mcpServers": {"nd-factory": {"type": "http", "url": given["api"] + "/mcp", "headersHelper": "cat " + shlex.quote(root + "/headers.json")}}}))
if given["token"]:
    bearer = "Bearer " + given["token"]
    put("header", "Authorization: " + bearer + "\n")
    put("headers.json", json.dumps({"Authorization": bearer}))
else:
    for name in ("header", "headers.json"):
        if os.path.exists(root + "/" + name):
            os.remove(root + "/" + name)' "$secrets" "$2" || fail 1 "ミッションの証明の置き場に書けません"
  ;;
