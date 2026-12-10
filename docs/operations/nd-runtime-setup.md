# 手元のマシンに nd ランタイムを入れ、開発コンテナの会話も集める

自分の PC（手元のマシン）で動くオーガナイザーとレーンの会話を nd-factory の画面で読むための、設置の手順である。PC で直に動く会話だけを読むなら「1. PC に nd ランタイムを入れる」だけで足りる。Docker の開発コンテナの中でオーガナイザーやレーンを動かす人は、続けて「2. 開発コンテナの会話を集める」も行う。

この手順は、#399（[手元のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で読む](https://github.com/devbasex/nd-factory/issues/399)）の実装が入った後に使える。いまの版は設計を承認する時点のもので、コマンドの細部は実装に合わせて直す。仕組みの説明は [#399 の設計書](../../issues/399/design.md) の決定 9・13 にある。

## 全体の形

| 置くもの | どこに | いくつ | 役目 |
| --- | --- | --- | --- |
| nd ランタイム | PC（ホスト）で直に | PC に 1 つ | マシンの登録・端末キー・サービスへの送信を受け持つ。PC で直に動く会話ログを読む |
| 収集コンテナ | Docker | PC に 1 つ | 開発コンテナの会話ログの置き場（名前つきボリューム `nd-relay`）をマウントするだけの入れ物。資格情報もポートも持たない。nd ランタイムが `docker exec` で中を読む |
| 名前つきボリューム `nd-relay` | Docker | PC に 1 つ | すべての開発コンテナと収集コンテナが `/nd-relay` にマウントする。コンテナごとに `/nd-relay/<コンテナの ID>/` を使う |
| 開発コンテナの設置の手順 | 各開発コンテナの中 | コンテナごとに 1 回 | コンテナの ID を作り、会話ログの置き場をボリュームへ向け、NDF に置き場を教える |

bind マウント（ホストのフォルダをコンテナへ見せるマウント）は、どこにも使わない。

## 1. PC に nd ランタイムを入れる

画面の自分の設定（R14）の「手元のマシン」で「マシンを登録」を開き、出る 3 つの手順のとおりに進める。どのコマンドも自分の OS ユーザーのまま打ち、`sudo` を付けない。

1. nd ランタイムのファイル（`nd-runtime.mjs`）を取り、画面に出る SHA-256 と照らす（macOS は `shasum -a 256 nd-runtime.mjs`、Linux・WSL2 は `sha256sum nd-runtime.mjs`）
2. `node nd-runtime.mjs init` を打ち、出たフィンガープリントとマシンの名前を画面に入れる
3. 画面に出る `register` のコマンドを打ち、登録の token を貼る。続けて `node nd-runtime.mjs install` を打つ。最後に出る `NDF_RELAY_EXPORT_DIR` の 1 行を、自分のシェルの設定（`~/.bashrc` など）に足す

PC で直に動くオーガナイザーは `ndf relay run --name <名前> --role organizer` で起動する。

## 2. 開発コンテナの会話を集める

Docker（Docker Desktop か Docker Engine）を使う人だけが行う。nd ランタイムを入れた OS ユーザーで、`docker` のコマンドが打てることが前提である。

### 2.1 ボリュームと収集コンテナを用意する（PC で 1 回）

```bash
docker volume create nd-relay
docker run -d --name nd-relay-collector --restart unless-stopped --network none \
  -v nd-relay:/nd-relay node:24-alpine \
  sh -c 'chmod 1777 /nd-relay && exec sleep infinity'
```

compose で起こすときは、次のように書く。

```yaml
services:
  nd-relay-collector:
    image: node:24-alpine
    container_name: nd-relay-collector
    restart: unless-stopped
    network_mode: none
    volumes:
      - nd-relay:/nd-relay
    command: ["sh", "-c", "chmod 1777 /nd-relay && exec sleep infinity"]
volumes:
  nd-relay:
    external: true
```

収集コンテナの名前は `nd-relay-collector` にする。別の名前にするときは、nd ランタイムの環境変数 `ND_RUNTIME_COLLECTOR` にその名前を入れる。

### 2.2 開発コンテナの定義に数行を足す（コンテナごと）

開発コンテナに `nd-relay` を `/nd-relay` へマウントさせ、作った後に設置の手順を 1 回打たせる。別のボリュームを使うコンテナの会話は集めない。

devcontainer.json の場合:

```jsonc
{
  "mounts": ["source=nd-relay,target=/nd-relay,type=volume"],
  "postCreateCommand": "sh .devcontainer/nd-relay-container-setup.sh"
}
```

compose の場合:

```yaml
services:
  dev:
    volumes:
      - nd-relay:/nd-relay
volumes:
  nd-relay:
    external: true
```

### 2.3 設置の手順（`nd-relay-container-setup.sh`）

次の中身を、開発コンテナの定義の隣（例: `.devcontainer/nd-relay-container-setup.sh`）に置く。R14 の登録のダイアログにも同じ中身が出る。2 回目からは、最初に作ったコンテナの ID をそのまま使う。

```sh
#!/bin/sh
# 開発コンテナの中で打つ。2 回目からは最初に作ったコンテナの ID を使う。
set -eu

root=/nd-relay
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

mkdir -p "$dir/sessions" "$dir/in" "$dir/projects"
chmod 700 "$dir"

# Docker がこのコンテナに付けた ID を残す（消したコンテナの後片付けに使う）
docker_id=$(sed -n 's#.*/docker/containers/\([0-9a-f]\{64\}\)/.*#\1#p' /proc/self/mountinfo | head -n 1)
if [ -n "$docker_id" ]; then
  printf '{"docker_container_id":"%s"}\n' "$docker_id" > "$dir/container.json"
fi

# Claude Code の会話ログの置き場を、ボリュームの中へ向ける（今ある会話ログは写してから向け直す）
mkdir -p "$HOME/.claude"
if [ -d "$HOME/.claude/projects" ] && [ ! -L "$HOME/.claude/projects" ]; then
  cp -a "$HOME/.claude/projects/." "$dir/projects/"
  rm -rf "$HOME/.claude/projects"
fi
ln -sfn "$dir/projects" "$HOME/.claude/projects"

# NDF に共有ディレクトリとコンテナの ID を教える
env_file="$HOME/.config/nd-relay/env"
printf 'export NDF_RELAY_EXPORT_DIR=%s\nexport NDF_RELAY_CONTAINER_ID=%s\n' "$dir" "$id" > "$env_file"
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  [ -f "$rc" ] || continue
  grep -qs 'nd-relay/env' "$rc" || printf '\n. "$HOME/.config/nd-relay/env"\n' >> "$rc"
done
echo "コンテナの ID: $id"
```

コンテナの中で `~/.claude/projects` にすでに会話ログがあるときは、ボリュームへ写してから、元の場所をボリュームへのリンクに置き換える。

### 2.4 集まっているかを確かめる

1. 開発コンテナの中で、新しいシェルを開いて `ndf relay run --name <名前> --role organizer` でオーガナイザーを起動する
2. 画面の R14 の「手元のマシン」で、そのマシンの「集めているコンテナ」にコンテナの ID が出ることを見る
3. 画面の R2 の「手元のマシン」で、マシンの下にそのコンテナの段が出て、その下にオーガナイザーが出ることを見る

## 3. コンテナを消したとき

開発コンテナを消すと、`/nd-relay/<コンテナの ID>/` がボリュームに残る。nd ランタイムは 1 日に 1 回、次の 2 つをどちらも満たすディレクトリを、収集コンテナを通して消す。

- `container.json` に書かれた Docker のコンテナが、もう無い（`docker ps -a` に出ない）
- ディレクトリの中のどのファイルも、最後に書かれてから 30 日を過ぎている

`container.json` が無いディレクトリ（設置の手順が Docker のコンテナの ID を読めなかったもの）は消さない。PC で直に動く会話ログ（`~/.claude/projects/`）と、PC の共有ディレクトリは消さない。すぐに消したいときは、コンテナの ID を確かめてから `docker exec nd-relay-collector rm -rf /nd-relay/<コンテナの ID>` を打つ。

## うまくいかないとき

| 画面に出ること・起きること | 確かめること |
| --- | --- |
| 「コンテナの中の会話を集められません（収集コンテナが動いていません）」 | `docker ps --filter name=nd-relay-collector` で動いているか。止まっていれば `docker start nd-relay-collector` |
| 「コンテナの中の会話を集められません（Docker を使えません）」 | nd ランタイムを入れた OS ユーザーで `docker ps` が打てるか。Docker Desktop が起きているか |
| R2 にコンテナの段が出ない | そのコンテナが `nd-relay` を `/nd-relay` にマウントしているか（`docker inspect <コンテナ>` の `Mounts`）。設置の手順を打ったか。新しいシェルで `echo $NDF_RELAY_EXPORT_DIR` が `/nd-relay/<コンテナの ID>` を出すか |
| 設置の手順が「マウントされていません」で止まる | 開発コンテナの定義に 2.2 の数行を足して、コンテナを作り直したか |

PC で直に動く nd ランタイムの対処（systemd の linger・Secure Enclave を使えないとき・TPM の権限）は、実装のときにこの文書へ足す。
