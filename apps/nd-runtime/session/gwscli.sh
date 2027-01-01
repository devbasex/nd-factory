#!/bin/bash
# gwscli の入口（docs/nd-factory/google-connection.md の「gwscli のコマンド」）。イメージの /usr/local/bin/gwscli に置き、本物は /usr/local/lib/gwscli から動かす。
# Google を読み書きする操作のときだけ、打たれるたびにコネクタの中継から 1 時間の access token を受け取り、本物の環境変数 GWSCLI_OAUTH_TOKEN にだけ入れる。
# token は、ファイル・引数・出力に書かない（ヒアストリングも一時ファイルになりうるので、パイプで渡す）。
#   証明が無い・中継が 401（証明が通らない）か 404（トグルが Off）: 本物をそのまま動かす
#   ほかの断りと失敗: 理由を標準エラーに出し、1 で終わる
set -uo pipefail

# 置き場は、テストだけが替える
real=${ND_GWSCLI_REAL:-/usr/local/lib/gwscli}
connector=${ND_SECRETS:-/run/nd-secrets}/connector

fail() { echo "gwscli: $*" >&2; exit 1; }

# Google を読み書きするのは「gwscli <サービス> <操作>」の形だけ。使い方と権限の表示は読まない
case ${1-} in '' | -h | --help | auth | commands | completion | help | logging | privacy | skills | terms | version) exec "$real" "$@" ;; esac
[ $# -ge 2 ] || exec "$real" "$@"
for arg; do case $arg in -h | --help | --show-scopes) exec "$real" "$@" ;; esac; done

[ -r "$connector/proof" ] && [ -r "$connector/mcp.json" ] || exec "$real" "$@"
url=$(jq -er .mcpServers.connectors.url "$connector/mcp.json") || fail "コネクタの中継の URL を読めません"
# 証明も引数に出さず、標準入力の設定で渡す。応答の最後の行は状態の番号
answer=$({ printf 'header = "Authorization: Bearer '; tr -d '\n' < "$connector/proof"; printf '"\n'; } \
  | curl -sS --config - --connect-timeout 10 --max-time 60 -X POST -d '' -w '\n%{http_code}' "${url%/}/commands/gwscli") \
  || fail "nd-factory のサーバーに届かず、Google への接続を確かめられません。時間を置いて打ち直してください"
status=${answer##*$'\n'}
body=${answer%$'\n'*}
# 答えの欄 $1。無いか読めなければ空
field() { printf %s "$body" | jq -r --arg name "$1" '.[$name] // empty' 2> /dev/null; }
case $status in
  200)
    token=$(field access_token)
    [ -n "$token" ] || fail "nd-factory のサーバーの答えを読めません"
    GWSCLI_OAUTH_TOKEN=$token exec "$real" "$@"
    ;;
  401 | 404) exec "$real" "$@" ;;
  *)
    reason=$(field message)
    fail "${reason:-nd-factory のサーバーが Google への接続を確かめられません（$status）。時間を置いて打ち直してください}"
    ;;
esac
