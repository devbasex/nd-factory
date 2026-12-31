#!/bin/bash
# セッションのコンテナの CLI を用意する。引数は CLI の名前で、無ければ claude と codex。
# claude・codex は、配布元の最新の版にする（docs/nd-factory/detail/session-images.md の「AI の CLI を最新にする」）。
# aws・gcloud（クラウドの CLI）は、無ければ、その時点の最新の版を入れる。あれば何もしない（docs/nd-factory/detail/secrets.md の「クラウドの CLI」）。
# Kiro は再配布を許さないのでイメージに入れず、ここでも取らない。初めて使うときと、使うたびに、入口（kiro.sh）が最新にする。
# root で打つ。イメージの組み立て（Dockerfile）と、セッションを始めるとき・再開するとき・動いているセッションへシークレットを後から渡すとき（nd ランタイムがこのファイルを置いて打つ）に使う。
# 新しい版は、配布元の署名か要約値で照合し、起動することを確かめてから入れ替える。
# 用意できなかった CLI は前の版のまま（無ければ無いまま）残し、名前を標準エラー出力へ出して 1 で終わる。ほかの CLI は続けて用意する。
# aws・gcloud は、名前に、失敗した段と終了コードを `aws:signature_verify:1` の形で添える（段の名前は contracts の cliStep。URL とコマンドの出力は添えない）
set -uo pipefail

# Claude Code の配布元が manifest に付ける署名の鍵のフィンガープリント。鍵そのものは配布元から取り、このフィンガープリントの鍵の署名だけを受ける
CLAUDE_SIGNER=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
CLAUDE_BASE=https://downloads.claude.ai/claude-code-releases
# AWS CLI の配布物に署名する鍵のフィンガープリント。鍵は鍵サーバーから取り、このフィンガープリントの鍵の署名だけを受ける
AWS_SIGNER=FB5DB77FD5C118B80511ADA8A6310ACC4672475C
# 置き場は、テストだけが替える
CLAUDE_BIN=${ND_CLAUDE_BIN:-/usr/local/lib/claude/claude}
BIN_DIR=${ND_BIN_DIR:-/usr/local/bin}
OPT_DIR=${ND_OPT_DIR:-/opt}

tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
# 導入の途中のファイルを、セッションの利用者の HOME に root の持ち物として残さない
export HOME=$tmp npm_config_cache=$tmp/npm npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

get() { curl -fsSL --retry 2 --connect-timeout 20 --max-time 900 "$@"; }

# 今の段の名前。失敗したら、最後に入れたものが失敗した段になる
step=
# 段の名前 $1 を入れてから、残りのコマンドを打つ
at() {
  step=$1
  shift
  "$@"
}

# 署名 $1 と中身 $2 を、ASCII armor の鍵 $3 で照合する。署名した鍵のフィンガープリントが $4 のときだけ真
signed() {
  sed -e '1,/^\s*$/d' -e '/^=/,$d' "$3" | base64 -d > "$tmp/key.gpg" \
    && gpgv --status-fd 1 --keyring "$tmp/key.gpg" "$1" "$2" > "$tmp/gpgv.txt" 2> /dev/null \
    && grep "^\[GNUPG:\] VALIDSIG .* $4\$" "$tmp/gpgv.txt" > /dev/null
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

# 照合して展開したディレクトリ $1 を $OPT_DIR/$2 に置き、その中のファイル $3 以降を PATH の入口にする。
# 最初の入口が起動することを確かめてから入れ替える。起動しなければ置かない
place() {
  local dir=$OPT_DIR/$2 from=$1 entry code
  shift 2
  step=place
  rm -rf "$dir.new" && mkdir -p "$OPT_DIR" "$BIN_DIR" && mv "$from" "$dir.new" && at launch "$dir.new/$1" --version > /dev/null 2>&1 || {
    code=$?
    rm -rf "$dir.new"
    return "$code"
  }
  step=place
  rm -rf "$dir" && mv "$dir.new" "$dir" || return
  for entry in "$@"; do ln -sfn "$dir/$entry" "$BIN_DIR/${entry##*/}" || return; done
  at launch "$BIN_DIR/${1##*/}" --version > /dev/null 2>&1
}

# AWS CLI は、配布元が配布物と並べて出す署名を、AWS CLI の公開鍵（フィンガープリントで選び、鍵サーバーから取る）で照合する。
# 版の無い URL は使わない。配布物と署名が別々に置き換わり、間のキャッシュにも別々に残るので、新しい版が出た後に版の食い違う組を受け取り、照合が通らない（#3537）。
# 版の一覧（CHANGELOG）には、配布物より先に新しい版が載る。署名は配布物の後に置かれるので、新しい順に、署名のある版を使う
ensure_aws() {
  "$BIN_DIR/aws" --version > /dev/null 2>&1 && return 0
  local zip versions version
  at version_lookup get -o "$tmp/aws-versions.txt" https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst \
    && versions=$(grep -m 3 -xE '[0-9]+\.[0-9]+\.[0-9]+' "$tmp/aws-versions.txt") || return
  for version in $versions; do
    zip="https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m)-$version.zip"
    at signature_download get -o "$tmp/aws.zip.sig" "$zip.sig" && break
  done || return
  at download get -o "$tmp/aws.zip" "$zip" \
    && at key_download get -o "$tmp/aws.asc" "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x$AWS_SIGNER" \
    && at signature_verify signed "$tmp/aws.zip.sig" "$tmp/aws.zip" "$tmp/aws.asc" "$AWS_SIGNER" \
    && at extract mkdir "$tmp/aws-files" && unzip -q "$tmp/aws.zip" -d "$tmp/aws-files" \
    && place "$tmp/aws-files/aws/dist" aws-cli aws
}

# Google Cloud CLI は、配布元の最新の版（rapid の版の一覧）を、配布元の置き場（cloud-sdk-release）が返す MD5 と照合する。
# 更新の確かめは止める。置いたファイルは root の持ち物で、セッションの利用者には書き換えられない
ensure_gcloud() {
  "$BIN_DIR/gcloud" --version > /dev/null 2>&1 && return 0
  local cpu version name md5
  case "$(uname -m)" in aarch64) cpu=arm ;; x86_64) cpu=x86_64 ;; *) return 1 ;; esac
  at version_lookup get -o "$tmp/gcloud-versions.json" https://dl.google.com/dl/cloudsdk/channels/rapid/components-2.json \
    && version=$(jq -er .version "$tmp/gcloud-versions.json") && [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return
  name="google-cloud-cli-${version}-linux-${cpu}.tar.gz"
  at checksum_download get -o "$tmp/gcloud.json" "https://storage.googleapis.com/storage/v1/b/cloud-sdk-release/o/${name}" \
    && md5=$(jq -er .md5Hash "$tmp/gcloud.json" | base64 -d | od -An -tx1 | tr -d ' \n') && [[ "$md5" =~ ^[0-9a-f]{32}$ ]] || return
  at download get -o "$tmp/gcloud.tar.gz" "https://storage.googleapis.com/cloud-sdk-release/${name}" \
    && at checksum_verify md5sum -c --quiet - <<< "$md5  $tmp/gcloud.tar.gz" \
    && at extract mkdir "$tmp/gcloud-files" && tar -xzf "$tmp/gcloud.tar.gz" -C "$tmp/gcloud-files" --no-same-owner \
    && at update_check_off "$tmp/gcloud-files/google-cloud-sdk/bin/gcloud" config set --installation component_manager/disable_update_check true > /dev/null 2>&1 \
    && place "$tmp/gcloud-files/google-cloud-sdk" google-cloud-sdk bin/gcloud bin/gsutil bin/bq
}

wanted=("$@")
[ ${#wanted[@]} -gt 0 ] || wanted=(claude codex)
failed=()
for cli in "${wanted[@]}"; do
  step=
  case "$cli" in
    claude | codex) "update_$cli" ;;
    aws | gcloud) "ensure_$cli" ;;
    *) false ;;
  esac || failed+=("$cli${step:+:$step:$?}")
done
[ ${#failed[@]} -eq 0 ] || {
  echo "用意できなかった CLI: ${failed[*]}" >&2
  exit 1
}
