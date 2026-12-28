# コネクタの証明（docs/nd-factory/connectors.md の「コネクタの証明」）を、メモリの上の置き場の connector/ に置く。$2 が write なら、標準入力の
# {proof, relay_url} から、証明 proof と、Claude Code に中継を登録する形 mcp.json を書く。証明は headersHelper がつなぐたびに読むので、
# 差し替えても登録は変わらない。remove は置き場ごと消す
connector)
  python3 -c '
import json, os, shlex, shutil, sys
root, how = sys.argv[1] + "/connector", sys.argv[2]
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
put("proof", given["proof"])
helper = "printf \"{\\\"Authorization\\\":\\\"Bearer %s\\\"}\" \"$(cat " + shlex.quote(root + "/proof") + ")\""
put("mcp.json", json.dumps({"mcpServers": {"connectors": {"type": "http", "url": given["relay_url"], "headersHelper": helper}}}))' "$secrets" "$2" || fail 1 "コネクタの証明の置き場に書けません"
  ;;
