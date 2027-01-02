# クラウドの準備のスクリプトの、AWS と Google Cloud に共通の部分（docs/nd-factory/detail/secrets.md の「準備のスクリプト」）。
# src/cloud-setup.ts が、値と文を入れた変数・この部分・クラウドごとの部分をこの順につなぎ、1 つの関数に入れて出す。
# 対話のシェルに貼り付けるので、感嘆符（履歴の呼び出し）とタブ（補完）を書かない。標準出力には、最後の結果だけを出す
umask 077
work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT
step=''      # 今の段の名前
needed=''    # その段に要る権限。クラウドの知らせから読めないときに出す
fresh=''     # この実行で何かを作ったか。作った直後だけ、反映を待って試し直す
waited=0     # 試し直しに待った秒の合計
hidden=false # 読めなかった範囲があるか
undecided=0  # 使えるかを決められなかったものの数
: >"$work/candidates"

# 文の {{名前}} を値に替えて、標準エラー出力に出す
say() {
  local text=$1
  shift
  while [ $# -gt 1 ]; do
    text=${text//"{{$1}}"/"$2"}
    shift 2
  done
  printf '%s\n' "$text" >&2
}

stop() {
  say "$text_stopped" step "$step"
  say "$@"
  exit 1
}

begin() {
  step=$1
  needed=$2
  say "$text_progress" step "$step"
}

told() { grep -Eqi -- "$1" "$work/err"; }

# 直前に打ったコマンドの失敗の理由を出して止まる
fail() {
  local names
  say "$text_detail"
  head -n 5 "$work/err" | cut -c 1-600 >&2
  if told "$organization_pattern"; then stop "$text_organization"; fi
  if told "$login_pattern"; then stop "$text_login"; fi
  if told "$billing_pattern"; then stop "$text_billing" account "$account"; fi
  if told "$denied_pattern"; then
    names=$(denied_names | sort -u | tr '\n' ' ')
    stop "$text_denied" permissions "${names:-$needed}"
  fi
  stop "$text_other"
}

# コマンドを打ち、結果を out に、知らせを err に置く。標準入力は、このスクリプトの残りを読ませないように閉じる
call() { "$@" >"$work/out" 2>"$work/err" </dev/null; }

# 失敗したら止まる。作った直後の反映の遅れだけは、合わせて 60 秒まで試し直す
must() {
  until call "$@"; do
    if [ -n "$fresh" ] && [ "$waited" -lt 60 ] && told "$not_yet_pattern"; then
      sleep 5
      waited=$((waited + 5))
    else
      fail
    fi
  done
}

# out を jq で読む。読めない形なら止まる
pick() { jq -c "$@" "$work/out" 2>"$work/err" || fail; }

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -d ' ' -f 1
}

# 使える名前を決める: name_for <使われている名前の一覧のファイル>
name_for() {
  local base number
  base=nd-factory-$(printf '%s' "$subject" | sha256_of | cut -c 1-16)
  name=$base
  number=2
  while grep -Fqix -- "$name" "$1"; do
    name=$base-$number
    number=$((number + 1))
  done
}

# 今の様子を 1 つの JSON にする。候補と権限は 20 件までで、残りは件数にする
state() {
  jq -cs --arg cloud "$cloud" --arg issuer "$issuer" --arg subject "$subject" --arg number "$account" --arg id "$account_id" \
    --argjson undecided "$undecided" --argjson hidden "$hidden" '
    def short: (.permissions | unique) as $all | .permissions = $all[0:20] | .more_permissions = ($all[20:] | length);
    {
      cloud: $cloud, issuer: $issuer, subject: $subject,
      account: {number: $number, id: (if $id == "" then null else $id end)},
      candidates: (.[0:20] | map({value, service_account, created, permissions} | short)),
      more_candidates: (.[20:] | length),
      undecided: $undecided, hidden: $hidden
    }' "$work/candidates"
}

look() {
  : >"$work/candidates"
  hidden=false
  undecided=0
  look_cloud
}

# 調べた後に様子が変わっていないかを照らす値
seen_now() { { state; cat "$work/plan"; } | sha256_of; }

check_setup() {
  look
  state | jq -c --arg seen "$(seen_now)" '{state: ., seen: $seen}'
}

apply_setup() {
  look
  if [ -n "$seen" ] && [ "$seen" = "$(seen_now)" ]; then :; elif [ -n "$seen" ]; then stop "$text_changed"; fi
  make_cloud
  state >"$work/result"
  say "$text_account" account "$account $account_id"
  jq -r '.candidates[] | [(if .created then "made" else "found" end), (.value + " " + (.service_account // "")), ((.permissions + (if .more_permissions > 0 then ["+\(.more_permissions)"] else [] end)) | join(", "))] | join("\t")' "$work/result" >"$work/lines"
  while IFS=$(printf '\t') read -r made value permissions; do
    if [ "$made" = made ]; then say "$text_made" value "$value"; else say "$text_found" value "$value"; fi
    say "$text_permissions" permissions "${permissions:--}"
  done <"$work/lines"
  if [ "$undecided" -gt 0 ]; then say "$text_undecided" number "$undecided"; fi
  if [ "$hidden" = true ]; then say "$text_hidden"; fi
  say "$text_reply"
  payload=$(base64 <"$work/result" | tr -d '\n=' | tr '+/' '-_')
  printf '%s.v1.%s.%s.end\n' nd-factory-result "$payload" "$(printf '%s' "$payload" | sha256_of | cut -c 1-8)"
}

run_setup() {
  local tool
  step=$text_stepStart
  for tool in "$cli" jq base64; do
    command -v "$tool" >/dev/null || stop "$text_missingTool" tool "$tool"
  done
  "$mode"_setup
}
