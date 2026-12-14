# 手元のマシンに nd ランタイムを入れ、開発コンテナの会話も集める

自分の PC（手元のマシン）で動く Claude Code の会話を nd-factory の画面で読むための、設置の手順である。PC で直に動く会話だけを読むなら「1. PC に nd ランタイムを入れる」だけで足りる。Docker の開発コンテナの中で Claude Code を動かす人は、続けて「2. 開発コンテナの会話を集める」も行う。

仕組みの説明は [手元のマシンと nd ランタイム](../nd-factory/detail/machines.md) にある。

## 全体の形

| 置くもの | どこに | いくつ | 役目 |
| --- | --- | --- | --- |
| nd ランタイム | PC（ホスト）で直に | PC に 1 つ | マシンの登録・端末キー・サービスへの送信を受け持つ。PC で直に動く会話ログを読む |
| 収集コンテナ | Docker | PC に 1 つ | 開発コンテナの会話ログの置き場（名前つきボリューム `nd-relay`）をマウントするだけの入れ物。資格情報もポートも持たない。nd ランタイムが `docker exec` で中を読む |
| 名前つきボリューム `nd-relay` | Docker | PC に 1 つ | すべての開発コンテナと収集コンテナが `/nd-relay` にマウントする。コンテナごとに `/nd-relay/<コンテナの ID>/` を使う |
| 開発コンテナの設置の手順 | 各開発コンテナの中 | コンテナごとに 1 回 | コンテナの ID を作り、会話ログの置き場をボリュームへ向ける |
| Claude Code の hook | PC と、各開発コンテナの中 | `settings.json` ごとに 1 回 | 会話の始まりと終わりに、どの会話を送るかを nd ランタイムへ知らせる |

bind マウント（ホストのフォルダをコンテナへ見せるマウント）は、どこにも使わない。

## 1. PC に nd ランタイムを入れる

設定の「自分のマシン」の画面（R19。ナビゲーションの「設定」で開く）で「マシンを登録」を開く。どのコマンドも自分の OS ユーザーのまま打ち、`sudo` を付けない。

画面には、登録するマシンの OS（macOS・Linux・Windows の WSL2）ごとのコマンドが 1 つ出る。Node.js 24 以上と tmux を入れたうえで、登録するマシンのターミナルに貼る。コマンドは、配布物の取得と SHA-256 の照合・端末キーの作成・登録・常駐サービス（`install`）・Claude Code の hook（`hook-install`）までを続けて行う。途中で登録先のアカウントが出たら、自分のものかを確かめ、画面に出ている 6 桁の確認コードをターミナルに打つ。自分で始めた登録でなければ、何も打たずに Enter を押す。何も登録せず、作った端末キーと取った配布物を消して終わる。コマンドは 10 分の間に 1 回だけ使え、確認コードを 3 回違えると使えなくなる。そのときは画面の「コードを作り直す」を押す。登録済みのマシンで打つと、同じアカウントなら常駐サービスと hook を入れ直す（更新）。別のアカウントに登録済みなら、何も変えずに止まる。

前の手順で入れる（画面の「前の手順で登録する」）ときは、出る 3 つの手順のとおりに進める。

1. nd ランタイムのファイル（`nd-runtime.mjs`）を取り、画面に出る SHA-256 と照合する（macOS は `shasum -a 256 nd-runtime.mjs`、Linux・WSL2 は `sha256sum nd-runtime.mjs`）
2. `node nd-runtime.mjs init` を打ち、出たフィンガープリントとマシンの名前を画面に入れる
3. 画面に出る `register` のコマンドを打ち、登録の token を貼る。続けて `node nd-runtime.mjs install` を打つ。最後に `node nd-runtime.mjs hook-install` を打つ（1.2）。この後に始めた Claude Code の会話が画面に出る

### 1.1 `install` が行うこと

**先に入れるもの**

| 道具 | 入れ方 | 無いとき |
| --- | --- | --- |
| tmux | macOS は `brew install tmux`、Ubuntu・WSL2 は `sudo apt install tmux` | `install` が入れ方を出し、何も変えずに止まる。画面から流さない人にも要る。更新のときも、動いているサービスはそのまま動き続ける |
| NDF・Claude Code・`git`・`gh`・`uv`（`--lane-repo` を使う人だけ） | それぞれの手順で入れ、`gh auth login` と `claude auth login` を済ませる | `install` が名前を出して進む。`ndf` が使えないと、画面のマシンの欄に理由が出る |
| `docker`（開発コンテナの会話を集める人と、`docker compose` でテストを動かすリポジトリだけ） | Docker Desktop か Docker Engine | `install` が名前を出して進む |

`install` は、利用者の OS ユーザーの権限だけで、次を順に行う。管理者の権限（`sudo`）は使わない。最初に行う内容を一覧で出し、`y` と答えたときだけ進む（確認を省くときは `--yes`）。`register` を終えていなければ「先に register を打ってください」と出て、何も変えずに終わる。

| 順 | 行うこと | Linux・WSL2 | macOS |
| --- | --- | --- | --- |
| 1 | 状態ディレクトリを 0700 で作る | `~/.local/state/nd-runtime/`（`XDG_STATE_HOME` を設定していればその下の `nd-runtime/`） | `~/Library/Application Support/nd-runtime/` |
| 2 | 共有ディレクトリを 0700 で作る | 状態ディレクトリの下の `relay/` | 同左 |
| 3 | `nd-runtime.mjs` を状態ディレクトリへ写す | 打った配布物と中身（SHA-256）が違うときだけ | 同左 |
| 4 | 常駐サービスの設定を書く | `~/.config/systemd/user/nd-runtime.service` | `~/Library/LaunchAgents/nd-factory.nd-runtime.plist` |
| 5 | サービスを起こす | `systemctl --user enable --now nd-runtime.service` | `launchctl bootstrap gui/<uid> <plist>` |

すでに済んでいる手順は飛ばすので、何度打っても同じである。途中で止まったときも、直してからもう一度打てば、済んだ手順は飛ばして残りだけを行う。最後に、hook を入れるコマンドが出る。

常駐サービスの設定と hook には、Node.js を更新しても残るパスを書く。打った時の `PATH` から、版数の入らない `node`（Homebrew なら `/opt/homebrew/bin/node`）で、今の `node` と同じ実体のものを探す。見つからなければ今のパスを使い、そのことを表示する。この場合は、Node.js を更新した後に `install` と `hook-install` を打ち直す。

サービスは端末の `PATH` を受け継がない。`install` は、`docker`・`tmux`・`ndf`・`claude`・`git`・`gh`・`uv`・`node` を打った時の `PATH` から探し、見つけた場所と OS の既定の場所を、打った時の `PATH` と同じ順で常駐サービスの `PATH` に書く（打った時の `PATH` に無い OS の既定の場所は後ろに足す）。`python3` のように複数の場所にある道具も、端末と同じ版が選ばれるようにするためである。端末の `PATH` の順を変えたら、`install` をもう一度打つ。見つからない名前は「PATH に見つからない道具」に出る。使うものなら、入れてから `install` をもう一度打つ。「版で変わる場所なので」と出た道具は、更新するたびに打ち直す。打った端末に `CLAUDE_CONFIG_DIR` があれば、サービスにも同じ値を渡す。NDF の中継の端末（`NDF_SHARED_CONFIG_DIR` がある）では、代わりに `NDF_SHARED_CONFIG_DIR` の値を渡し、空なら渡さない（既定の `~/.claude` を使う）。どのアカウントを使うかは、NDF が起動ごとに選ぶ。

リポジトリのテストや commit の hook だけが使う道具は、`--tool <名前>` で足す（重ねてよい）。足した名前は覚えるので、次からは付けない。

**画面から流してよいリポジトリを許す（`--lane-repo`）**

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" install --lane-repo /path/to/repository --concurrency 2
```

- 許したリポジトリだけが、画面のマシンの欄に出る。送るのは GitHub の名前と同時の数で、PC のパスは送らない。流し方は 1.6 にある
- 画面の設定の「自分のマシン」の「使用するチーム」でオフにしたチームのプロジェクトは、ここで許したリポジトリでも流せない。初めは、所属するすべてのチームがオンである
- 画面から流せるのは、登録した本人だけである。課題は自分の OS ユーザーの権限で動く。知らない人が課題を書けるリポジトリは許さない
- 元のクローンの根を渡す。worktree や下のディレクトリ、`origin` が GitHub でないものは、理由を出して足さない
- `--run-repo`（1.5）は進み具合を読むだけの許しで、流す許しにはならない
- `--concurrency` は、同時に進める課題の数（1〜16）である。付けなければ NDF の設定のままになる。テスト用の compose がホストの固定のポートを公開するリポジトリは 1 にする。1 回の `install` で渡したリポジトリすべてに同じ値が付くので、分けたいときは `install` を分けて打つ
- 場所や同時の数を変えるには、同じリポジトリをもう一度渡す。許しを外すには、状態ディレクトリの `state.json` の `lane_repos` から消す
- Linux では `loginctl enable-linger $USER` も打つ。打たないと、ログアウトで流している課題が止まる

常駐サービスは、終了コード 3（登録し直しが要る）と 4（更新が要る）では起こし直さない。Linux は設定の `RestartPreventExitStatus=3 4` で、macOS は `KeepAlive` の `SuccessfulExit` を `false` にして、nd ランタイムが印のファイルを残して 0 で終わり直すことで止める。

写しを置き換えたとき（5. の更新）は、状態ディレクトリの `outdated.json` を消し、動いているサービスを起こし直す（Linux は `systemctl --user restart`、macOS は `launchctl kickstart -k`）。起こし直しても、サービスから切り離して流している課題は止まらない（Linux は設定の `KillMode=process` による）。`--config-dir`・`--run-repo`・`--lane-repo`・`--tool` を足した回と、`--session-titles` を変えた回も、サービスを起こし直して新しい設定を読ませる。登録や更新の後に止まったままのサービスは、`install` をもう一度打つと起こされる。

サービスの読み直しや起こし直しが途中で失敗しても、`install` をもう一度打てば、更新は適用される。写しや設定のファイルがすでに新しくなっていても、サービスが古い版や古い設定のまま動いていることがあるためである。`install` は反映を始める前に状態ディレクトリへ `apply-pending` という印のファイルを置き、反映がすべて済んだら消す。次の回に印が残っていれば、読み直し（Linux は `systemctl --user daemon-reload`）と起こし直しをやり直す。macOS では LaunchAgent を外し、外れるまで待って（上限 30 秒）から読み込み直す。

### 1.2 Claude Code の hook を入れる・外す（`hook-install`・`hook-uninstall`）

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" hook-install    # 入れる
node "<状態ディレクトリ>/nd-runtime.mjs" hook-uninstall  # 外す
```

`hook-install` は、Claude Code の `settings.json`（`CLAUDE_CONFIG_DIR` の下、無ければ `~/.claude/` の下）の `SessionStart`・`SessionEnd`・`UserPromptSubmit`・`Stop`・`Interrupt`・`PermissionRequest`・`PostToolUse` に、nd ランタイムを呼ぶ hook を足す。後の 2 つは、Claude Code の問い（AskUserQuestion）だけに付く。ほかの hook と設定は変えない。何度打っても増えず、`hook-uninstall` は足した分だけを除く。設定のディレクトリを使い分けている人は、`CLAUDE_CONFIG_DIR=<パス>` を付けて、ディレクトリごとに打つ。

hook は、会話の始まりに、会話の ID・会話ログのパス・作業フォルダの名前などを書いた小さなファイル（セッションファイル）を共有ディレクトリの `sessions/` に置き、会話の終わりに消す。消えた会話は、残りを送り切って終わりになる。会話ログの中身は読まない。書けなかったときも Claude Code の会話は止めない。

- 問いが出ると、`PermissionRequest` の hook が画面の答えを待つ。端末の問いはそのまま出ていて、先に答えた方が通る。待つのは 24 時間までで、過ぎた後は端末で答える
- 会話が止まっている間は、裏で動く hook が画面からの文を待つ。文が来ると、Claude Code がそれを受けて動き出す。待つのは端末で対話する会話だけで、`claude -p` の会話には送れない。24 時間止まったままの会話にも、端末で次の作業をするまで送れない
- 問いへの答えや文の送信ができない版の hook を入れた人は、nd ランタイムを更新した後に `hook-install` をもう一度打ち、会話を始め直す。打つまでは、会話は届くが、画面から送った文は「渡せませんでした」になる
- Claude Code は 2.1.346 で確かめた。`Interrupt` の hook を知らない古い版では、起動のときに設定の知らせが出て、Esc で止めた会話には次の作業の終わりまで文が渡らない
- 画面に出るのは、hook を入れた後に始めた会話か、`--resume` で続けた会話である。動いている会話は出ない
- その設定のディレクトリで始めた会話は、`claude -p` の会話も含めてすべて送る。送りたくない会話は、4. の「1 つの会話だけ送らない」のとおりに起動する
- 端末ごと閉じるなどして Claude Code が終わりの hook を呼べなかった会話は、長くて 70 秒で画面の「終わった会話」に移る。nd ランタイムが Claude Code のプロセスを見て決める。前の版の hook で始めた会話は「状態が分からない会話」に出る。更新の後に次の指示を送ると状態が分かるようになり、もう動いていない会話は `sessions/<会話の ID>.json` を消すと終わりになる。開発コンテナの会話は、コンテナの中の nd ランタイムも更新する

### 1.3 外す（`uninstall`）

先に `hook-uninstall` を打つ。`--purge` は hook が呼ぶファイルも消すので、hook を残すと、会話を始めるたびに hook の失敗が表示される。

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" uninstall          # サービスを止めて設定を消す
node "<状態ディレクトリ>/nd-runtime.mjs" uninstall --purge  # 状態ディレクトリ（端末キーのファイル・状態・ログ）も消す
```

`--purge` を付けないときは、状態ディレクトリ（登録と端末キー）を残すので、`install` をもう一度打てば元に戻る。自動起動だけを無効にして（`systemctl --user disable`）サービスが動き続けているときも、設定を消す前にサービスを止める。サービスが入っていなければ、何もせずに終わる。`--run-repo` と `--lane-repo` のリポジトリで流している課題があれば、確認の前に番号を出す。外しても課題は止まらないが、画面からは見えなくなるので、終わってから外す。OS の鍵の保管庫（Keychain・TPM）に作ったキーは、この手順では消えない。

### 1.4 OS ごとの対処

| 起きること | 対処 |
| --- | --- |
| Linux で `systemctl --user` が「Failed to connect to bus」で失敗する | ログインのセッションの中で打っているか確かめる。`ssh` で入ったときは `XDG_RUNTIME_DIR=/run/user/$(id -u)` を付けて打つ |
| 「tmux が PATH に見つかりません」と出て `install` が止まる | tmux を入れ、`install` をもう一度打つ。それまでは前の版のサービスが動き続ける |
| 画面のマシンの欄に「tmux が見つかりません」「NDF（ndf）が見つかりません」と出る | 入れてから、同じ端末で `install` をもう一度打つ。入れた場所が変わったときも同じ |
| Linux で、ログアウトするとサービスが止まる | `loginctl enable-linger $USER` を打つ（自分の OS ユーザーの分は、通常は管理者の権限なしで打てる。打てない環境では管理者に頼む） |
| WSL2 で `systemctl --user` が使えない | `/etc/wsl.conf` に `[boot]` と `systemd=true` を足し、`wsl --shutdown` で WSL を再起動してから打ち直す |
| サービスが「登録し直しが要る」「更新が要る」で止まった | `nd-runtime status` で理由を見る。登録し直しは `register`、更新は 5. の手順の後に `install` をもう一度打つ |
| `register` が「応答の署名を検証できませんでした」で止まる、または画面のマシンの欄に「署名を検証できない応答を受け」と出る | 画面に出た `register` のコマンドを、`--distribution-key` まで含めて写したか確かめる。それでも続くときは、サービスの運用者に知らせる。配布キーを作り直したと知らされたら、登録をやり直す |
| macOS で `launchctl bootstrap` が「Input/output error」で失敗する | すでに読み込み済みのことが多い。`launchctl bootout gui/$(id -u)/nd-factory.nd-runtime` を打ってから、`install` をもう一度打つ |
| Node.js を更新したら、サービスと hook が動かなくなった | `install` と `hook-install` をもう一度打つ。hook は新しいパスの 1 つに置き換わる |
| 端末では `docker` が使えるのに、画面に「Docker を使えません」と出る | 同じ端末で `install` をもう一度打つ。`docker` の場所がサービスの `PATH` に入る |
| macOS で、ログインしていない間は動かない | LaunchAgent はログインした利用者の分だけ動く。ログインの後に自動で起きる |
| サービスの記録を見たい | Linux は `journalctl --user -u nd-runtime.service`。macOS は状態ディレクトリの `launchd.log`。nd ランタイム自身のログは状態ディレクトリの `logs/` |

nd ランタイムが読む会話ログは、Claude Code の設定のディレクトリ（`CLAUDE_CONFIG_DIR`、無ければ `~/.claude`）の下の `projects/` である。NDF の relay のアカウント（`~/.claude/ndf/accounts/<アカウント>`）で動くセッションも、そのまま読む。サブエージェントの会話（本体の会話ログの隣の `<会話の ID>/subagents/` の下）も読み、画面では本体の会話の中に畳んで出る。これ以外の場所に `CLAUDE_CONFIG_DIR` を向けて Claude Code を動かすときは、そのディレクトリを nd ランタイムに教える。

```bash
node nd-runtime.mjs install --config-dir /path/to/claude-config
```

#### 会話のタイトルを作るのを止める

画面の一覧に出す「今の状況のタイトル」は、会話と同じ Claude アカウントで、一番軽いモデルを呼んで作る（1 つの会話で 10 分に 1 回まで）。開発コンテナの会話では、このマシンの既定のログインを使う。既定では作る。止めるときは次を打つ。戻すときは `off` を `on` にする。

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" install --session-titles off
```

止めても、人が付けた名前と Claude Code の付けた要約は一覧に出る。Claude Code に未ログインのマシンでも、会話は今までどおり届く。

### 1.5 ndf run の進み具合を送る（使う人だけ）

NDF の `ndf run` で流している Issue の工程・PR・状態・止まった理由・費用を、画面のマシンの欄に出せる。`ndf run` を打つリポジトリの根（worktree でなく元のクローン）を渡す。リポジトリごとに `--run-repo` を重ねる。

NDF 12.2.2 以降が要る。nd ランタイムは、リポジトリごとに `ndf run --status` を 60 秒に 1 回打って読む。端末で `ndf --version` を打ち、版を確かめてから `install` を打つ。

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" install --run-repo /path/to/repository
```

`ndf` は打った時の `PATH` から探し、常駐サービスの `PATH` に足す。版の入らない場所（NDF の `/ndf:install-wrapper` が置くもの）を先に選ぶ。見つからない名前に `ndf` が出たときは、NDF を入れてから打ち直す。記録のファイルを直に読んでいた前の nd ランタイムから更新したときも、`ndf` の使える端末で `install` を打つ。

止まった理由には、検査の出力やファイルの名前が入ることがある。読めるのは登録した本人だけである。送るのをやめるには、状態ディレクトリの `state.json` の `run_repos` からパスを消す。端末の鍵を作り直すと足したリポジトリも外れるので、`--run-repo` をもう一度打つ。開発コンテナの中にしか無いリポジトリは読めない。

### 1.6 画面から開発を流す

`--lane-repo`（1.5）で許したリポジトリの課題を、画面のスプリントから、このマシンの `ndf run` で流せる。仕組みは [ランナー](../nd-factory/detail/runner.md) にある。

`ndf run` の `--detach` と `--stop` を持つ版の NDF（12.2.3 以降）が要る。無ければ、マシンの欄に「NDF が古い」と出て、スプリントを始める操作も断られる。上げてから 1 分ほどで、画面の表示も変わる。それ以外の機能には響かない。

**承認と差し戻しを画面から渡すには、NDF 12.2.4 以降が要る**。前の版は、落ちて起動し直すときに次の承認まで通すおそれがある（[ai-plugins#5876](https://github.com/devbasex/ai-plugins/issues/5876)）ので、画面で答えても渡さず、理由と打つコマンドを出す。NDF を新しくしてから答え直す（`install` で `ndf` が「版で変わる場所なので」と出ていたマシンでは、先に `install` を打ち直す）か、マシンの端末で、許したリポジトリのクローンの根へ移って打つ。

```bash
ndf run <番号> --approve            # 承認する
ndf run <番号> --reject "<理由>"     # 差し戻す
```

画面で取り消すと、マシンで止まるまで「取り消しています」と出る。マシンがつながっていなければ、つながるまで残る。すぐ止めるときは、端末で `ndf run --stop <番号>` を打つ。

画面に出ることと対処は次のとおりである。

| 画面に出ること | 対処 |
| --- | --- |
| 起動したが、課題が動き出さない | マシンの端末で `claude auth status` を打ち、ログインを確かめる。無ければ `claude auth login` を打つ（`install` がサービスに `CLAUDE_CONFIG_DIR` を渡していれば、同じ値を付ける）。その後、画面で「続きから流す」を押す |
| 動いているまま、工程が進まない | 端末の入力を待っていることがある。画面に出たコマンドで tmux につなぎ、答える。`Ctrl+B`、`D` の順に押して抜ける |
| 課題が、道具が見つからずに止まった | 入れてから `install` をもう一度打ち（1.1 の `--tool`）、「続きから流す」を押す |

### 1.7 画面からセッションのコンテナを動かす

画面の「新しいセッション」で始めると、nd ランタイムがこのマシンにコンテナを作り、その中で Claude Code と NDF を動かす。仕組みは [セッションのコンテナ](../nd-factory/detail/machines.md#セッションのコンテナ) にある。NDF と `gh` はコンテナの中にあるので、1.1 のほかにマシンに入れるものは Docker（26 以降）だけである。

- 初回はイメージを組み立てるので、数分と、約 2 GB の空きが要る。収集コンテナとボリューム `nd-relay`（2.1）が無ければ、nd ランタイムが作る
- 作るものには、どれもラベル `dev.nd-factory.machine` が付く。`docker ps -a --filter label=dev.nd-factory.machine` で見られる。このラベルの無いコンテナとボリュームには触れない
- 止める・消すのは画面から行う。画面の削除は、保存していない変更を先に調べる。`docker rm` と `docker volume rm` は調べずに消す
- `uninstall` とマシンの登録の解除は、コンテナとボリュームを消さない。先に画面で削除する。GitHub と Claude のログインの入ったボリューム `nd-auth-<マシンの ID>` は、最後に `docker volume rm` で消す

## 2. 開発コンテナの会話を集める

Docker（Docker Desktop か Docker Engine）を使う人だけが行う。nd ランタイムを入れた OS ユーザーで、`docker` のコマンドが打てることが前提である。

### 2.1 ボリュームと収集コンテナを用意する（PC で 1 回）

```bash
docker volume create nd-relay
docker run -d --name nd-relay-collector --restart unless-stopped --network none \
  -v nd-relay:/nd-relay node:24-alpine \
  sh -c 'chmod 1777 /nd-relay && mkdir -p /opt/nd-runtime && exec sleep infinity'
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
    command: ["sh", "-c", "chmod 1777 /nd-relay && mkdir -p /opt/nd-runtime && exec sleep infinity"]
volumes:
  nd-relay:
    external: true
```

起動のときに作る `/opt/nd-runtime` は、nd ランタイムが収集用のファイルを `docker cp` で置く場所である（`docker cp` は置き先の親ディレクトリを作らない）。nd ランタイムも置く前にこのディレクトリを作るが、起動の例でも作っておく。

収集コンテナの名前は `nd-relay-collector` にする。別の名前にするときは、nd ランタイムの環境変数 `ND_RUNTIME_COLLECTOR` にその名前を入れる。

nd ランタイムは、収集コンテナへ次のコマンドだけを打つ。どれも nd ランタイムを入れた OS ユーザーの `docker` の設定（context）で打つ。

| いつ | コマンド |
| --- | --- |
| 送る回ごと（見ている人がいる間は 2 秒、いない間は 60 秒ごと） | `docker inspect --format '{{.State.Running}}' nd-relay-collector` で動いているかを見て、`docker exec -i nd-relay-collector node /opt/nd-runtime/nd-runtime-<SHA-256 の先頭 12 字>.mjs collect` を 1 回打つ。開発コンテナの数によらず 1 回である |
| 収集用のファイルが収集コンテナに無いとき | `docker exec nd-relay-collector mkdir -p /opt/nd-runtime` の後に `docker cp` で入れる |
| ハートビートの回（60 秒ごと） | `docker ps -a --no-trunc` で、開発コンテナが動いているか・止まっているか・消えたかを見る |
| 1 日に 1 回 | 3. の後片付け |

収集コンテナが無い・止まっている・`docker` を使えない間も、PC で直に動く会話は送り続ける。収集コンテナが戻ると、開発コンテナの会話は送れなかった位置から続きを送る。開発コンテナで新しく始めたセッションは、見つけた次の回から読むので、その最初の発言だけは 1 回分遅れることがある。

### 2.2 開発コンテナの定義に数行を足す（コンテナごと）

開発コンテナに `nd-relay` を `/nd-relay` へマウントさせ、作った後に設置の手順を 1 回打たせる。別のボリュームを使うコンテナの会話は集めない。

すでに使っている開発コンテナでは、定義に行を足しても、すぐに作り直さない。マウントを足すとコンテナが作り直され、コンテナの中だけにある会話ログは消える。先に「2.4 会話ログを退避してから作り直す」を読み、その順で進める。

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

次の中身を、開発コンテナの定義の隣（例: `.devcontainer/nd-relay-container-setup.sh`）に置く。設定の「自分のマシン」の画面（R19）の「マシンを登録」のダイアログにも同じ中身が出る。2 回目からは、最初に作ったコンテナの ID をそのまま使う。

```sh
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

# Docker がこのコンテナに付けた ID と表示の名前を残す（後片付けと、画面の置き場の見出しに使う）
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
    echo "会話ログを $old から写しました（$old は消していません）"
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
# ~/.claude/projects へのリンクを持つアカウントは、上のリンクをたどってボリュームに着くので触らない
for acct in "$HOME"/.claude/ndf/accounts/*/; do
  [ -d "$acct" ] || continue
  a=$(printf '%s' "$(basename "$acct")" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.-' '-' | cut -c1-64)
  p="${acct}projects"
  [ -d "$p" ] && [ ! -L "$p" ] || continue
  mkdir -p "$dir/accounts/$a/projects"
  cp -a "$p/." "$dir/accounts/$a/projects/"
  mv "$p" "$p.before-nd-relay.$(date +%Y%m%d%H%M%S)"
  ln -sfn "$dir/accounts/$a/projects" "$p"
  echo "アカウント $a の会話ログをボリュームへ写しました（元は $p.before-nd-relay.<日時> に残しています）"
done
echo "コンテナの ID: $id"
```

コンテナの中で `~/.claude/projects` にすでに会話ログがあるときは、この手順がボリュームへ写してから、`~/.claude/projects` をボリュームへのリンクに置き換える。写している間に Claude Code が会話ログへ書き足すと、その分は写し先に入らない。そのため、Claude Code をすべて止めてから打つ。

`~/.claude/projects` が別の場所へのシンボリックリンクのときは、そのリンク先の会話ログを写してから、リンクをボリュームへ向け直す。元のリンク先は消さない。同じコンテナで手順をもう一度打ったときは、すでにボリュームを指しているので何もしない。

NDF の relay のアカウントが、アカウントだけの `projects`（`~/.claude/ndf/accounts/<アカウント>/projects` の実のディレクトリ）を持つときは、手順がそれも `/nd-relay/<コンテナの ID>/accounts/<アカウント>/projects/` へ写してリンクに置き換える。設置の後に足したアカウントがあれば、この手順をもう一度打つ。`nd-runtime status` に `outside_volume` の理由が出たら、Claude Code を止めてからこの手順をもう一度打つ。

### 2.4 会話ログを退避してから作り直す

開発コンテナを作り直すと、`~/.claude` をボリュームなどに置いていない限り、会話ログは元のコンテナと一緒に消える。設置の手順は新しいコンテナの中で動くので、消えた会話ログは写せない。そのため、作り直す前に会話ログを PC へ退避し、作り直した後に戻す。

退避と復元には、次の `nd-relay-logs.sh` を使う。設置の手順（`nd-relay-container-setup.sh`）と同じディレクトリに置く。対象は、`~/.claude/projects` と、NDF の relay のアカウントだけが持つ `projects` である。

```sh
#!/bin/sh
# 開発コンテナを作り直すときに、コンテナの中の会話ログを退避して戻す。
#   save    作り直す前に、会話ログを tar にして標準出力へ書き出す
#   restore 作り直した後に、標準入力の tar を元の場所へ戻す
set -eu

case "${1:-}" in
save)
  set --
  if cd "$HOME/.claude" 2>/dev/null; then
    # 末尾の /. は、projects がリンクのときにリンク先の中身を入れるため
    if [ -d projects ]; then set -- projects/.; fi
    main=$(readlink -f projects || true)
    for p in ndf/accounts/*/projects; do
      [ -d "$p" ] || continue
      # ~/.claude/projects へのリンクなら、上で入れた会話ログと同じなので入れない
      [ "$(readlink -f "$p")" != "$main" ] || continue
      set -- "$@" "$p/."
    done
  fi
  # ユーザーの指定を誤ると別のホームを見るので、会話ログが 1 つも無いときは空の控えを作らずに止める
  if [ $# -eq 0 ] || [ -z "$(find "$@" -name '*.jsonl' | head -n 1)" ]; then
    echo "$HOME/.claude に会話ログがありません。Claude Code を動かすユーザーで打っているかを確認してください" >&2
    exit 1
  fi
  tar -cf - "$@"
  ;;
restore)
  mkdir -p "$HOME/.claude"
  cd "$HOME/.claude"
  tar -xf -
  ;;
*)
  echo "save か restore を付けてください" >&2
  exit 2
  ;;
esac
```

次の順で進める。初めて作る開発コンテナには会話ログが無いので、devcontainer.json の場合は手順 2 と 4 を省く。

1. そのコンテナで動いている Claude Code をすべて止める
2. 会話ログを PC へ退避する
3. 2.2 の行を足した定義で、開発コンテナを作り直す
4. 会話ログを戻し、設置の手順を打つ
5. 2.5 のとおりに hook を入れ直し、開発コンテナの中で Claude Code を起動し直す
6. 画面で以前の会話が読めることを確認する。確認し終えたら、PC に残った控え（`~/nd-relay-logs-dev.tar`）と、設置の手順が出したコンテナの中の控え（`~/.claude/projects.before-nd-relay.<日時>`）を消してよい

控えには会話の中身が入っている。リポジトリに入らないように PC のホームに置き、自分だけが読める権限で作る。

#### devcontainer.json の場合

コマンドは、2 つの手順のファイルを置いたディレクトリで、PC から打つ。`dev` は `docker ps` に出る開発コンテナの名前に、`vscode` は Claude Code を動かすユーザーに置き換える。

手順 2 では、動いている元のコンテナに対して次を打つ。「退避しました」と出るまでは作り直さない。

```bash
(
  set -eu
  umask 077
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  if [ -e "$backup" ]; then
    echo "前回の控え $backup が残っています。会話ログを戻し終えていれば消し、まだなら別の名前に変えて残してから、打ち直してください" >&2
    exit 1
  fi
  docker exec --user vscode dev sh -c "$logs" sh save > "$backup.part"
  tar -tf "$backup.part" > /dev/null
  mv "$backup.part" "$backup"
  echo "会話ログを $backup に退避しました。開発コンテナを作り直せます"
)
```

手順 3 で作り直すと、`postCreateCommand` が設置の手順を 1 回打つ。手順 4 では、Claude Code を起動する前に次を打つ。戻した会話ログをボリュームへ写すために、設置の手順ももう一度打つ。作り直しでコンテナの名前が変わったときは、`dev` を新しい名前にする。

```bash
(
  set -eu
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  docker exec -i --user vscode dev sh -c "$logs" sh restore < "$backup"
  docker exec -i --user vscode dev sh -s < nd-relay-container-setup.sh
  echo "会話ログを戻しました。控えは $backup にあります"
)
```

#### compose の場合

次のコマンドが、手順 2 から 4 までを続けて行い、最後にコンテナの中で新しいシェルを開く。compose のファイルと 2 つの手順のファイルを同じディレクトリに置き、PC でそのディレクトリから打つ。`dev` は開発コンテナのサービスの名前に置き換える。

```bash
(
  set -eu
  umask 077
  backup="$HOME/nd-relay-logs-dev.tar"
  logs=$(cat nd-relay-logs.sh)
  if [ -e "$backup" ]; then
    echo "前回の控え $backup が残っています。会話ログを戻し終えていれば消し、まだなら別の名前に変えて残してから、打ち直してください" >&2
    exit 1
  fi
  old=$(docker compose ps -aq dev)
  if [ -n "$old" ]; then
    docker compose start dev
    docker compose exec -T dev sh -c "$logs" sh save < /dev/null > "$backup.part"
    tar -tf "$backup.part" > /dev/null
    mv "$backup.part" "$backup"
  fi
  docker compose up -d dev
  if [ -n "$old" ]; then
    docker compose exec -T dev sh -c "$logs" sh restore < "$backup"
    echo "会話ログを戻しました。控えは $backup にあります"
  fi
  docker compose exec -T dev sh -s < nd-relay-container-setup.sh
  docker compose exec dev bash
)
```

途中で失敗すると、その後のコマンドは打たずに止まる。退避できなければ、コンテナは作り直さない。元のコンテナが無いときは、退避と復元を飛ばす。Claude Code を動かすユーザーがサービスの既定のユーザーと違うときは、すべての `docker compose exec` に `--user <ユーザー>` を足す。

続けて 2.5 のとおりに hook を入れ、開いたシェルから `claude` を起動する。

#### 途中で止まったとき

| 起きること | すること |
| --- | --- |
| 「会話ログがありません」と出る | Claude Code を動かすユーザーを指定しているかを確認する。そのコンテナで Claude Code を使ったことがなく、残すファイルも無いなら、退避は要らない。compose の場合は `docker compose rm -sf dev` で元のコンテナを消してから打ち直す |
| 「前回の控えが残っています」と出る | 前回の会話ログを戻し終えていれば控えを消す。まだなら、控えの名前を変えて残してから打ち直す |
| 作り直した後に、復元か設置で失敗した | 控えは PC に残っている。compose の場合は、次の 2 行で復元と設置だけをやり直す。控えの名前を変えたときは、その名前を指定する。devcontainer.json の場合は、手順 4 のコマンドをもう一度打つ |

```bash
docker compose exec -T dev sh -c "$(cat nd-relay-logs.sh)" sh restore < "$HOME/nd-relay-logs-dev.tar"
docker compose exec -T dev sh -s < nd-relay-container-setup.sh
```

### 2.5 開発コンテナの Claude Code に hook を入れる

設置の手順を打った後に、nd ランタイムのファイルを置いたディレクトリで、PC から次を打つ。`dev` は開発コンテナの名前に、`vscode` は Claude Code を動かすユーザーに置き換える。開発コンテナの中に Node.js 24 が要る。

```bash
docker cp nd-runtime.mjs dev:/tmp/nd-runtime.mjs
docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install
```

hook が呼ぶファイルは、コンテナの中の状態ディレクトリに写る。コンテナを作り直したときと、nd ランタイムを更新したときは、もう一度打つ。開発コンテナの中では `install` と `register` を打たない。

### 2.6 集まっているかを確認する

1. 開発コンテナの中で `claude` を起動する
2. 設定の「自分のマシン」の画面（R19）で、そのマシンの「コンテナ」にコンテナの ID が出ることを見る
3. 「オーガナイザー」の画面（R2。ナビゲーションの「オーガナイザー」で開く）の「手元のマシン」で、マシンの下にそのコンテナの段が出て、その下に会話が出ることを見る

画面に出ないときは、PC で `docker exec nd-relay-collector ls /nd-relay` を打ち、そのコンテナの ID のディレクトリがあるかを見る。ディレクトリがあり、その下の `sessions/` にセッションファイルがあれば、設置は済んでいる。

## 3. コンテナを消したとき

開発コンテナを消すと、`/nd-relay/<コンテナの ID>/` がボリュームに残る。nd ランタイムは 1 日に 1 回、次の 2 つをどちらも満たすディレクトリを、収集コンテナを通して消す。

- `container.json` に書かれた Docker のコンテナが、もう無い（`docker ps -a` に出ない）
- ディレクトリの中のどのファイルも、最後に書かれてから 30 日を過ぎている

`container.json` が無いディレクトリ（設置の手順が Docker のコンテナの ID を読めなかったもの）は消さない。PC で直に動く会話ログ（`~/.claude/projects/`）と、PC の共有ディレクトリは消さない。すぐに消したいときは、コンテナの ID を確認してから `docker exec nd-relay-collector rm -rf /nd-relay/<コンテナの ID>` を打つ。

## 4. 状態を確認する・送るのを止める

### 状態を確認する（`nd-runtime status`）

画面に会話が出ないときは、PC で次を打つ。

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" status
```

状態ディレクトリは、Linux・WSL2 は `~/.local/state/nd-runtime/`（`XDG_STATE_HOME` を設定していればその下の `nd-runtime/`）、macOS は `~/Library/Application Support/nd-runtime/` である。出るものは次のとおり。`--json` を付けると同じ中身を JSON で出す。会話の中身と token は出さない。nd ランタイムが動いていないときは、セッションと収集コンテナを出さず、常駐サービスの確認の仕方と、分かれば止まった理由を出す。

| 出る項目 | 中身 |
| --- | --- |
| 登録 | マシンの ID・接続先・最後に受けたマシンの状態・キーの保存先 |
| 常駐 | nd ランタイムが動いているか・版 |
| 一時停止・版・量の上限 | 一時停止中か、更新が要るか（必要な版）、量の上限で待っているか（上限の種類と再開の時刻） |
| 会話の送信 | `register` で「続けない」を選んだときは、会話を送らないことと直し方 |
| 送った時刻 | 最後に送った時刻と、最後にサービスが受けた時刻 |
| セッション | 置き場（ホストかコンテナ）ごとに、会話の ID・名前（作業フォルダの名前）・役割と、「送っている」「送らない（ND_RUNTIME_NO_RELAY）」「読めない（理由）」 |
| 収集コンテナ | 状態と、集めているコンテナ（ID・名前・状態（動いている・止まっている・消えた）・最後に変わった時刻） |
| ndf run の進み具合 | `--run-repo` で足したリポジトリごとに、送る件数と、送らない理由。「知らない status_version」「形が違う」と出るときは nd ランタイムを更新し、「ndf が見つからない」「ndf が古く」と出るときは NDF 12.2.2 以降を入れて `install` を打ち直す（1.5） |
| 画面から流すことを許したリポジトリ | `--lane-repo` で許したリポジトリの名前・場所・同時の数と、今は流せない理由（1.1） |
| ログ | ログの置き場 |

読めない理由の主なものは次のとおり。

| 理由 | 意味と対処 |
| --- | --- |
| `config_dir_not_allowed` | セッションの設定のディレクトリが、nd ランタイムの読む範囲の外にある。正しい場所なら `install --config-dir <パス>` で足す |
| `outside_projects`・`symlink`・`not_jsonl` | セッションファイルの会話ログのパスが置き場の外か、リンクか、`.jsonl` でない |
| `outside_volume` | 開発コンテナの会話ログがボリュームの外にある。そのコンテナで Claude Code を止めて、2.3 の設置の手順をもう一度打つ |
| `container_mismatch` | セッションファイルのコンテナの ID が置き場と違う |
| `read_error` | セッションファイルか会話ログを読めないか、セッションファイルの形が違う |
| `unreadable` | 開発コンテナのディレクトリかセッションファイルを読めない（権限・消している途中・形の違い）。ほかのコンテナは読み続ける |
| `rejected_path` | 開発コンテナのセッションファイルが、置き場と違うコンテナの ID を指している |

開発コンテナの読めない分は、会話の ID が分からないときに「（ID なし）」と出る。

### ログ

nd ランタイムのログは、状態ディレクトリの `logs/` に日付ごとのファイル（`nd-runtime-<日付>.log`）で残る。7 日を過ぎたファイルを消し、合計が 10 MB を超えたら古いファイルから消す。会話の中身・token・会話ログのパスはログに書かない。

### 1 つの会話だけ送らない（`ND_RUNTIME_NO_RELAY`）

秘密を扱う作業などで、ある会話を画面へ送りたくないときは、環境変数 `ND_RUNTIME_NO_RELAY` を付けて Claude Code を起動する。

```bash
ND_RUNTIME_NO_RELAY=1 claude
```

この会話は、中身も、会話があることも送らない。画面には出ず、`nd-runtime status` に「送らない（ND_RUNTIME_NO_RELAY）」と出る。`--resume` で続けるときも、毎回付ける。付けずに続けると、それまでの分も含めて送る。

### PC の全体で送るのを止める（`pause`・`resume`）

```bash
node "<状態ディレクトリ>/nd-runtime.mjs" pause    # 止める
node "<状態ディレクトリ>/nd-runtime.mjs" resume   # 再開する
```

止めている間、nd ランタイムは会話を送らず、収集コンテナも読まず、マシンが動いていることだけを送る。画面のマシンには「一時停止中」が出る。止める前に受けた会話は一覧に出し続け、読める。止めている間に始めたセッションは出ない。再開したとき、止めている間に書かれた会話は送らず、画面には「この間は送るのを止めていました」の 1 行が出る。止める直前に書かれ、まだ送っていなかった会話（多くて 1 分の分）も送らない。nd ランタイムが動いていない間に打っても同じで、次に起きたときに止めていた分を除いて送る。

再開の後に、止めていた間の会話を `--resume` で続けると、nd ランタイムは送り終えた所の続きから送る。このときも止めていた間の分は送らず、画面には「この間は送るのを止めていました」の 1 行が出る。止めている間に終わった会話を続けたときも同じである。

止めている間に始めて終えた会話も、開き直したときに送らない。nd ランタイムが動いていなかった間の会話と、開発コンテナの中の会話も同じである。nd ランタイムは再開した後、会話ログのファイルの時刻を見て、止めた後に書かれたものを探す。その会話ログを一度も送ったことがなければ、止める前に書かれた分も含めて、再開するまでの会話をすべて送らない。

#### 「一時停止の記録を読めないので、送るのを止めています」と出たとき

**`status` が表示した記録のファイル（`pause-log.json`）を消さない。** 消すと、nd ランタイムはすぐに送るのを再開し、止めていた間の会話も送ることがある。セッションを終了しておいても防げない。

記録のファイルが壊れている間、nd ランタイムは会話を送らない。次の順で再開する。nd ランタイムの常駐サービスは止めなくてよい。

1. `resume` を打つ。壊れた記録は、新しい記録に置き換わる
2. 「再開しました。一時停止の記録が壊れていたので、これまでに書かれてまだ送っていない会話は送りません」と出ることを確認する
3. `status` で「一時停止: していません」と出ることを確認する

いつから止めていたかが分からないので、`resume` を打つまでに書かれ、まだ送っていなかった会話は、終了したセッションの分も含めてすべて送らない。画面で読めないままになるが、会話ログは手元に残る。

`resume` で「一時停止の記録を読めません」と出たときは、ファイルを読む権限が無い。nd ランタイムを入れた OS ユーザーが読み書きできるようにしてから、`resume` を打ち直す。

## 5. nd ランタイムを更新する

サービスが受ける nd ランタイムの版より古いと、nd ランタイムは送るのを止め、画面（設定の「自分のマシン」と「オーガナイザー」のマシン）と `nd-runtime status` に「nd ランタイムを更新してください」が出る。止まった nd ランタイムは自分では起き直さない。次の順で更新する。

1. 設定の「自分のマシン」の画面（R19）の「マシンを登録」を開き、手順 (1) の nd ランタイムのファイル（`nd-runtime.mjs`）を取り、SHA-256 を照合する
2. 取ったファイルで `node nd-runtime.mjs install` を打つ。tmux が要る（無ければ入れ方が出て止まる。1.1）。状態ディレクトリの写しを置き換え、更新の印を消し、常駐サービスを起こし直す。登録と端末キーはそのまま使うので、`init` と `register` は打たない
3. `nd-runtime status` で、送っていることを確認する

収集コンテナの中の収集用のファイルは、nd ランタイムが新しい版を自分で入れ直すので、手で入れ直さない。

## 6. 利用者を消すとき（運用の人）

利用者を消すと、その人のマシンの登録を解除し、手元の会話を消す必要がある。利用者を消す操作（[退会と削除の課題 #131](https://github.com/devbasex/nd-factory/issues/131)）は、まだ無い。#131 の前に利用者を消すときは、運用の人が、テーブル `local` に利用者の削除待ちの行を 1 つ書く。定期ジョブ（10 分ごと）がこの行を拾い、その人のマシンを登録解除し、手元の会話を消した後に、その人のマシンの行と削除待ちの行を消す。

**消した会話とマシンの行は元に戻せない。** 打つ前に、利用者の ID とテーブルの名前を確認する。この行が消すのは手元のマシンと手元の会話だけで、利用者のアカウントは消さない。

1. 消す利用者の ID（`usr_` で始まる値）を確認する
2. 次を打つ。`<利用者の ID>` は 1. の値、テーブルの名前は `<prefix>-<environment>-local`（設置の設定の接頭辞と環境の名前）である

```bash
USER_ID='<利用者の ID>'
aws dynamodb put-item --profile <profile の名前> \
  --table-name <prefix>-<environment>-local \
  --condition-expression 'attribute_not_exists(pk)' \
  --item "$(cat <<JSON
{
  "pk": {"S": "USER#${USER_ID}"},
  "sk": {"S": "PURGE_USER"},
  "schema_version": {"N": "1"},
  "incarnation": {"S": "$(node -e 'console.log(crypto.randomUUID())')"},
  "user_id": {"S": "${USER_ID}"},
  "requested_at": {"S": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"},
  "purge_pending": {"S": "1"}
}
JSON
)"
```

`ConditionalCheckFailedException` が出たときは、行はすでにある（定期ジョブが消している途中か、次の回を待っている）。打ち直さない。

3. 次の定期ジョブの回の後に、行が消えたことを確認する。次のコマンドが何も出さなければ、消し終えている

```bash
aws dynamodb get-item --profile <profile の名前> \
  --table-name <prefix>-<environment>-local \
  --consistent-read \
  --key "{\"pk\": {\"S\": \"USER#${USER_ID}\"}, \"sk\": {\"S\": \"PURGE_USER\"}}"
```

会話が多いと、数回に分けて消す。依頼から 24 時間を超えても行が残るときは、定期ジョブの関数が error のログ「依頼から 24 時間を超えても削除が終わらない利用者がいる」を出すので、ログの `failures` を確認する。

## うまくいかないとき

| 画面に出ること・起きること | 確認すること |
| --- | --- |
| 「コンテナの中の会話を集められません（収集コンテナが動いていません）」 | `docker ps --filter name=nd-relay-collector` で動いているか。止まっていれば `docker start nd-relay-collector` |
| 「コンテナの中の会話を集められません（Docker を使えません）」 | nd ランタイムを入れた OS ユーザーで `docker ps` が打てるか。Docker Desktop が起きているか |
| 「オーガナイザー」の画面（R2）の「手元のマシン」に、コンテナの段が出ない | そのコンテナが `nd-relay` を `/nd-relay` にマウントしているか（`docker inspect <コンテナ>` の `Mounts`）。設置の手順を打ったか。2.5 の hook を入れた後に会話を始めたか |
| 設置の手順が「マウントされていません」で止まる | 開発コンテナの定義に 2.2 の数行を足して、コンテナを作り直したか。作り直す前に、2.4 の手順で会話ログを退避する |
| 画面にあるはずのセッションが出ない | `nd-runtime status` で、そのセッションが「読めない」ならその理由（4. の表）。「送らない（ND_RUNTIME_NO_RELAY）」なら起動のときの環境変数。一覧に無ければ、hook を入れた後に始めた会話か。一時停止中なら `resume` |
| 「nd ランタイムを更新してください」 | 5. の手順で更新する |
| 「送る量の上限に達しています」 | しばらく待つ（会話は手元に残り、上限が戻ると続きから届く）。続くときは、長い出力を繰り返すセッションが無いかを `nd-runtime status` で見る。上限の値は設置した人が設置の設定で変えられる |

Secure Enclave を使えないとき・TPM の権限の対処は、端末キーを作る `init` の実装のときにこの文書へ足す。systemd の linger などの常駐サービスの対処は、「1.4 OS ごとの対処」にある。
