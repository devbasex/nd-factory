#!/bin/bash
# セッションのコンテナの AI の CLI（Claude Code・Codex・Kiro）を、配布元の最新の版にする（docs/nd-factory/detail/session-images.md の「AI の CLI を最新にする」）。
# root で打つ。イメージの組み立て（Dockerfile）と、セッションを始めるとき・再開するとき（nd ランタイムがこのファイルを置いて打つ）の両方で使う。
# 新しい版は、配布元の署名か要約値で照合し、起動することを確かめてから入れ替える。もう最新なら何もしない。
# 最新にできなかった CLI は前の版のまま残し、名前を標準エラー出力へ出して 1 で終わる。ほかの CLI は続けて最新にする
set -uo pipefail

# Claude Code の配布元が manifest に付ける署名の鍵のフィンガープリント。鍵そのものは配布元から取り、このフィンガープリントの鍵の署名だけを受ける
CLAUDE_SIGNER=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
CLAUDE_BASE=https://downloads.claude.ai/claude-code-releases
# 置き場は、テストだけが替える
CLAUDE_BIN=${ND_CLAUDE_BIN:-/usr/local/lib/claude/claude}
BIN_DIR=${ND_BIN_DIR:-/usr/local/bin}
KIRO_BASE=https://prod.download.cli.kiro.dev/stable

tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
# 導入の途中のファイルを、セッションの利用者の HOME に root の持ち物として残さない
export HOME=$tmp npm_config_cache=$tmp/npm npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

get() { curl -fsSL --retry 2 --connect-timeout 20 --max-time 900 "$@"; }

# 署名 $1 と中身 $2 を、ASCII armor の鍵 $3 で照合する。署名した鍵のフィンガープリントが $4 のときだけ真
signed() {
  sed -e '1,/^\s*$/d' -e '/^=/,$d' "$3" | base64 -d > "$tmp/key.gpg" \
    && gpgv --status-fd 1 --keyring "$tmp/key.gpg" "$1" "$2" 2> /dev/null | grep "^\[GNUPG:\] VALIDSIG .* $4\$" > /dev/null
}

# 照合した新しいファイル $1 を、起動を確かめてから $2 と入れ替える。起動しなければ前のものを残す
replace() {
  install -D -m 755 "$1" "$2.new" && "$2.new" --version > /dev/null && mv -f "$2.new" "$2" || {
    rm -f "$2.new"
    return 1
  }
}

update_claude() {
  local version platform sum
  version=$(get "$CLAUDE_BASE/latest") && [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+[^[:space:]]*$ ]] || return 1
  [[ "$("$CLAUDE_BIN" --version 2> /dev/null)" != "$version "* ]] || return 0
  case "$(uname -m)" in aarch64) platform=linux-arm64 ;; x86_64) platform=linux-x64 ;; *) return 1 ;; esac
  get -o "$tmp/claude.json" "$CLAUDE_BASE/$version/manifest.json" \
    && get -o "$tmp/claude.json.sig" "$CLAUDE_BASE/$version/manifest.json.sig" \
    && get -o "$tmp/claude.asc" https://downloads.claude.ai/keys/claude-code.asc \
    && signed "$tmp/claude.json.sig" "$tmp/claude.json" "$tmp/claude.asc" "$CLAUDE_SIGNER" \
    && sum=$(jq -er --arg p "$platform" '.platforms[$p].checksum' "$tmp/claude.json") \
    && get -o "$tmp/claude" "$CLAUDE_BASE/$version/$platform/claude" \
    && echo "$sum  $tmp/claude" | sha256sum -c --quiet - \
    && replace "$tmp/claude" "$CLAUDE_BIN" || return 1
  # イメージの組み立てでは、PATH の入口をここに置く。セッションでは session.sh の claude-entry が入口を置き換えているので触れない
  [ -e "$BIN_DIR/claude" ] || ln -s ../lib/claude/claude "$BIN_DIR/claude"
}

# npm は、取ったファイルを登録簿の要約値（integrity）と照合する
update_codex() {
  local version
  version=$(npm view @openai/codex@latest version) || return 1
  [[ "$(codex --version 2> /dev/null)" != *" $version" ]] || return 0
  npm install -g "@openai/codex@$version" > /dev/null && codex --version > /dev/null
}

# 土台の glibc の版によらず動く musl の配布物を、配布元の manifest の SHA-256 と照合して入れる
update_kiro() {
  local version package sum bin
  get -o "$tmp/kiro.json" "$KIRO_BASE/latest/manifest.json" && version=$(jq -er .version "$tmp/kiro.json") || return 1
  [[ "$(kiro-cli --version 2> /dev/null)" != *" $version" ]] || return 0
  package=$(jq -ec --arg t "$(uname -m)-unknown-linux-musl" 'first(.packages[] | select(.targetTriple == $t and .fileType == "tarGz"))' "$tmp/kiro.json") \
    && sum=$(jq -er .sha256 <<< "$package") \
    && get -o "$tmp/kiro.tar.gz" "$KIRO_BASE/$(jq -er .download <<< "$package")" \
    && echo "$sum  $tmp/kiro.tar.gz" | sha256sum -c --quiet - \
    && mkdir "$tmp/kiro" && tar -xzf "$tmp/kiro.tar.gz" -C "$tmp/kiro" --no-same-owner || return 1
  for bin in "$tmp"/kiro/kirocli/bin/*; do replace "$bin" "$BIN_DIR/$(basename "$bin")" || return 1; done
}

failed=()
for cli in claude codex kiro; do "update_$cli" || failed+=("$cli"); done
[ ${#failed[@]} -eq 0 ] || {
  echo "最新にできなかった CLI: ${failed[*]}" >&2
  exit 1
}
