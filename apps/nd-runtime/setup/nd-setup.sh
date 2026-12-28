#!/bin/sh
# nd ランタイムの登録のコマンド（docs/nd-factory/runtime-split.md の「登録のコマンド」。#1718）。
# PC に Node.js が無くても打てるよう、決まった版の公式の Node.js と nd-runtime.mjs を取り、下に書いた SHA-256 で照合してから、
# その Node.js で `nd-runtime.mjs setup` を起こす。このファイルの SHA-256 はフロントのコマンドが照合するので、下の値も守られる。
# 使うのは curl・tar・shasum か sha256sum・uname だけ。取得か照合に失敗したら、何も残さずに止まる。
# 値（__ で囲んだもの）は、束ねるとき（apps/nd-runtime/scripts/bundle.ts）に入れる
set -eu

NODE_VERSION='__NODE_VERSION__'
RUNTIME_SHA256='__RUNTIME_SHA256__'
NODE_ORIGIN="${ND_NODE_MIRROR:-https://nodejs.org/dist}"

node_sha256() {
  case "$1" in
    darwin-arm64) echo '__NODE_SHA256_darwin-arm64__' ;;
    darwin-x64) echo '__NODE_SHA256_darwin-x64__' ;;
    linux-x64) echo '__NODE_SHA256_linux-x64__' ;;
    linux-arm64) echo '__NODE_SHA256_linux-arm64__' ;;
    *) return 1 ;;
  esac
}

fail() {
  echo "nd-setup: $1" >&2
  exit 1
}

# --runtime <URL> は、このスクリプトが受ける。ほかの引数は setup へそのまま渡す
runtime_url=''
count=$#
while [ "$count" -gt 0 ]; do
  arg=$1
  shift
  count=$((count - 1))
  if [ "$arg" = "--runtime" ] && [ "$count" -gt 0 ]; then
    runtime_url=$1
    shift
    count=$((count - 1))
    continue
  fi
  set -- "$@" "$arg"
done
[ -n "$runtime_url" ] || fail "--runtime が無い。フロントに出たコマンドをそのままコピーしてください"

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "この OS では動きません: $(uname -s)。macOS・Linux・Windows の WSL2 で実行してください" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) cpu=arm64 ;;
  x86_64 | amd64) cpu=x64 ;;
  *) fail "この CPU では動きません: $(uname -m)" ;;
esac
platform="$os-$cpu"
node_sum=$(node_sha256 "$platform") || fail "この OS と CPU の Node.js がありません: $platform"

if command -v sha256sum >/dev/null 2>&1; then
  sum() { sha256sum "$1" | cut -d ' ' -f 1; }
else
  sum() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/nd-setup.XXXXXX")
# macOS の sh は、未定義の変数で止まると、$? が 0 のまま EXIT の trap に入る。最後まで進んだ印が無ければ、0 で終わらせない（#3120）
finished=''
cleanup() {
  status=$?
  rm -rf "$work" || :
  if [ "$status" -eq 0 ] && [ -z "$finished" ]; then status=1; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

archive="$work/node-v$NODE_VERSION-$platform.tar.gz"
echo "Node.js $NODE_VERSION を取得しています（${platform}）"
curl -fsSLo "$archive" "$NODE_ORIGIN/v$NODE_VERSION/node-v$NODE_VERSION-$platform.tar.gz" || fail "Node.js を取得できませんでした"
[ "$(sum "$archive")" = "$node_sum" ] || fail "取得した Node.js の SHA-256 が合いません。何も変更していません"
curl -fsSLo "$work/nd-runtime.mjs" "$runtime_url" || fail "nd ランタイムを取得できませんでした"
[ "$(sum "$work/nd-runtime.mjs")" = "$RUNTIME_SHA256" ] || fail "取得した nd ランタイムの SHA-256 が合いません。何も変更していません"
mkdir "$work/node"
tar -xzf "$archive" -C "$work/node" --strip-components 1 || fail "Node.js を展開できませんでした"

# 状態ディレクトリへは nd ランタイムが置く（同じ配布物をもう一度照合する）。端末から確認コードを打つので、標準入力は端末のまま渡す
ND_RUNTIME_NODE_ARCHIVE="$archive" "$work/node/bin/node" "$work/nd-runtime.mjs" setup "$@"
finished=1
