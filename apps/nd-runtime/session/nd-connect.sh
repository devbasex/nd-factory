#!/bin/bash
# コネクタの入口（docs/nd-factory/connector-auth-requests.md の「ワーカーの待ち」）。イメージの /usr/local/bin/nd-connect に置く。
#   nd-connect --wait <依頼の ID>: 認証の依頼が、済む・「今回は認証しない」になる・30 分たつ、のどれかまで待つ
# 出すのは、ここに書いた文と、中継の答えの url（フロントの URL）だけにする。中継の答えの本文は、そのまま出さない。
# 終了コード: 0 は済んだ、75 は 30 分たった、1 は認証しない・依頼が無い・確かめられない、2 は打ち方の誤り
set -uo pipefail

# 置き場は、テストだけが替える
connector_dir=${ND_SECRETS:-/run/nd-secrets}/connector
WAIT_SECONDS=1800
INTERVAL_SECONDS=15

finish() { local code=$1; shift; printf '%s\n' "$@" >&2; exit "$code"; }

[ $# -eq 2 ] && [ "$1" = --wait ] && [[ $2 =~ ^car_[0-9a-f-]+$ ]] || finish 2 "使い方: nd-connect --wait <依頼の ID>（car_ で始まる）"
request=$2
[ -r "$connector_dir/proof" ] && relay=$(jq -er .mcpServers.connectors.url "$connector_dir/mcp.json" 2> /dev/null) || finish 1 "nd-connect: このセッションでは、コネクタを使えません"

# 依頼の状態を 1 回聞き、status と body に入れる。届かなければ status は 000。証明は差し替わるので毎回読み、引数に出さない
ask() {
  local answer
  answer=$({ printf 'header = "Authorization: Bearer '; tr -d '\n' < "$connector_dir/proof"; printf '"\n'; } \
    | curl -s --config - --connect-timeout 10 --max-time 60 -w '\n%{http_code}' "${relay%/}/auth-requests/$request${connector:+?connector=$connector}")
  status=${answer##*$'\n'}
  body=${answer%$'\n'*}
}
# 答えの欄 $1。無いか読めなければ空
field() { printf %s "$body" | jq -r --arg name "$1" '.[$name] // empty' 2> /dev/null; }

connector=
deadline=$(($(date +%s) + WAIT_SECONDS))
while :; do
  ask
  state=
  if [ "$status" = 200 ]; then state=$(field state); fi
  case $state in
    done) echo "認証が済みました。同じ呼び出しをもう一度行ってください"; exit 0 ;;
    declined) finish 1 "利用者が、今回は認証しないと答えました。この種類を使わずに進めるか、できないことを伝えてください" ;;
    waiting) connector=$(field connector); url=$(field url) ;;
    *)
      [ "$status" != 404 ] || finish 1 "この依頼は、もう待てません。同じ呼び出しをもう一度行うと、結果か、使えない理由が返ります"
      # 待ち始めた後の一時的な失敗では、待つのをやめない
      [ -n "$connector" ] || finish 1 "nd-connect: nd-factory のサーバーに、依頼の状態を確かめられません（$status）。時間を置いて打ち直してください"
      ;;
  esac
  if [ "$(date +%s)" -ge "$deadline" ]; then
    [ "$state" = waiting ] || finish 1 "30 分待ちましたが、依頼の状態を確かめられなくなりました（$status）。この種類の要る作業を止めて、残りを報告してください"
    finish 75 "30 分待ちましたが、認証されていません。依頼は残っています。この種類の要る作業を止めて、残りを報告してください" "利用者が認証する所: $url"
  fi
  sleep "$INTERVAL_SECONDS"
done
