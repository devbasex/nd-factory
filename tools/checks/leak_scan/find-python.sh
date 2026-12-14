# shellcheck shell=bash
# 漏れの検査が使う Python を選ぶ関数（#603）。leak-scan.sh と staged-leak-scan.sh が source で読む。
# macOS の bash 3.2 でも動く書き方だけを使う

# 渡した名前かパスの Python が、本体の読み込む tomllib（Python 3.11 以降）を持つか
python_usable() {
  "$1" -I -c 'import tomllib' >/dev/null 2>&1
}

# 使う Python の名前かパスを出す。python3 が使えれば、ほかを探さずそれを選ぶ。
# 使えなければ PATH の python3.<番号> から、3.11 以上で使えるもののうち番号が最も大きいものを選ぶ。どれも無ければ 1
find_python() {
  local dir path minor found="" found_minor=10
  if python_usable python3; then
    echo python3
    return 0
  fi
  local IFS=:
  for dir in $PATH; do
    for path in "$dir"/python3.*; do
      minor="${path##*/python3.}"
      [[ "$minor" =~ ^[1-9][0-9]*$ ]] || continue
      if ((minor > found_minor)) && python_usable "$path"; then
        found="$path"
        found_minor="$minor"
      fi
    done
  done
  [[ -n "$found" ]] || return 1
  printf '%s\n' "$found"
}

# 使える Python が無いときの理由（source した側が出す）
# shellcheck disable=SC2034
NO_PYTHON_MESSAGE="tomllib を読み込める python3（3.11 以上）が無い"

# Python の入れ方の案内を 1 行で出す
python_hint() {
  local source="配布のパッケージか pyenv で"
  [[ "$(uname -s 2>/dev/null)" == Darwin ]] && source="Homebrew か python.org の配布で"
  echo "  python3 の入れ方: ${source} 3.11 以上を入れ、python3 か python3.<番号> を置いたディレクトリを PATH に足す"
}
