# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする詳細設計（#399）

元の設計書は [design.md](design.md)、要求は [requirements.md](requirements.md) にある。受け入れ条件の番号は要求仕様書のもの、決定 1〜31 は設計書のもの、決定 200〜221 と不変条件 I30〜I35 は [remote.md](../../docs/design/remote.md) のものである。

この文書は詳細設計の入口である。詳細設計は責務ごとに 4 つのファイルに分けてあり、この文書は、どの部品がどのファイルにあるか（モジュールマップ）、部品の間で何が受け渡されるか、各ファイルの要約だけを持つ。関数の仕様・異常系の処理・分岐の条件と結果・内部のデータと定数・並行と排他・ログと記録の出力・既存の部品の再利用・単体テストの観点は、各ファイルの節にある。承認する人と読み手は、この文書の要約と受け渡しの図で全体を掴み、要る部品の節だけをリンクから開いて読む。実装する人とコードレビュー担当は、触るファイルの行から詳しい節へ進む。

作るものは、nd ランタイム（利用者の PC で、インストールした利用者の OS ユーザーの常駐サービスとして動き、サービスとだけ HTTPS と WSS で話すプログラム。`apps/nd-runtime/`）の最小構成・開発コンテナの会話ログを読む収集コンテナ・端末キーの保管庫・状態の確認と一時停止のコマンド・手元のマシンのモジュール・手元の会話のモジュール・定期ジョブ・スタック・フロントエンドの会話ログのパーサーと描き方と R2・R14・R17 の画面である。

新設する関数は 4 つのファイルの合計で 152 個（スキーマの正本と DPoP の部品 11・サーバー 53・nd ランタイム 45・フロントエンド 43）、シグネチャか責務を変える既存の関数は 10 個（サーバー 5・フロントエンド 5）ある。新設する関数が 2 つ以上あるときは詳細設計を設計書と別のファイルにする決まりなので、設計書から分けた。

R2・R14・R17 の画面の番号と、オーガナイザー・レーン・ラッパー・メタデータ・置き場・status などの言葉の意味は、設計書の「[今の姿](design.md#今の姿)」の用語の表と「[入出力のコントラクト](design.md#入出力のコントラクト)」の画面の表にある。

## 詳細設計のファイル

| ファイル | 持つもの | 主な節 |
| --- | --- | --- |
| [design-detail-shared.md](design-detail-shared.md) | サーバー・nd ランタイム・フロントエンドが同じ形を読む部品 | [スキーマの正本](design-detail-shared.md#スキーマの正本)・[セッションの状態の形](design-detail-shared.md#セッションの状態の形localsessionstatus)・[DPoP の部品](design-detail-shared.md#dpop-の部品) |
| [design-detail-server.md](design-detail-server.md) | API の関数（`apps/api/`）とスタック（`infra/`） | [手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[定期ジョブ](design-detail-server.md#定期ジョブ)・[スタック](design-detail-server.md#スタック) |
| [design-detail-nd-runtime.md](design-detail-nd-runtime.md) | 利用者の PC で動く nd ランタイム（`apps/nd-runtime/`） | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[収集コンテナ](design-detail-nd-runtime.md#収集コンテナ)・[状態の確認と送るのを止める操作](design-detail-nd-runtime.md#状態の確認と送るのを止める操作)・[ai-plugins 側との契約](design-detail-nd-runtime.md#ai-plugins-側との契約)・[端末キーの保管庫](design-detail-nd-runtime.md#端末キーの保管庫) |
| [design-detail-frontend.md](design-detail-frontend.md) | ブラウザで手元の会話を読む部分（`apps/web/`） | [会話ログのパーサー](design-detail-frontend.md#会話ログのパーサー)・[描き方と守り](design-detail-frontend.md#描き方と守り)・[状態と性能](design-detail-frontend.md#状態と性能)・[画面](design-detail-frontend.md#画面)・[会話以外の情報の見せ方](design-detail-frontend.md#会話以外の情報の見せ方)・[問いのカードと入力欄の置き場所](design-detail-frontend.md#問いのカードと入力欄の置き場所) |

### スキーマの正本と DPoP の部品（design-detail-shared.md）

この設計では、共通の部品を次のようにする。

- `packages/contracts` に、操作の表の行（`machines.*`・`local_sessions.list`・`local_messages.list`・`machine_downloads.list`）・`db-local` の行のキー・エンドポイント `machine` の要求と応答とメタデータ（チャンク・`statuses`・欠落範囲の理由 `gap_reason`（値は `missing` と `paused`）・ハートビートの一時停止 `paused` と置き場 `places`）・426 と 429 の本文 `machineProblem`・版のヘッダの名前・量の上限の既定を置く
- セッションの状態の形 `LocalSessionStatus` を `local-session-status.ts` の 1 か所に置く。NDF の statusline・nd ランタイム・サーバー・フロントエンドの 4 者が読み、知らない項目と形の外の項目を落とす（設計書の決定 21）
- `packages/core` に DPoP の proof の組み立て（署名は引数の署名器に任せる）と、全体の設計の machine.md（手元のマシンの守りの設計）の「要求の検証の判定」の表の順に token・proof・nonce・`jti` を照合する関数を置き、nd ランタイムとサーバーが同じ関数を使う（設計書の決定 2）
- 主な節: [関数の仕様](design-detail-shared.md#関数の仕様)・[内部のデータと定数](design-detail-shared.md#内部のデータと定数)・[DPoP の部品](design-detail-shared.md#dpop-の部品)

### サーバー（design-detail-server.md）

この設計では、サーバーの部品を次のようにする。

- 手元のマシンのモジュールは、登録（利用者ごとのマシンの数の上限つき）・一覧・登録解除と、エンドポイント `machine` と WebSocket の `$connect` の照合を「経路 → 版（426）→ token と proof（401）→ 要求の数（429）→ 本文の形」の順に行い、ハートビートで一時停止と置き場の一覧を受ける（設計書の決定 1・24・26・28・30）
- 手元の会話のモジュールは、チャンクとセッションの状態を受け、保存の量の上限（429）を判定し、会話の一覧に置き場と status を付けて返し（本体を指定したときはそのサブエージェントの会話も返し）、チャンクを新しい方からも古い方へも読ませる（`direction`）（設計書の決定 12・17・20・21・28）
- 定期ジョブは、登録を解除したマシンの会話の行を消す。#131（退会と削除）が削除待ちの行を書いた利用者については、その人のマシンを登録解除と同じ扱いにして会話の行を消し、マシンの行など持ち主のパーティションの行も消す（設計書の決定 7・29）
- スタックは、設置の設定の量の上限と最小の版を関数の環境変数へ入れる
- 主な節: [手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[定期ジョブ](design-detail-server.md#定期ジョブ)・[スタック](design-detail-server.md#スタック)

### nd ランタイム（design-detail-nd-runtime.md）

この設計では、nd ランタイムを次のようにする。

- 設置（`install`・`uninstall`）・端末キー（`init`）・登録（`register`）・常駐（`run`）。`run` は変化があったときだけ、複数の手元の会話のチャンクと status を 1 本の要求にまとめて送り、426 で止まり、429 で `Retry-After` だけ待ち、一時停止の間はハートビートだけを送る（設計書の決定 11・14・26・28・30）
- 会話ログの置き場を、セッションファイルの設定のディレクトリ（`CLAUDE_CONFIG_DIR`）の下の `projects/` に限って確認し、NDF の relay（`ndf relay run`）が Claude のアカウントを替えて会話を続け、会話ログのパスが別の設定のディレクトリへ変わっても、1 本の会話として送る。本体の会話ログの隣のサブエージェントの会話ログも、本体に従う別の手元の会話として、meta.json の呼び出しの ID を付けて送る（設計書の決定 20・23）
- 開発コンテナの会話は、収集コンテナへの `docker exec` を回ごとに 1 回打って集め、置き場（ホストと各コンテナ）の名前と状態をハートビートで送る（設計書の決定 13・24）
- `nd-runtime status`・`pause`・`resume` と、状態ディレクトリの 7 日・10 MB で回すログ。NDF のラッパーと statusline との契約（セッションファイルの `config_dir`・`relay`、status のファイル、`--no-relay`）（設計書の決定 8・26・27）
- 主な節: [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[収集コンテナ](design-detail-nd-runtime.md#収集コンテナ)・[状態の確認と送るのを止める操作](design-detail-nd-runtime.md#状態の確認と送るのを止める操作)・[ai-plugins 側との契約](design-detail-nd-runtime.md#ai-plugins-側との契約)・[端末キーの保管庫](design-detail-nd-runtime.md#端末キーの保管庫)

### フロントエンド（design-detail-frontend.md）

この設計では、フロントエンドを次のようにする。

- 会話ログのパーサー（`apps/web/src/transcript/`）は、1 行を写しの表（行の種類ごとに、行の項目への分け方を決めた対応表）で行の項目に分ける `classifyLine` と、同じ `message.id`・ツールの呼び出しと結果・要約の境目をまとめる `foldEntries` を持ち、知らない形は見える形で出す（設計書の決定 15）
- 描き方は会話を信頼しない入力として扱い、HTML の文字列を作らず今の `DocumentBody` の構文木から描き、外へのリンクは確認してから開き、画像は押したときだけ描く（設計書の決定 16・18）
- 性能は、末尾のページから読み「古い分を読む」で前へ足し、解析を Web Worker で行い、持つ量を 24 MB で切り、仮想化をしない（設計書の決定 17・19）
- 画面は、R2 の「手元のマシン」をマシン → 置き場 → オーガナイザーとレーンの 3 段にし、R17 の見出しに置き場と status を statusline の並びで出し、サブエージェントの会話を本体の `Agent` の呼び出しのカードの中に畳んで開いたときだけ読み、問いのカード（問いに答える #400 が中身を作る）は答えられない読むだけの形で描き、入力欄（会話を送る #401 が作る）は置く場所だけを作る（設計書の決定 20・22・25・31）
- 主な節: [会話ログのパーサー](design-detail-frontend.md#会話ログのパーサー)・[描き方と守り](design-detail-frontend.md#描き方と守り)・[状態と性能](design-detail-frontend.md#状態と性能)・[画面](design-detail-frontend.md#画面)・[会話以外の情報の見せ方](design-detail-frontend.md#会話以外の情報の見せ方)

## 部品の間の受け渡し

この設計では、データは nd ランタイム → API → フロントエンドの順に流れる。逆向きに流れるのは、WebSocket の `wake` と、HTTP の応答に載せる送信の間隔（`request_interval_seconds`）・426・429 だけにする。会話ログのバイト列は、どの部品も中身を変えずに運び、形式を読むのはフロントエンドのパーサーだけである（設計書の決定 4）。

```mermaid
flowchart LR
    subgraph PC[手元のマシン]
        SF[("共有ディレクトリ sessions/<br/>セッションファイル・status のファイル")]
        TL[("会話ログ<br/>設定のディレクトリの projects/<br/>本体と subagents/")]
        CC[収集コンテナ<br/>collect]
        NR[nd ランタイム run]
    end
    subgraph SV[サービス]
        MA[手元のマシンのモジュール<br/>経路・版・照合・要求の数]
        LO[手元の会話のモジュール<br/>チャンク・status・保存の量]
        DB[(テーブル local)]
        WS[WebSocket API]
    end
    subgraph WB[フロントエンド]
        LIST[R2・R14<br/>machines.list・local_sessions.list]
        R17[R17<br/>local_messages.list]
        WK[Web Worker<br/>パーサー]
    end
    SF --> NR
    TL --> NR
    CC -->|docker exec の標準出力| NR
    NR -->|ハートビート: paused・places・sessions・statuses| MA
    NR -->|チャンクの要求: chunks・statuses| MA
    MA -->|426・429・間隔| NR
    MA --> LO
    LO --> DB
    MA --> DB
    LO -->|見る人が来たら| WS
    WS -->|wake| NR
    DB --> LIST
    DB --> R17
    R17 -->|チャンクのバイト列| WK
    WK -->|表示単位| R17
```

この設計で部品の間に受け渡すものを次に示す。

| 受け渡すもの | nd ランタイム（出す所） | API（受けて持つ所） | フロントエンド（見せる所） | 詳しい所 |
| --- | --- | --- | --- | --- |
| 会話のチャンク | セッションファイルが指す会話ログを、送信済みのオフセットから 256 KB までに切り、メタデータを付けて、発言の増えた手元の会話ごとに 1 つずつ 1 本の要求にまとめる（16 個・1 MB まで） | 開始オフセットと直前の 4 KB の SHA-256（`prev_tail_sha256`）で照合し、チャンクの行と手元の会話の行を 1 回のトランザクションで書く。結果はチャンクごと | `local_messages.list` を末尾のページから読み（`direction: "older"`）、2 秒ごとに新しい方へ読む。Worker でつないで行にし、表示単位にまとめる | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[会話ログのパーサー](design-detail-frontend.md#会話ログのパーサー)・[状態と性能](design-detail-frontend.md#状態と性能) |
| サブエージェントの会話 | 本体の会話ログの隣の `<会話の ID>/subagents/agent-*.jsonl`（64 本まで）を、本体と同じラッパーの ID と `agent_id`・`parent_file_id`・`tool_use_id`（meta.json の `toolUseId`）を持つ別の手元の会話として、本体と同じ規則で送る。ハートビートの `sessions` には載せない | 行のソートキーを `SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#<エージェントの ID>` にする。`local_sessions.list` はふだん本体だけを返し、本体を指定したときだけそのサブエージェントの会話を返す | R2 には出さない。R17 では本体の `Agent`（前の版は `Task`）の呼び出しのカードの中に畳み、開いたときだけ `agent_id` で読み、Worker の別の流れ（同時に 3 つまで）で同じ描き方で出す | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[単位へのまとめ方](design-detail-frontend.md#単位へのまとめ方) |
| status（セッションの状態） | NDF の statusline が書いた `sessions/<ラッパーの ID>.status.json` を中身を読まずに、変わったときだけ `statuses` に載せる（画面で誰も会話を見ていない間は、60 秒ごとの送信の回に乗る） | `LocalSessionStatus` で読んで知らない項目を落とし、セッションごとの状態の行に最新の 1 つだけ上書きする（30 日で消す） | `local_sessions.list` の `status` を、R17 の見出しに statusline の並びで、R2 の行には、コンテキストの使用率を出す（80% 以上で注意の色）。利用上限の使用率（5 時間と 7 日の高い方）は、その値自身が 80% 以上のときだけ出す。5 分より古い値は弱めて出す | [セッションの状態の形](design-detail-shared.md#セッションの状態の形localsessionstatus)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[会話以外の情報の見せ方](design-detail-frontend.md#会話以外の情報の見せ方) |
| 置き場（ホストとコンテナ） | ホストのセッションは `host`、開発コンテナのセッションはディレクトリのコンテナの ID と、`container.json` の名前を付ける。コンテナの状態（`running`・`stopped`・`removed`）はハートビートの `places` で送る | マシンの行の `places` と手元の会話の行のコンテナの名前に持つ。表示のための情報で、認可に使わない | R2 をマシン → 置き場 → オーガナイザーとレーンの 3 段にし、R17 の見出しに置き場を出す | [収集コンテナ](design-detail-nd-runtime.md#収集コンテナ)・[手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[画面](design-detail-frontend.md#画面) |
| 一時停止と送らない指定 | `--no-relay` のセッションは開かず、ハートビートにも載せない。`pause` の間はハートビートだけを `paused: true` で送り（`places` は載せない）、再開で止めていた間を `gap_reason: "paused"` の欠落範囲にする | マシンの行の `paused` だけを書き、手元の会話の行も状態の行も書かない | R2・R14・R17 のマシンに「一時停止中」を出し、欠落範囲を「この間は送るのを止めていました」と出す | [状態の確認と送るのを止める操作](design-detail-nd-runtime.md#状態の確認と送るのを止める操作)・[手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[画面](design-detail-frontend.md#画面) |
| 量の上限 | 429 の `Retry-After` だけ待つ。保存の量の上限で 429 を受けている間（429 の本文の理由が `storage_limit`）も、ハートビートは送る。送信済みのオフセットを進めない | マシンごとの保存の量と要求の数をマシンの行に数え、超えたら 429 を返して何も書かない。利用者ごとのマシンの数が上限を超える登録には 409 を返す | `machines.list` の `quota_state` から「送る量の上限に達しています」を出す | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール) |
| 版の食い違い | どの要求にもヘッダ `ND-Runtime-Version` を載せ、426 で送るのを止め、終了コード 4 で終わる | 照合の前に最小の版と比べ、下回れば 426 を返して何も書かない。`machines.list` は最後のハートビートの版から `runtime_outdated` を導く | R14・R2 のマシンに「nd ランタイムを更新してください」を出す | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)・[画面](design-detail-frontend.md#画面) |
| 起こす通知と間隔 | WebSocket を 1 本張り、`wake` を受けたら間隔を待たずに送る。応答の `request_interval_seconds` に従う | 持ち主の読み出しが最終閲覧時刻を書いたとき、前の時刻が 30 秒より古ければ `wake` を送る | タブが見えている間だけ 2 秒ごとに読む | [nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)・[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)・[状態と性能](design-detail-frontend.md#状態と性能) |

この設計では、手元で原因を調べるための情報（読めないセッションとその理由・会話ログのパス）をサービスへ送らず、`nd-runtime status` と状態ディレクトリのログにだけ出す（[状態の確認と送るのを止める操作](design-detail-nd-runtime.md#状態の確認と送るのを止める操作)）。

## モジュールマップ

触るファイルだけを並べる（`*` は新設）。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

```text
packages/contracts/
  src/operation.ts                 # エンドポイント machine の行の作り手を使う（型は今のまま）
  src/tables.ts                    # テーブル local と行の種類・スパースインデックス purge-pending。teams からマシンの行を外す
  src/tokens.ts                    # 登録の token を ndfm_<利用者>.<マシン>.<秘密> にする
  src/settings.ts                  # 設置の設定に local（量の上限と最小の版）と localValues を足す
  src/local-session-status.ts *    # セッションの状態の形 LocalSessionStatus と読み方
  src/rows/local.ts *              # db-local の行の形とキー（状態・マシンの数・利用者の削除待ちを含む）
  src/rows/teams.ts                # マシンの行の形を外す
  src/rows/users.ts                # 委任の行のフラグ scope_local_machines（範囲に「自分の手元のマシン」を選んだ委任）
  src/operations/local.ts *        # 手元の会話の 2 操作と machine_downloads.list
  src/operations/machines.ts       # machines.* を自分のマシンに対する操作にする（create・delete は human_only）
  src/operations/machine-endpoint.ts  # HTTP の 2 ルート・メタデータ（statuses・gap_reason・paused・places）・WebSocket の通知・426 と 429 の形・版のヘッダ
  src/operations/delegations.ts  src/operations/index.ts
  data/ndf-contract-use.json
  data/nd-relay-container-setup.sh *  # 開発コンテナの設置の手順（~/.claude/projects と relay のアカウントの projects のリンク・container.json の名前）
packages/core/
  src/auth/dpop.ts *               # proof を組み立てる・要求を照合する
  src/auth/authenticate.ts  src/auth/tokens.ts  src/authorize.ts  src/audit.ts  src/db.ts
apps/api/src/
  modules/machines/ *  index.ts  machine-auth.ts  registry.ts  heartbeats.ts  socket.ts  rows.ts  version.ts  limits.ts
  modules/local/ *     index.ts  visibility.ts  reads.ts  accept.ts  wake.ts  rows.ts  quota.ts
  entries/api-fn.ts                # /v1/machine/ を手元のマシンのモジュールへ渡す
  entries/machine-socket-fn.ts *   # WebSocket API の $connect・$default
  entries/scheduled-fn.ts *        # 定期ジョブ（登録を解除したマシンと、消した利用者の分）
apps/nd-runtime/ *  src/main.ts  src/install.ts  src/state.ts  src/keystore.ts  src/keys.ts
                    src/register.ts  src/run.ts  src/client.ts  src/socket.ts  src/sessions.ts
                    src/tail.ts  src/collect.ts  src/status.ts  src/logs.ts
                    helpers/se-helper.swift  scripts/bundle.ts
apps/web/
  scripts/build-route-operations.ts  scripts/build-sw.ts
  src/routes/route-table.ts  src/routes/router.tsx  src/app/compose.ts
  src/transcript/ *                # 会話ログの形式を読むただ 1 か所
    types.ts  read-chunk.ts  line-store.ts  classify.ts  fold.ts  subagent.ts
    engine.ts  transcript.worker.ts  use-transcript.ts
  src/screens/local/ *             # R17・R2 の手元のマシン・描き方・status
    local-session.tsx  unit-view.tsx  tool-view.tsx  text-fold.ts  image-view.tsx  question-card.tsx
    local-machines.tsx  group-sessions.ts  machine-notices.ts  session-status.ts  session-status-view.tsx
  src/screens/shared/foreground-polling.ts *
  src/screens/organizers.tsx  src/screens/me.tsx  src/screens/execution.tsx  src/screens/conversation.tsx
  src/ui/document-body.tsx  src/ui/external-link-dialog.tsx *  src/ui/ui.css
  src/offline/snapshot-kinds.ts  src/offline/cache-store.ts  src/i18n/ja.json  src/i18n/en.json
infra/lib/
  api-routes.ts  app-stack.ts  service-table.ts  naming.ts
docs/operations/nd-runtime-setup.md *
```

列「詳しい所」は、そのファイルの関数の仕様がある節である（shared は design-detail-shared.md、server は design-detail-server.md、nd-runtime は design-detail-nd-runtime.md、frontend は design-detail-frontend.md）。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 | 詳しい所 |
| --- | --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/tables.ts` | 変更 | 表 `local` とスパースインデックス `purge-pending` を足し、`teams` からマシンの行を外す | `rows/local.ts` | `tables` | 定数 `TABLE_PURPOSES`・`TABLES`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/src/tokens.ts` | 変更 | 登録の token の形を利用者とマシンの ID にする | — | `tokens` | 値 `machineToken`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/src/settings.ts` | 変更 | 設置の設定に量の上限と最小の版を足し、既定を入れた値を返す | `operations/machine-endpoint.ts` | `settings` | 値 `settingsSchema`（変更）、定数 `LOCAL_LIMIT_DEFAULTS`・`localValues`（新設） | [server](design-detail-server.md#スタック) |
| `packages/contracts/src/local-session-status.ts` | 新設 | セッションの状態の形を持ち、知らない項目と形の外の項目を落として読む | zod | `local-session-status` | `parseLocalSessionStatus`（新設）、型 `LocalSessionStatus`・定数 `LOCAL_STATUS_MAX_BYTES`・`LOCAL_STATUS_STALE_SECONDS`（新設） | [shared](design-detail-shared.md#セッションの状態の形localsessionstatus) |
| `packages/contracts/src/rows/local.ts` | 新設 | `db-local` の行の形とキー（手元の会話・チャンク・末尾・状態のキーはコンテナの ID とラッパーの ID を持つ） | `row-codec.ts`・`ids.ts` | `rows/local` | `machineKey`・`connectionKey`・`localSessionKey`・`chunkKey`・`tailKey`・`purgeMarkKey`・`readMarkKey`（新設）、値 `statusRow`・`machineCountRow`・`userPurgeMarkRow`（新設） | [shared](design-detail-shared.md#関数の仕様) |
| `packages/contracts/src/rows/teams.ts` | 変更 | マシンの行の形とキーを外す | — | `rows/teams` | 値 `machineRow`・`machineKey`・`machineCodec`（外す） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/src/rows/users.ts` | 変更 | 委任の行に、範囲に「自分の手元のマシン」を選んだことを示すフラグを足す。フラグのある委任はプロジェクトを 1 つも選ばずに作れるよう、プロジェクトの並びの `.min(1)` をフラグのあるときだけ外す | — | `rows/users` | 値 `delegationRow`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/src/operations/local.ts` | 新設 | 手元の会話の 2 操作（一覧に置き場と status、読み出しに `direction`）と配布物の読み取りの行と、範囲が空の委任が呼べる操作の並び | `marks.ts`・`paging.ts`・`local-session-status.ts` | `operations/local` | 定数 `LOCAL_OPERATIONS`・`LOCAL_READ_OPERATIONS`（新設） | [shared](design-detail-shared.md#関数の仕様) |
| `packages/contracts/src/operations/machines.ts` | 変更 | `machines.*` を自分のマシンに対する操作にし（`create`・`delete` は `human_only`）、`create` の入力と結果と、`list` の一時停止・量の上限・版・置き場の項目を決める | `marks.ts` | `operations/machines` | 定数 `MACHINE_OPERATIONS`（変更） | [shared](design-detail-shared.md#関数の仕様) |
| `packages/contracts/src/operations/machine-endpoint.ts` | 変更 | エンドポイント `machine` のルートを 2 つにし、要求と応答とメタデータ（`statuses`・`gap_reason`・`paused`・`places`）と WebSocket の通知と 426・429 の形を持つ | `marks.ts`・`local-session-status.ts` | `operations/machine-endpoint` | 定数 `MACHINE_ENDPOINT_OPERATIONS`（変更）、値 `heartbeatRequest`・`heartbeatResponse`・`chunkEnvelope`・`chunkItem`・`chunkRequest`・`chunkResponse`・`statusItem`・`socketMessage`・`collectRequest`・`collectResponse`・`machineProblem`、定数 `RUNTIME_VERSION_HEADER`・`ND_RUNTIME_MIN_VERSION`・`STATUS_BATCH_MAX`（新設） | [shared](design-detail-shared.md#内部のデータと定数) |
| `packages/contracts/src/operations/delegations.ts` | 変更 | 委任の一覧の行と発行の入力欄にフラグを足す | — | `operations/delegations` | 値 `delegationRow`・`CREATE_FIELDS`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/src/operations/index.ts` | 変更 | 操作の表に 4 行を足す | `local.ts`・`machine-endpoint.ts` | `operations` | 定数 `OPERATIONS`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/contracts/data/ndf-contract-use.json` | 変更 | nd ランタイムが頼る NDF の契約を足す | — | — | — | [nd-runtime](design-detail-nd-runtime.md#ai-plugins-側との契約) |
| `packages/contracts/data/nd-relay-container-setup.sh` | 新設 | 開発コンテナの中で 1 回だけ打つ設置の手順（コンテナの ID・`/nd-relay/<コンテナの ID>/`・`container.json` の ID と名前・`~/.claude/projects` と relay のアカウントだけの `projects` のリンク・NDF の環境変数） | — | — | — | [nd-runtime](design-detail-nd-runtime.md#収集コンテナ) |
| `packages/core/src/auth/dpop.ts` | 新設 | proof を組み立て、要求を判定テーブルの順に照合する | jose・`clock.ts` | `auth/dpop` | `createDpopProof`・`verifyDpopRequest`・`bodyDigest`（新設） | [shared](design-detail-shared.md#dpop-の部品) |
| `packages/core/src/auth/authenticate.ts` | 変更 | 委任の主体の範囲にフラグを写す | — | `auth/authenticate` | 型 `DelegationRecord`・`Principal`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `packages/core/src/authorize.ts` | 変更 | プロジェクトの並びが空でフラグだけを持つ委任は、手元の会話を読む操作（`LOCAL_READ_OPERATIONS`）だけを呼べるようにし、ほかの操作では拒む | `contracts/operations` | `authorize` | `requestReject`（変更） | [server](design-detail-server.md#手元の会話のモジュール) |
| `packages/core/src/audit.ts` | 変更 | 入口に `machine` があることを確認し、無ければ足す | — | `audit` | 型 `AuditChannel`（変更） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `packages/core/src/db.ts` | 変更 | 表の用途に `local` を足す | — | `db` | 定数 `TABLE_PURPOSES`（変更） | [shared](design-detail-shared.md#スキーマの正本) |
| `apps/api/src/modules/machines/index.ts` | 新設 | 4 操作のハンドラーとエンドポイント `machine` の入口を組み、版・照合・要求の数の順に照合する | 同じ階層の各ファイル・`modules/local` の入口の型 | `machines` | `createMachineHandlers`・`createMachineHandler`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/registry.ts` | 新設 | 登録（マシンの数の上限つき）・一覧・登録解除・配布物 | `rows.ts`・`limits.ts`・`modules/local/visibility.ts` | `machines/registry` | `machinesCreateHandler`・`machinesListHandler`・`machinesDeleteHandler`・`machineDownloadsListHandler`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/machine-auth.ts` | 新設 | token と proof の照合と、止める書き込み | `core/auth/dpop`・`core/auth/tokens` | `machines/machine-auth` | `authenticateMachine`・`suspendMachine`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/heartbeats.ts` | 新設 | ハートビートの処理（一時停止・置き場・セッションの状態を含む） | `machine-auth.ts`・`rows.ts` | `machines/heartbeats` | `heartbeatsCreate`・`mergePlaces`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/socket.ts` | 新設 | WebSocket の `$connect` の版と照合と要求の数の判定と接続の行の書き込み | `machine-auth.ts`・`version.ts`・`limits.ts`・`rows.ts` | `machines/socket` | `socketConnect`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/rows.ts` | 新設 | マシンと接続とマシンの数の行の読み書きの組み立て | `contracts/rows/local` | `machines/rows` | `readMachine`・`commitMachineRequest`・`buildRegister`・`buildRetire`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/version.ts` | 新設 | 要求のヘッダの nd ランタイムの版を最小の版と比べる | `contracts/operations/machine-endpoint` | `machines/version` | `checkRuntimeVersion`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/machines/limits.ts` | 新設 | 要求の数の判定・`machines.list` の行の導出・上限の値の読み込み | `contracts/rows/local`・`modules/local/quota.ts` | `machines/limits` | `judgeRequestRate`・`machineView`・`localLimitsOf`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/modules/local/index.ts` | 新設 | 2 操作のハンドラーと、エンドポイント `machine` から渡る入口を組む | 同じ階層の各ファイル | `local` | `createLocalHandlers`・`createLocalMachineRoutes`・`localTargetOf`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/visibility.ts` | 新設 | I30 の判定（手元の会話を読めるのは、マシンの持ち主本人と、範囲に「自分の手元のマシン」を選んだ委任だけ） | `core/auth` | `local/visibility` | `localReadAllowed`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/reads.ts` | 新設 | 会話の一覧（置き場・status・サブエージェントの親つき）・チャンクの読み出し（`direction`）と、最終閲覧時刻の書き込み | `rows.ts`・`visibility.ts`・`wake.ts` | `local/reads` | `localSessionsListHandler`・`localMessagesListHandler`・`touchReadMark`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/accept.ts` | 新設 | メタデータの照合とチャンクの受け取りと保存の量の判定 | `rows.ts`・`quota.ts` | `local/accept` | `messagesCreate`・`judgeOffset`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/wake.ts` | 新設 | 持ち主のマシンの接続へ `wake` を送る | `rows.ts`・API Gateway の管理 API の部品 | `local/wake` | `wakeMachines`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/rows.ts` | 新設 | 手元の会話・チャンク・末尾・セッションの状態・最終閲覧時刻の行の読み書きの組み立て | `contracts/rows/local` | `local/rows` | `readSession`・`readSessions`・`readSubagentSessions`・`readStatuses`・`readTail`・`buildAccept`・`buildSessionWrites`・`buildStatusWrites`・`requestIntervalOf`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/modules/local/quota.ts` | 新設 | 30 日の保存の量を数え、上限を判定する | — | `local/quota` | `judgeStorage`・`addStoredBytes`・`storedBytesIn30Days`（新設） | [server](design-detail-server.md#手元の会話のモジュール) |
| `apps/api/src/entries/api-fn.ts` | 変更 | `/v1/machine/` の経路を手元のマシンのモジュールへ渡し、ハンドラーと読み手をつなぐ | `modules/machines`・`modules/local` | `entries/api-fn` | `createApiHandler`・`defaultApiDeps`（変更） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/entries/machine-socket-fn.ts` | 新設 | WebSocket API の起点 | `modules/machines` | `entries/machine-socket-fn` | `createSocketHandler`（新設） | [server](design-detail-server.md#手元のマシンのモジュール) |
| `apps/api/src/entries/scheduled-fn.ts` | 新設 | 定期ジョブの起点と、消した利用者の分と登録を解除したマシンの分の削除処理 | `core/db`・`contracts/rows/local`・`modules/machines` の入口（`buildRetire`） | `entries/scheduled-fn` | `createScheduledHandler`・`purgeDeletedUsers`・`purgeUser`・`purgeRetiredMachines`・`purgeMachine`（新設） | [server](design-detail-server.md#定期ジョブ) |
| `apps/nd-runtime/src/main.ts` | 新設 | サブコマンドの振り分けと終了コード（`status`・`pause`・`resume` と収集コンテナの中の `collect` を含む。4 は更新が要る） | 同じ階層の各ファイル | `main` | `main`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/install.ts` | 新設 | `install`（`--config-dir`・配布物の写しの置き換え）・`uninstall` | `node:child_process`・`node:fs` | `install` | `installPlan`・`installCommand`・`uninstallCommand`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/state.ts` | 新設 | 状態ディレクトリ・状態ファイル・ロック | `node:fs` | `state` | `stateDir`・`readState`・`writeState`・`acquireLock`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/keystore.ts` | 新設 | 鍵の保管庫を選び、端末キーを作り、署名器を返す | `node:child_process`・`node:crypto` | `keystore` | `detectKeyStore`・`buildHelper`・`createDeviceKey`・`loadSigner`・`derToRaw`（新設） | [nd-runtime](design-detail-nd-runtime.md#端末キーの保管庫) |
| `apps/nd-runtime/helpers/se-helper.swift` | 新設 | Secure Enclave のキーを作り、署名する小さなヘルパー（バンドルのときに文字列として入れる） | CryptoKit | — | 標準入出力のサブコマンド `create`・`public`・`sign` | [nd-runtime](design-detail-nd-runtime.md#端末キーの保管庫) |
| `apps/nd-runtime/src/keys.ts` | 新設 | `init`（端末キーを作り、フィンガープリントと保存先を出す） | jose・`keystore.ts`・`state.ts` | `keys` | `initCommand`（新設） | [nd-runtime](design-detail-nd-runtime.md#端末キーの保管庫) |
| `apps/nd-runtime/src/register.ts` | 新設 | `register`（token を受け、接続先を確認させ、最初のハートビートを送る） | `client.ts` | `register` | `registerCommand`・`readSecretLine`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/run.ts` | 新設 | `run`（常駐し、送るものを選んで 1 本ずつ送る。status・一時停止・426・429 を扱う） | `client.ts`・`socket.ts`・`sessions.ts`・`tail.ts`・`collect.ts`・`status.ts`・`logs.ts` | `run` | `runCommand`・`nextSend`・`pickBatch`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/client.ts` | 新設 | proof と版のヘッダを付けた要求を 1 本送り、token と nonce と間隔を進め、426・429 を返す | `core/auth/dpop`・`state.ts`・`contracts/operations/machine-endpoint` | `client` | `sendSigned`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/socket.ts` | 新設 | WebSocket API へ 1 本つなぎ、`wake` を受ける | `core/auth/dpop`・`state.ts` | `socket` | `connectWake`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/sessions.ts` | 新設 | 共有ディレクトリの `sessions/` のセッションファイルと status のファイルを読み、設定のディレクトリと会話ログのパスを確認する（ホストと収集コンテナの中の両方で使う） | `node:fs` | `sessions` | `listSessions`・`listSubagentLogs`・`readAgentMeta`・`readStatusFile`・`hostProjectsRoot`・`checkTranscriptPath`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/tail.ts` | 新設 | 会話ログを、送信済みのオフセットから 256 KB までのチャンクに切って読み、続きの判定をする | `node:fs`・`node:crypto` | `tail` | `readChunk`・`tailDigest`・`continuesFrom`・`watchFiles`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/nd-runtime/src/collect.ts` | 新設 | ホストの側で収集コンテナへ `docker exec` を打って開発コンテナの会話ログの増えた分と status を受け、Docker のコンテナの状態を得て、1 日に 1 回後片付けを頼む。収集コンテナの中では `collect` として、`/nd-relay` のセッションファイルと status と増えた分を返し、消したコンテナのディレクトリを消す | `node:child_process`・`sessions.ts`・`tail.ts` | `collect` | `collectOnce`・`ensureCollectorBundle`・`dockerContainerStates`・`sweepOnce`・`collectCommand`・`containerProjectsRoots`・`sweepContainers`（新設） | [nd-runtime](design-detail-nd-runtime.md#収集コンテナ) |
| `apps/nd-runtime/src/status.ts` | 新設 | `status`（手元の状態の写しを読んで出す）・`pause`・`resume` と、手元の状態の写しの書き込み | `node:fs`・`state.ts` | `status` | `statusCommand`・`pauseCommand`・`resumeCommand`・`updatePauseLog`・`writeRuntimeStatus`（新設） | [nd-runtime](design-detail-nd-runtime.md#状態の確認と送るのを止める操作) |
| `apps/nd-runtime/src/logs.ts` | 新設 | 状態ディレクトリの `logs/` に 1 行の JSON を書き、7 日・10 MB で回す | `core/log`・`node:fs` | `logs` | `openLog`・`rotateLogs`（新設） | [nd-runtime](design-detail-nd-runtime.md#状態の確認と送るのを止める操作) |
| `apps/nd-runtime/scripts/bundle.ts` | 新設 | esbuild で `dist/nd-runtime.mjs` にバンドルし、版を定数として入れる | esbuild | — | `bundle`（新設） | [nd-runtime](design-detail-nd-runtime.md#nd-ランタイム) |
| `apps/web/scripts/build-route-operations.ts` | 変更 | ルートの本数を 17 にする | — | — | 定数 `ROUTE_IDS`（変更） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/scripts/build-sw.ts` | 変更（要るときだけ） | 束ねた Worker のファイルを事前の保存の一覧に入れる | — | — | 一覧を作る処理（変更があれば） | [frontend](design-detail-frontend.md#状態と性能) |
| `apps/web/src/routes/route-table.ts` | 変更 | R17 の行（コンテナの ID を経路に持つ）を足す | — | `route-table` | 定数 `ROWS`（変更） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/transcript/types.ts` | 新設 | チャンク・行・行の項目・表示単位の型 | — | `transcript/types` | 型 `ChunkIn`・`SourceLine`・`LineEntry`・`DisplayUnit`・`AssistantBlock`・`ToolResult`・`ImageRef`・`SourceRef`（新設） | [frontend](design-detail-frontend.md#会話ログのパーサー) |
| `apps/web/src/transcript/read-chunk.ts` | 新設 | 会話ログの ID ごとにチャンクをつなぎ、改行までの行を UTF-8 で読む | `types.ts` | `transcript/read-chunk` | `appendChunk`（新設） | [frontend](design-detail-frontend.md#会話ログのパーサー) |
| `apps/web/src/transcript/line-store.ts` | 新設 | 新しい方と古い方のチャンクを行にして持ち、上限で古い行を落とす | `read-chunk.ts` | `transcript/line-store` | `createLineStore`・`LineStore.append`・`LineStore.prepend`・`LineStore.trim`（新設） | [frontend](design-detail-frontend.md#状態と性能) |
| `apps/web/src/transcript/classify.ts` | 新設 | 1 行を写しの表（行の種類ごとの対応表）で行の項目に分ける | `types.ts` | `transcript/classify` | `classifyLine`（新設）、定数 `INTERNAL_TYPES`・`COMMAND_TAGS` | [frontend](design-detail-frontend.md#行の種類ごとの写しの表) |
| `apps/web/src/transcript/fold.ts` | 新設 | 行の項目の並びを表示単位にまとめる | `types.ts` | `transcript/fold` | `foldEntries`・`lastHumanUtterance`（新設） | [frontend](design-detail-frontend.md#単位へのまとめ方) |
| `apps/web/src/transcript/subagent.ts` | 新設 | 本体の `Agent` の呼び出しとサブエージェントの手元の会話を `tool_use_id`（無ければ `toolUseResult.agentId`）で結ぶ | `types.ts` | `transcript/subagent` | `findSubagent`（新設） | [frontend](design-detail-frontend.md#会話ログのパーサー) |
| `apps/web/src/transcript/engine.ts` | 新設 | 行の入れ物と解析の結果を持ち、追加・前への追加・画像の要求に答える | `line-store.ts`・`classify.ts`・`fold.ts` | `transcript/engine` | `createTranscriptEngine`（新設） | [frontend](design-detail-frontend.md#web-worker) |
| `apps/web/src/transcript/transcript.worker.ts` | 新設 | Web Worker の起点 | `engine.ts` | `transcript/transcript.worker` | `handleWorkerMessage`（新設） | [frontend](design-detail-frontend.md#web-worker) |
| `apps/web/src/transcript/use-transcript.ts` | 新設 | 会話ごとに Worker を作り、単位の並びを React の状態にする | `engine.ts`・React | `transcript/use-transcript` | `useTranscript`・`createInlineTranscript`（新設） | [frontend](design-detail-frontend.md#web-worker) |
| `apps/web/src/screens/conversation.tsx` | 変更 | 会話の流れの入れ物を切り出す | — | `conversation` | `ConversationFlow`・`useFollowTail`（新設）、`Conversation`（変更。流れの入れ物を `ConversationFlow` へ移す） | [frontend](design-detail-frontend.md#スクロール) |
| `apps/web/src/screens/local/local-session.tsx` | 新設 | R17 | `conversation.tsx`・`transcript/use-transcript.ts`・`unit-view.tsx`・`session-status-view.tsx`・`machine-notices.ts`・`shared/foreground-polling.ts` | `local/local-session` | `LocalSession`・`LocalSessionHeader`・`LocalSessionSlots`（新設） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/screens/local/unit-view.tsx` | 新設 | 表示単位を種類ごとに描く | `tool-view.tsx`・`image-view.tsx`・`ui/document-body.tsx` | `local/unit-view` | `UnitView`（新設） | [frontend](design-detail-frontend.md#描き方と守り) |
| `apps/web/src/screens/local/tool-view.tsx` | 新設 | ツールの呼び出しと結果（サブエージェントのカードを含む）を畳んで描く | `text-fold.ts`・`image-view.tsx`・`question-card.tsx` | `local/tool-view` | `ToolCallCard`・`SubagentCard`・`toolSummary`・`ToolOutput`（新設） | [frontend](design-detail-frontend.md#描き方と守り) |
| `apps/web/src/screens/local/text-fold.ts` | 新設 | 長い文の畳み方と差分の行の種類 | — | `local/text-fold` | `foldText`・`diffLineKind`・`looksLikeDiff`（新設） | [frontend](design-detail-frontend.md#種類ごとの描き方) |
| `apps/web/src/screens/local/image-view.tsx` | 新設 | 画像を押したときだけ描く | `transcript/use-transcript.ts` の `ImageLoader` | `local/image-view` | `ImageView`・`isDrawableImage`（新設） | [frontend](design-detail-frontend.md#画像) |
| `apps/web/src/screens/local/question-card.tsx` | 新設 | 問いのカード（#399 は読むだけ） | — | `local/question-card` | `QuestionCard`（新設） | [frontend](design-detail-frontend.md#問いのカードと入力欄の置き場所) |
| `apps/web/src/screens/local/local-machines.tsx` | 新設 | R2 の「手元のマシン」の 3 段 | `group-sessions.ts`・`machine-notices.ts`・`session-status-view.tsx` | `local/local-machines` | `LocalMachinesSection`・`MachineGroup`・`PlacementGroup`（新設） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/screens/local/group-sessions.ts` | 新設 | マシン → 置き場 → セッションにまとめる | — | `local/group-sessions` | `groupSessions`・`placementLabel`（新設） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/screens/local/machine-notices.ts` | 新設 | マシンの状態の文言を決める | — | `local/machine-notices` | `machineNotices`（新設） | [frontend](design-detail-frontend.md#状態ごとの見せ方) |
| `apps/web/src/screens/local/session-status.ts` | 新設 | status の並びと調子と古さ | `contracts` の `LocalSessionStatus` | `local/session-status` | `statusCells`・`statusHints`（新設） | [frontend](design-detail-frontend.md#会話以外の情報の見せ方) |
| `apps/web/src/screens/local/session-status-view.tsx` | 新設 | status を R17 の見出しと R2 の行に描く | `session-status.ts` | `local/session-status-view` | `SessionStatusBar`・`SessionStatusHint`（新設） | [frontend](design-detail-frontend.md#会話以外の情報の見せ方) |
| `apps/web/src/screens/shared/foreground-polling.ts` | 新設 | 見えている間だけ間隔ごとに読む | — | `shared/foreground-polling` | `useForegroundPolling`（新設） | [frontend](design-detail-frontend.md#状態と性能) |
| `apps/web/src/screens/organizers.tsx` | 変更 | R2 に「手元のマシン」のセクションを置く | `local/local-machines.tsx` | `organizers` | `OrganizersScreen`（変更。セクションを置くだけ） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/screens/me.tsx` | 変更 | R14 に「手元のマシン」のセクション（集めている置き場の一覧とマシンの状態の文言を含む）と登録のダイアログを足す | `local/machine-notices.ts` | `me` | `LocalMachinesSettings`・`RegisterMachineDialog`（新設） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/screens/execution.tsx` | 変更 | R11 から手元のマシンの一覧（ダミー）を外す | — | `execution` | 手元のマシンの一覧の部品（変更。外す） | [frontend](design-detail-frontend.md#画面) |
| `apps/web/src/ui/document-body.tsx` | 変更 | リンクの決まりに `app-or-https-confirm` を足す | `external-link-dialog.tsx` | `document-body` | `resolveLink`・`DocumentBody`（変更） | [frontend](design-detail-frontend.md#リンクの扱い) |
| `apps/web/src/ui/external-link-dialog.tsx` | 新設 | 外へのリンクを確認してから開く | `confirm-dialog.tsx` | `external-link-dialog` | `ExternalLinkDialog`（新設） | [frontend](design-detail-frontend.md#リンクの扱い) |
| `apps/web/src/offline/snapshot-kinds.ts` | 変更 | 端末のキャッシュに置く写し（オフラインで出すスナップショット）の種類を 2 つ足し、`maxBytes` を持てるようにする | — | `snapshot-kinds` | 定数 `SNAPSHOT_KINDS`（変更） | [frontend](design-detail-frontend.md#持つ量の上限) |
| `apps/web/src/offline/cache-store.ts` | 変更 | 写しの大きさの上限 | — | `cache-store` | `limited`（変更） | [frontend](design-detail-frontend.md#持つ量の上限) |
| `infra/lib/api-routes.ts` | 変更 | エンドポイント `machine` の経路を JWT の認可なしで作る | — | `api-routes` | 定数 `API_ENDPOINTS`（変更があれば） | [server](design-detail-server.md#スタック) |
| `infra/lib/service-table.ts` | 変更 | 表に任意の暗号化のキーを受ける | — | `ServiceTable` | コンストラクター（変更。`ServiceTableProps` に任意の `encryptionKey` を足す） | [server](design-detail-server.md#スタック) |
| `infra/lib/naming.ts` | 変更 | 配布物のファイルの名前を作る | — | `naming` | `ndRuntimeDownloadName`（新設） | [server](design-detail-server.md#スタック) |
| `infra/lib/app-stack.ts` | 変更 | 表・KMS のキー・WebSocket API・定期ジョブ・経路・配布物を足し、量の上限と最小の版を関数の環境変数に入れる | `naming.ts`・`service-table.ts`・`contracts/settings` | `AppStack` | コンストラクター（変更）、`addLocalKey`・`addMachineSocket`・`addLocalPurgeSchedule`・`addNdRuntimeDownload`（新設） | [server](design-detail-server.md#スタック) |

次のファイルは、上の関数を呼ぶ配線・文言・注記・版・文書だけを変える。新設する関数もシグネチャを変える関数も無いため、表に名前を置かない。

- `packages/core/src/auth/tokens.ts`（`parseMachineToken` の注記を利用者とマシンの ID に直す。読み方は今の `splitOpaque` のまま）
- `router.tsx`・`compose.ts`・`ui.css`・`ja.json`・`en.json`
- `ndf-pin.json`・`package-lock.json`・`package.json`・`apps/api/package.json`
- 全体の設計の文書（`docs/design/` の 6 本）と運用の文書（`docs/operations/nd-runtime-setup.md`。ホストの nd ランタイムの設置・収集コンテナの起こし方・開発コンテナの定義に足す数行の例・状態の確認・送るのを止める操作・更新の手順・利用者を消す機能（#131）ができるまでの間、運用の人が利用者の削除待ちの行を書く手順。設計の承認の時点の版をこの PR に置き、実装で直す）

全体の設計の文書へ移す中身と順は remote.md の「全体の文書へのまとめ直し」にある。

### 依存の向き

`packages/core` は `packages/contracts` だけに依存し、jose を足す（設計書の決定 2）。`apps/api`・`apps/nd-runtime`・`apps/web` は `core` と `contracts` に依存し、互いには依存しない。nd ランタイムは API のコードを読まず、HTTP と WebSocket の形と status の形を `contracts` の `machine-endpoint.ts` と `local-session-status.ts` から読む。nd ランタイムは `packages/core` の `log.ts`（`createLogger`）を使う（`node:` の組み込みを読まないモジュールなので、nd ランタイムからも読める）。

`apps/api/src/modules/local/` は、マシンの照合の結果（`MachineAuthOk`）を `modules/machines/` の入口から引数で受け、`modules/machines/` のファイルを import しない。`modules/machines/limits.ts` は `modules/local/quota.ts` の `storedBytesIn30Days` を import する（`registry.ts` が `modules/local/visibility.ts` を読むのと同じ向き）。`entries/scheduled-fn.ts` は `modules/machines` の入口から `buildRetire` を読む（起点からモジュールへの向きで、モジュールどうしの import ではない）。

会話ログの形式を読むのは `apps/web/src/transcript/` だけで、`apps/api` と `apps/nd-runtime` は読まない（設計書の決定 4）。`apps/web/src/transcript/` は DOM と React を読まない（`use-transcript.ts` だけが React を読む）。`apps/web/src/screens/local/` は `transcript/` の型と `use-transcript.ts` を読み、行の形（会話ログの JSON）を読まない。`infra` は `contracts` の表とルートの生成物と設置の設定を読み、`apps/nd-runtime` のバンドルした結果のファイルを合成のときに読む。循環は無い。

### 分け方の理由

- DPoP の照合を `core` に置くのは設計書の決定 2 による。nd ランタイム（proof を組み立てる）と API（照合する）と、後の #7（nd ランタイムの全体を作る課題。サービスから受けたレーンを動かす部分と、止めたキーを全マシンで記録する行を足す）が同じ関数を使う
- セッションの状態の形 `LocalSessionStatus` を `local-session-status.ts` の 1 か所に置くのは、NDF の statusline が書くファイル・nd ランタイム・サーバー・フロントエンドの 4 者が同じ形を読むためである（設計書の決定 21）
- この設計では、エンドポイント `machine` の要求が、利用者向けの振り分け（`dispatch`）を通らないようにする。`api-fn.ts` でパスのプレフィックスが `/v1/machine/` の要求を、手元のマシンのモジュールの `createMachineHandler` へ渡す。`dispatch` を通さない理由は次の 3 つである。(1) 今の `dispatch` の認証の入力（`InboundRequest`）は、本文のバイト列・メソッド・URL・要求の nonce のヘッダを持たない。(2) エンドポイント `machine` の応答には `DPoP-Nonce` のヘッダが要る。(3) エンドポイント `machine` の応答の本文は要素の配列ではない。照合の後、経路が `local_messages` なら手元の会話のモジュールの入口へ渡す
- WebSocket API の `$connect` は API の関数と別の関数（`machine-socket-fn.ts`）で受ける。API Gateway の WebSocket の要求は HTTP API と形が違うので、起点を分け、照合は同じ `authenticateMachine` を使う
- 手元のマシンのモジュール（`modules/machines/`）は、#7 がレーンの受け取りとチームへの結び付けを足す場所である。この課題は、登録・一覧・登録解除・配布物・照合・ハートビート・WebSocket の接続・版の照合・要求の数の上限を置く。版の照合（`version.ts`）と量の上限の判定（`limits.ts`）は、行を読み書きしない関数として別のファイルに置き、境界の値を単体テストで確認する
- 手元の会話のモジュール（`modules/local/`）は、利用者向けの読み出し（`reads.ts`）と、nd ランタイムからの受け取り（`accept.ts`）と、起こす通知（`wake.ts`）と、保存の量（`quota.ts`）をファイルで分ける。I30 の判定（`visibility.ts`）と行の読み書き（`rows.ts`）は両方から使う
- nd ランタイムは、常駐サービスを入れる `install`・`uninstall`、端末キーを作る `init`、`register`・`run`、状態の確認と一時停止の `status`・`pause`・`resume` をファイルで分け、鍵の保管庫（`keystore.ts`）と WebSocket（`socket.ts`）とログ（`logs.ts`）を別のファイルにする。会話ログのバイト列を読む部分（`tail.ts`）は中身を読まず、改行の位置だけを見る。収集コンテナとのやり取り（`collect.ts`）は、ホストの側で `docker exec` を打つ関数と、収集コンテナの中で動く `collect` の関数を同じファイルに置き、両方が `sessions.ts` と `tail.ts` の同じ関数を使う（設計書の決定 13）
- フロントエンドは、会話ログの形式を読む部分（`transcript/`）と描く部分（`screens/local/`）を分ける。形式が変わったときに直すのは `classify.ts` の写しの表（行の種類ごとの対応表）だけにし、描き方を変えても形式の読み方に触れないようにする（設計書の決定 15・16）。解析は Web Worker（`transcript.worker.ts`）に置き、画面の側は表示単位を受けて描くだけにする（設計書の決定 17）
