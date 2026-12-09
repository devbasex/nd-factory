# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読める（#399）

これまで、手元のマシンで人が起動した NDF のオーガナイザーの会話は、起動した端末の前でしか読めなかった。この設計では、承認済みの [remote.md](../docs/design/remote.md)（#398）の第一の目標の分を実装の形に下ろす。ブリッジの経路を新しい受け口に分けて関数の中で DPoP の proof を照合し、会話を新しいテーブル `db-local` に置き、本文の秘密の形の部分だけを伏せ字にしてから、画面の R2（オーガナイザーの一覧）・R14（自分の設定）・新しい R17（手元の会話）で読めるようにする。比べた製品と部品は末尾の「外部の調査」に、採らなかった案は各決定にある。

省いた文書: スプリント実行計画（課題のまとまり 1）

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-399-requirements.md](./issue-399-requirements.md) 。要求の正）にある。次のものは [remote.md](../docs/design/remote.md) にあり、この文書は写さない。

- ブリッジ・手元の会話のモジュール・画面の分担
- API の操作とデータの単位
- 不変条件 I30〜I35 と決定 200〜214

この文書は、remote.md が #399 に任せた実装の形を決める。受け口・テーブル・伏せ字の関数・配布・消す仕事・NDF の契約の照合がそれに当たる。

この文書は、この機能の経緯を知らないエンジニアが読むことを想定している。次の言葉は、この文書で次の意味に使う。表には、まだ無いものを指す言葉も含む（NDF に足す `ndf relay log` の元の行の ID、この設計で足す画面で読んだ時刻、後の課題が作る手元の入力）。今ある構造は、図の後の表にある。手元の会話の言葉の全体は用語集の [docs/glossary/local.md](../docs/glossary/local.md) にある。

| 言葉 | 意味 |
| --- | --- |
| 受け口 | API が要求を受ける入口の種類。受け口ごとに認証の仕方が決まっている（`user` は Cognito の JWT、`machine` は DPoP の proof）。一覧は `infra/lib/api-routes.ts` の `API_ENDPOINTS` にある |
| ラッパー | `ndf relay run --name <名前>` が中で Claude Code を動かす単位。名前は `--name` の値 |
| 手元の会話 | 1 本のラッパーの中の Claude Code の会話。ブリッジはラッパーの名前ごとに 1 つの手元の会話として送る |
| 会話の項目 | 手元の会話の 1 つの発言や応答。人の発言・AI の応答の文・問いなどの種類を持つ |
| 元の行の ID | `ndf relay log` が出力の行ごとに付けるカーソル。ブリッジが同じ行を送り直したときに、サービスが 2 回目を保存しないための照合に使う |
| 手元の入力 | 画面から手元のオーガナイザーへ渡す答えと会話。作るのは #400 と #401 で、この課題では応答の形だけを持つ |
| 画面で読んだ時刻 | 本人が最後に画面で手元の会話を読んだ時刻。サーバーはこれを見て、ブリッジが次の要求を送るまでの間隔を決める（直近 30 秒に読んでいれば 2 秒、読んでいなければ 15 秒） |
| レーン | NDF の工程で 1 つのリポジトリの課題を回す単位。レーンを動かす Claude Code が conductor である |
| 段 | 全体の開発計画（[docs/development-plan.md](../docs/development-plan.md)）の 5 つの提供の段階 |
| 持ち主 | このリポジトリの持ち主。設計を承認し、「人へ残す判断」を決める |
| Value・P・C の番号 | Value と P はプロジェクト MVV（[.ndf/mvv.md](../.ndf/mvv.md)。この文書はバージョン 5 を引く）の項目の番号、C は NDF の共通原則の「必ず人の承認が要る操作」の番号 |
| 当たるモード | NDF の工程の振り分けの区分。`standard` は、設計と詳細設計を書き、設計承認ゲートで人が承認してから実装へ進む区分である |

図の点線が、この課題で足す位置である。

```mermaid
graph TD
    subgraph 手元のマシン
        O[手元のオーガナイザー<br/>今は ndf relay の外で起動]
        NDF[NDF の中継 11.3.4<br/>log と --role が無い]
        B[ブリッジ<br/>apps/bridge/ を新設]
    end
    subgraph サービス
        API[API の関数<br/>受け口 user・runner・machine]
        T[(db-local を新設)]
        J[定期ジョブ<br/>まだ無い]
        W[画面 R2・R14<br/>R17 を新設]
    end
    O -.- NDF
    B -.->|ndf relay ls・log| NDF
    B -.->|受け口 bridge を足す| API
    API -.- T
    J -.->|外したブリッジの分を消す| T
    W -->|今の受け口 user| API
```

設計に要る今の構造は次のとおりである。どれも 2026-12-09 にこの作業場所（`develop` の 3ef15567）と、開発に使っている手元のマシンで確かめた。

| 項目 | 今の姿 | 確かめた方法 |
| --- | --- | --- |
| 手元のオーガナイザーの起動 | 持ち主のオーガナイザーは `claude --dangerously-skip-permissions` を bash から直に起動しており、`ndf relay run` の外にある。`ndf relay ls` には役割 `conductor` のラッパー 8 本だけが出て、役割 `organizer` の行は無い（remote.md の「未確認のまま残ること」の 1 行目の答え） | `ndf relay ls`・`ps -o pid,ppid,args` で親のプロセスをたどった |
| NDF の中継のコマンド | NDF 11.3.4 には `ndf relay log` が無く、`ndf relay run` は `--name` と `--prompt` だけを受け、`--role` を受けない | `ndf relay --help`・`ndf relay run --help` |
| NDF の契約の一覧 | NDF の契約の `contracts/domains/entrypoints.json` には、中継（`relay`）のインタフェースが 1 つも無い（載るのは `skill-workflow`・`file-organizer` など 17 件）。このリポジトリの NDF の契約の照合（CI の `ndf-contract`）は、この一覧に無いインタフェースを使うと、照合で食い違いとして落とす | NDF 11.3.4 の `contracts/domains/entrypoints.json` の `id` を数えた |
| devbasex/ai-plugins の課題 | `ndf relay log` を足す課題は起票されていない | `gh issue list -R devbasex/ai-plugins --search "relay log in:title,body" --state all` の 10 件に当たる課題が無い |
| API の受け口 | 操作の表の受け口は `user`・`runner`・`machine` の 3 つで、`user` は Cognito の JWT の認可を通る。nd ランタイムの手元のマシン（#7）の受け口 `machine` は形だけで、DPoP の proof を照合する部品はまだ無い | `infra/lib/api-routes.ts` の `API_ENDPOINTS`・`packages/contracts/src/operations/machine-endpoint.ts`・`packages/core/src/auth/` |
| ログインと利用者 | サインイン・セッション・利用者の行は [#4](https://github.com/devbasex/nd-factory/issues/4)（利用者とチーム）の設計と計画があり、実装は `develop` に入っていない（`apps/api/src/modules/` は `github-idp` だけ）。全体の開発計画で、この課題は #4 の作業 `users-teams` の後に始まる | `ls apps/api/src/modules`・[docs/development-plan.md](../docs/development-plan.md) の `organizer-log` の行 |
| 委任 | 委任の発行と認証は [#11](https://github.com/devbasex/nd-factory/issues/11)（委任と MCP。段 4）が作る。委任の形（`delegations.ts`）は範囲を種類（`read`・`run`・`manage`）とプロジェクトの並びだけで持つ | `packages/contracts/src/operations/delegations.ts`・開発計画の段 4 の行 |
| 伏せ字 | `packages/core` の `redact` は、秘密の形に当たった文字列を丸ごと `[redacted]` に替える。秘密の形のデータ（`packages/contracts/data/secret-shapes.json`）は 10 の形を持ち、Anthropic・Slack・AWS の長期のアクセスキーの形と、`token=` の形が無い | `packages/core/src/redact.ts`・`secret-shapes.json` |
| 定期ジョブ | プラットフォームの設計にある定期ジョブの関数は、まだスタックに無い | `infra/lib/app-stack.ts` に `Schedule`・`events.Rule` が無い |
| 画面のルート | ルートは R1〜R16 の 16 本で、ルートごとの操作の生成のスクリプトが 16 本を前提にしている | `apps/web/src/routes/route-table.ts`・`apps/web/scripts/build-route-operations.ts` の `ROUTE_IDS` |
| 画面の配信 | 画面は S3 と CloudFront で配り、反映のたびに古いファイルを消さずに置く（`prune: false`） | `infra/lib/app-stack.ts` の `WebDeployment` |

要求仕様書の「未決」の 9 件は、#398 の設計承認で次のとおり決まっている。

| 未決 | 決めた所 |
| --- | --- |
| ブリッジの名前と置き場・用語集の語 | remote.md の決定 200（`apps/bridge/`）。用語集の「手元のオーガナイザー」「ブリッジ」「手元の会話」は #398 が足した |
| 会話の出所・送り方・画面への届け方 | 決定 201（`ndf relay log`）・決定 205（2 秒ごとの読み出し） |
| マシンを持つ単位と、今の手元のマシンの操作の扱い | 決定 203（登録した人。nd ランタイムの手元のマシンとは別の登録で、`machines.*` は変えない） |
| 会話の保持の期間と消し方 | 決定 206（30 日。外したら定期ジョブが消す） |
| つながらない間の発言 | 決定 209（送った位置から送り直し、元の行の ID で重複を除く） |
| 動かすマシンの種類 | 「非機能の実現方式」のシステム環境（macOS・WSL2・EC2 などの Linux） |
| 外す操作を含めるか | 決定 214（#399 に `local_machines.delete` を含める） |
| 送らない値と伏せ字にする値 | 決定 207 |
| NDF に足すもの | 決定 214（#399 は `ndf relay log` と `ndf relay run --role organizer` を待つ） |

## 文脈と制約

- remote.md の決定 200〜214 と不変条件 I30〜I35 を変えない。この課題が受け持つのは、remote.md の「目標ごとに届けるもの」の #399 の行と、I30・I34 の読み出しと送信の行である。I30 は、読めるのが登録した本人と範囲を選んだ委任だけで、ほかは 404 になる条件である。I34 は、送らない種類と伏せ字の条件である
- 実装の最初の作業で、remote.md の API の操作・データ・画面・不変条件を全体の文書へ移す（決定 213）。移す先は `overview.md`・`api.md`・`data.md`・`screens.md`・`detail.md` である。移す先の表に、ほかの作業の行が入っていても書き換えず、末尾に行を足す
- 実装は #4 の実装（サインイン・セッション・利用者の行）が `develop` へ入った後に始める（開発計画の `organizer-log` の行）
- 実装は、`ndf relay log` と `ndf relay run --role organizer` が入った NDF のリリースを待つ。NDF の版は `ndf-pin.json` の 1 か所で上げる
- 手元のマシンの守りの決定 160〜170 は変えない。nd ランタイムの手元のマシン（`machines.*`・`db-teams` の `MACHINE#`）には触れない
- 形を変えるときは `packages/contracts/` を直し、`npm run generate` で生成物を作り直す（AGENTS.md の「コードの決まり」）
- 秘密の値とインフラの実際の値をリポジトリに置かない。例とテストには作り物の値だけを使う（AGENTS.md の「秘密とインフラの値を置かない」）
- AWS の資源は反映のパイプラインか設置のコマンドでだけ反映する（MVV の P1）

## 解き方の全体像

この設計では、ブリッジが手元のオーガナイザーの会話を読んでサービスへ送り、本人だけが画面で読めるようにする。具体的には次のようにする。

```mermaid
graph TD
    subgraph 手元のマシン・利用者の OS ユーザー
        O[手元のオーガナイザー<br/>ndf relay run --role organizer]
        B[ブリッジ nd-bridge.mjs<br/>init・register・run]
    end
    subgraph サービス
        F[API の関数<br/>受け口 bridge で DPoP を照合]
        L[手元の会話のモジュール<br/>伏せ字・見える範囲]
        T[(db-local)]
        J[定期ジョブ 10 分ごと]
        W[画面 R14 で登録<br/>R2 の区画・R17 で読む]
    end
    B -->|ndf relay ls・log| O
    B -->|ハートビートと会話の項目| F
    F --> L
    L --> T
    J -->|外したブリッジの分を消す| T
    W -->|受け口 user・2 秒ごと| L
```

- ブリッジの要求を新しい受け口 `bridge` で受け、Cognito の認可を通さずに、関数の中で token と DPoP の proof を照合する。照合の部品は `packages/core` に置き、nd ランタイムの手元のマシン（#7）も同じ部品を使う（決定 1・2）
- 会話の項目・手元の会話・ブリッジの行は、新しいテーブル `db-local` にブリッジの ID で区切って置く。本文は、秘密の形に当たった部分だけを `[伏せ字: <種類>]` に替えて保存する（決定 3・4）
- 利用者は画面の R14 で登録の手順を読み、ブリッジのファイルを取り、その SHA-256 を照合してから手元で `init`・`register`・`run` を打つ。登録した後は、R2 の「手元のマシン」の区画から R17 を開き、会話を 2 秒ごとの読み出しで読む（決定 5）
- ブリッジを外すと、その時点から読み出しは 404 になり、10 分ごとに起きる定期ジョブが残りの行を消す（決定 7）
- ブリッジの使う NDF のコマンドは、ランナーと同じ NDF の契約の照合で CI が確かめる（決定 8）

## 機能一覧

remote.md の機能のうち、この課題で作る範囲は次のとおりである。

| # | 機能 | この課題で作る範囲 | 誰が使うか |
| --- | --- | --- | --- |
| F26 | 手元のマシンにブリッジを登録する・一覧を読む・外す | 登録・一覧・外す。上限は 1 人 10 台（設定の値）で、画面で複数を並べて選ぶのは #403 | ブリッジを登録する本人 |
| F27 | 手元の会話をマシンごとに読む | 役割がオーガナイザーの手元の会話だけ（conductor の会話は #402） | 本人。委任からの読み出しは判定だけを入れる（決定 6） |

## 構成要素

| 要素 | 責務 | 決定 |
| --- | --- | --- |
| ブリッジ（新設。`apps/bridge/`） | `init`（端末の鍵を作りフィンガープリントを出す）・`register`（登録の token を標準入力で受け、最初のハートビートを送る）・`run`（前面で動き、`ndf relay ls` と `ndf relay log --follow` を読み、伏せ字にしてから 1 本ずつ送る）。役割が `organizer` のラッパーだけを読む。esbuild で 1 ファイル `nd-bridge.mjs` に束ねる | 2・4・5・9 |
| DPoP の部品（新設。`packages/core/src/auth/`） | proof を作る関数（ブリッジ用）と、token・proof・nonce・`jti` を machine.md の「要求の検証の判定」の 1〜12 の行の順に照合する関数（API 用）。応答の署名は持たない | 2 |
| 文の伏せ字（`packages/core` に足す） | 文の中の秘密の形に当たった部分だけを `[伏せ字: <種類>]` に替える。ブリッジと API が同じ関数を呼ぶ | 4 |
| 形の正本（`packages/contracts/`） | 手元の会話の操作 5 つ・ブリッジのルート 2 つ・受け口 `bridge`・ブリッジの ID（`brg_`）と token（`ndfb_`）の形・`db-local` の行・委任の範囲の印・秘密の形の 5 行・NDF の契約の使い方 | 1・3・4・6・8 |
| 手元の会話のモジュール（新設。`apps/api/src/modules/local/`） | 登録と上限・外す・ハートビート・会話の項目の受け取り（送らない種類を拒み、伏せ字をもう一度掛け、元の行の ID で重複を除く）・読み出しの認可（I30）・画面で読んだ時刻・操作の記録 | 1・3・4・6 |
| 定期ジョブ（新設。`apps/api/src/entries/` の新しい関数） | 「消し終えていない」印の立つブリッジを引き、その分の行を消す。24 時間を超えて残ったら件数だけを運用の通知へ送る | 7 |
| 画面 | R14 の「手元のマシン」の節と登録のダイアログ・R2 の「手元のマシン」の区画（マシンとオーガナイザーの行）・新しい R17（入力欄を出さない）。R17 は前面にある間だけ 2 秒ごとに読み、端末のキャッシュ（画面が端末の IndexedDB に置く写し）に足す | 5 |
| スタック（`infra/`） | `db-local` の表・受け口 `bridge` の経路（JWT の認可なし）・定期ジョブの関数とスケジュール・`/downloads/` へのブリッジのファイルの配置と SHA-256 の受け渡し | 1・3・5・7 |

DPoP の部品と文の伏せ字は、ブリッジと API の中で呼ぶ部品なので、「処理の流れ」の図には出さない。形の正本とスタックは、ビルドと反映の時に働くので、同じく図に出さない。

## データ構造

単位・関係・空の値の意味は remote.md の「データ構造」のとおりで、この課題では置く表とキーの切り方を決める。列の名前と型の細部は詳細設計が決める。

| 行 | パーティションキー / ソートキー | 消し方 |
| --- | --- | --- |
| ブリッジ | `BRIDGE#<ブリッジ>` / `BRIDGE` | 操作の記録と同じ期間残す（決定 206）。止めた・外したの状態と時刻を持つ |
| 手元の会話 | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>` | 最後に書いてから 30 日で TTL。外したら定期ジョブ |
| 会話の項目 | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>#MSG#<項目の ULID>` | 会話の記録に書かれてから 30 日で TTL。外したら定期ジョブ |
| 元の行の ID の印 | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>#SRC#<元の行の ID>` | 項目と同じトランザクションで「無いときだけ作る」。項目と同じ時刻に消す |
| 利用者の登録 | `USER#<利用者>` / `BRIDGE#<ブリッジ>` | 本人のブリッジの一覧と、上限（10 台）を数える行。外したときに同じトランザクションで消す |
| 画面で読んだ時刻 | `USER#<利用者>` / `READ` | 1 日で TTL（remote.md の「ブリッジが要求を送る順と数」） |

- 手元の入力の行（`BRIDGE#<ブリッジ>` / `INPUT#…`）は #400 が同じ表に足す
- 項目の ID を ULID にするので、ソートキーの順が書いた順になり、`local_messages.list` のカーソルは最後に読んだソートキーで足りる
- 既存のデータの移行は無い

## 入出力のコントラクト

操作の入力・出力・失敗の形は remote.md の「API の操作」と「ブリッジの HTTP のルート」にある。この課題で足すものと、remote.md に無い取り決めは次のとおりである。

| 操作・ルート | 受け口 | 呼べる主体 | この課題での取り決め |
| --- | --- | --- | --- |
| `local_machines.list` | `user` | 本人・範囲を選んだ委任 | 行ごとにブリッジの ID・名前・状態・最後に受けた時刻・ブリッジと NDF のバージョンを返す。応答の頭に、配布物の URL と SHA-256 を返す（決定 5）。`offline` は保存せず、最後に受けた時刻から 180 秒を過ぎていれば読むときに `offline` として返す（決定 7） |
| `local_machines.create` | `user` | 本人の人のログイン（`human_only`） | フィンガープリントと名前を受け、登録の token（`ndfb_<ブリッジの ID>.<秘密の部分>`）と登録のコマンドを 1 度だけ返す。上限を超えたら 409 `local_machine_limit` |
| `local_machines.delete` | `user` | 本人の人のログイン（`human_only`） | 理由 `retired`・`compromised` を受け、ブリッジの行を「外した」にし、「消し終えていない」印を立て、利用者の登録の行を消す（1 つのトランザクション） |
| `local_sessions.list` | `user` | 本人・範囲を選んだ委任 | 役割の値は `organizer`・`conductor` の両方を形に持つ。この課題のブリッジは `organizer` だけを送る |
| `local_messages.list` | `user` | 本人・範囲を選んだ委任 | 手元の会話と、カーソル（最後に読んだ項目の ID）を受け、新しい方へ最大 100 件を返す |
| `bridge.heartbeats.create`（`/v1/bridge/heartbeats/create`） | `bridge` | ブリッジ | ラッパーの一覧は役割が `organizer` のものだけを送る。開いている問いと、ブリッジが `--read-only` で動いているかの印は #400 が足す |
| `bridge.messages.create`（`/v1/bridge/messages/create`） | `bridge` | ブリッジ | 応答の手元の入力の列は、この課題では形だけを持ち、常に空の配列を返す。#400 が中身を入れても形は変わらない |

どの操作も、失敗の形は remote.md の表と同じにする。本人でない人と外したブリッジへの読み出しは 404 `not_found`、ブリッジの要求の検証の失敗は machine.md の「要求の検証の判定」の 1〜12 の行（通知先は登録した本人だけ）である。

要求仕様書の受け入れ条件 1・3・4 が「画面のマシンの詳細」と呼ぶ画面は、この設計では 1 つの画面ではなく、次の画面に当たる。この対応は remote.md の決定 210（一覧を R2、会話を R17、登録を R14 に置く）に従う。

| 受け入れ条件 | 「画面のマシンの詳細」が当たる画面 |
| --- | --- |
| 1（登録したマシンが A のマシンとして出る） | R2 の「手元のマシン」の区画のマシンの見出しと、R14 の「手元のマシン」の節の行 |
| 3（開いている会話の末尾に 5 秒以内に出る） | R17（R2 の区画のオーガナイザーの行から開く） |
| 4（後から開くと、それまでの会話が出る） | R2 の区画のオーガナイザーの行から開いた R17 |

画面は次の要素を持つ。文言は国際化のファイル（`ja.json`・`en.json`）に置く。

| 画面 | 要素 | 取り決め |
| --- | --- | --- |
| R14（自分の設定） | 「手元のマシン」の節・登録のダイアログ | ダイアログは 4 つの手順を順に出す。(1) 配布物の URL と SHA-256 と照合のコマンド。(2) `node nd-bridge.mjs init` を打ち、出たフィンガープリントを入れる欄。(3) 登録の token と `register` のコマンド（1 度だけ表示）。(4) `ndf relay run --name <名前> --role organizer` でオーガナイザーを起動し、`node nd-bridge.mjs run` を打つ。節にはマシンごとに名前・状態・外すボタンを出す |
| R2 | 「手元のマシン」の区画 | マシンごとの見出しの下に、役割がオーガナイザーの手元の会話の行を出す。行を選ぶと R17 を開く。サービスのオーガナイザーの区画とは種類のバッジで見分ける（決定 211） |
| R17 `/m/:machineId/sessions/:sessionName` | 会話の流れ | R15 の会話の流れの部品を使い、入力欄は出さない。前面にある間だけ 2 秒ごとに読み、背面に回ったら止める。つながらない間は端末のキャッシュの分と最後に読んだ時刻を出す |

## 処理の流れ

会話を読む流れは remote.md の「会話を読む」のとおりである。ただし、この課題のブリッジは `ndf relay ls --questions` の代わりに `ndf relay ls` を呼ぶ。`--questions` は開いている問いも出すオプションである。問いを画面へ送る仕組みは #400 が作るので、この課題では使わない。登録と外すは次のように進む。

```mermaid
sequenceDiagram
    participant U as 利用者
    participant W as 画面 R14
    participant A as API
    participant B as ブリッジ
    W->>A: local_machines.list
    A-->>W: 配布物の URL と SHA-256
    U->>B: SHA-256 を照合し init を打つ
    B-->>U: フィンガープリント
    U->>W: フィンガープリントと名前を入れる
    W->>A: local_machines.create
    A-->>W: 登録の token と登録のコマンド（1 度だけ）
    U->>B: register（token を標準入力で渡す）
    B->>A: /v1/bridge/heartbeats/create（DPoP の proof）
    A-->>B: 差し替えた token・サーバーの nonce・要求の間隔
    U->>B: run（前面で動く）
```

```mermaid
sequenceDiagram
    participant W as 画面 R14
    participant A as API
    participant J as 定期ジョブ
    participant T as db-local
    W->>A: local_machines.delete
    A->>T: 外した・消し終えていない印・利用者の登録の行を消す（1 回）
    A-->>W: 外した
    Note over A: この時点から読み出しは 404、ブリッジの要求は 401
    loop 10 分ごと
        J->>T: 印の立つブリッジを引く
        J->>T: ブリッジの ID で、ブリッジの行を除く残りの行を消す
        alt 残りが無い
            J->>T: 印を消す
        else 途中で失敗
            J->>J: 印を残して次の回へ
        end
    end
```

## 非機能の実現方式

| 大項目 | 要求の条件 | 実現方式 | 確認の方法 |
| --- | --- | --- | --- |
| 性能・拡張性 | 書かれてから画面に出るまで 5 秒以内（前提 1） | remote.md の決定 205 のとおり。ブリッジは本人が直近 30 秒に読んでいれば 2 秒ごとに送り、R17 は 2 秒ごとに読む。画面を開いた直後の 20 秒ほどは、ブリッジがまだ 15 秒の間隔で送っているので対象外（remote.md の決定 205） | 検証環境で、画面を開いて 20 秒が過ぎてから計測用の会話で 100 項目を書き、95 パーセンタイルを測る |
| セキュリティ | 見られる人は登録した人だけ。登録していないブリッジの送信を保存しない。秘密の値を送らないか伏せ字にする。読み書きを操作の記録に残し、本文を載せない | I30 の判定を手元の会話のモジュールの 1 か所に置く。ブリッジの要求は受け口 `bridge` で token と proof を照合してから処理する（決定 1・2）。送る種類は `ndf relay log` が絞り、本文はブリッジと API の両方で文の伏せ字を通す（決定 4）。操作の記録は `db-audit` の `USER#<利用者>` に、入口「ブリッジ」か「画面」と操作の名前・件数だけを書く | 「テスト設計」の 5〜7 と I30・I34 の行 |
| 運用・保守性 | 保持の期間と消し方 | remote.md の決定 206。消す仕事は決定 7 の定期ジョブ | 定期ジョブの単体テストで、途中の失敗の後に次の回が残りを消すことを見る |
| システム環境 | macOS・WSL2・EC2 などの Linux | ブリッジは Node.js 24 以上で動く 1 ファイル。OS ごとの分岐は設定のディレクトリの場所だけ | 3 種類のマシンで登録から読み出しまでを手で通し、完了判定に記録する |

要求仕様書の受け入れ条件 3 と前提 1 は、画面を開いた直後の除外を書いていない。この設計では、前提 1 の「ブリッジ・サービス・画面がつながっている状態」を、画面を開いてから 20 秒ほどが過ぎ、ブリッジが 2 秒の間隔で送るようになった後の状態と読み、その状態で 5 秒以内を満たす。この読み方は、承認済みの remote.md の決定 205 が上限の対象外とした範囲と同じである。受け入れ条件 3 の e2e と、上の表の性能・拡張性の行にある確認の方法は、画面を開いて 20 秒が過ぎた後に書いた項目で測る。画面を開いた直後に書いた項目は、20 秒ほどのうちに出れば合格とする。

## 決定の記録

### 決定 1: Cognito のトークンを持たないブリッジの要求を受けるため、ブリッジのルートを新しい受け口 `bridge` に分け、JWT の認可を通さずに関数の中で token と DPoP の proof を照合する

- 質問: ブリッジ向けの 2 つのルートを、今の受け口のどれで受け、どこで認証するか
- 選んだ案: 形の正本の受け口の型に `bridge` を足し、`infra/lib/api-routes.ts` の `API_ENDPOINTS` にも足す。受け口 `bridge` の経路には API Gateway の JWT の認可を付けない。API の関数が要求の頭で token と proof を照合し、通らなければ手元の会話のモジュールを呼ばずに 401 を返す。関数は今の API の関数と同じものを使う
- 理由: ブリッジは人のログインを持たず、Cognito の ID token を出せない。受け口ごとに認証の仕方が決まっている今の形（`user` は JWT、`machine` は DPoP）に合わせれば、経路ごとに認可の有無を書き分けずに済む。受け口 `machine` は nd ランタイムの手元のマシン（#7。チームのマシン）のためのもので、ブリッジは別の登録である（決定 203）
- 採らなかった案: 受け口 `machine` に相乗りする（チームのマシンの行と人のブリッジの行を同じ受け口で見分ける分岐が増え、#7 の実装と同じ判定の表を並んで直すことになる）
- 採らなかった案: ブリッジ専用の Lambda の認可関数を API Gateway に置く（照合する claim `bdh` は、machine.md が DPoP の proof に足した要求の本文の SHA-256 である。本文を受けない認可関数では照合を終えられない）
- 代償: 受け口 `bridge` の経路には API Gateway の前段の拒みが無いので、不正な要求でも API の関数が起きる。費用は要求の数に比例する。不正な要求は、手元の会話のモジュールを呼ぶ前に 401 で早く返す
- 根拠: Value 11・Value 13（MVV バージョン 5）。STD1

### 決定 2: 手元のマシン（#7）と同じ検証を 2 つ作らないため、DPoP の proof の作成と検証を `packages/core` に置き、jose を使う

- 質問: ブリッジが proof を作る部品と、API が proof を検証する部品を、どこに、何で作るか
- 選んだ案: `packages/core/src/auth/` に、proof を作る関数と、machine.md の「要求の検証の判定」の 1〜12 の行を上から順に照合する関数を置く。JWS の署名と検証、JWK のフィンガープリント（RFC 7638 の thumbprint）は jose（LIB1）で行う。照合の関数は、行の読み書き・時計・通知を引数で受け、テストで差し替えられるようにする。覚えておく `jti` の数の上限（ブリッジは 450、nd ランタイムの手元のマシンは 96）と通知先も、呼ぶ側が渡す。応答の署名は持たない（決定 202）
- 理由: ブリッジと nd ランタイムの手元のマシン（#7）は同じ判定の表を使い、違うのは `jti` の上限と通知先だけである。1 か所に置けば、#7 は同じ関数に自分の値を渡すだけで済む。jose は依存を持たず、Node.js と画面のどちらでも動き、JWS と JWK の扱いを標準どおりに実装している
- 採らなかった案: Node.js の WebCrypto の上に JWS の組み立てと検証を自前で書く（署名の形・アルゴリズムの取り違え・`typ` の照合を自分で書き、標準の誤読がそのまま守りの穴になる）
- 採らなかった案: API の手元の会話のモジュールの中にだけ置く（#7 が同じ判定を 2 つ目として書き、片方だけが直る）
- 代償: `packages/core` の依存に jose が 1 つ増える。jose の脆弱性の知らせに応じる対象が増える
- 作り方: ライブラリやサービスを使う・標準に倣う
- 比べた候補: LIB1 / STD1
- 根拠: Value 13・Value 15（MVV バージョン 5）。STD1

### 決定 3: ブリッジの ID で全部を引いて消し、利用者ごとに上限を数えられるよう、新しいテーブル `db-local` を置き、ブリッジの行をブリッジの ID で、本人の一覧と読んだ時刻を利用者の ID で区切る

- 質問: ブリッジ・手元の会話・会話の項目を、どのテーブルに、どのキーで置くか
- 選んだ案: コンテキスト `local` の持ち主のモジュール（手元の会話のモジュール）だけが書くテーブル `db-local` を足す。キーは「データ構造」の表のとおりにする。ブリッジの要求は token の頭のブリッジの ID から `BRIDGE#<ブリッジ>` を 1 回で読む。本人の一覧と上限の数は `USER#<利用者>` の行で読み、`local_machines.create` はブリッジの行と利用者の登録の行を 1 つのトランザクションで作る
- 理由: テーブルを持ち主のモジュールごとに分ける決まり（決定 81）に合う。会話の項目は数が多く、外したときにブリッジの ID で引いて消す（決定 206）ので、ブリッジの ID を区切りにすると 1 つのパーティションの問い合わせで全部が出る。本人の一覧を GSI で引くと結果整合になり、上限の数え漏れが出る
- 採らなかった案: `db-users` の `USER#<利用者>` の下に置く（会話の項目で利用者の行のパーティションが大きくなり、ログインと委任の行と同じパーティションへ書き込みが集まる。ブリッジの要求から利用者の ID を引く手間も増える）
- 採らなかった案: 本人の一覧を `登録した人` の GSI で引く（作った直後の一覧と上限の判定が結果整合になる）
- 代償: テーブルが 1 つ増える。利用者の登録の行とブリッジの行の 2 か所に同じブリッジがあるので、作る・外すは必ず 1 つのトランザクションで書く
- 根拠: Value 10・Value 11（MVV バージョン 5）

### 決定 4: 会話の文を読めるまま秘密だけを隠すため、当たった部分だけを置き換える文の伏せ字の関数を足し、秘密の形のデータに 5 つの形を足す

- 質問: 送る本文（人の発言・AI の応答の文・問い）の秘密の形の値を、どう置き換えるか。今の `redact` をそのまま使うか
- 選んだ案: `packages/core` に、文の中の当たった部分だけを `[伏せ字: <種類>]` に替える関数を足す。秘密鍵の形は `-----BEGIN` の行から対応する `-----END` の行までを 1 つの当たりとして替え、`END` が無ければ文の終わりまでを替える。秘密の形のデータ（`secret-shapes.json`）には次の 5 行を足す。(1) ブリッジの token（`ndfb_`）、(2) AWS の長期のアクセスキー（`AKIA` で始まる 20 字）、(3) Anthropic のキー（`sk-ant-`）、(4) Slack の token（`xoxb-` などの `xox?-`）、(5) `token=`・`secret=`・`password=` の後の値である。今の `redact`（ログと操作の記録の値の木を丸ごと伏せる）は変えない
- 理由: 今の `redact` は当たった文字列を丸ごと替えるので、16,000 字の応答の中の 1 つの token で、応答の全部が読めなくなる。文の伏せ字は会話を読む目的と両立する。秘密の形を `secret-shapes.json` の 1 か所に足せば、ログの伏せ字・生成物の検査・漏れの検査も同じ形で止まる。token に `ndfb_` の接頭辞を付けるのは、GitLab がランナーの token に `glrt-` を付けて秘密の検出に当てたのと同じ理由である（PRD2）
- 採らなかった案: 今の `redact` を会話の本文にもそのまま当てる（1 つの当たりで発言の全部が `[redacted]` になり、画面で読めない）
- 採らなかった案: secretlint（LIB2）の規則で検出する（秘密の形が `secret-shapes.json` と secretlint の規則の 2 か所に分かれ、ログと会話で隠す形が食い違う）
- 代償: 形に当たらない秘密は残る（送る種類を絞る決定 207 で減らす）。`token=` の形は、秘密でない値（`token=xxx` のような例の文）も伏せ字にする
- 作り方: 自前で作る
- 比べた候補: LIB2 / PRD2
- 根拠: Value 7・Value 13（MVV バージョン 5）。PRD2

### 決定 5: 設置した人の API に合うブリッジを新しい配信の資源なしに配るため、反映のたびにブリッジを 1 ファイルに束ねて画面の配信の `/downloads/` に置き、SHA-256 を `local_machines.list` で返す

- 質問: ブリッジのファイルをどこから配り、利用者が受け取ったファイルを何で照合するか
- 選んだ案: 画面と同じ反映で、esbuild（LIB3）で `nd-bridge.mjs` にバンドルする。置き先は画面の配信のバケットの `/downloads/nd-bridge-<SHA-256 の先頭 12 字>.mjs` である。スタックは合成のときにファイルの SHA-256 を求め、API の関数の環境変数に渡す。`local_machines.list` は配布物の URL と SHA-256 を応答の頭に返す。R14 の登録のダイアログはそれを出し、照合のコマンド（`shasum -a 256`・`sha256sum`）を示す。ハートビートの応答の「求める最低のバージョン」を下回ったブリッジは、利用者が同じ手順で入れ直す
- 理由: 設置した人ごとに API の宛先と版が違うので、公開の配布元から 1 つの版を配る形は合わない。画面の配信は反映で古いファイルを消さない（`prune: false`）ので、名前に要約値を入れれば、入れ直しの途中でも前の版を取れる。GitHub のセルフホストのランナーも、取得の画面と登録の token を同じ画面に出し、短い期限の token で登録させる（PRD1）
- 採らなかった案: npm のパッケージとして公開する（設置した人の API の版と合わない版が入りうる。公開の手順と別のリポジトリの資格情報が増える）
- 採らなかった案: 画面のバンドルに SHA-256 を埋める（画面の反映とブリッジの反映の順がずれると、出す値と置いたファイルが食い違う）
- 代償: 自動の更新を持たない（決定 200 の代償のまま）。配布物の目録の署名は #7 の後に回すので、照合は利用者が画面の値で行う
- 作り方: 自前で作る・ライブラリやサービスを使う
- 比べた候補: PRD1 / LIB3
- 根拠: Value 6・Value 18（MVV バージョン 5）。PRD1

### 決定 6: 委任の発行より先に届けるため、委任の範囲「自分の手元のマシン」は形と認可の判定だけを入れ、発行の画面と委任の認証は #11 に残す

- 質問: 決定 204 の「範囲を選んだ委任も読める」を、委任の発行と認証がまだ無い時点で、この課題でどこまで作るか
- 選んだ案: 委任の行と発行の入力欄に、読むだけの印（自分の手元のマシン）を足す。プロジェクトの並びが空でも、この印が立つ委任は発行できる形にする。手元の会話のモジュールの読み出しの認可は、主体の種類（人のログイン・ふつうの委任・オーガナイザー専用の委任）ごとの判定を 1 つの関数で持つ。単体テストでは 4 つの主体を通す。本人の人のログイン・範囲を選んだふつうの委任・範囲を選ばないふつうの委任・オーガナイザー専用の委任である。R14 の委任の発行の画面と、委任の token の認証は #11 が作る。この文書の「範囲を選んだ委任」は、この印が立つふつうの委任を指す
- 範囲が空の委任の扱い: プロジェクトの並びが空で、この印だけを持つ委任が呼べるのは、`local_machines.list`・`local_sessions.list`・`local_messages.list` の 3 つだけにする。ほかの操作では、空の並びを「どのプロジェクトも範囲に入らない」と読む。プロジェクトかチームを対象にする操作は 404 `not_found`、人だけの操作と委任の種類が足りない操作は今の判定のとおり 403 で拒む。api.md の「チームを対象にする操作」の規則は、割り当てたプロジェクトが 1 件以上あり、その全部が範囲に入るときだけ通す。範囲の並びが空の委任は、チームに割り当てたプロジェクトがどれも範囲に入らないので、この規則でも通らない。「範囲の外のプロジェクトが無いから通す」とは読まない。この判定を、範囲の判定の 1 か所（委任の範囲を照合する関数）に置く。`delegations.ts` の `project_ids` の `.min(1)` は、印が立つときだけ空を許す形に直す
- 理由: 受け入れ条件は本人とほかの人の見え方だけを求め、委任を求めない。委任の認証は段 4 の #11 が作るので、ここで作ると #11 の設計を先取りする。形と判定を先に入れれば、#11 は印を発行の画面に出すだけで済み、見える範囲の判定は書き直さない
- 採らなかった案: 委任の種類（`read`・`run`・`manage`）に値を 1 つ足す（種類はプロジェクトの中の操作の重さで、プロジェクトの外の手元の会話とは軸が違う）
- 採らなかった案: この課題で委任の発行と認証も作る（#11 の範囲を前倒しし、第一の目標が届くまでが延びる）
- 代償: #11 が入るまで、委任のエージェントは手元の会話を読めない
- 根拠: Value 4・Value 18（MVV バージョン 5）

### 決定 7: 外したブリッジの会話を確実に消すため、定期ジョブの関数をこの課題で作って EventBridge Scheduler で 10 分ごとに起こし、ブリッジの `offline` は保存せずに読むときに導く

- 質問: 外したブリッジの行を消す仕事と、最後の要求から 180 秒で `offline` にする移りを、何で動かすか
- 選んだ案: プラットフォームの設計の定期ジョブを 1 つの関数として作り、EventBridge Scheduler（LIB4）の 10 分ごとのスケジュールで起こす。この課題の仕事は「消し終えていない」印の立つブリッジの分を消すことだけで、ほかの仕事は後の課題が同じ関数に足す。`offline` は、読み出しのときに最後に受けた時刻から 180 秒を過ぎていれば返す値とし、行には書かない
- 理由: 外す操作の中で全部を消すと、項目の数によっては関数の時間に収まらず、途中で失敗すると消し残りの印も残らない。10 分ごとなら月 4,320 回で、Scheduler の無料の枠（月 1,400 万回）に収まる。ブリッジの要求は、ブリッジの行を token の組と `jti` を条件にして書き換える。別の仕事が同じ行へ `offline` を書くと、この条件付きの書き込みと競合し、ブリッジの要求の 409 が増える
- 採らなかった案: EventBridge のルールのスケジュール式（LIB5。同じ目的の新しい仕組みとして Scheduler が案内されている）
- 採らなかった案: `local_machines.delete` の中で全部を消す（時間の上限と途中の失敗で消し残る）
- 代償: 外してから行が消えるまで最大 10 分と処理の時間が掛かる。その間も読み出しは 404 で、ブリッジの要求は 401 になる（I30）
- 作り方: ライブラリやサービスを使う
- 比べた候補: LIB4 / LIB5
- 根拠: Value 6・Value 7（MVV バージョン 5）

### 決定 8: NDF の形が変わったときに CI で気づけるよう、ブリッジの使う NDF のコマンドを NDF の契約の使い方に足し、NDF の契約の一覧へ 3 つのインタフェースを載せることを NDF に求める

- 質問: ブリッジが呼ぶ `ndf relay ls`・`ndf relay log`・`ndf relay run --role organizer` の形を、何で確かめるか
- 選んだ案: remote.md が NDF へ求める変更の一覧に、1 つ加える。3 つのコマンドを、NDF の契約の `contracts/domains/entrypoints.json` のインタフェースとして載せることである。このリポジトリの NDF の契約の使い方（`packages/contracts/data/ndf-contract-use.json`）に、ブリッジの使い方（実行の場は手元）を足す。今の CI の `ndf-contract` が、それを `ndf-pin.json` で固定した NDF の版の契約と照合する。ブリッジは起動のときに NDF のバージョンを読み、ハートビートで送る
- 理由: NDF の契約の照合は、ランナーの使い方ですでに動いている。同じ照合にブリッジを入れれば、NDF の版を `ndf-pin.json` で上げたときに、ブリッジが使うコマンドの消失や形の変化を CI が落とす。契約の一覧に無いコマンドは、照合の対象にできない
- 採らなかった案: ブリッジが実行の時に NDF のバージョンだけを見る（形の変化は利用者の手元で初めて分かる）
- 代償: ai-plugins への依頼が、コマンドを足すことに加えて契約の一覧へ載せることまで広がる。起票は持ち主の承認が要る（「人へ残す判断」）
- 根拠: Value 14・Value 17（MVV バージョン 5）

### 決定 9: 利用者の環境の設定を黙って書き換えないため、ブリッジは前面で動くコマンドにし、常駐の設定（launchd・systemd）を自分で書かない

- 質問: ブリッジを常駐させる仕組みを、ブリッジが自分で入れるか
- 選んだ案: `run` は前面で動き、止めるまで動き続ける。ログイン時に起こしたい利用者のために、launchd と systemd のユーザー単位の設定の例を運用の文書に置く。ブリッジはこの設定を入れず、入れる操作は利用者が文書の例を写して手で行う。ブリッジは設定のディレクトリ（macOS は `~/Library/Application Support/nd-bridge/`、ほかは `$XDG_CONFIG_HOME/nd-bridge/`）の外に書かない
- 理由: OS ごとの常駐の設定を書くと、利用者の環境を利用者の知らないところで変える（共通原則の C6）。前面のコマンドなら、tmux・端末・常駐の設定のどれで動かすかを利用者が選べ、止めるのも端末で止めるだけで済む
- 採らなかった案: `register` の最後に launchd と systemd の設定を書き込む（利用者の環境を黙って書き換え、OS ごとの分岐が増える）
- 代償: 利用者が端末を閉じるとブリッジも止まる。その間の会話は送った位置から送り直されるので欠けない（決定 209）
- 根拠: Value 1・Value 11（MVV バージョン 5）

## 影響と危険

- **働く範囲**: このリポジトリ（形の正本・横断の部品・API・画面・ブリッジ・スタック・全体の設計の文書）。NDF（devbasex/ai-plugins）には、`ndf relay log` と `ndf relay run --role organizer` と、契約の一覧への 3 つのインタフェースの掲載を求める
- **プロジェクトごとに違うもの**: 無い。登録の上限（1 人 10 台）と API の宛先は、設置ごとの設定の値と登録のコマンドで受ける
- **当たるモード**: `standard`

| 危険 | 扱い |
| --- | --- |
| 持ち主のオーガナイザーは今 `ndf relay run` の外で動いており、このままではブリッジが読めない | 登録のダイアログの手順 (4) で、`ndf relay run --name <名前> --role organizer` での起動を示す。ブリッジは役割が `organizer` のラッパーが 1 本も無いとき、端末に起動の仕方を出す |
| `ndf relay log` と `--role` が入った NDF のリリースが出るまで、実装を終えられない | NDF のリリースを待たずに、形の正本・API・画面・ブリッジの作業を進められる。ブリッジのうち NDF を呼ぶ部分は、偽の `ndf` で単体テストを通す。NDF の版の更新と NDF の契約の照合の行は、リリースの後の作業にする |
| 実装の始まりは #4 の実装に依る | 開発計画の順のまま、#4 が `develop` へ入った後に始める。#4 の設計にあるセッションと利用者の行の形を前提にし、#4 の実装の形が違えば、この課題の詳細設計を合わせる |
| 全体の文書へ移す（決定 213）とき、同じ時期の別の作業が同じ表を直す | 既存の行を書き換えず、表の末尾に行を足す。ルートの数を 17 本にする変更は、生成のスクリプトとルートの e2e を同じ変更で直す |
| 秘密の形に `token=` などを足すと、生成物の検査・漏れの検査が今のサンプルと文書に当たりうる | 実装の中で、足した形で `npm run check` と漏れの検査を通し、当たった見本は作り物の値に直す |
| 定期ジョブの関数とスケジュールを足すと、アプリのスタックの資源が増える | 反映のパイプラインでだけ反映する。費用は月 4,320 回の起動で、Scheduler の無料の枠に収まる |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1 | 本人の人のログインで `local_machines.create` を呼び、返った token でブリッジが最初のハートビートを送ると、`local_machines.list` と R2・R14 にそのマシンが本人のマシンとして出る。委任からの `create` は 403 `human_only` | フィンガープリントの照合を外す。登録待ちから `online` へ移らない |
| 2 | 偽の `ndf relay log` が出した項目を、画面を開かずにブリッジが送ると、手元の会話の項目として保存される。同じ元の行の ID を 2 回送っても 1 件だけ残る | 元の行の ID の印を外す。役割が `conductor` のラッパーの項目を送る |
| 3 | R17 を開いている間に項目が足されると、再読み込みなしで末尾に出る（e2e）。背面に回ると読み出しが止まる | 読み出しの間隔を止める。カーソルを進めずに同じ項目を 2 回出す |
| 4 | 保存済みの項目が、後から開いた R17 に書いた順に出る。100 件を超える分はカーソルで続きが出る | ソートキーを ULID 以外にして順が崩れる |
| 5・I30 | ほかの人・同じチームの人・範囲を選ばない委任・オーガナイザー専用の委任・外した後で、`local_machines.list`・`local_sessions.list`・`local_messages.list` を呼ぶと 404 か空の一覧で、件数にも出ない。範囲を選んだ委任は読める（判定の関数の単体テスト） | 認可の判定を外す。登録した人の照合をチームの席の照合に替える |
| 5・I30（範囲が空の委任） | プロジェクトの並びが空で「自分の手元のマシン」の印だけを持つ委任は、手元の会話の 3 つの読み出しは本人の分を読める。操作の表のほかの全操作（プロジェクト・チーム・利用料・委任・手元のマシンの `create`・`delete` などを、操作の表から機械で並べる）を呼ぶと、どれも 403 か 404 になる（範囲の判定の関数の単体テスト） | 空の並びを「全部が範囲に入る」と読む。印だけで手元の会話の外の操作を通す。新しく足した操作が表から漏れる |
| 6 | token が無い・偽の token・登録した鍵でない proof・`jti` の重なり・古い nonce の要求は、machine.md の判定の表のとおりに 401 になり、何も保存されない。退いた token（差し替えで使えなくした token。machine.md の判定の表の「退いた値」）を正しい proof で出すと、ブリッジが「止めた」になり、以後の要求が 401 `machine_suspended` になる（判定の表の 12 の行） | 判定の表の行を 1 つ外す。401 の前に項目を書く |
| 7・I34 | ツールの入力と結果・考えの過程を含む項目を API へ直に送ると、その項目だけが `rejected` になり、ほかの項目は保存される。5 つの足した形と秘密鍵のブロックを含む発言は、当たった部分だけが `[伏せ字: <種類>]` になって保存され、画面にも伏せ字で出る。ブリッジのログに本文と token が出ない | 文の伏せ字を外す。当たった文を丸ごと替える。混ぜた送信の全体を 400 にする |
| 8 | ブリッジは `ndf relay ls` と `ndf relay log` だけを呼び、会話の記録のファイルと NDF の保存先に書かない。API がつながらない・5xx の間も、ブリッジは落ちずに送った位置を進めず送り直す。ブリッジを止めても、手元のオーガナイザーのラッパーは動き続ける（手動の確認） | ブリッジが `ndf relay` のほかのサブコマンドを呼ぶ。つながらない間にカーソルを進める |
| 9 | `npm run check` と `npm run e2e` が通る。ルートの e2e と生成のスクリプトが 17 本を前提にする | ルートの表と生成のスクリプトの本数が食い違う |
| 非機能のセキュリティ（操作の記録） | 5 つの操作とブリッジの 2 つのルートの呼び出しが、`db-audit` に入口と操作の名前つきで残り、会話の本文が記録に無い | 記録を書かない。本文を記録に書く |
| 非機能の運用・保守性 | 外した直後の読み出しが 404 になり、定期ジョブの後に項目が残らない。途中で失敗したら印が残り、次の回が残りを消す | 印を先に消す。外す操作で印を立てない |

詳細設計書は [issue-399-design-detail.md](./issue-399-design-detail.md)（新設する関数が 2 つ以上あるため、別ファイルにする）。

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #399 | 実装する | — | `docs/design/overview.md`、`docs/design/api.md`、`docs/design/data.md`、`docs/design/screens.md`、`docs/design/detail.md`、`docs/design/remote.md`、`packages/contracts/src/operation.ts`、`packages/contracts/src/ids.ts`、`packages/contracts/src/tokens.ts`、`packages/contracts/src/tables.ts`、`packages/contracts/src/operations/index.ts`、`packages/contracts/src/operations/local.ts`（新設）、`packages/contracts/src/operations/bridge-endpoint.ts`（新設）、`packages/contracts/src/operations/delegations.ts`、`packages/contracts/src/rows/local.ts`（新設）、`packages/contracts/src/rows/users.ts`、`packages/contracts/data/secret-shapes.json`、`packages/contracts/data/ndf-contract-use.json`、`packages/contracts/generated/`、`packages/contracts/test/local-operations.test.ts`（新設）、`packages/core/package.json`、`packages/core/src/redact.ts`、`packages/core/src/auth/dpop.ts`（新設）、`packages/core/src/auth/authenticate.ts`、`packages/core/src/authorize.ts`、`packages/core/src/audit.ts`、`packages/core/src/db.ts`、`packages/core/test/redact.test.ts`、`packages/core/test/dpop.test.ts`（新設）、`packages/core/test/authorize.test.ts`、`apps/api/src/modules/local/`（新設）、`apps/api/src/entries/api-fn.ts`、`apps/api/src/entries/scheduled-fn.ts`（新設）、`apps/api/test/modules/local.test.ts`（新設）、`apps/api/test/scheduled-fn.test.ts`（新設）、`apps/bridge/`（新設）、`apps/web/scripts/build-route-operations.ts`、`apps/web/src/routes/route-table.ts`、`apps/web/src/routes/route-operations.generated.ts`、`apps/web/src/routes/router.tsx`、`apps/web/src/app/compose.ts`、`apps/web/src/screens/organizers.tsx`、`apps/web/src/screens/me.tsx`、`apps/web/src/screens/conversation.tsx`、`apps/web/src/screens/local-session.tsx`（新設）、`apps/web/src/offline/snapshot-kinds.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/route-table.test.ts`、`apps/web/e2e/local-machines.spec.ts`（新設）、`apps/web/e2e/routes.spec.ts`、`infra/lib/api-routes.ts`、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/test/api-routes.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/scheduled.test.ts`（新設）、`ndf-pin.json`、`package.json`、`package-lock.json` |

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| devbasex/ai-plugins へ、`ndf relay log` と `ndf relay run --role organizer` と、3 つのインタフェースの契約の一覧への掲載（決定 8）を求める課題を起票するかは C5 に当たるため、持ち主が決める | C5 | このリポジトリの外のリポジトリへ起票する |
| API に受け口 `bridge` と DPoP の認証を足し、委任の形に「自分の手元のマシン」の印を足す（決定 1・2・6）かは C2 に当たるため、持ち主が決める | C2 | 誰が何をできるか（新しい主体の種類と委任の範囲）が変わる |
| ブリッジが登録の token（`ndfb_`）と端末の鍵を利用者の PC の設定のディレクトリに 0600 で置く（決定 9）かは C1 に当たるため、持ち主が決める | C1 | 新しい秘密を作り、利用者の PC に置く |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| `ndf relay run` の中で動かしたときの手元のオーガナイザーの使い勝手 | 持ち主のオーガナイザーは今ラッパーの外で動いている。ラッパーの中では会話の切り替え（セグメント）が入る。持ち主が長い時間使って困ることが無いかは、NDF のリリースの後に持ち主のマシンで動かして確かめる |
| NDF の `ndf relay log` の出力の細部 | 出力の形は remote.md の契約で決めたが、NDF の実装の細部（カーソルの形・`--follow` の止まり方）は NDF のリリースで分かる。ブリッジの単体テストの偽の `ndf` を、リリースの出力に合わせて直す |
| 3 種類のマシンでのブリッジの動作 | macOS・WSL2・EC2 の Linux で `nd-bridge.mjs` と `ndf relay log --follow` が動くかは、実装の完了判定で手で通して確かめる |
| 5 秒の上限の実測 | 検証環境に反映した後に、非機能の確認の方法で 95 パーセンタイルを測る |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | DPoP の proof の作成と検証の形は RFC で決まっている |
| 主要な製品 | 調べる | 手元で動くエージェントを、設置したサービスへ一度だけの token で登録させる製品と、その token の形の付け方を比べる |
| ライブラリとサービス | 調べる | JWS の部品・束ねる部品・秘密の検出・定期の起動の仕組みを選ぶ |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | RFC 9449（DPoP） | 要求ごとに鍵で署名した proof を付け、token をその鍵に結ぶ。サーバーの nonce を `use_dpop_nonce` で渡す | 照合の順と失敗の形を machine.md の判定の表のとおりにし、部品を 1 か所に置く（決定 1・2） | [remote.md の STD200](../docs/design/remote.md#標準仕様)（前の調査の取得を引いた） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | GitHub Actions のセルフホストのランナー | 登録の token を REST API か画面で発行し、`config.sh` に渡して登録する。登録の token は 1 時間で切れる。使い捨ての just-in-time のランナーもある | 画面で短い期限の token を出し、手元のコマンドで登録する形を採る（決定 5） | https://docs.github.com/en/rest/actions/self-hosted-runners ・ https://github.blog/changelog/2023-06-02-github-actions-just-in-time-self-hosted-runners/ （2026-12-09。検索の結果の要約で読んだ） |
| PRD2 | GitLab Runner の認証の token | ランナーの token に `glrt-` の接頭辞を付け、秘密の検出と漏れたときの対応に使う。漏れたら token を差し替えずにランナーを外して作り直す | ブリッジの token に `ndfb_` を付け、秘密の形のデータに足す（決定 4） | https://gitlab.com/gitlab-org/gitlab/-/issues/383198 ・ https://archives.docs.gitlab.com/17.2/ee/user/application_security/secret_detection/pipeline/detected_secrets.html （2026-12-09。検索の結果の要約で読んだ） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | jose | 6.3.1 | MIT | 2026-12-08 | 無し | 満たす。JWS の署名と検証・JWK の thumbprint を、依存なしで Node.js と画面の両方で扱える | `npm view jose version license time.modified` （2026-12-09） |
| LIB2 | secretlint（`@secretlint/core`） | 14.1.0 | MIT | 2026-11-22 | 無し | 一部。秘密の検出の規則を持つが、規則が `secret-shapes.json` と別の 1 か所になり、当たった部分の置き換えは自分で書く | `npm view @secretlint/core version license time.modified` （2026-12-09） |
| LIB3 | esbuild | 0.28.2 | MIT | 2026-08-08 | 無し | 満たす。`infra/` がすでに依存し、Lambda の束ねに使っている | `npm view esbuild version license time.modified` （2026-12-09） |
| LIB4 | Amazon EventBridge Scheduler | — | AWS のサービス | — | 無し | 満たす。Lambda を定期に起こせ、月 1,400 万回の起動まで無料、超えた分は 100 万回あたり 1 ドル | https://aws.amazon.com/eventbridge/pricing/ （2026-12-09。検索の結果の要約で読んだ） |
| LIB5 | EventBridge のルールのスケジュール式 | — | AWS のサービス | — | 無し（Scheduler を新しい仕組みとして案内している） | 一部。定期の起動はできるが、新しく作るなら Scheduler が案内されている | https://builder.aws.com/content/3KlUsGddUtlTJTEihmtO40vu6MG/free-aws-cron-jobs-eventbridge-scheduler-and-step-functions （2026-12-09。二次の資料） |

### 確かめられなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| GitHub のランナーの取得の画面が SHA-256 の照合のコマンドを出すこと | 検索「GitHub Actions add self-hosted runner registration token expires one hour shasum validate hash」 | 検索の結果に照合の手順の文書が出なかった。決定 5 の照合は、手元のマシンの設計（machine.md の決定 167）に倣う |
| EventBridge Scheduler の rate 式の細部 | 検索「Amazon EventBridge Scheduler rate expression Lambda target pricing free tier 14 million invocations」 | 単価と無料の枠だけを読み、rate 式の公式の文書は読んでいない。実装で CDK の型から確かめる |

調べた量: 候補 8 件・取得の試み 6 回。
