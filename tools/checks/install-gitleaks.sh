#!/usr/bin/env bash
# gitleaks を固定の版で置き、配布元のチェックサムのファイルで確かめる（#96 #101 の決定 4。設計は docs/nd-factory/detail/leak-check.md）。
# 同じ版の既定の設定のファイル（config/gitleaks.toml）も、gitleaks の隣に gitleaks.default.toml として置く
# （leak-scan.sh が、全体の許可のパス条件を外した設定を作る。#98）。
# gitleaks の版を持つのは、このリポジトリでこのスクリプトだけである。ci.yml の leak-check・leak-check-push と
# leak-check-secret.yml は、それぞれのチェックアウトにあるこのスクリプトを 1 行で呼ぶ。
# 版は Renovate が新しい版の Pull Request で上げる（#1364。設計は docs/nd-factory/detail/ci.md の「道具とイメージの版」）。人は書き換えない。
# 配布の資産は手元の CPU（uname -m）で選ぶ。置けるのは Linux の x86_64（linux_x64。CI の runner）と aarch64・arm64（linux_arm64）だけである（#977）。
#
# 使い方: install-gitleaks.sh <置く先>
#   置く先: 配布の資産を取り、gitleaks の実行ファイルと既定の設定のファイルを置くディレクトリ（無ければ作る）
#   環境変数 GITHUB_PATH が空でなければ、置く先の絶対パスをそのファイルに足す（後の手順の PATH に入る）。
#   手元で使うときは GITHUB_PATH を空にして打ち、置いた先のパスを自分で使う
# 終了コード: 0 置いた、1 取得・チェックサムの確かめ・取り出しの失敗（チェックサムが合わなければ取り出す前に止まる）か、資産を持たない OS と CPU、2 引数の誤り
set -euo pipefail

# Renovate が .github/renovate.json の customManagers でこの行を読んで上げる。行の形を変えるときは、その正規表現も直す
GITLEAKS_VERSION=8.30.1

if (($# != 1)) || [[ -z "$1" ]]; then
  echo "install-gitleaks: 使い方: install-gitleaks.sh <置く先>" >&2
  exit 2
fi

os="$(uname -s)"
arch="$(uname -m)"
case "$os/$arch" in
  Linux/x86_64 | Linux/amd64) asset=linux_x64 ;;
  Linux/aarch64 | Linux/arm64) asset=linux_arm64 ;;
  *)
    echo "install-gitleaks: この OS と CPU（$os $arch）の配布の資産を置けない。置けるのは Linux の x86_64 と aarch64 だけである" >&2
    exit 1
    ;;
esac

# get <置く先のファイル> <URL>: 配布元の一時的な失敗（503・時間切れなど）は 3 回まで取り直す（#2782）。取れなければ失敗で終わる
get() { curl -fsSL -o "$1" --retry 3 "$2"; }

mkdir -p "$1"
dir="$(cd "$1" && pwd -P)"
release="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}"
name="gitleaks_${GITLEAKS_VERSION}_${asset}.tar.gz"
archive="$dir/gitleaks.tar.gz"
sums="$dir/gitleaks.checksums.txt"
get "$archive" "$release/$name"
get "$sums" "$release/gitleaks_${GITLEAKS_VERSION}_checksums.txt"
# 配布元のチェックサムのファイルの、この資産の行の値で確かめる。行が無いか形が違えば止まる
sha256="$(awk -v name="$name" '$2 == name { print $1 }' "$sums")"
rm -f "$sums"
if [[ ! "$sha256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "install-gitleaks: チェックサムのファイルに ${name} の値が無い" >&2
  rm -f "$archive"
  exit 1
fi
echo "${sha256}  ${archive}" | sha256sum --check --strict -
tar -xzf "$archive" -C "$dir" gitleaks
rm -f "$archive"
# 既定の設定は配布の資産に無く、チェックサムも無い。同じ版のタグのファイルを取る
get "$dir/gitleaks.default.toml" \
  "https://raw.githubusercontent.com/gitleaks/gitleaks/v${GITLEAKS_VERSION}/config/gitleaks.toml"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$dir" >>"$GITHUB_PATH"
fi
