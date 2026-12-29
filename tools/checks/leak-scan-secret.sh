#!/usr/bin/env bash
# 秘密の正規表現を重ねた設定を組み、規則ごとに leak-scan.sh を打つ
# （#96 #101 の決定 3・8。設計は docs/nd-factory/detail/leak-check.md の「いつ、どの規則で探すか」）。
# 重ねた規則 nd-real-value の名前と、重ねた設定を組む処理を持つのは、このスクリプトだけである。
# 受けた対象を、既定の規則（tools/checks/gitleaks-default.toml）と、秘密を重ねた設定（.gitleaks.toml を [extend] path で読み、
# 規則 nd-real-value を足したもの。秘密が無く必須でなければ .gitleaks.toml）で 1 回ずつ探す。
# --count-only では、既定の規則・.gitleaks.toml・nd-real-value だけの設定で 1 回ずつ探し、nd-real-value の探しの出力をすべて捨てる
# （公開の記録に、秘密の正規表現に当たった場所の手がかりを出さない。出すのは件数の行・失敗の固定の行・終了コードだけ）。
# nd-real-value の探しが当たりのほかの理由で 0 以外を返したとき（読めずに飛ばした対象がある・gitleaks の失敗など）は、
# 件数の行とは別に、失敗の固定の行を出す。leak-scan.sh は当たりと読み飛ばしが同時に起きても 1 を返すので、件数と終了コードだけでは見分けられないため。
# 設定は、このスクリプトの在るチェックアウトの根から組む。探す木の中の設定は読まない。
# 秘密の値は leak-scan.sh へ渡す前に環境から消し、gitleaks に渡さない。
#
# 使い方: leak-scan-secret.sh <dir|git> [<木>] [--range <範囲>] [--count-only [--record <記録>]] [--details]
#   dir: <木>（省けば今のディレクトリ）を探す。git: 今のディレクトリの git のリポジトリの履歴を探す（--range を渡せばその範囲）
#   --count-only: nd-real-value の当たりを件数だけで出し、その探しが失敗したときは失敗の固定の行も出す（main への push の探し）
#   --details: leak-scan.sh に --paths を渡し、実際のファイルの名前を出す。手元で当たりのファイルを特定するときだけ使う
#   --record: 当たり無しで探し終えた所を規則ごとに <記録> に残し、次の回はその続きのコミットだけを探す（git の --count-only だけ）。
#     規則か道具が変わるか、記録を読めなければ、到達できるすべてのコミットを探す。当たりか失敗のある区切りより先は記録しないので、次の回も探す
#   環境変数 LEAK_CHECK_RECORD_KEY: nd-real-value の記録に使う鍵（32 文字以上の乱数）。無ければ nd-real-value は記録せず、毎回すべて探す
#   環境変数 LEAK_CHECK_PATTERN: 秘密の正規表現。LEAK_CHECK_REQUIRE_PATTERN: 1 なら秘密を必須にする
# 終了コード: すべての探しのうち悪い方。0 当たり無し、1 当たりがある・探しの失敗・秘密の誤りか欠け・件数を読めない、2 引数の誤り
set -euo pipefail

RULE_ID="nd-real-value"
FAILED_LINE="leak-scan-secret: ${RULE_ID} の探しが失敗した。読めずに飛ばした対象があり得るので、件数は探せた範囲だけのものである"
# leak-scan.sh が、当たりのほかに失敗を知らせる固定の文言（警告か誤り・報告を読めない・飛ばしたファイルを探せない・履歴を確かめられない）
SKIP_TEXT="leak-scan: gitleaks が警告か誤りを出した"
UNREADABLE_TEXT="leak-scan: gitleaks の報告を読めない"
UNSEARCHED_TEXT="leak-scan: gitleaks が中身を読まずに飛ばしたファイルを探せなかった"
HISTORY_TEXT="leak-scan: 履歴を最後まで探し終えたことを確かめられなかった"
EMPTY_LINE="leak-scan-secret: 秘密 LEAK_CHECK_PATTERN が空なので .gitleaks.toml だけで探す"

# 秘密は読んだら環境から消す（子のプロセスに渡さない）
pattern="${LEAK_CHECK_PATTERN:-}"
require="${LEAK_CHECK_REQUIRE_PATTERN:-}"
record_key="${LEAK_CHECK_RECORD_KEY:-}"
unset LEAK_CHECK_PATTERN LEAK_CHECK_RECORD_KEY

script_dir="$(cd "$(dirname "$0")" && pwd -P)"
checkout_root="$(cd "$script_dir/../.." && pwd -P)"
LEAK_SCAN="$script_dir/leak-scan.sh"
DEFAULT_CONFIG="$checkout_root/tools/checks/gitleaks-default.toml"
ND_CONFIG="$checkout_root/.gitleaks.toml"
# 記録を進める区切り。先頭の親だけをたどったコミットの数で、途中で打ち切られても、終えた区切りまでは次の回が探さない
RECORD_STEP=200
RECORD_KEY_MIN=32

usage() {
  echo "leak-scan-secret: 使い方: leak-scan-secret.sh <dir|git> [<木>] [--range <範囲>] [--count-only [--record <記録>]] [--details]" >&2
  exit 2
}

mode=""
tree=""
range=""
count_only=false
details=false
record=""

# 引数を読み、組み合わせの誤りを 2 で落とす
parse_args() {
  mode="${1:-}"
  case "$mode" in
    dir | git) shift ;;
    *) usage ;;
  esac
  if (($# > 0)) && [[ "$1" != --* ]]; then
    [[ "$mode" != git ]] || usage
    tree="$1"
    shift
  fi
  while (($# > 0)); do
    case "$1" in
      --range) [[ "$mode" == git && $# -ge 2 ]] || usage; range="$2"; shift 2 ;;
      --count-only) count_only=true; shift ;;
      --details) details=true; shift ;;
      --record) [[ "$mode" == git && $# -ge 2 && -n "$2" ]] || usage; record="$2"; shift 2 ;;
      *) usage ;;
    esac
  done
  [[ "$count_only" == false || "$details" == false ]] || usage
  [[ -z "$record" || ("$count_only" == true && -z "$range") ]] || usage
  if [[ -n "$record_key" ]] && ((${#record_key} < RECORD_KEY_MIN)); then
    echo "leak-scan-secret: 秘密 LEAK_CHECK_RECORD_KEY が短い（${RECORD_KEY_MIN} 文字以上の乱数にする）" >&2
    exit 1
  fi
  if [[ "$mode" == dir && -z "$tree" ]]; then
    tree="."
  fi
  if [[ -n "$tree" ]]; then
    if [[ ! -d "$tree" ]]; then
      echo "leak-scan-secret: 探す木のディレクトリが無い" >&2
      exit 2
    fi
    tree="$(cd "$tree" && pwd -P)"
  fi
}

# 秘密と必須の指定から、nd-real-value を探す設定のファイルを決めて大域の overlay に置く（秘密が空なら .gitleaks.toml）。
# 形 extend は .gitleaks.toml を読んで nd-real-value を足した設定、alone は nd-real-value だけの設定
overlay=""
has_secret=false
build_overlay() {
  local work="$1" shape="$2"
  if [[ -z "$pattern" ]]; then
    if [[ "$require" == 1 ]]; then
      echo "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN が無い（必須にしている）" >&2
      exit 1
    fi
    echo "$EMPTY_LINE"
    overlay="$ND_CONFIG"
    return 0
  fi
  if [[ "$pattern" == *"'''"* || "$pattern" == *$'\n'* || "$pattern" == *$'\r'* ]]; then
    echo "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN に ''' と改行を含めない" >&2
    exit 1
  fi
  has_secret=true
  overlay="$work/overlay-${shape}.toml"
  if [[ "$shape" == extend ]]; then
    if [[ "$ND_CONFIG" == *'"'* || "$ND_CONFIG" == *\\* || "$ND_CONFIG" == *$'\n'* ]]; then
      echo "leak-scan-secret: チェックアウトのパスを設定に書けない" >&2
      exit 2
    fi
    printf '[extend]\npath = "%s"\n\n' "$ND_CONFIG" >"$overlay"
  else
    : >"$overlay"
  fi
  printf '[[rules]]\nid = "%s"\ndescription = "秘密 LEAK_CHECK_PATTERN の実際の値"\nregex = '"'''%s'''"'\n' \
    "$RULE_ID" "$pattern" >>"$overlay"
}

# count の探しが、当たりだけでなく失敗も含んでいたか（0 なら失敗を含む）。
# 当たりだけなら、leak-scan.sh は 1 を返し、報告に 1 件以上を書き、失敗の固定の文言を出さない
nd_failed=false
count_failed() {
  local status="$1" report="$2" log="$3"
  ((status != 0)) || return 1
  ((status == 1)) || return 0
  if grep -F -e "$SKIP_TEXT" -e "$UNREADABLE_TEXT" -e "$UNSEARCHED_TEXT" -e "$HISTORY_TEXT" "$log" >/dev/null; then
    return 0
  fi
  [[ -s "$report" ]] && jq -e 'type == "array" and length > 0' "$report" >/dev/null 2>&1 && return 1
  return 0
}

# leak-scan.sh を 1 回打ち、報告を木の外に受ける。pass は出力をそのまま出し、count はすべて捨てる
# （count では、捨てる前に失敗を含むかだけを見て nd_failed に残す）
run_scan() {
  local root="$1" config="$2" report="$3" output="$4" status=0
  local -a args=("$config")
  if [[ "$mode" == git ]]; then
    args=(git "${args[@]}")
    [[ -z "$range" ]] || args+=(--range "$range")
  else
    args=(dir "${args[@]}")
  fi
  [[ -z "$report" ]] || args+=(--report "$report")
  [[ "$details" == false ]] || args+=(--paths)
  if [[ "$output" == count ]]; then
    (cd "$root" && "$LEAK_SCAN" "${args[@]}") >"$work/count.log" 2>&1 || status=$?
    if count_failed "$status" "$report" "$work/count.log"; then
      nd_failed=true
    fi
    rm -f "$work/count.log"
  else
    (cd "$root" && "$LEAK_SCAN" "${args[@]}") || status=$?
  fi
  return "$status"
}

# nd-real-value を探した報告から nd-real-value の件数を数え、nd_count に足す
nd_count=0
nd_unreadable=false
add_count() {
  local report="$1" count
  if [[ ! -s "$report" ]] || ! count="$(jq -e --arg id "$RULE_ID" 'if type == "array" then [.[] | select(.RuleID == $id)] | length else error end' "$report" 2>/dev/null)"; then
    nd_unreadable=true
    return 0
  fi
  nd_count=$((nd_count + count))
}

# 件数の行を 1 つ出す
report_count() {
  if [[ "$nd_unreadable" == true ]]; then
    echo "leak-scan-secret: ${RULE_ID} の件数を読めない"
    return 1
  fi
  echo "leak-scan-secret: ${RULE_ID}: ${nd_count} 件"
  ((nd_count == 0))
}

# 探しの結果を変えるもの（gitleaks と既定の設定・探すスクリプト）の要約値。1 つでも読めなければ失敗を返す
tools_sum() {
  local gitleaks
  gitleaks="$(command -v gitleaks)" || return 1
  {
    sha256sum <"$gitleaks" && sha256sum <"$(dirname "$gitleaks")/gitleaks.default.toml" &&
      sha256sum <"$LEAK_SCAN" && sha256sum <"$script_dir/leak-scan-secret.sh" &&
      (cd "$script_dir/leak_scan" && find . -type f ! -name '*.pyc' -print0 | sort -z | xargs -0 sha256sum)
  } | sha256sum
}

# 標準入力の設定と道具から、規則の印を作る
mark_of() {
  local tools
  if ! tools="$(tools_sum)"; then
    echo "leak-scan-secret: gitleaks か探すスクリプトを読めないので、記録の印を作れない" >&2
    return 1
  fi
  { echo "$tools" && cat; } | sha256sum | cut -d ' ' -f 1
}

# 記録から、同じ規則の印で探し終えたコミットを出す。無いか、コミットがリポジトリに無ければ何も出さない
recorded_commit() {
  local name="$1" mark="$2" commit
  [[ -f "$record" ]] || return 0
  commit="$(awk -v name="$name" -v mark="$mark" '$1 == name && $2 == mark { print $3 }' "$record")"
  [[ "$commit" =~ ^[0-9a-f]{40,64}$ ]] && git cat-file -e "$commit^{commit}" 2>/dev/null || return 0
  echo "$commit"
}

# 規則 name の記録を 1 行に置き換える
save_record() {
  local name="$1" mark="$2" commit="$3"
  {
    [[ ! -f "$record" ]] || awk -v name="$name" '$1 != name' "$record"
    echo "$name $mark $commit"
  } >"$record.new"
  mv "$record.new" "$record"
}

parse_args "$@"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [[ "$count_only" == true ]]; then
  build_overlay "$work" alone
else
  build_overlay "$work" extend
fi

# 探す木の根。git は今のディレクトリのリポジトリ
root="$tree"
[[ "$mode" != git ]] || root="$PWD"

final=0
# 悪い方の終了コードを残す（2 が最も悪い）
worse() {
  local status="$1"
  if ((status == 2)); then
    final=2
  elif ((status != 0 && final == 0)); then
    final=1
  fi
}

# 1 つの設定で探す。count では件数も足す
scan_config() {
  local config="$1" output="$2" report="" status=0
  if [[ "$config" == "$overlay" && "$has_secret" == true ]]; then
    report="$work/report.json"
    rm -f "$report"
  fi
  run_scan "$root" "$config" "$report" "$output" || status=$?
  worse "$status"
  [[ -z "$report" ]] || add_count "$report"
  return "$status"
}

# 記録の続きから HEAD までを区切って探し、当たりも失敗も無い間だけ記録を進める。mark が空なら、記録を使わずにすべて探す。
# count では、当たりか失敗があれば記録をこの回の初めへ戻す（だれでも読める記録に、当たりのある区切りを残さない）
scan_recorded() {
  local name="$1" config="$2" output="$3" mark="$4" from="" start to clean=true
  if [[ -z "$mark" ]]; then
    echo "leak-scan-secret: ${name}: 記録を使わず、到達できるすべてのコミットを探す"
    scan_config "$config" "$output" || true
    return 0
  fi
  from="$(recorded_commit "$name" "$mark")"
  start="$from"
  git rev-list --first-parent --reverse HEAD ${from:+"^$from"} -- >"$work/commits"
  echo "leak-scan-secret: ${name}: $(git rev-list --count HEAD ${from:+"^$from"} --) コミットを探す（到達できるのは $(git rev-list --count HEAD --) コミット）"
  awk -v step="$RECORD_STEP" '{ last = $0 } NR % step == 0 { print; last = "" } END { if (last != "") print last }' "$work/commits" >"$work/stops"
  while read -r to; do
    range="${from:+$from..}$to"
    if ! scan_config "$config" "$output" </dev/null; then
      clean=false
      [[ "$output" != count ]] || save_record "$name" "$mark" "$start"
    elif [[ "$clean" == true ]]; then
      save_record "$name" "$mark" "$to"
    fi
    from="$to"
  done <"$work/stops"
  range=""
}

if [[ -n "$record" ]]; then
  default_mark="$(mark_of <"$DEFAULT_CONFIG")"
  nd_mark="$(mark_of <"$ND_CONFIG")"
  scan_recorded default "$DEFAULT_CONFIG" pass "$default_mark"
  scan_recorded nd-factory "$ND_CONFIG" pass "$nd_mark"
  if [[ "$has_secret" == true ]]; then
    secret_mark=""
    # 記録はだれでも読めるので、秘密から作る印は、鍵が無ければ残さない（当て推量した正規表現を、印と照らして確かめられる）
    if [[ -n "$record_key" ]]; then
      secret_mark="$({ printf '%s\n' "$record_key" && cat "$overlay"; } | mark_of)"
    fi
    scan_recorded "$RULE_ID" "$overlay" count "$secret_mark"
  fi
else
  scan_config "$DEFAULT_CONFIG" pass || true
  if [[ "$count_only" == true ]]; then
    scan_config "$ND_CONFIG" pass || true
    if [[ "$has_secret" == true ]]; then
      scan_config "$overlay" count || true
    fi
  else
    scan_config "$overlay" pass || true
  fi
fi

if [[ "$has_secret" == true ]]; then
  status=0
  report_count || status=$?
  worse "$status"
fi
if [[ "$nd_failed" == true ]]; then
  echo "$FAILED_LINE"
  worse 1
fi
exit "$final"
