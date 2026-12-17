#!/usr/bin/env bash
# gitleaks を固定の版と要約値で置く（#96 #101 の決定 4。設計は docs/nd-factory/detail/leak-check.md）。
# 同じ版の既定の設定のファイル（config/gitleaks.toml）も、固定の要約値で gitleaks の隣に gitleaks.default.toml として置く
# （leak-scan.sh が、全体の許可のパス条件を外した設定を作る。#98）。
# gitleaks の版と要約値を持つのは、このリポジトリでこのスクリプトだけである。ci.yml の leak-check・leak-check-push と
# leak-check-secret.yml は、それぞれのチェックアウトにあるこのスクリプトを 1 行で呼ぶ。gitleaks を上げるときは下の 4 つの定数だけを直す。
# 配布の資産は手元の CPU（uname -m）で選ぶ。置けるのは Linux の x86_64（linux_x64。CI の runner）と aarch64・arm64（linux_arm64）だけである（#977）。
#
# 使い方: install-gitleaks.sh <置く先>
#   置く先: 配布の資産を取り、gitleaks の実行ファイルと既定の設定のファイルを置くディレクトリ（無ければ作る）
#   環境変数 GITHUB_PATH が空でなければ、置く先の絶対パスをそのファイルに足す（後の手順の PATH に入る）。
#   手元で使うときは GITHUB_PATH を空にして打ち、置いた先のパスを自分で使う
# 終了コード: 0 置いた、1 取得・要約値の確かめ・取り出しの失敗（要約値が合わなければ取り出す前に止まる）か、資産の要約値を持たない OS と CPU、2 引数の誤り
set -euo pipefail

# 版と要約値は手で上げる。要約値は配布の資産を取って sha256sum で求めた値（linux_arm64 は配布元のチェックサムのファイルとも一致を確かめた）
GITLEAKS_VERSION=8.30.1
GITLEAKS_SHA256_LINUX_X64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
GITLEAKS_SHA256_LINUX_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
GITLEAKS_CONFIG_SHA256=e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf

if (($# != 1)) || [[ -z "$1" ]]; then
  echo "install-gitleaks: 使い方: install-gitleaks.sh <置く先>" >&2
  exit 2
fi

os="$(uname -s)"
arch="$(uname -m)"
case "$os/$arch" in
  Linux/x86_64 | Linux/amd64) asset=linux_x64 sha256="$GITLEAKS_SHA256_LINUX_X64" ;;
  Linux/aarch64 | Linux/arm64) asset=linux_arm64 sha256="$GITLEAKS_SHA256_LINUX_ARM64" ;;
  *)
    echo "install-gitleaks: この OS と CPU（$os $arch）の配布の資産の要約値を持たない。置けるのは Linux の x86_64 と aarch64 だけである" >&2
    exit 1
    ;;
esac

mkdir -p "$1"
dir="$(cd "$1" && pwd -P)"
archive="$dir/gitleaks.tar.gz"
curl -fsSL -o "$archive" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${asset}.tar.gz"
echo "${sha256}  ${archive}" | sha256sum --check --strict -
tar -xzf "$archive" -C "$dir" gitleaks
rm -f "$archive"
default_config="$dir/gitleaks.default.toml"
curl -fsSL -o "$default_config" \
  "https://raw.githubusercontent.com/gitleaks/gitleaks/v${GITLEAKS_VERSION}/config/gitleaks.toml"
echo "${GITLEAKS_CONFIG_SHA256}  ${default_config}" | sha256sum --check --strict -
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$dir" >>"$GITHUB_PATH"
fi
