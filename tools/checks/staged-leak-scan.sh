#!/usr/bin/env bash
# 手元の検査の本体（#474。設計は docs/nd-factory/detail/leak-check.md の「手元の検査」）。
# フックの起点（.githooks/pre-commit）が git commit のたびに起動する。
# ステージした変更のうち追加・変更・型の変更のファイルを、index の内容のまま一時の木へ書き出し、
# Pull Request の leak-check と同じ 2 つの規則で leak-scan.sh dir に探させる。
# 規則のファイルも index の内容を使う（ステージした規則の変更が効く）。秘密 LEAK_CHECK_PATTERN は読まず、渡さない。
# leak-scan.sh の行は加工せずに標準エラーへ出す（--paths を渡しても、当たった値と行の残りは出ない）。
# gitleaks が PATH に無い Linux の x86_64 と aarch64 では、install-gitleaks.sh で利用者のキャッシュに固定のバージョンを置いて使う（#892 #977）。
# キャッシュは配布の資産（CPU）ごとに分ける（~/.cache/nd-factory/gitleaks/<資産>/<バージョン>）。
# 検査の道具（gitleaks・隣の gitleaks.default.toml・tomllib を読める Python）が足りなければ、入れ方を出して止める。
# 終了コード: 0 当たり無し（commit を続ける）、1 当たりがある・探し終えられない・ステージした内容を読めない（commit を止める）
set -uo pipefail

# 探す規則（.github/workflows/ci.yml の leak-check と同じ組。結合のテストが一致を確かめる）
RULE_FILES=(tools/checks/gitleaks-default.toml .gitleaks.toml)

# leak-scan.sh の場所は本体のファイルの場所から決める（git が渡した GIT_DIR で別の作業ツリーを指さないため）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LEAK_SCAN="$SCRIPT_DIR/leak-scan.sh"

INSTALL_SCRIPT="$SCRIPT_DIR/install-gitleaks.sh"

# shellcheck source=leak_scan/find-python.sh
source "$SCRIPT_DIR/leak_scan/find-python.sh" || exit 1

# ステージした対象（同じ添字が 1 つのファイル。blob とパスの組）。bash 3.2 で動かすため連想配列と mapfile を使わない
T_SHA=()
T_PATH=()
WORK_DIR=""
# gitleaks を置き終えるまでの一時ディレクトリ（キャッシュの中。置き終えたら空に戻す）
INSTALL_DIR=""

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
    T_SHA+=("$sha")
    T_PATH+=("$path")
  done <"$raw"
  rm -f "$raw"
  return 0
}

# install-gitleaks.sh の GITLEAKS_VERSION の行から固定のバージョンを出す（読めなければ空）。固定の値を持つのはそのスクリプトだけ
pinned_version() {
  sed -n 's/^GITLEAKS_VERSION=\([0-9][0-9.]*\)$/\1/p' "$INSTALL_SCRIPT" 2>/dev/null | head -n 1
}

# 手元の OS と CPU に合う gitleaks の配布の資産の名前を出す（合うものが無ければ 1）。引数: uname -s、uname -m
gitleaks_asset() {
  case "$1/$2" in
    Linux/x86_64 | Linux/amd64) echo linux_x64 ;;
    Linux/aarch64 | Linux/arm64) echo linux_arm64 ;;
    Darwin/arm64) echo darwin_arm64 ;;
    Darwin/x86_64) echo darwin_x64 ;;
    *) return 1 ;;
  esac
}

# install-gitleaks.sh が置ける資産か（Linux の資産だけ）。引数: 資産の名前
is_installable() {
  [[ "$1" == linux_* ]]
}

# 渡したディレクトリに、実行できる gitleaks と隣の設定がそろっているか
has_gitleaks() {
  [[ -x "$1/gitleaks" && -f "$1/gitleaks.default.toml" ]]
}

# 固定のバージョンの gitleaks を利用者のキャッシュから PATH に足す。キャッシュに無ければ置いてから足す。
# 並べて打った commit が途中まで置いたものを使わないよう、一時ディレクトリに置き終えてから、バージョンごとのディレクトリへ改名する。
# 引数: 固定のバージョン、配布の資産の名前。置けなければ 1
use_cached_gitleaks() {
  local version="$1" asset="$2" cache target
  [[ -n "$version" && -n "${HOME:-}" ]] || return 1
  cache="$HOME/.cache/nd-factory/gitleaks/$asset"
  target="$cache/$version"
  if ! has_gitleaks "$target"; then
    echo "staged-leak-scan: gitleaks が PATH に無いので、固定のバージョン $version を $target に置く" >&2
    mkdir -p "$cache" && INSTALL_DIR="$(mktemp -d "$cache/.installing.XXXXXX")" || return 1
    # 標準出力には何も出さない。GITHUB_PATH は、一時ディレクトリのパスを足させないよう空にする
    GITHUB_PATH="" "$INSTALL_SCRIPT" "$INSTALL_DIR" >&2 || return 1
    if mv -T "$INSTALL_DIR" "$target" 2>/dev/null; then
      INSTALL_DIR=""
    elif ! has_gitleaks "$target"; then
      # 改名できなくても、並べて打った commit が先に置き終えていれば、それを使う
      echo "staged-leak-scan: $target に置けない。中身が欠けたディレクトリが残っていれば消す" >&2
      return 1
    fi
  fi
  PATH="$target:$PATH"
}

# gitleaks の入れ方の案内を、手元の OS と CPU に合わせて 1 行で出す。引数: uname -s、uname -m、固定のバージョン（空でもよい）
gitleaks_hint() {
  local os="$1" arch="$2" version="${3:-}" asset
  [[ -z "$version" ]] && version="<バージョン。tools/checks/install-gitleaks.sh の GITLEAKS_VERSION を見る>"
  if ! asset="$(gitleaks_asset "$os" "$arch")"; then
    echo "  gitleaks の入れ方: 手元の検査はこの OS と CPU（$os ${arch}）に対応していない。WSL2 か Linux か macOS で commit する" >&2
    return 0
  fi
  if is_installable "$asset"; then
    echo "  gitleaks の入れ方: tools/checks/install-gitleaks.sh <置く先> を打ち、置く先を PATH に足す" >&2
    return 0
  fi
  echo "  gitleaks の入れ方: GitHub の gitleaks のリリース v${version} から gitleaks_${version}_${asset}.tar.gz と gitleaks_${version}_checksums.txt を取り、チェックサムを照合してから gitleaks を取り出す。同じタグの config/gitleaks.toml を gitleaks.default.toml の名前で同じディレクトリに置き、そのディレクトリを PATH に足す" >&2
}

# 検査の道具がそろっているかを調べる。gitleaks は、置ける OS と CPU なら置く。足りないものをすべて入れ方とともに出し終えてから 1 を返す
check_tools() {
  local missing=0 gitleaks_path gitleaks_problem="" os arch asset
  os="$(uname -s)"
  arch="$(uname -m)"
  asset="$(gitleaks_asset "$os" "$arch")" || asset=""
  if ! command -v gitleaks >/dev/null 2>&1 && is_installable "$asset"; then
    use_cached_gitleaks "$(pinned_version)" "$asset" || echo "staged-leak-scan: gitleaks を自動で置けなかった" >&2
  fi
  gitleaks_path="$(command -v gitleaks 2>/dev/null)" || gitleaks_path=""
  if [[ -z "$gitleaks_path" ]]; then
    gitleaks_problem="gitleaks が PATH に無い"
  elif [[ ! -f "$(dirname "$gitleaks_path")/gitleaks.default.toml" ]]; then
    gitleaks_problem="gitleaks の隣（$(dirname "$gitleaks_path")）に gitleaks.default.toml が無い"
  fi
  if [[ -n "$gitleaks_problem" ]]; then
    echo "staged-leak-scan: $gitleaks_problem" >&2
    gitleaks_hint "$os" "$arch" "$(pinned_version)"
    missing=1
  fi
  if ! find_python >/dev/null; then
    echo "staged-leak-scan: $NO_PYTHON_MESSAGE" >&2
    python_hint >&2
    missing=1
  fi
  if ((missing != 0)); then
    echo "staged-leak-scan: 検査の道具が足りないので commit を止めた。上の案内で入れてから commit し直す" >&2
    return 1
  fi
  return 0
}

# gitleaks のバージョンが固定と違えば警告を 1 行出す（止めない）。引数: 固定のバージョン（空なら比べない）
warn_version() {
  local pinned="$1" actual
  [[ -z "$pinned" ]] && return 0
  actual="$(gitleaks version 2>/dev/null | head -n 1)" || actual=""
  actual="${actual#v}"
  if [[ -n "$actual" && "$actual" != "$pinned" ]]; then
    echo "staged-leak-scan: gitleaks $actual は固定のバージョン $pinned と違う。当たり方が Pull Request の検査とずれることがある" >&2
  fi
  return 0
}

# 対象を index の blob の中身のまま木へ書き出す（smudge のフィルタと改行の変換を通さない）。
# シンボリックリンク（mode 120000）も、Git が保存するリンク先の文字列を中身とする通常のファイルとして書き出す。
# leak-scan.sh dir はシンボリックリンクを探す対象から外すので、リンクとして作るとリンク先の文字列の当たりを見逃す
export_targets() {
  local tree="$1" i target
  for ((i = 0; i < ${#T_PATH[@]}; i++)); do
    target="$tree/${T_PATH[$i]}"
    mkdir -p "$(dirname "$target")" || return 1
    git cat-file blob "${T_SHA[$i]}" >"$target" || return 1
  done
  return 0
}

# 規則のファイルが対象なら木の中の相対パスを出す（leak-scan.sh が設定のファイルとして探す対象から外す）。
# 対象でなければ index の内容を木の外へ書き出し、その絶対パスを出す
export_rule() {
  local rule="$1" outside="$2" path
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
  [[ -n "$INSTALL_DIR" ]] && rm -rf "$INSTALL_DIR"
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
  check_tools || return 1
  warn_version "$(pinned_version)"

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/staged-leak-scan.XXXXXX")" || return 1
  mkdir "$WORK_DIR/tree" "$WORK_DIR/rules" || return 1

  if ! export_targets "$WORK_DIR/tree"; then
    echo "staged-leak-scan: ステージした内容を書き出せない" >&2
    return 1
  fi
  local rule exported rules=()
  for rule in "${RULE_FILES[@]}"; do
    if ! exported="$(export_rule "$rule" "$WORK_DIR/rules")"; then
      echo "staged-leak-scan: 規則のファイルを index から読めない: $rule" >&2
      return 1
    fi
    rules+=("$exported")
  done
  run_scans "$WORK_DIR/tree" "${rules[@]}"
}

main
