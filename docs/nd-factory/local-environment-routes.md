# ほかの端末から開く道: 手元にあるもので、簡単な順に試す

所有PC で動く [ローカル検証環境](local-environment.md) のアプリを、別の PC とスマートフォンから開く設計である。手元の端末にすでにあるもので済む道から順に試すので、多くの人は新しいソフトを入れずに開ける。別の PC では SSH のポートフォワードが最初で、押すだけにしたい人は小さな補助プログラムを足せる。[PR #2873](https://github.com/devbasex/nd-factory/pull/2873) で承認済みである。今あるのは、試す順と SSH のコマンドを出す [`nd-app open`](detail/local-environments.md#ほかの端末への案内) と、手元の番号を替えても通す受付と、[受付に届いた番号](detail/local-environments.md#開けたかの見分け)を返す API と、API の頼みで [Tailscale の `serve`](detail/local-environments.md#tailscale-の-serve) を張る・外す処理である。フロントの案内と補助プログラムはまだ作っていないので、フロントからは `serve` を始められない。

nd-factory が回す開発（B）のための機能である。Issue は [#2857](https://github.com/devbasex/nd-factory/issues/2857)、見た目は [モック](mock/local-environment/README.md) にある。検証環境の置き場・寿命・受付と、脅威と守りの表は [ローカル検証環境](local-environment.md) が持つ。

「別の PC」は、フロントを開いている、所有PC でない PC を指す。

## ほかの端末から開く道の比べ

検証環境は、どの道でも所有PC の `127.0.0.1` だけに出し、[受付](local-environment.md#守り) の合言葉で守る。インターネットにも LAN にも直には出さない。

| 道 | 要るもの | 手間 | 開けるもの | 守り | 判断 |
| --- | --- | --- | --- | --- | --- |
| 別の PC からの SSH のポートフォワード（`ssh -N -L`） | 所有PC へ SSH で入れること。同じ LAN・会社の VPN・踏み台（`ProxyJump`）越しでもよい。クライアントは macOS に初めからある。Windows に無ければ [WSL の中の `ssh`](#windows-で-ssh-を使う手段) でもよい | コマンド 1 行 | すべて（[試作](#ssh-の転送の試作)） | SSH の鍵と暗号化。所有PC は `127.0.0.1` だけ、別の PC は `127.0.0.1` と `::1` だけで待つ | **PC の 1 番目** |
| VS Code などの[リモート接続のポートの転送](https://code.visualstudio.com/docs/remote/ssh) | VS Code で所有PC につないでいること。中身は SSH | 「ポートの転送」に番号を入れる | SSH と同じ見込み（試していない） | SSH と同じ | 1 番目の別の打ち方として、手順に 1 行だけ添える |
| すでに入っている Tailscale の `serve` | 両方の端末に Tailscale が入り、同じアカウントでログインしていること | 押すだけ | すべて（[試作](local-environment.md#開く道の比べ)） | 本人の tailnet だけ。両端で暗号化 | **PC の 2 番目、スマートフォンの 1 番目** |
| 所有PC の SSH を新しく有効にする | 所有PC の管理者の権限 | OS の設定を 1 回。後は 1 番目と同じ | すべて | **LAN から入れる口が増える** | **PC の 3 番目**。本人が選んだときだけ |
| Tailscale を新しく入れる | 両方の端末へのインストールとログイン | 端末ごとに 1 回 | すべて | 2 番目と同じ | **最後** |
| 所有PC の側からの SSH の逆向きの転送（`ssh -R`） | 別の PC の側で SSH のサーバーが動いていること | 所有PC でコマンド 1 行 | すべて（試作で開けた） | 別の PC に入れる口が増える | 順に入れない。開く側の PC でサーバーを動かしている人は少なく、所有PC から別の PC への鍵も要る |
| 拡張機能だけの道 | nd-factory の拡張機能 | 無し | HTTP だけ。[ストリーミングと WebSocket は動かない](#拡張機能だけの道を使わない理由) | 中継で暗号化 | 使わない |
| [VS Code の転送](https://code.visualstudio.com/docs/debugtest/port-forwarding)（SSH を使わないもの）・[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)・[ngrok](https://ngrok.com/pricing) | それぞれのアカウント | コマンド 1 行 | 調べていない | **インターネットに入口ができる**。守りが設定 1 つに掛かる | 採らない |
| WebRTC で直につなぐ | 新しい作り | — | 拡張機能だけの道と同じ | — | 採らない。運ぶ道が速くなるだけで、ブラウザーの中で要求を受ける所の制限は同じである |

## 試す順

**手元にあるもので済む道を先に、入れるものや入口が増える道を後にする。** スマートフォンの順は [スマートフォンから](#スマートフォンから) にある。

| 順 | 別の PC での道 | 使えるとき | この位置にする理由 |
| --- | --- | --- | --- |
| 1 | SSH のポートフォワード | 所有PC へ SSH で入れる | 入れるものも設定も無い。nd-factory の外のサービスも通らない |
| 2 | Tailscale の `serve` | 両方の端末に入っている | 入れるものは無いが、初めは PC の名前が[公開の台帳に載る](#tailscale-の決まり)。載ると取り消せないので、SSH の後にする |
| 3 | 所有PC の SSH を有効にして 1 へ | 同じ LAN か VPN にいて、SSH が切ってある | ソフトもアカウントも増えない。入れる口が増えるので、そのことを出し、本人が選んだときだけ進む |
| 4 | Tailscale を入れて 2 へ | どれも使えない | 両方の端末にソフトとログインが要る |

**フロントは、道を 1 つずつ出す。** 選ばせる一覧は出さない。どれが使えるかを、開く前に見分けられる人は少ないためである。

- 出すのは、値を埋めたコマンドか手順と、「開く」と「開けなかった・使えない」の 2 つのボタンである。「開けなかった」を押すと次の道へ進む。最後まで開けなければ、所有PC で開くか、AI に表示を撮ってもらえることを出す
- **開けたかは、受付に要求が届いたかで見分ける。** 開く URL に、押すたびに替わる番号を付ける。nd ランタイムは受付の記録でその番号を見て、届いたことをフロントに返す。20 秒届かなければ、フロントは「まだ届いていません」と出し、次の道を勧める。試作で、受付の記録に番号だけが残り、合言葉は伏せられた。フロントから手元のポートを試しに読む案は、Chrome が[許可の窓を出す](https://developer.chrome.com/blog/local-network-access)ので採らない
- **開けた道は、端末ごとに覚える。** 置き場はそのブラウザーの中で、所有PC ごとに 1 つ持つ。次からはその道を先に出し、だめなら残りを上の順で出す。Tailscale と補助プログラムの道なら、何も出さずに開く
- **SSH で入れるかは、コマンドを打って確かめてもらう。** フロントからは調べられない。先に別の確かめをさせず、転送のコマンドをそのまま打ってもらうと、確かめと開く準備が 1 回で済む

| ターミナルに出たもの | 意味 | 次にすること |
| --- | --- | --- |
| 何も出ずに待ったまま | つながった | 「つながったので、開く」を押す |
| `Are you sure you want to continue connecting` | 初めてつなぐ | 出た指紋を、所有PC の `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` の値（Windows は `C:\ProgramData\ssh\` の下の同じ名前のファイル）と比べ、同じなら `yes` |
| `ssh` が見つからない（Windows） | SSH のクライアントが入っていない | 「「ssh が見つからない」と出た」を押し、[WSL を通すコマンド](#windows-で-ssh-を使う手段)に替える |
| `Address already in use` | [手元のポート](#ポートがぶつかったとき)が使われている | 「「Address already in use」と出た」を押し、替わったコマンドを打つ |
| `Connection refused` | SSH が切ってある | 「開けなかった」。3 番目の道で有効にできる |
| `timed out`・`Could not resolve hostname` | 同じネットワークにいないか、名前が違う | 会社の VPN につなぐ。だめなら「開けなかった」 |
| `Permission denied` | 利用者名か鍵が違う | 宛先を直す。だめなら「開けなかった」 |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | 前と違う PC につながっている | つながない。所有PC を入れ直した覚えがあるときだけ、古い鍵を消す |

**AI が会話で案内するときも、同じ順にする。** 順と SSH のコマンドの元は `packages/contracts/src/local-env-routes.ts` に 1 つだけ持ち、フロントと `nd-app open` が同じものを読む。文言はそれぞれが持つ。フロントは日本語と英語を翻訳のファイルから出し、`nd-app open` は AI に次の一手を伝えるので、同じ文にならないためである。AI は、まずフロントの「アプリを開く」を勧める。覚えた道はブラウザーにだけあるためである。SSH の宛先は会話に書かせず、コマンドの `<宛先>` を本人に埋めてもらう。

## SSH のポートフォワード

別の PC で、次の 1 行を打つ。macOS・Windows・Linux で同じ形にする。試したのは Linux だけである。Windows に `ssh` が無いときは、[WSL を通す形](#windows-で-ssh-を使う手段)に替える。

```bash
ssh -N -S none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -L 127.0.0.1:18081:127.0.0.1:18081 -L "[::1]:18081:127.0.0.1:18081" taro@macbook.local
```

| 書き方 | 付けないとどうなるか（どれも試作で起きた） |
| --- | --- |
| `-L` の頭の `127.0.0.1` | 本人の SSH の設定に `GatewayPorts yes` があると、すべてのアドレスで待ち、同じ LAN のほかの PC から受付まで届いた。書けば、設定があっても `127.0.0.1` だけで待つ |
| 2 つ目の `-L`（`[::1]`） | Chrome は `<名前>.localhost` を IPv6 の `::1` から開く。ほかのプログラムが `::1` の同じ番号で待っていると、転送は成功と出るのに、そのプログラムが開き、**合言葉も渡った** |
| `ExitOnForwardFailure=yes` | ポートが使われていても SSH は動き続け、開くとほかのプログラムが出た |
| `ServerAliveInterval=15` | ネットワークを切って 80 秒たっても、転送のコマンドは動いているように見えた |
| `-S none` | SSH の接続を使い回す設定（`ControlMaster`）があると、コマンドはすぐ終わり、転送だけが裏に残った |

### 宛先

**宛先（利用者名と PC の名前）は、nd-factory のサーバーに送らない。** 社内の PC の名前や本名が入ることがあり、つなぎ方も端末ごとに違うためである。端末ごとに 1 回入れる手間は残る。後からサーバーに置く形へは広げられる。

| 道 | どう得るか | 置き場 | 見える人 |
| --- | --- | --- | --- |
| コマンドを写す | フロントの欄に本人が入れる。分からなければ、所有PC で打つと出るコマンドを添える（macOS と Linux は `echo "$(whoami)@$(hostname)"`、Windows は `"$env:USERNAME@$env:COMPUTERNAME"`）。SSH の設定（`~/.ssh/config`）の名前でもよい | そのブラウザーの中だけ。フロントの「忘れる」で消える | そのブラウザーを使う人 |
| 補助プログラム | 入れるときに、本人がターミナルで入れる | その PC の設定のファイルだけ。フロントにも返さない | その PC の本人と、管理者 |

- 鍵・パスワード・パスフレーズは、どちらの道でも受け取らない。SSH が、本人の `~/.ssh/config` と `ssh-agent` をそのまま使う
- 欄に入れられるのは、英数字と `_`・`.`・`@`・`-` で、`-` では始められない。`-` で始まる宛先は SSH の引数になり、試作では手元で好きなコマンドが動いた。これに当たらない宛先（IPv6 など）は、SSH の設定に名前を付けて使う

### ポートがぶつかったとき

- 手元の同じ番号が使われていれば、SSH は `Address already in use` で終わる。フロントのボタンを押すと、手元の側だけを替えたコマンド（例: `28081` から `18081` へ）を出し、開く URL も同じ番号に替わる
- **番号を替えても開ける。** 受付が調べるのは名前（`Host` のポートより前）で、`Origin` は届いた `Host` と同じかを見る。試作で 18081 を 28081 と 38081 に替え、すべての項目が通った。ほかのサイトからの要求は、替えても 403 だった
- 開く URL を自分の設定に書いているアプリ（ログインの戻り先など）は、番号が違うと戻れない。そのときは、手元で使っている側を止めて同じ番号で開く
- 手元の PC の SSH の設定に、ほかの転送（`LocalForward`）があり、別のターミナルがそれを使っていると、同じエラーで終わる。エラーの番号が 18081 でなければこれに当たる。設定の転送だけを消す引数は、頼んだ転送も消すので使えない（試作）

### 切れたときと、止まった後

検証環境が使う所有PC のポートは、起こし直しても同じ番号にする。合言葉は替わるので、開き直すときは「アプリを開く」を押す。

| 起きたこと | アプリのタブ | フロント | 本人がすること |
| --- | --- | --- | --- |
| ネットワークが切れた | 読み込みが止まる。59 秒で SSH が終わり、その後は「接続が拒否されました」（試作） | コマンドの道では気づけない。補助プログラムなら「SSH の転送が切れました」 | つながったら、コマンドをもう一度打つ。補助プログラムなら「アプリを開く」を押す |
| 所有PC が休んだか、SSH が切られた | 「接続が拒否されました」 | 所有PC がオフラインなら、その旨 | 同じ |
| 検証環境が止まり、転送のコマンドだけが残った | 「接続がリセットされました」（試作）。ターミナルには `Connection refused` | 止まった理由と「動かす」。その下に「転送のコマンドが残っていれば、そのターミナルで Ctrl+C を押すと終わります」（スマートフォンでは「SSH のアプリの転送が残っていれば、アプリで止めてください」） | 続けるなら「動かす」。同じ転送のまま開けた（試作）。終えるなら Ctrl+C |
| 補助プログラムで開いた検証環境が止まった | 同じ | 止まった理由と「動かす」 | 無し。フロントが拡張機能に伝え、SSH も終わる。nd-factory のタブを閉じていたら、アプリのタブを閉じたときに終わる |

残ったコマンドは、その PC の `127.0.0.1` と `::1` で待つだけで、ほかの人には開けない。

### 所有PC の SSH を有効にする

| 所有PC | 手順 |
| --- | --- |
| macOS | 「システム設定」→「一般」→「共有」の「[リモートログイン](https://support.apple.com/guide/mac-help/allow-a-remote-computer-to-access-your-mac-mchlp1066/mac)」をオンにし、アクセスを自分だけにする |
| Windows（WSL2 で nd ランタイムを動かす PC も同じ） | 管理者の PowerShell で [OpenSSH のサーバーを足して起こす](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)。WSL2 の中の SSH は、初めの設定では LAN から届かないので使わない |
| Linux | 配布元の OpenSSH のサーバーを入れて起こす |

有効にする前に、LAN と VPN の中のほかの端末からもログインを試せるようになることを出す。鍵だけでログインできるようにし、使い終わったら切ることを勧める。nd-factory は、この設定を自動では変えない。

## Windows で SSH を使う手段

**Windows に `ssh` があればそれを使い、無ければ、すでに入っている WSL の中の `ssh` を使う。** 新しく足すのは、その後にする。コマンドを写す道と補助プログラムの、どちらも同じ順で試す。

| 順 | 手段 | 要るもの | 手間 | 使われる鍵と設定 | 守り | 判断 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Windows の OpenSSH。無ければ、Git for Windows に入っている `ssh.exe` | [入っていること](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-overview) | 無し | Windows の側の `.ssh` | 待つのは Windows の `127.0.0.1` と `::1` だけ | **使う** |
| 2 | WSL の中の `ssh` | WSL2 と、`ssh` のあるディストリビューションがすでに入っていること | コマンドが替わるだけ | **WSL の側の** `~/.ssh` | 待つのは WSL の中の `127.0.0.1` と `::1`。Windows にも同じ番号の口が開く。[番号のぶつかり](#wsl-の道で分かったこと)は、打つ前に調べる | **使う** |
| 3 | OpenSSH を Windows に足す | [管理者の権限](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse) | OS の設定を 1 回 | Windows の側の `.ssh` | 1 と同じ。足すのはクライアントだけで、外から入る口は増えない | **案内を出す**。本人が足せるときだけ |
| — | SSH の実装を補助プログラムに含める | 補助プログラム | 無し | 自前で読む | 鍵の扱いと脆弱性の対応を、nd-factory が負う | 使わない |

3 つとも使えなければ、[試す順](#試す順) の 2 番目の Tailscale へ進む。WSL を新しく入れることは勧めない。管理者の権限が要り、OpenSSH を足すより大きいためである。

WSL を通すときは、PowerShell で次の 1 行を打つ。

```powershell
if (Get-NetTCPConnection -State Listen -LocalPort 18081 -ErrorAction SilentlyContinue) { "Address already in use" } else { wsl -e ssh -N -S none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -L 127.0.0.1:18081:127.0.0.1:18081 -L "[::1]:18081:127.0.0.1:18081" taro@macbook.local }
```

- 先に、Windows の側で番号が空いているかを調べる。WSL の中の `ssh` は、Windows の側のぶつかりに気づけない（下の表）
- `--` でなく `-e` で起こす。`--` は WSL の中のシェルを通すので、シェルが `zsh` だと `[::1]` をファイル名の型と読み、`no matches found` で終わった（Linux の `zsh` で試した）
- フロントは「鍵と設定は、Windows でなく WSL の中のものを使います」と添える。初めてつなぐときの指紋の確認も、WSL の側でもう一度出る

### WSL の道で分かったこと

**Windows の実機では、まだ動かしていない。** 公式の文書と、公開されている [WSL のコード](https://github.com/microsoft/WSL/tree/0629695b0169b6148a5c7213688db8305aadbc83)（2026-12-24 の版）で調べ、`ssh` を終わらせる作りだけを Linux のコンテナで試した。残りは、[A の最初](#新しい-issue-の受け入れ条件)（コマンド）と B の最初（補助プログラム）に、Windows の実機で確かめる。

| 点 | 分かったこと | 決めたこと | 実機で確かめる時期 |
| --- | --- | --- | --- |
| Windows の Chrome から届くか（NAT。初めの設定） | [`localhostForwarding`](https://learn.microsoft.com/en-us/windows/wsl/wsl-config) は初めからオンで、WSL の中で待つ番号に Windows から届く。コードでは、WSL の側を 1 秒おきに調べ、Windows の `127.0.0.1` と `::1` にだけ同じ番号の口を開く。LAN には開かない | 使う。オフにしている PC では届かないので、次の手段へ進む。WebSocket と大きなファイルも測る。向きの違う通信が互いを待つ作りを[直す提案](https://github.com/microsoft/WSL/pull/41458)が、まだ開いている | A の最初 |
| Windows の Chrome から届くか（mirrored） | [`127.0.0.1` では届き、`::1` では届かない](https://learn.microsoft.com/en-us/windows/wsl/networking)と読める。届かないという[報告](https://github.com/microsoft/WSL/issues/10803)も開いたままである | 使う。Chrome は `::1` で断られると `127.0.0.1` に替える見込み。LAN から開けないことも、一緒に確かめる | A の最初 |
| **Windows の側の同じ番号が使われている** | NAT では、Windows の側で口を開けなくても、その失敗は WSL の中に返らない。`ssh` は成功したように見え、**ほかのプログラムが開いて合言葉が渡りうる** | 起こす前に、Windows の側で番号を調べる。コマンドにも補助プログラムにも入れる。調べた後に別のプログラムが同じ番号で待つ場合は残る | A と B の最初 |
| ディストリビューションの見つけ方 | Docker Desktop だけの PC にあるのは `docker-desktop` で、本人の `ssh` も鍵も無い。`wsl --list` は、出力をプログラムで受けると空になる[版があった](https://github.com/microsoft/WSL/issues/41937) | コマンドは既定のものを使う。補助プログラムは、レジストリの `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss` で名前を読み、`docker-desktop` を除き、既定のものから順に `ssh -V` が動くかを見る。選んだ名前は、入れるときに本人に見せてから設定に書く | B の最初 |
| 鍵・設定・相手の鍵の一覧 | WSL の側のものが使われる。`-e` で起こすとシェルの設定を読まないので、そこで起こした `ssh-agent` には届かない見込み | フロントと入れる手順で伝える。鍵を Windows の側から写さない。`ssh-agent` は、WSL の `~/.ssh/config` の `IdentityAgent` で場所を決めてもらう | B の最初 |
| 会社の VPN | NAT では、[Cisco AnyConnect が経路を替えて届かなくなる](https://learn.microsoft.com/en-us/windows/wsl/troubleshooting)。mirrored は VPN と合いやすいが、合わない製品の一覧もある | WSL の設定は替えさせない。`timed out` なら次の手段へ進む | A の最初。VPN を使える PC が無ければ、A を閉じる前に、使っている人の PC で確かめる |
| 張っている間に WSL が休まないか | 休むのは[使われていないとき](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)で、ディストリビューションは 15 秒、仮想マシンは 60 秒が初めの値である。`wsl.exe` がつながっている間は、使っている扱いになる見込み | 何も足さない。30 分触らずに置いて確かめる。PC の休止の後は切れたものとして扱う | A と B の最初 |
| 終わらせたとき、WSL の中の `ssh` が残らないか | ターミナルの Ctrl+C は届く見込み。プログラムから `wsl.exe` を終わらせると、中のものが[残ることがある](https://github.com/microsoft/WSL/issues/42362)と報告されている | 補助プログラムは、決まった短い `sh` の文で `ssh` を起こし、標準入力が閉じたら `ssh` を終わらせる。Linux では、親を強制で終わらせても残らなかった。この文が無い形では残った | B の最初 |

## Tailscale の決まり

試作ですべて通った。両端で暗号化し、直につながらないときの中継も[中身を読めない](https://tailscale.com/docs/concepts/tailscale-encryption)。[6 人まで無料](https://tailscale.com/pricing)で、クライアントは BSD-3-Clause。nd-factory の AWS の費用は増えない（Value 6）。

| 決まり | 理由 |
| --- | --- |
| 入れるのは本人で、ほかの道で開けなかったときだけ勧める。両方の端末で同じアカウントにログインする | 手元にあるもので開ける人に、手間をかけない |
| nd ランタイムが張るときに打つのは `tailscale serve --bg --https=<ポート> http://127.0.0.1:<ポート>` だけで、止めるときに外す。本人がほかの用で張った `serve` には触れない。**インターネットに公開する `funnel` は使わない** | 開くのは、選んだ検証環境の受付だけになる |
| nd ランタイムは Tailscale のログイン情報を持たない。API の頼みと状態の形にも、入れる項目を置かない | 渡すと、本人のほかの端末にも届く |
| `https` の証明書を使うと、PC の名前が[公開の台帳に載る](https://tailscale.com/docs/how-to/set-up-https-certificates)ことを、始める前に伝える | 名前に本名や会社名が入っていることがある。載ると取り消せない |
| `serve` は、本人がログインして頼むまで始めない。AI ができるのは、開き方の案内までである | 上の公開を、伝えられた本人が決めるため |
| `serve` を始めることだけを、運用のトグル `local_environment.serve`（既定は On）で止められるようにし、トグルを片付けない | 公開の台帳に載ることは取り消せないので、問題が起きたときに、検証環境を止めずに新しい公開だけを止める |

## 拡張機能だけの道を使わない理由

**ストリーミングと WebSocket の要らないアプリに限っても、使わない。** 理由は 2 つある。

- 開発用のサーバー（Next.js・Vite など）は、変更を映すために自分で WebSocket を使う。アプリの側で使わなくても当てはまり、限って使えるアプリがほとんど残らない
- 使えるかどうかを、開く前に本人が見分けられない。開いた後に一部だけが動かないと、アプリの不具合に見える

試作では、`chrome.debugger` の `Fetch` で要求を受け、[エディターの中継](detail/session-editor.md#中継の運び方) で所有PC に渡し、届いた答えを返す形で試した。

| 機能 | 結果 | 足りるか |
| --- | --- | --- |
| HTTP・ログインの Cookie | そのまま動いた。`HttpOnly` も効いた | 足りる |
| WebSocket | 動かない。`Fetch` に要求が来ない。ページの `WebSocket` を差し替えると動いた | 差し替えが要る |
| ストリーミング | **動かない**。[`Fetch.fulfillRequest`](https://chromedevtools.github.io/devtools-protocol/tot/Fetch/#method-fulfillRequest) は答えの全部を 1 回で受けるので、終わるまで 1 件も届かず、終わらないものは 0 件のまま | **足りない** |
| Service Worker | タブだけにつなぐと登録に失敗した。Service Worker にも別につなぐと動いた | 追加の作りが要る |
| 大きなファイル | 10 MB に 7〜15 秒、100 MB に 68 秒。全部がそろうまで表示されない | 小さいものだけ |

`EventSource` と `fetch` も差し替えれば見かけは動く。しかし、差し替えるほど、試しているのがアプリなのか差し替えなのか分からなくなる。

## スマートフォンから

**1 番目は、すでに入っている Tailscale である。** PC と違い SSH を先にしないのは、iPhone にも Android にも SSH のクライアントが初めから無く、アプリを切り替えると転送が止まりうるためである。本物のスマートフォンのブラウザーで動くので、表示の幅・指の操作・キーボードも試せる。

| 順 | 道 | 使えるとき |
| --- | --- | --- |
| 1 | Tailscale の `serve` | 所有PC とスマートフォンの両方に入っている |
| 2 | SSH のアプリでの転送 | ポートを転送できるアプリを、すでに使っている人だけ。新しく入れることは勧めない |
| 3 | Tailscale を入れて 1 へ | 上のどちらも使えない |

| 使えない道 | 理由 |
| --- | --- |
| 補助プログラム・拡張機能だけの道 | スマートフォンの Chrome では、nd-factory の拡張機能が動かない |
| 所有PC の SSH を新しく有効にする | 有効にしても、スマートフォンに SSH のアプリが要る。入口とアプリの両方が増えるより、Tailscale を入れる方が少ない |
| VS Code などの転送・`ssh -R` | スマートフォンで動かないか、スマートフォンの側に SSH のサーバーが要る |
| フロントが中継を受け、別のオリジンの Service Worker がアプリの代わりに答える（[WebContainers](https://webcontainers.io/guides/browser-support) に近い形） | Service Worker が作る答えでは [`Set-Cookie` が効かず](https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_response_header_name)、ログインを作り直すことになる。WebSocket は受けられず、アプリ自身の Service Worker とぶつかる。利用者のアプリを nd-factory のオリジンの近くで動かすことにもなる |
| PC で開いた表示の写しを送る | 見えるのは PC の Chrome の結果で、スマートフォンで試したことにならない。入力の遅れも大きい |

## SSH を張る補助プログラム

**拡張機能は残し、SSH を張るだけの補助プログラムを、入れたい人だけが足す。** 対象は macOS と Windows の、別の PC である。入れると「アプリを開く」を押すだけで開く。入れない人と、会社の決まりで入れられない人は、[コマンドを写す道](#ssh-のポートフォワード) で開ける。

```mermaid
flowchart LR
  F["フロント"] -->|"検証環境のポートだけ"| X["拡張機能"]
  X -->|"Native Messaging<br/>検証環境のポートだけ"| H["補助プログラム"]
  C["その PC の設定<br/>つなぐ先"] --> H
  H -->|"決まった引数で起こす"| S["OS の ssh<br/>Windows では WSL の中の ssh も"]
  S -->|"SSH"| P["所有PC の 127.0.0.1<br/>（受付）"]
```

### 形の比べ

| 案 | 判断 |
| --- | --- |
| コマンドを写して打つ | **残す**。入れるものが無い |
| **拡張機能と補助プログラムを Chrome の [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) でつなぐ** | **採る**。押すだけで開ける。Chrome が要るときだけ起こし、常駐も、命令を待つポートも増えない。つなげる拡張機能は Chrome が ID で絞る |
| 拡張機能をやめ、ネイティブアプリに替える | 採らない。Chrome 136 から、ふだんのプロファイルでは[起動の引数でリモート操作の口を開けない](https://developer.chrome.com/blog/remote-debugging-port)。Chrome 144 からの許可の道は、[つなぐたびに許可の窓が出る](local-browser.md#4-つの案の比較)。AI が Chrome を操作する今の使い方の手数が増える |
| 常駐するアプリが `127.0.0.1` で待つ | 採らない。どのサイトとプログラムからも要求が届くので、断る守りを自前で持つことになる。ページから届かせるには、Chrome の許可の窓も要る |
| 専用の URL の形（`nd-connect://`）で起こす | 採らない。どのサイトからも起こせ、ふつうは開くときに確認の窓が出る。結果を返す道も無く、開けない理由をフロントに出せない |
| nd ランタイムに「接続だけの役」を足す | 採らない。導入・署名・更新は使い回せるが、Windows そのものでは動かず（macOS・Linux・WSL2 だけ）、WSL の無い Windows に届かない。Docker と端末キーを扱う常駐を、開くだけの PC に入れることにもなる。Node.js の同梱と配布物の検証だけを使い回す |
| SSH を使わず、補助プログラムの受けた通信を nd-factory の中継で運ぶ | 採らない。SSH の無い人にも届くが、アプリの通信がすべて nd-factory の AWS を通り、費用が増える（Value 6） |

### 作りと入れ方と更新の比べ

| 作り | 大きさ | 署名と警告 | 判断 |
| --- | --- | --- | --- |
| **1 つの JavaScript のファイルと、公式の Node.js** | Node.js 24 の配布物は macOS で 53 MB、Windows で 38 MB | Node.js の実行ファイルは、Node.js のプロジェクトが署名している。自前の署名が要らない | **採る**。[nd ランタイムの同梱](runtime-split.md#nodejs-の同梱) と同じ形で、言語も TypeScript のままになる（Value 13） |
| Go などの 1 つの実行ファイル | 数 MB の見込み | 自前の署名が要る。無いと、Windows の[スマート アプリ コントロール](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/overview)が、知られていない署名の無いものを止める | 採らない。言語が 1 つ増え、宛先の検査を二重に書く |
| Node.js の SEA・Bun・Deno の 1 つの実行ファイル | 100 MB ほど | 埋め込むと公式の署名が壊れ、署名し直しが要る | 採らない。理由は nd ランタイムと同じ |
| OS に初めからある道具のスクリプト（macOS の `zsh`、Windows の PowerShell） | 数 KB | 実行ファイルは無い。PowerShell は、会社の決まりで止まりやすい | 採らない。同じ守りを 2 つの言語で書くことになる |

| 入れ方 | 署名と公証の費用 | 判断 |
| --- | --- | --- |
| **フロントが出す 1 行のコマンド**。スクリプトの SHA-256 を照合してから動かし、スクリプトが Node.js と本体の SHA-256 を照合する | 無し | **採る**。使う人の数が分かる前に、毎年の費用を負わない |
| ダウンロードして開くインストーラー | macOS の署名と公証は Apple Developer Program の [年 99 USD](https://developer.apple.com/programs/enroll/)。Windows は、例えば Azure の Artifact Signing で [月 9.99 USD](https://azure.microsoft.com/en-us/products/artifact-signing)（日本からは[法人だけ](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart)）。署名しても、評判がたまるまで警告が出うる | 後にする。コマンドを打てない人の求めが出たときに、署名を付けるかを決め直す |

| 更新 | 判断 |
| --- | --- |
| **フロントが古い版に気づき、入れるときと同じ 1 行を出す** | **採る**。補助プログラムは通信を受けず、取りに行く先も持たないので、偽の更新の入口が無い。古い版でも開けるなら止めない |
| 補助プログラムが自分で更新する | 採らない。配布物の検証と戻し方まで持つことになり、SSH を張るだけの小ささを失う。手で更新する手間が多いと分かったら、nd ランタイムの署名の仕組みを使って足す |
| Homebrew・winget | 後にする。どちらも入れている人にしか届かない |

### macOS と Windows での手順

**この表の OS の動きは、公式の文書と Chromium のコードから書いた。実機では 1 行も確かめていない。** [補助プログラムの Issue](local-environment.md#作る順) の最初に、両方の実機で確かめる。

| 項目 | macOS | Windows |
| --- | --- | --- |
| 入れる | フロントの 1 行をターミナルで打つ。`curl` で取り、`shasum` で照合する | フロントの 1 行を PowerShell で打つ。`Invoke-WebRequest` で取り、`Get-FileHash` で照合する |
| 置き場 | `~/Library/Application Support/nd-factory/connect/` | `%LOCALAPPDATA%\nd-factory\connect\` |
| Chrome への登録 | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` にファイルを 1 つ | `HKEY_CURRENT_USER\Software\Google\Chrome\NativeMessagingHosts\` にキーを 1 つ。Chrome が起こすのは `.bat` で、その中から `node.exe` を呼ぶ |
| 要る権限 | 本人の権限だけ | 本人の権限だけ。WSL の中の `ssh` を使うときも同じ。OpenSSH を足すときは管理者 |
| 出る警告 | Chrome の許可の窓（下）。Gatekeeper の警告は、ブラウザーで落としたファイルに付く印が無いので、出ない見込み | Chrome の許可の窓（下）。SmartScreen も同じ理由で出ない見込み。スマート アプリ コントロールが `.bat` をどう扱うかは分かっていない |
| 会社の決まりで止まるとき | [`NativeMessagingBlocklist`](https://chromeenterprise.google/policies/native-messaging-blocklist/) か [`NativeMessagingUserLevelHosts`](https://chromeenterprise.google/policies/native-messaging-user-level-hosts/) で、拡張機能からつなげない。コマンドを写す道を出す | 同じ。`cmd.exe` を禁じる決まりでも動かない |
| 取り除く | `nd-connect uninstall` を打つ。登録・置き場・設定が消え、SSH の設定と鍵には触れない | 同じ。レジストリのキーも消す |

### つなぐまでと、初めての接続

1. フロントの 1 行を打つと、宛先を聞く。入れた宛先は、その PC の設定のファイルに書く。最初の版で持てる宛先は 1 つにし、2 台目の所有PC はコマンドの道で開く。フロントは、どの所有PC のために入れたかを、そのブラウザーに覚える
2. 続けて、同じターミナルで `ssh <宛先>` を 1 回つなぐ。Windows では、[決めた順](#windows-で-ssh-を使う手段)で見つけた `ssh` を使い、WSL の中のものならそう出す。**相手の鍵の確認は、ここで本人が行う。** パスワードや鍵のパスフレーズも、SSH が直に聞く
3. もう一度、何も聞かれない設定でつないで確かめる。入れなければ、`ssh-agent` に鍵を足す手順か、コマンドの道を案内する
4. フロントに戻って「許可する」を押すと、Chrome の許可の窓が出る。許可すれば、次から押すだけで開く

- 補助プログラムは、`BatchMode=yes` と `StrictHostKeyChecking=yes` で SSH を起こす。知らない相手と、鍵が変わった相手には、つながない。試作では、本人の SSH の設定に「確認しない」とあっても断った
- **パスワードでしか入れない所有PC では、補助プログラムを使えない。** 補助プログラムの窓でパスワードを聞く案は、秘密を扱うことになるので採らない。パスフレーズ付きの鍵は、`ssh-agent` に足せば使える（試作で確認）。Windows では、`ssh-agent` のサービスを起こすのに管理者の権限が要る
- **Windows に SSH のクライアントが無いとき**は、[Windows で SSH を使う手段](#windows-で-ssh-を使う手段)の順に進む。すでに入っている WSL の中の `ssh` を探し、無ければ OpenSSH を足す手順を出す。足せない PC では、2 番目の Tailscale の道に進む

### 補助プログラムの守り

| 決まり | 試作の結果 |
| --- | --- |
| 受けるのは `{"type":"open","port":<番号>}` だけ。ほかの項目が 1 つでもあれば断る。番号は 1024〜65535 の整数 | 宛先を足した要求・引数を足した要求・番号の代わりの文字列・`-` で始まる文字列・22 番・別の種類の要求は、6 つとも断り、`ssh` は起きなかった |
| つなぐ先は、その PC の設定のファイルだけから読む。使える字は[コマンドの道](#宛先)と同じ | `-oProxyCommand=…`・`-V`・空白入り・`;` 入りは、4 つとも断った |
| `ssh` はシェルを通さず、決まった引数の並びで起こす。宛先の前に `--` を置く | 検査を外して直に打っても、`--` があれば、`-` で始まる宛先は `hostname contains invalid characters` で断られた。無ければ、書いたコマンドが動いた |
| WSL の中の `ssh` も、決まった文で起こす。番号と宛先は、文に埋めずに引数で渡す | Linux で文だけを試した。`-oProxyCommand=…`・`$(…)` 入り・`;` 入りの宛先は、3 つとも `hostname contains invalid characters` で断られ、書いたコマンドは動かなかった |
| 登録のファイルに、ストアの拡張機能の ID だけを書く | 別の ID の拡張機能は `Access to the specified native messaging host is forbidden.` で、起動もしなかった |
| 起こす前に、`127.0.0.1` と `::1` の両方で空いている番号を選び、使った番号を返す。WSL を通すときも、Windows の側で調べる | どちらか一方だけが使われていても、別の番号で開いた |
| Chrome との口が閉じたら `ssh` を終わらせる。`ssh` の番号を書いておき、残っていれば次に起きたときに止める | 下の表 |

| 場面 | `ssh` | 分かること |
| --- | --- | --- |
| 1 回押す | 起きる。0.2 秒で張り、アプリが開いた | — |
| 拡張機能がポートを閉じる・元のページを閉じる | 残らない | — |
| Chrome を終わらせる・強制で終わらせる | どちらも残らない | 口が閉じたことは、強制でも伝わる |
| 補助プログラムだけを強制で終わらせる | **残る**。次に押すと、残りを止めて同じ番号で開いた | 本人の PC の中だけで待つので、次に押すまで残ることは受け入れる |
| 拡張機能の Service Worker が休む | 切れない。触らずに 400 秒おいても、張られたままだった | [`connectNative` でつないでいる間は休まない](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)という文書のとおり |
| Service Worker を手で止める | 残らない。拡張機能とページの間も切れた | フロントは切れたことを出し、押し直してもらう |
| 相手の鍵が未登録・変わった | 起きてすぐ終わる。2 つを別の理由として返した | フロントは、確かめ方を分けて出す |
| 鍵にパスフレーズがある・パスワードだけ | 起きてすぐ終わる。`auth` を返した | 初めての接続の手順へ戻す |
| 補助プログラムが無い | — | `Specified native messaging host not found.` が返る。コマンドの道を出す |
| 検証環境が止まっている | 張れる。張れただけでは、アプリが動いているとは分からない | [受付に届いたか](#試す順) で見分ける |

SSH は、アプリのタブがすべて閉じるか、検証環境が止まるまで残す。nd-factory のタブを閉じても切らない。試作は、元のページが閉じたときに切る形だけを試した。

### 拡張機能の権限とストア

**`nativeMessaging` を、後から許しを得る権限（`optional_permissions`）で足す。** 求めるのは、補助プログラムを入れた人が、フロントの案内から拡張機能の窓を開き、「許可する」を押したときだけである。

- 試作の Chrome では、押すと「Communicate with cooperating native applications」とだけ書いた許可の窓が出て、許すとつながった。文書の[任意にできない権限の一覧](https://developer.chrome.com/docs/extensions/reference/api/permissions)にも無い
- **許しただけでは、動いている Service Worker からは使えなかった。** 開き直した拡張機能のページでは使えた。許しを得たら、拡張機能が自分を読み込み直す
- すでに入れている人の拡張機能は、更新で止まらない見込みである。止まるのは、[警告の出る権限を必須で足したとき](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings)と書かれている。ストアから入れた拡張機能の更新では確かめていない。補助プログラムの Issue で、ストアに出す前に確かめる

再審査に出すときは、次を変える。文は案で、出す版と合わせて直す。

| 変える所 | 足す文 |
| --- | --- |
| [ストアの説明](../operations/browser-extension-store/listing.md) | 別の PC で動く検証環境を開くために、任意の補助プログラムとつながります。補助プログラムを入れなくても、ほかの機能は使えます |
| 権限の理由（`nativeMessaging`） | Optional. Requested only when the user turns on opening an app that runs on their other PC. The extension sends one port number to a helper the user installed, and the helper starts SSH to a host the user configured on this PC. No page content is sent. |
| [プライバシーの方針](browser-extension-privacy.md) | 補助プログラムに渡すのは、検証環境のポートの番号だけです。補助プログラムは、つなぐ先をこの PC の中にだけ保存し、拡張機能にも運営者にも渡しません。拡張機能は、開けたかどうかと、開けなかった理由の種類を受け取り、追加した nd-factory のページに渡します |

## SSH の転送の試作

2026-12-27 に、同じ PC の Docker で試した。**本物の別の PC・macOS・Windows では測っていない。** [作る順](local-environment.md#作る順) の Issue の最初で確かめる。手順と見本のアプリは [テスト手順書](test-procedure/local-environment-away.md) にある。この試作のコードは残していない。

- 所有PC・別の PC・LAN の 3 台目・踏み台・踏み台の奥の所有PC の代わりに、コンテナを 5 つ置いた。見本のアプリは[前の試作](local-environment.md#試作で測ったこと)と同じ機能を持ち、受付は Caddy 2.11.9 である
- 別の PC の代わりは Ubuntu 24.04（arm64）で、OpenSSH 9.6p1 と **Chrome for Testing 159** を使った。所有PC の代わりは Debian の `node:24` のイメージである
- [前の試作の表](local-environment.md#開く道の比べ) とは測った条件が違うので、速さは列の中だけで比べる

| 項目 | 同じ PC | SSH | SSH（片道 30 ミリ秒） | SSH（踏み台を経由） | SSH（手元の番号を替える） |
| --- | --- | --- | --- | --- | --- |
| HTTP とログインの Cookie | ○ | ○ | ○ | ○ | ○ |
| 1 KB の `fetch`（50 回の中央値） | 1.0 ミリ秒 | 2.2 | 66.5 | 4.0 | 1.3 |
| WebSocket（50 往復の中央値） | ○ 0.3 ミリ秒 | ○ 0.2 | ○ 62.6 | ○ 1.1 | ○ 0.4 |
| SSE（1 件目・10 件目） | ○ 0.2 秒・2.0 秒 | ○ 0.2 秒・2.0 秒 | ○ 0.3 秒・2.1 秒 | ○ 0.2 秒・2.0 秒 | ○ 0.2 秒・2.0 秒 |
| 終わらない SSE（8 秒で届いた数） | ○ 39 件 | ○ 39 件 | ○ 39 件 | ○ 39 件 | ○ 39 件 |
| 10 MB のファイル | 0.05 秒 | 0.03 秒 | 3.1 秒 | 0.09 秒 | 0.06 秒 |
| 100 MB のファイル | 0.1 秒 | 0.3 秒 | 18 秒 | 0.4 秒 | 0.7 秒 |
| Service Worker | ○ | ○ | ○ | ○ | ○ |

| 確認したこと | 結果 |
| --- | --- |
| 待つアドレス | 所有PC の受付は `127.0.0.1` だけ。別の PC は、`-L` に書いた `127.0.0.1`（と `::1`）だけ |
| LAN の 3 台目から、所有PC の受付・アプリと、別の PC の転送のポートへ | どれもつながらない。インターネットに出る口は作っていない |
| 転送を通した受付の守り | 合言葉なし 403・違う名前 421・ほかのサイトの `Origin` 403・同じ `Origin` 200 |
| 手元のポートが使われている | `ExitOnForwardFailure` があれば終了コード 255 で終わる。無ければ動き続け、開くとほかのプログラムが出た |
| ネットワークを切る | 59 秒で `Timeout, server owner not responding.` と出て終わった。測り始めは、切った直後である |
| 所有PC の側で接続を切る | すぐに終わり、ブラウザーは接続を拒否された |
| 検証環境だけを止め、起こし直す | 転送は残り、起こし直すと同じ転送で開けた |
| 逆向きの転送（`ssh -R`） | 開けた。別の PC の `127.0.0.1` だけで待った |

補助プログラムの試作の結果は [補助プログラムの守り](#補助プログラムの守り) にある。Node.js のスクリプトと、試すためだけの小さな拡張機能で、nd-factory の拡張機能には入れていない。使った OS と Chrome は、この章の初めに書いた別の PC の代わりと同じで、**macOS と Windows では動かしていない**。

WSL の中の `ssh` を起こして終わらせる文は、別に `node:24`（Debian 12・OpenSSH 9.2p1）のコンテナ 1 つで試した。`127.0.0.1` と `::1` の両方で開け、標準入力を閉じると 10 ミリ秒で `ssh` が終わった。ポートが使用中なら、終了コード 255 と `Address already in use` が返った。`wsl.exe` は使っていないので、Windows から同じに動くかは分からない。

## 新しい Issue の受け入れ条件

**A: 別の PC とスマートフォンから、手元にあるもので簡単な順に開けるようにする**

- 最初に、本物の別の PC から SSH の転送で、本物の Tailscale のアカウントで別の PC とスマートフォンから見本のアプリを開き、HTTP・WebSocket・ログインの Cookie・ストリーミングの結果をこの設計書に足す。所有PC は macOS の Docker Desktop を含める
- 最初に、Windows の実機で WSL を通すコマンドを打ち、NAT と mirrored の両方で、同じ項目と [WSL の道で分かったこと](#wsl-の道で分かったこと) の表の点を確かめて直す
- 別の PC では SSH → Tailscale → SSH を有効にする → Tailscale を入れる、スマートフォンでは Tailscale → SSH のアプリ → Tailscale を入れる、の順に 1 つずつ出し、開けなければ次へ進む（e2e）
- 開けた道を端末ごとに覚え、次から先に出す（e2e）。開けたかを、受付に届いた番号で見分ける（テスト）
- SSH のコマンドは `127.0.0.1` と `::1` だけで待ち、`-` で始まる宛先を受けない（テスト）。宛先を API に送らない（e2e）
- 手元のポートが使われているときに、替えた番号のコマンドと URL を出す（e2e）
- Windows に `ssh` が無いときに、WSL を通すコマンドと、OpenSSH を足す手順を順に出す（e2e）。WSL を通すコマンドは、Windows の側の番号が使用中なら `ssh` を起こさない（Windows の実機で確かめる）
- 検証環境が止まったら、残った転送のコマンドの終わらせ方を出す（e2e）
- SSH を有効にする道では、先に入口が増えることを出す（e2e）
- Tailscale は `serve` だけを使い、`funnel` を使わない。止めると外れる（テスト）
- PC の名前が公開の台帳に載ることを、`serve` を始める前に伝える（e2e）
- `nd-app open` が、フロントと同じ順を返す（テスト）
- 本人のほかは開けない（テスト）。別の PC で開いたタブを、AI も `nd-browser` で操作できる

**B: SSH を張る補助プログラムを足す**

- 最初に、macOS と Windows の実機で、入れる・許可する・開く・Chrome を終わらせる・取り除くを試し、出た警告と要った権限で [手順の表](#macos-と-windows-での手順) を直す
- 同じときに、Windows で WSL の中の `ssh` を使う形も試し、[WSL の道で分かったこと](#wsl-の道で分かったこと) の「B の最初」の点を直す
- Windows では、Windows の `ssh`・WSL の中の `ssh` の順に探し、どちらも無ければ OpenSSH を足す手順を出す（テスト）
- 「アプリを開く」を 1 回押すと、SSH が張られてアプリが開く（e2e）
- 番号のほかの項目がある要求と、`-` で始まる宛先を断る（テスト）。登録のファイルに、ストアの拡張機能の ID だけを書く（テスト）
- 相手の鍵が未登録か変わったときと、鍵で入れないときに、つながず、理由を分けて出す（テスト）
- 検証環境が止まるか、アプリのタブがすべて閉じるか、Chrome が終わると、`ssh` が残らない（テスト）。nd-factory のタブを閉じても、アプリのタブがあれば切れない（e2e）
- 入れていない人・権限を許していない人・会社の決まりで止められた人には、コマンドの道を出す（e2e）
- ストアから入れた前の版の拡張機能が、`nativeMessaging` を足した版への更新で止まらない（ストアに出す前に実機で確かめる）
- ストアの説明・権限の理由・プライバシーの方針を、[決めた文](#拡張機能の権限とストア) に沿って直す
