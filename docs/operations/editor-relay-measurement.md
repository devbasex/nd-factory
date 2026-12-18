# エディターの中継の測り方

[セッションのエディター](../nd-factory/detail/session-editor.md#測った値) の値を測り直すための手順である。code-server を本物のブラウザーで動かし、ブラウザーとコンテナの間に偽の中継を挟んで、操作ごとの時間と通信を測る。AWS の資源は使わない。

試作のコードは本体に使わないのでリポジトリに残していない。下の決まりのとおりに作れば、同じ値が測れる。合否には使わず、案を比べるための値である。

## 用意するもの

| もの | 版・値 |
| --- | --- |
| Docker | 29 以降。コンテナの CPU に合う code-server の配布物を選ぶ |
| Node.js | 24 以降。このリポジトリの `npm ci` で入る `ws` と `playwright` を使う |
| ブラウザー | Playwright の Chromium（ヘッドレス） |
| code-server | 4.150.0。`code-server-4.150.0-linux-arm64.tar.gz` の SHA-256 は `be3c30e6e4269081324c52347035f1cb50a9f2f7ff22ede7fe5a20a9a8894b59`、`linux-amd64` は `d3f85e164e984c41c763fe15583a3c12644849fa353f10a04c48e96a5a4ff210`（GitHub のリリースの `digest`） |

## 1. コンテナで code-server を動かす

セッションのコンテナと同じ決まり（管理者でない利用者・`--cap-drop ALL`・`no-new-privileges`・ポートを公開しない）で動かす。

```sh
docker run -d --name nd680-cs --init --user node --cap-drop ALL \
  --security-opt no-new-privileges --memory 4g -e HOME=/home/node \
  node:24-bookworm-slim sleep infinity
sha256sum -c <<< "<上の SHA-256>  code-server.tar.gz"
docker exec -i --user node nd680-cs sh -c \
  'mkdir -p ~/cs && tar xzf - --strip-components=1 -C ~/cs' < code-server.tar.gz
git archive HEAD | docker exec -i --user node nd680-cs sh -c 'mkdir -p ~/work && tar xf - -C ~/work'
```

作業場所に、5 MB のテキストのファイル（`export const valueN = { id: N, name: "item-…", flag: … };` を 5,242,880 バイトまで並べたもの）と、`small.txt` を置く。ユーザーの設定（`~/.local/share/code-server/User/settings.json`）には、`terminal.integrated.gpuAcceleration: off`（ターミナルの文字を DOM で読むため）・`telemetry.telemetryLevel: off`・`extensions.autoUpdate: false`・`extensions.autoCheckUpdates: false`・`workbench.startupEditor: none` を置く。

1 回測るごとに、コンテナを起動し直し、`/tmp/cs.sock` と、`~/.local/share/code-server/User/` の `Backups`・`workspaceStorage`・`globalStorage`・`History` を消してから起動する。消さないと、前の回の未保存の編集とターミナルが戻り、ツリーと出力の判定が狂う。

```sh
docker exec -d --user node \
  -e EXTENSIONS_GALLERY='{"serviceUrl":"https://open-vsx.org/vscode/gallery","itemUrl":"https://open-vsx.org/vscode/item"}' \
  nd680-cs sh -c '~/cs/bin/code-server --auth none --socket /tmp/cs.sock --socket-mode 600 \
  --disable-telemetry --disable-update-check --disable-proxy --disable-getting-started-override \
  --disable-workspace-trust ~/work > ~/cs.log 2>&1'
```

## 2. コンテナへの道（nd ランタイムの役）

コンテナの中に、標準入出力の上で UNIX ソケットへの複数の接続を運ぶ Node のスクリプトを置く。1 つの区切りは「長さ（4 バイト）・接続の番号（4 バイト）・種類（1 バイト。0 開く・1 データ・2 閉じる）・データ」である。手元の側は `docker exec -i --user node nd680-cs node <スクリプト> /tmp/cs.sock` を 1 本だけ起動し、接続ごとに番号を振って同じ形で書く。

- **直結**: `127.0.0.1` の 1 つのポートで受けた TCP を、そのまま上の道へ運ぶ。運んだバイト数を数え、別のポートで返す
- **偽の中継**: 下の 3 で使う。`ws` の `WebSocket` に `createConnection` で上の道の接続を渡し、code-server の WebSocket と HTTP をつなぐ

## 3. 偽の中継

1 つの Node のプロセスが、エディターのオリジン（`http://127.0.0.1:8680`）・中継・nd ランタイムの 3 つの役を持つ。

| 役 | すること |
| --- | --- |
| エディターのオリジン | 静的なファイルと `?folder=` のページを code-server から読んで返す。ページには、下の運び方と、`WebSocket` を置き換えるスクリプトを `<head>` に足す。`/sw.js` で Service Worker を返す |
| 置き換えるスクリプト | `WebSocket` を、中継の 1 本の上に番号を振って束ねるものに置き換える。Service Worker から渡された `vscode-remote-resource` の HTTP も同じ 1 本に載せる |
| Service Worker | 同じオリジンの `/vscode-remote-resource` だけを受け、`MessageChannel` で一番上の窓へ渡し、答えを返す |
| 中継 | ブラウザーと nd ランタイムの 2 本の WebSocket を受け、中身を読まずに相手へ渡す。通ごとに、下の表の遅れを足す |
| nd ランタイム | ブラウザーの側がつなぐたびに中継へ 1 本つなぎ、束ねた接続ごとに code-server へ WebSocket か HTTP を開く |

運び方は [中継の運び方](../nd-factory/detail/session-editor.md#中継の運び方) のとおりである。束ねる間は、A と D が 8 ミリ秒、B と C が 2 ミリ秒。400 バイトを超えたら `deflate-raw` で縮める。返っていない通の上限は、A が 32、D が 64、B と C が 256 である。暗号化はしていない。

| 案 | 通の形 | 1 通の上限 | 片道の遅れ（中央値・99 パーセンタイル） | 順 | ほかの上限 |
| --- | --- | --- | --- | --- | --- |
| C（WebRTC の代わり） | バイナリー | 65,000 バイト | 8・15 ミリ秒 | 保つ | — |
| B（常時の中継サーバーの代わり） | バイナリー | 65,000 バイト | 15・25 ミリ秒 | 保つ | — |
| D（IoT Core の代わり） | バイナリー | 120,000 バイト | 30・90 ミリ秒 | 1 通ごと | 1 接続で毎秒 100 通・512 KB。課金の単位は 5 KB |
| A（API Gateway と Lambda の代わり） | base64 の文字列 | 32,000 字 | 40・120、80・240、150・450 ミリ秒 | 1 通ごと | バイナリーの通は 1003、32,768 バイトを超える通は 1009 で切る。課金の単位は 32 KB |

遅れは対数正規の分布で、`中央値 × exp(σ × 標準正規の乱数)`、`σ = ln(99 パーセンタイル ÷ 中央値) ÷ 2.326` で引く。「1 通ごと」は通ごとに別に引くので、届く順が入れ替わる。「保つ」は、前の通より早く着かないようにする。課金の単位は、受ける 1 通と送る 1 通を数え、通の大きさを単位で割って切り上げる。

## 4. 操作と終わりの判定

Playwright で 1280 × 800 の画面を開き、次を順に行う。中継の案では、先に同じオリジンの別のページで Service Worker を登録してから開く。時間は、操作の直前から、終わりの判定が通るまでを `requestAnimationFrame` ごとに見て測る。操作の後は 2.5 秒待ってから（開くの後は 8 秒）、通信の量を読む。

| 操作 | すること | 終わりの判定 |
| --- | --- | --- |
| 開く | `/?folder=/home/node/work` を開く | エクスプローラーに行が出る |
| ツリーのフォルダーを開く | `infra` の行を押す | 2 段目の行が出る |
| 小さいファイルを開く | Ctrl+P で `AGENTS.md` を開く（時間は Enter から） | 本文に `AGENTS.md` が出る |
| 5 MB のファイルを開く | Ctrl+P で 5 MB のファイルを開く（時間は Enter から） | 本文に `item-7919` が出る |
| 保存 | `small.txt` を開き、`edited ` と打って Ctrl+S | タブの未保存の印が消える。コンテナの中のファイルに `edited` があることも確かめる |
| 検索 | Ctrl+Shift+F で `resourceNameOf` を打ち、Enter | 「results in」の文が出る |
| ターミナルを開く | Ctrl+` | ターミナルに `$` が出る |
| ターミナルの 1 文字 | `echo qwzjxkv` を 1 文字ずつ 250 ミリ秒空けて打つ | 文字ごとに、ターミナルの文字が変わるまで。中央値を取る |
| ターミナルの出力 2 万行 | `seq 1 20000; echo fin''ished-<回ごとの値>` を打ち、Enter | 回ごとの値の付いた `finished-…` が出る |
| 定義へ移動 | `infra/lib/naming.ts` を開いて 6 秒待ち、Ctrl+G で `resourceName(s, "machine-socket")` の行の 30 桁目へ移り、F12 | 状態の欄の行と桁が変わる |
| 30 秒打ち続ける | 同じファイルの末尾で、190 ミリ秒ごとに 1 文字、150 文字を打つ（保存しない） | — |
| 何もしない | 直結は 60 秒、中継の案は 5 秒待つ | — |

直結では、CDP の `Network.webSocketFrameSent`・`webSocketFrameReceived` で VS Code の WebSocket の通数と大きさを、`Network.loadingFinished` で HTTP の数と量を数える。中継の案では、中継の役が、案ごとに通数・バイト数・最大の 1 通・同時に運んでいる通の最大・課金の単位を数える。

案ごとに上の操作を 1 回ずつ流し、案の順を変えずに 3 周して、中央値を取る。

## 5. ほかに確かめたこと

| 確かめたこと | やり方 |
| --- | --- |
| 中継が切れたときの戻り | A（80 ミリ秒）で、ブラウザーの側の中継の接続を 45 秒で切る。切れる前にターミナルで `MARK=kept` を打ち、切れた後に `echo $MARK-$((1+1))` を打って `kept-2` が出るまでを測る。未保存の編集が残っているかも見る |
| 別のサイトからの iframe | `http://localhost:8700` のページから、`http://127.0.0.1:8680` のエディターを iframe で開く |
| 行を開く | 開くときは URL に `payload=[["openFile","vscode-remote://<ホスト>/<パス>:30:5"],["gotoLineMode","true"]]` を付ける。開いた後は、コンテナの中で、新しい順に最初の `/tmp/vscode-ipc-*.sock` を `VSCODE_IPC_HOOK_CLI` に入れて `~/cs/lib/vscode/bin/remote-cli/code-server -g <パス>:12:3` を打つ |
| AI と重なる編集 | ファイルを開いて `human ` と打ち、コンテナの中で同じ大きさの中身と、違う大きさの中身へ書き換え、3 秒待って（と、待たずに）保存する |
| 止まり方 | `--idle-timeout-seconds 120` を足して起動し、ブラウザーを閉じてから、code-server のプロセスが無くなるまでを 5 秒ごとに見る |
| メモリ | `docker stats --no-stream` を、起動の直後・ツリーを出した後・TypeScript のファイルを開いて 12 秒後に読む |
| 拡張機能 | コンテナの中で `EXTENSIONS_GALLERY` を付けて `~/cs/bin/code-server --extensions-dir ~/ext --install-extension esbenp.prettier-vscode` を打つ |

終わったら、コンテナ（`docker rm -f nd680-cs`）と手元のファイルを消す。
