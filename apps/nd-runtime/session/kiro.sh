#!/bin/bash
# Kiro の CLI の入口（docs/nd-factory/detail/session-images.md の「Kiro は初めて使うときに入れる」）。イメージの /usr/local/bin/kiro-cli に置く。
# Kiro は再配布を許さないので、公開の置き場に置くイメージには入れず、初めて使うときに配布元から入れる。セッションの開始と再開では入れない。
# 本体は、認証ボリュームの Kiro の置き場の中（セッションの利用者が書け、マシンのセッションと認証の一時のコンテナが分け合う）に置く。
#   whoami・logout: 入っていれば本体へ渡す。入っていなければ取らず、69 で終わる（session.sh の status は、ログインの記録だけで状態を出す）
#   ほか: 配布元の最新の版を読み、入っていないか古ければ、取って照合してから入れ、そのまま本体へ渡す。取れなければ理由を出して 1 で終わる。
#         入っている版があれば、最新にできなくても、その版で続ける
set -uo pipefail

KIRO_BASE=https://prod.download.cli.kiro.dev/stable
# 置き場は、テストだけが替える
dir=${ND_KIRO_DIR:-$HOME/.local/share/kiro-cli/nd-cli}
real=$dir/bin/kiro-cli
NOT_INSTALLED=69

run() { PATH="$dir/bin:$PATH" exec "$real" "$@"; }
say() { echo "kiro-cli: $*" >&2; }

# 配布元の最新の版を、入っていないか古ければ入れる。同時に呼ばれても、取るのは 1 回にする（後の呼び出しは、錠を待ってから版を見直す）
install_latest() {
  local version package sum
  mkdir -p "$dir" && exec 8> "$dir.lock" && flock 8 || { say "置き場 $dir を使えません"; return 1; }
  # 取る途中のファイルは、終わるときに消す（trap が読むので、関数の外の変数にする）
  tmp=$(mktemp -d "$dir.new.XXXXXX") && trap 'rm -rf "$tmp"' EXIT || return 1
  curl -fsSL --retry 2 --connect-timeout 20 --max-time 60 -o "$tmp/manifest.json" "$KIRO_BASE/latest/manifest.json" && version=$(jq -er .version "$tmp/manifest.json") \
    || { say "配布元から最新の版を読めません"; return 1; }
  [[ "$("$real" --version 2> /dev/null)" != *" $version" ]] || return 0
  # 土台の glibc の版によらず動く musl の配布物を、配布元の manifest の SHA-256 と照合して入れる
  package=$(jq -ec --arg t "$(uname -m)-unknown-linux-musl" 'first(.packages[] | select(.targetTriple == $t and .fileType == "tarGz"))' "$tmp/manifest.json") \
    && sum=$(jq -er .sha256 <<< "$package") || { say "配布元に $(uname -m) の配布物がありません"; return 1; }
  say "$version を入れます（初めて使うときと、新しい版が出たときだけ）"
  curl -fsSL --retry 2 --connect-timeout 20 --max-time 900 -o "$tmp/kiro.tar.gz" "$KIRO_BASE/$(jq -er .download <<< "$package")" || { say "配布物を取れません"; return 1; }
  echo "$sum  $tmp/kiro.tar.gz" | sha256sum -c --quiet - 2> /dev/null || { say "配布物の SHA-256 が配布元の manifest と合いません"; return 1; }
  mkdir "$tmp/x" && tar -xzf "$tmp/kiro.tar.gz" -C "$tmp/x" --no-same-owner && "$tmp/x/kirocli/bin/kiro-cli" --version > /dev/null || { say "取った配布物が起動しません"; return 1; }
  rm -rf "$dir.old" && { [ ! -e "$dir/bin" ] || mv "$dir/bin" "$dir.old"; } && mv "$tmp/x/kirocli/bin" "$dir/bin" && rm -rf "$dir.old"
}

case "${1-}" in
whoami | logout)
  [ -x "$real" ] || { say "まだ入っていません（初めて使うときに入ります）"; exit "$NOT_INSTALLED"; }
  run "$@"
  ;;
esac

# 取る間に呼び出し元が時間切れで止められても、取り終えて次に使えるよう、別のセッションのプロセスで入れて待つ
if [ "${ND_KIRO_INSTALLING-}" = 1 ]; then
  install_latest
  exit
fi
ND_KIRO_INSTALLING=1 setsid -w bash "$0" &
wait $! || {
  [ -x "$real" ] || { say "入れられないので、Kiro を使えません"; exit 1; }
  say "最新にできないので、入っている版で続けます"
}
run "$@"
