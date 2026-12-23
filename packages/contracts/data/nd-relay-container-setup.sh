#!/bin/sh
# 開発コンテナの中で打つ。2 回目からは最初に作ったコンテナの ID を使う。
set -eu

# ボリュームの場所と、Docker のコンテナの ID を探すファイル（ふつうは変えない。手順の確かめで差し替える）
root="${ND_RELAY_ROOT:-/nd-relay}"
mountinfo="${ND_RELAY_MOUNTINFO:-/proc/self/mountinfo}"
id_file="$HOME/.config/nd-relay/container-id"

if [ ! -d "$root" ]; then
  echo "名前つきボリューム nd-relay が $root にマウントされていません" >&2
  exit 1
fi

# コンテナの ID（コンテナの名前と乱数 6 字）を 1 回だけ作る
if [ ! -s "$id_file" ]; then
  mkdir -p "$(dirname "$id_file")"
  base=$(printf '%s' "${ND_RELAY_CONTAINER_NAME:-$(hostname)}" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.-' '-' | cut -c1-50)
  case "$base" in [a-z0-9]*) ;; *) base="c$base" ;; esac
  rand=$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
  printf '%s-%s\n' "$base" "$rand" > "$id_file"
fi
id=$(cat "$id_file")
dir="$root/$id"

mkdir -p "$dir/sessions" "$dir/in" "$dir/projects" "$dir/accounts"
chmod 700 "$dir"

# Docker がこのコンテナに付けた ID と表示の名前を残す（後片付けと、フロントの置き場の見出しに使う）
docker_id=$(sed -n 's#.*/docker/containers/\([0-9a-f]\{64\}\)/.*#\1#p' "$mountinfo" | head -n 1)
name=$(printf '%s' "${ND_RELAY_CONTAINER_NAME:-$(hostname)}" | tr -d '"\\' | cut -c1-64)
if [ -n "$docker_id" ]; then
  printf '{"docker_container_id":"%s","name":"%s"}\n' "$docker_id" "$name" > "$dir/container.json"
fi

# Claude Code の会話ログの置き場を、ボリュームの中へ向ける（今ある会話ログは写してから向け直す）
# 打つ前に、このコンテナの Claude Code をすべて止めておく
mkdir -p "$HOME/.claude"
link="$HOME/.claude/projects"
if [ -L "$link" ]; then
  # すでにリンクのとき: 別の場所を指していれば、その中の会話ログを写してから向け直す。
  # 同じ設置先への再実行なら何もしない。元のリンク先は消さずに残す
  old=$(readlink -f "$link" || true)
  if [ -n "$old" ] && [ -d "$old" ] && [ "$old" != "$(readlink -f "$dir/projects")" ]; then
    cp -a "$old/." "$dir/projects/"
    echo "会話ログを $old からコピーしました（$old は残しています）"
  fi
elif [ -d "$link" ]; then
  # ふつうのディレクトリのとき: 写した後、元は消さずに名前を変えて控えとして残す
  backup="$HOME/.claude/projects.before-nd-relay.$(date +%Y%m%d%H%M%S)"
  cp -a "$link/." "$dir/projects/"
  mv "$link" "$backup"
  echo "元の会話ログを $backup に残しました"
fi
ln -sfn "$dir/projects" "$link"

# NDF の relay のアカウントのうち、アカウントだけの projects（実のディレクトリ）を持つものも、ボリュームの中へ向ける。
# ~/.claude/projects へのリンクを持つアカウントは、上のリンクをたどってボリュームに着くので触らない。
# ND_RELAY_SHARED_ACCOUNTS=1（セッションのコンテナ）: アカウントの置き場は同じ PC のすべてのセッションが共有し、
# $root/<ID> は自分のコンテナにしか無い。共有の置き場には $HOME/.claude/projects へのリンクを書き、
# 各コンテナで自分の置き場に着くようにする。前に書いた $root の下へのリンク（別のセッションの置き場かもしれない）も向け直す
shared="${ND_RELAY_SHARED_ACCOUNTS:-}"
for acct in "$HOME"/.claude/ndf/accounts/*/; do
  [ -d "$acct" ] || continue
  a=$(printf '%s' "$(basename "$acct")" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.-' '-' | cut -c1-64)
  p="${acct}projects"
  if [ -L "$p" ]; then
    if [ "$shared" = 1 ]; then
      case "$(readlink "$p")" in
        "$root"/*)
          ln -sfn "$link" "$p"
          echo "アカウント $a の projects を $link へ向け直しました"
          ;;
      esac
    fi
    continue
  fi
  [ -d "$p" ] || continue
  mkdir -p "$dir/accounts/$a/projects"
  cp -a "$p/." "$dir/accounts/$a/projects/"
  mv "$p" "$p.before-nd-relay.$(date +%Y%m%d%H%M%S)"
  if [ "$shared" = 1 ]; then ln -sfn "$link" "$p"; else ln -sfn "$dir/accounts/$a/projects" "$p"; fi
  echo "アカウント $a の会話ログをボリュームへコピーしました（元は $p.before-nd-relay.<日時> に残しています）"
done
echo "コンテナの ID: $id"
