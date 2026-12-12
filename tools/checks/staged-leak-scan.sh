#!/usr/bin/env bash
# 手元の検査の本体（#474。中身は issues/474/design-detail.md の「手元の検査の本体」）。
# フックの起点（.githooks/pre-commit）が git commit のたびに起動する。
# ステージした変更のうち追加・変更・型の変更のファイルを、index の内容のまま一時の木へ書き出し、
# Pull Request の leak-check と同じ 2 つの規則で leak-scan.sh dir に探させる。
# 規則のファイルも index の内容を使う（ステージした規則の変更が効く）。秘密 LEAK_CHECK_PATTERN は読まず、渡さない。
# leak-scan.sh の行は加工せずに標準エラーへ出す（--paths を渡しても、当たった値と行の残りは出ない）。
# 終了コード: 0 当たり無し（commit を続ける）、1 当たりがある・探し終えられない・ステージした内容を読めない（commit を止める）
set -uo pipefail

# 探す規則（.github/workflows/ci.yml の leak-check と同じ組。結合のテストが一致を確かめる）
RULE_FILES=(tools/checks/gitleaks-default.toml .gitleaks.toml)

# leak-scan.sh の場所は本体のファイルの場所から決める（git が渡した GIT_DIR で別の作業ツリーを指さないため）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LEAK_SCAN="$SCRIPT_DIR/leak-scan.sh"

# ステージした対象（同じ添字が 1 つのファイル）。bash 3.2 で動かすため連想配列と mapfile を使わない
T_MODE=()
T_SHA=()
T_PATH=()
WORK_DIR=""

# ステージした変更のうち、削除とサブモジュールを除く追加・変更・型の変更を、index の mode と blob とパスの組で並べる
list_targets() {
  local raw meta path mode sha
  raw="$(mktemp "${TMPDIR:-/tmp}/staged-leak-scan-list.XXXXXX")" || return 1
  if ! git diff --cached --raw -z --no-abbrev --no-renames --diff-filter=AMT >"$raw"; then
    rm -f "$raw"
    return 1
  fi
  # -z の行は「:<元の mode> <新しい mode> <元の blob> <新しい blob> <種類>」と「パス」の 2 つの NUL 区切りの欄
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    read -r _ mode _ sha _ <<<"${meta#:}"
    [[ "$mode" == 160000 ]] && continue
    T_MODE+=("$mode")
    T_SHA+=("$sha")
    T_PATH+=("$path")
  done <"$raw"
  rm -f "$raw"
  return 0
}

# 対象を index の blob の中身のまま木へ書き出す（smudge のフィルタと改行の変換を通さない）。シンボリックリンクはリンクとして作る
export_targets() {
  local tree="$1" i target
  for ((i = 0; i < ${#T_PATH[@]}; i++)); do
    target="$tree/${T_PATH[$i]}"
    mkdir -p "$(dirname "$target")" || return 1
    if [[ "${T_MODE[$i]}" == 120000 ]]; then
      ln -s "$(git cat-file blob "${T_SHA[$i]}")" "$target" || return 1
    else
      git cat-file blob "${T_SHA[$i]}" >"$target" || return 1
    fi
  done
  return 0
}

# 規則のファイルが対象なら木の中の相対パスを出す（leak-scan.sh が設定のファイルとして探す対象から外す）。
# 対象でなければ index の内容を木の外へ書き出し、その絶対パスを出す
export_rule() {
  local rule="$1" outside="$3" path
  for path in ${T_PATH[@]+"${T_PATH[@]}"}; do
    if [[ "$path" == "$rule" ]]; then
      printf '%s\n' "$rule"
      return 0
    fi
  done
  git cat-file blob ":$rule" >"$outside/$(basename "$rule")" 2>/dev/null || return 1
  printf '%s\n' "$outside/$(basename "$rule")"
}

# 木を今のディレクトリにし、git の環境変数と LEAK_CHECK_PATTERN を外した部分シェルで、規則ごとに leak-scan.sh を起動する。
# 1 つ目の規則が 0 以外でも 2 つ目を起動する
run_scans() {
  local tree="$1" failed=0 i status
  shift
  local labels=("${RULE_FILES[@]}")
  i=0
  while (($# > 0)); do
    status=0
    (
      # shellcheck disable=SC2046 # 一覧の名前を 1 つずつ unset へ渡す
      unset $(git rev-parse --local-env-vars) LEAK_CHECK_PATTERN
      cd "$tree" && "$LEAK_SCAN" dir "$1" --paths
    ) >&2 || status=$?
    if ((status != 0)); then
      echo "staged-leak-scan: ${labels[$i]} の探しが終了コード $status で終わったので commit を止めた。上の行の当たりを直してステージし直す。正当な当たりは docs/operations/ci-checks.md の「正当な当たりを規則単位で外す」に従う" >&2
      failed=1
    fi
    shift
    i=$((i + 1))
  done
  return "$failed"
}

# 一時ディレクトリを消す
cleanup() {
  [[ -n "$WORK_DIR" ]] && rm -rf "$WORK_DIR"
  return 0
}

main() {
  if ! list_targets; then
    echo "staged-leak-scan: ステージした変更を読めない" >&2
    return 1
  fi
  # 探す対象が無い（削除だけ）ときは通す
  ((${#T_PATH[@]} == 0)) && return 0

  trap cleanup EXIT
  trap 'exit 1' INT TERM
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/staged-leak-scan.XXXXXX")" || return 1
  mkdir "$WORK_DIR/tree" "$WORK_DIR/rules" || return 1

  if ! export_targets "$WORK_DIR/tree"; then
    echo "staged-leak-scan: ステージした内容を書き出せない" >&2
    return 1
  fi
  local rule exported rules=()
  for rule in "${RULE_FILES[@]}"; do
    if ! exported="$(export_rule "$rule" "$WORK_DIR/tree" "$WORK_DIR/rules")"; then
      echo "staged-leak-scan: 規則のファイルを index から読めない: $rule" >&2
      return 1
    fi
    rules+=("$exported")
  done
  run_scans "$WORK_DIR/tree" "${rules[@]}"
}

main
