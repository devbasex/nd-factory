# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする詳細設計（#399）

元の設計書は [issue-399-design.md](design.md)、要求は [issue-399-requirements.md](requirements.md) にある。受け入れ条件の番号は要求仕様書のもの、決定 1〜12 は設計書のもの、決定 200〜221 と不変条件 I30〜I35 は [remote.md](../../docs/design/remote.md) のものである。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。

この詳細設計の前の版は、会話を送る専用の部品（仮の名前「ブリッジ」）を nd ランタイム（利用者の PC で専用の OS ユーザー `nd-runtime` として常駐し、サービスとだけ HTTPS で話すプログラム。`apps/nd-runtime/`）とは別に作る案だった。2026-12-10 の持ち主の指摘で、この案をやめた（設計書の「前の版からの直し」）。前の版にあったブリッジの置き場所（`apps/bridge/`）・文の伏せ字の関数（`redactText`）・ブリッジのエンドポイントと token（`bridge`・`ndfb_`）は設計の中にだけあり、コードには無い。そのため、消すコードは無い。代わりに作るものは、nd ランタイムの最小構成・手元のマシンのモジュール・メタデータとバイトオフセットによる受け取り・画面の側の会話ログのパーサーである（下のモジュールマップ）。

新設する関数は 71 個、シグネチャか責務を変える既存の関数は 5 個ある。新設する関数が 2 つ以上あるときは詳細設計を設計書と別のファイルにする決まりなので、この文書を設計書から分けた。

R2・R11・R17 の画面の番号と、ラッパー・メタデータなどの言葉の意味は、設計書の「今の姿」の用語の表と「入出力のコントラクト」の画面の表にある。

## モジュールマップ

触るファイルだけを並べる（`*` は新設）。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

```text
packages/contracts/
  src/operation.ts                 # エンドポイント machine の行の作り手を使う（型は今のまま）
  src/tables.ts                    # テーブル `local` と、その行の種類・スパースインデックス purge-pending
  src/rows/local.ts *              # db-local の 3 種類の行の形とキー
  src/rows/teams.ts                # マシンの行に registered_by ほかの列
  src/rows/users.ts                # 委任の行のフラグ scope_local_machines
  src/operations/local.ts *        # 手元の会話の 2 操作と machine_downloads.list
  src/operations/machines.ts       # machines.create の形・list と delete の形の直し
  src/operations/machine-endpoint.ts  # エンドポイント machine の 3 ルートとメタデータの形
  src/operations/delegations.ts  src/operations/index.ts
  data/ndf-contract-use.json
packages/core/
  src/auth/dpop.ts *               # proof を作る・要求を照合する
  src/auth/authenticate.ts  src/authorize.ts  src/audit.ts  src/db.ts
apps/api/src/
  modules/machines/ *  index.ts  machine-auth.ts  registry.ts  heartbeats.ts  rows.ts
  modules/local/ *     index.ts  visibility.ts  reads.ts  accept.ts  uploads.ts  rows.ts
  entries/api-fn.ts                # /v1/machine/ を手元のマシンのモジュールへ渡す
  entries/scheduled-fn.ts *        # 定期ジョブ
apps/nd-runtime/ *  src/main.ts  src/setup.ts  src/grant.ts  src/state.ts  src/keys.ts
                    src/register.ts  src/run.ts  src/client.ts  src/sessions.ts
                    src/tail.ts  scripts/bundle.ts
apps/web/
  scripts/build-route-operations.ts
  src/routes/route-table.ts  src/routes/router.tsx  src/app/compose.ts
  src/transcript/read-chunk.ts *   # 会話ログの形式を読むただ 1 か所
  src/screens/organizers.tsx  src/screens/execution.tsx  src/screens/conversation.tsx
  src/screens/local-session.tsx *
  src/offline/snapshot-kinds.ts  src/i18n/ja.json  src/i18n/en.json
infra/lib/
  api-routes.ts  app-stack.ts  naming.ts
docs/operations/nd-runtime-setup.md *
```

依存の向き: `packages/core` は `packages/contracts` だけに依存し、jose を足す（決定 2）。`apps/api`・`apps/nd-runtime`・`apps/web` は `core` と `contracts` に依存し、互いには依存しない。nd ランタイムは API のコードを読まず、HTTP の形だけを `contracts` の `machine-endpoint.ts` から読む。`apps/api/src/modules/local/` は、マシンの照合の結果（`MachineAuthOk`）を `modules/machines/` の入口から引数で受け、`modules/machines/` のファイルを import しない。会話ログの形式を読むのは `apps/web/src/transcript/` だけで、`apps/api` と `apps/nd-runtime` は読まない（決定 4）。`infra` は `contracts` の表とルートの生成物を読み、`apps/nd-runtime` のバンドルした結果のファイルを合成のときに読む。循環は無い。

分け方の理由:

- DPoP の照合を `core` に置くのは決定 2 による。nd ランタイム（proof を作る）と API（照合する）と、後の #7（nd ランタイムの全体を作る課題。サービスから受けたレーンを動かす部分と、止めたキーを全チームで記録する行を足す）が同じ関数を使う
- エンドポイント `machine` の要求は、利用者向けの振り分け（`dispatch`）を通さない。`api-fn.ts` でパスのプレフィックスが `/v1/machine/` の要求を、手元のマシンのモジュールの `createMachineHandler` へ渡す。`dispatch` を通さない理由は次の 3 つである。(1) 今の `dispatch` の認証の入力（`InboundRequest`）は、本文のバイト列・メソッド・URL・要求の nonce のヘッダを持たない。(2) エンドポイント `machine` の応答には `DPoP-Nonce` のヘッダが要る。(3) エンドポイント `machine` の応答の本文は要素の配列ではない。照合の後、経路が `local_messages`・`local_message_uploads` なら手元の会話のモジュールの入口へ渡す
- 手元のマシンのモジュール（`modules/machines/`）は、#7 がレーンの受け取りを足す場所である。この課題は、登録・一覧・登録解除・配布物・照合・ハートビートだけを置く
- 手元の会話のモジュール（`modules/local/`）は、利用者向けの読み出し（`reads.ts`）と、nd ランタイムからの受け取り（`accept.ts`・`uploads.ts`）をファイルで分ける。I30 の判定（`visibility.ts`）と行の読み書き（`rows.ts`）は両方から使う
- nd ランタイムは、管理者の権限で打つ `setup`・利用者が打つ `grant`・`nd-runtime` で打つ `init`・`register`・`run` をファイルで分ける。会話ログのバイト列を読む部分（`tail.ts`）は中身を読まず、改行の位置だけを見る

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/tables.ts` | 変更 | 表 `local` とスパースインデックス `purge-pending` を足す | `rows/local.ts` | `tables` | 定数 `TABLE_PURPOSES`・`TABLES`（変更） |
| `packages/contracts/src/rows/local.ts` | 新設 | `db-local` の行の形とキー | `row-codec.ts`・`ids.ts` | `rows/local` | `localSessionKey`・`chunkKey`・`purgeMarkKey`・`readMarkKey`（新設） |
| `packages/contracts/src/rows/teams.ts` | 変更 | マシンの行に列を足す | — | `rows/teams` | 値 `machineRow`（変更） |
| `packages/contracts/src/rows/users.ts` | 変更 | 委任の行にフラグを足し、範囲の並びの `.min(1)` をフラグのあるときだけ外す | — | `rows/users` | 値 `delegationRow`（変更） |
| `packages/contracts/src/operations/local.ts` | 新設 | 手元の会話の 2 操作と配布物の読み取りの行 | `marks.ts`・`paging.ts` | `operations/local` | 定数 `LOCAL_OPERATIONS`・`LOCAL_READ_OPERATIONS`（新設） |
| `packages/contracts/src/operations/machines.ts` | 変更 | `machines.create` の入力と結果を決め、`list` の行に `registered_by_me` を足す | `marks.ts` | `operations/machines` | 定数 `MACHINE_OPERATIONS`（変更） |
| `packages/contracts/src/operations/machine-endpoint.ts` | 変更 | エンドポイント `machine` のルートを 3 つにし、要求と応答とメタデータの形を持つ | `marks.ts` | `operations/machine-endpoint` | 定数 `MACHINE_ENDPOINT_OPERATIONS`（変更）、値 `heartbeatRequest`・`heartbeatResponse`・`chunkEnvelope`・`chunkRequest`・`chunkResponse`・`uploadRequest`・`uploadResponse`（新設） |
| `packages/contracts/src/operations/delegations.ts` | 変更 | 委任の一覧の行と発行の入力欄にフラグを足す | — | `operations/delegations` | 値 `delegationRow`・`CREATE_FIELDS`（変更） |
| `packages/contracts/src/operations/index.ts` | 変更 | 操作の表に 5 行を足す | `local.ts`・`machine-endpoint.ts` | `operations` | 定数 `OPERATIONS`（変更） |
| `packages/contracts/data/ndf-contract-use.json` | 変更 | nd ランタイムが頼る NDF の契約を足す | — | — | — |
| `packages/core/src/auth/dpop.ts` | 新設 | proof を作り、要求を判定テーブルの順に照合する | jose・`clock.ts` | `auth/dpop` | `createDpopProof`・`verifyDpopRequest`・`bodyDigest`（新設） |
| `packages/core/src/auth/authenticate.ts` | 変更 | 委任の主体の範囲にフラグを写す | — | `auth/authenticate` | 型 `DelegationRecord`・`Principal`（変更） |
| `packages/core/src/authorize.ts` | 変更 | 範囲が空の委任を 2 つの読み出しの外で拒む | `contracts/operations` | `authorize` | `requestReject`（変更） |
| `packages/core/src/audit.ts` | 変更 | 入口に `machine` があることを確かめ、無ければ足す | — | `audit` | 型 `AuditChannel`（変更） |
| `packages/core/src/db.ts` | 変更 | 表の用途に `local` を足す | — | `db` | 定数 `TABLE_PURPOSES`（変更） |
| `apps/api/src/modules/machines/index.ts` | 新設 | 4 操作のハンドラーとエンドポイント `machine` の入口を組む | 同じ階層の各ファイル・`modules/local` の入口の型 | `machines` | `createMachineHandlers`・`createMachineHandler`（新設） |
| `apps/api/src/modules/machines/registry.ts` | 新設 | 登録・一覧・登録解除・配布物 | `rows.ts` | `machines/registry` | `machinesCreateHandler`・`machinesListHandler`・`machinesDeleteHandler`・`machineDownloadsListHandler`（新設） |
| `apps/api/src/modules/machines/machine-auth.ts` | 新設 | エンドポイント `machine` の token と proof の照合と、止める書き込み | `core/auth/dpop`・`core/auth/tokens` | `machines/machine-auth` | `authenticateMachine`・`suspendMachine`（新設） |
| `apps/api/src/modules/machines/heartbeats.ts` | 新設 | ハートビートの処理 | `machine-auth.ts`・`rows.ts` | `machines/heartbeats` | `heartbeatsCreate`（新設） |
| `apps/api/src/modules/machines/rows.ts` | 新設 | マシンの行の読み書きの組み立て | `contracts/rows/teams` | `machines/rows` | `readMachine`・`commitMachineRequest`・`buildRegister`・`buildRetire`（新設） |
| `apps/api/src/modules/local/index.ts` | 新設 | 2 操作のハンドラーと、エンドポイント `machine` から渡る 2 経路の入口を組む | 同じ階層の各ファイル | `local` | `createLocalHandlers`・`createLocalMachineRoutes`・`localTargetOf`（新設） |
| `apps/api/src/modules/local/visibility.ts` | 新設 | I30 の判定 | `core/auth` | `local/visibility` | `localReadAllowed`（新設） |
| `apps/api/src/modules/local/reads.ts` | 新設 | 会話の一覧・チャンクの読み出しと、最終閲覧時刻の書き込み | `rows.ts`・`visibility.ts` | `local/reads` | `localSessionsListHandler`・`localMessagesListHandler`・`bodyOf`・`touchReadMark`（新設） |
| `apps/api/src/modules/local/accept.ts` | 新設 | メタデータの照合とチャンクの受け取り | `rows.ts` | `local/accept` | `messagesCreate`・`placeChunk`（新設） |
| `apps/api/src/modules/local/uploads.ts` | 新設 | 大きいチャンクのアップロード先の署名つき URL | S3 の署名の部品 | `local/uploads` | `uploadsCreate`（新設） |
| `apps/api/src/modules/local/rows.ts` | 新設 | `db-local` と本文の S3 の読み書きの組み立て | `contracts/rows/local` | `local/rows` | `readSession`・`buildAccept`・`bodyKey`・`writeSessions`・`requestIntervalOf`（新設） |
| `apps/api/src/entries/api-fn.ts` | 変更 | `/v1/machine/` の経路を手元のマシンのモジュールへ渡し、ハンドラーと読み手をつなぐ | `modules/machines`・`modules/local` | `entries/api-fn` | `createApiHandler`・`defaultApiDeps`（変更） |
| `apps/api/src/entries/scheduled-fn.ts` | 新設 | 定期ジョブの起点と、登録を解除したマシンの分を削除処理 | `core/db`・`contracts/rows/local` | `entries/scheduled-fn` | `createScheduledHandler`・`purgeRetiredMachines`・`purgeMachine`（新設） |
| `apps/nd-runtime/src/main.ts` | 新設 | サブコマンドの振り分けと終了コード | 同じ階層の各ファイル | `main` | `main`（新設） |
| `apps/nd-runtime/src/setup.ts` | 新設 | `setup`（管理者の権限で OS ユーザー・グループ・共有ディレクトリ・常駐サービスの設定を作る） | `node:child_process`・`node:fs` | `setup` | `setupCommand`・`setupPlan`（新設） |
| `apps/nd-runtime/src/grant.ts` | 新設 | `grant`（利用者が自分で ACL を与える・登録解除） | `node:child_process` | `grant` | `grantCommand`・`aclCommands`（新設） |
| `apps/nd-runtime/src/state.ts` | 新設 | 状態ディレクトリ・状態ファイル・ロック | `node:fs` | `state` | `stateDir`・`readState`・`writeState`・`acquireLock`（新設） |
| `apps/nd-runtime/src/keys.ts` | 新設 | `init`（端末キーを作り、フィンガープリントを出す） | jose・`state.ts` | `keys` | `initCommand`（新設） |
| `apps/nd-runtime/src/register.ts` | 新設 | `register`（token を受け、接続先を確かめさせ、最初のハートビートを送る） | `client.ts` | `register` | `registerCommand`・`readSecretLine`（新設） |
| `apps/nd-runtime/src/run.ts` | 新設 | `run`（常駐し、送るものを選んで 1 本ずつ送る） | `client.ts`・`sessions.ts`・`tail.ts` | `run` | `runCommand`・`nextSend`（新設） |
| `apps/nd-runtime/src/client.ts` | 新設 | proof を付けた要求を 1 本送り、token と nonce を進める。署名つき URL へ PUT する | `core/auth/dpop`・`state.ts` | `client` | `sendSigned`・`putUpload`（新設） |
| `apps/nd-runtime/src/sessions.ts` | 新設 | 共有ディレクトリの `sessions/` を読み、会話ログのパスを確かめる | `node:fs` | `sessions` | `listOrganizerSessions`・`checkTranscriptPath`（新設） |
| `apps/nd-runtime/src/tail.ts` | 新設 | 会話ログを、送信済みのオフセットから最後の改行まで読む | `node:fs` | `tail` | `readChunk`・`watchFiles`（新設） |
| `apps/nd-runtime/scripts/bundle.ts` | 新設 | esbuild で `dist/nd-runtime.mjs` にバンドルする | esbuild | — | `bundle`（新設） |
| `apps/web/scripts/build-route-operations.ts` | 変更 | ルートの本数を 17 にする | — | — | 定数 `ROUTE_IDS`（変更） |
| `apps/web/src/routes/route-table.ts` | 変更 | R17 の行を足す | — | `route-table` | 定数 `ROWS`（変更） |
| `apps/web/src/transcript/read-chunk.ts` | 新設 | チャンクを行に分け、会話ログの形式を表示単位へ変換する | — | `transcript/read-chunk` | `splitLines`・`toDisplayUnits`（新設） |
| `apps/web/src/screens/conversation.tsx` | 変更 | 会話の流れを入力欄から切り離す | — | `conversation` | `ConversationFlow`（新設）、`Conversation`（変更。責務の一部を `ConversationFlow` へ移す） |
| `apps/web/src/screens/local-session.tsx` | 新設 | R17 | `conversation.tsx`・`transcript/read-chunk.ts` | `local-session` | `LocalSession`・`useForegroundPolling`（新設） |
| `apps/web/src/screens/organizers.tsx` | 変更 | R2 に「手元のマシン」のセクションを足す | — | `organizers` | `LocalMachinesSection`（新設） |
| `apps/web/src/screens/execution.tsx` | 変更 | R11 の手元のマシンの一覧を実際の APIへつなぎ、登録のダイアログを足す | — | `execution` | `RegisterMachineDialog`（新設）、手元のマシンの一覧の部品（変更） |
| `apps/web/src/offline/snapshot-kinds.ts` | 変更 | 写しにする種類を 2 つ足す | — | `snapshot-kinds` | 定数 `SNAPSHOT_KINDS`（変更） |
| `infra/lib/api-routes.ts` | 変更 | エンドポイント `machine` の経路を JWT の認可なしで作る | — | `api-routes` | 定数 `API_ENDPOINTS`（変更があれば） |
| `infra/lib/naming.ts` | 変更 | 配布物のファイルの名前を作る | — | `naming` | `ndRuntimeDownloadName`（新設） |
| `infra/lib/app-stack.ts` | 変更 | 表・本文の S3・定期ジョブ・経路・配布物を足す | `naming.ts`・`service-table.ts` | `AppStack` | コンストラクター（変更）、`addLocalTranscripts`・`addLocalPurgeSchedule`・`addNdRuntimeDownload`（新設） |

次のファイルは、上の関数を呼ぶ配線・文言・版・文書だけを変える。新設する関数もシグネチャを変える関数も無いため、表に名前を置かない。

- `router.tsx`・`compose.ts`・`ja.json`・`en.json`
- `ndf-pin.json`・`package-lock.json`・`package.json`
- 全体の設計の文書（`docs/design/` の 6 本）と運用の文書（`docs/operations/nd-runtime-setup.md`）

全体の設計の文書へ移す中身と順は remote.md の「全体の文書へのまとめ直し」にある。

## 形の正本

満たす決定: 決定 1・3・5・6・8・10・12、受け入れ条件 1〜9

分け方の理由: エンドポイント `machine` の 3 ルートは操作の表に行として置き、ルートの生成物（`routes.json`）とスタックの経路はそこから作る（今の `machine-endpoint.ts` と同じ）。3 行（行の作り手 `self`）は操作の表の入力と結果の形を決めないでおき、要求と応答とメタデータの形は同じファイルの zod の値として別に持つ。nd ランタイムのリクエストは `dispatch` を通らず、操作の表の「要素の配列」の決まり（I12）に当てはまらないためである。`LOCAL_READ_OPERATIONS` を `local.ts` に置くのは、`core` の認可（範囲が空の委任の判定）とモジュールの両方が同じ並びを読むためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `localSessionKey` | `packages/contracts/src/rows/local.ts` | 新設 | `(row: LocalSessionRow) => RowKey` | `MACHINE#<マシン>` / `SESSION#<ラッパーの ID>` を返す |
| `chunkKey` | 同上 | 新設 | `(row: ChunkRow) => RowKey` | `MACHINE#<マシン>` / `SESSION#<ラッパーの ID>#CHUNK#<連番 12 桁>` を返す |
| `purgeMarkKey` | 同上 | 新設 | `(row: PurgeMarkRow) => RowKey` | `MACHINE#<マシン>` / `PURGE` を返す |
| `readMarkKey` | 同上 | 新設 | `(row: ReadMarkRow) => RowKey` | `USER#<利用者>` / `LOCAL_READ` を返す（最終閲覧時刻。設計書の決定 11） |

操作の表に足す・直す行は次のとおりにする。「行の作り手」の列の関数（`read`・`human`・`self`）と、その引数の意味は `marks.ts` のとおりである。

| 操作 | 行の作り手 | 結果の形 |
| --- | --- | --- |
| `machine_downloads.list` | `read(…, ["F18"])` | `okList`（`url`・`sha256`・`api_endpoint`）。値が無ければ空の一覧 |
| `machines.create`（直す） | `human(…, ["F18"], "machines.list", IDEMPOTENT)` | `okItem`（`machine_id`・`token`・`register_command`）。入力は `fingerprint`・`name`。`token` は `onceOnly` にして、冪等のキーの 2 回目は `null` を返す（委任の発行と同じ） |
| `machines.list`（直す） | 今のまま | 行に `registered_by_me`（真偽）を足す |
| `local_sessions.list` | `read(…, ["F27"])` | `okList`（`machine_id`・`session_id`・`role`・`started_at`・`last_chunk_at`） |
| `local_messages.list` | `read(…, ["F27"])` | `okList`（`seq`・`file_id`・`offset`・`length`・`read_at`・`body` か `body_url`）。入力は `machine_id`・`session_id`・`pageItem`（`cursor` は最後に読んだ `seq`）。`limit` の上限は 50 |
| `machine.heartbeats.create`（形を埋める） | 今のまま | 形は `heartbeatRequest`・`heartbeatResponse` |
| `machine.local_messages.create` | `self("machine", …, "write")` | 形は `chunkRequest`・`chunkResponse` |
| `machine.local_message_uploads.create` | `self("machine", …, "write")` | 形は `uploadRequest`・`uploadResponse` |

表の `F18`・`F27` は remote.md の機能の番号である（F18: 手元のマシンを登録し、登録解除する。F27: 手元の会話をマシンごとに読む）。

エラー応答の理由のコードとして、`machine.local_messages.create` に 409 `offset_gap` を足す。404 `not_found` と 403 `human_only` は、ほかの操作と共通の理由のコードを使う。`machines.create` の 409 `machine_key_retired` は machine.md のとおり #7 が全チームの止めたキーの行と共に足す（この課題は止めたキーの行を作らない。下の「手元のマシンのモジュール」）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| ラッパーの ID を持つキーの関数（`localSessionKey`・`chunkKey`） | ラッパーの ID に `#` が入る | 形の外の値 | `rows/local.ts` の行の形（`session_id` の正規表現） | 呼び出し元へ返す（行の形の検査で投げる） | 無し（受け取りの前にメタデータの形の検査で 400 にする） | 無し |
| 操作の表の読み込み | 経路の重なり・エンドポイントの形の違い | 定義の誤り | `indexOperations`・`splitName` | 止める（モジュールの読み込みで投げる） | `npm run check` が落ちる | 定義を直す |

ラッパーの ID は `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` に限る。ソートキーの区切りの `#` と重ならないようにするためである。NDF のラッパーの ID の決まりはこの形より広いかもしれない（未確認: NDF のリリースで決まる）。形に外れたセッションファイルは、nd ランタイムが送らずに操作の記録へ残す。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `chunkEnvelope` | 型 | `operations/machine-endpoint.ts` | `session_id`・`role`（`organizer`・`conductor`）・`file_id`（会話ログの絶対パスの SHA-256 の先頭 16 字の 16 進と、世代の番号を `-` でつないだ文字列。世代は 0 から始め、そのパスのファイルが短くなるか消えるか置き換わるたびに 1 進める。nd ランタイムが世代をパスごとに状態ファイルに持つ）・`offset`（0 以上の整数）・`length`（1 以上）・`read_at`（nd ランタイムが会話ログからそのチャンクを読んだ時刻。最終閲覧時刻の行の `read_at` とは別のもの）・`sha256`（本文の SHA-256） |
| `chunkRequest` | 型 | 同上 | `envelope` と、`body`（本文を base64 で。1 MB まで）・`upload_id`（`local_message_uploads.create` が返した ID）・`gap: true`（「欠落範囲」のマーカー。本文を持たない。会話ログから読めなくなった範囲を、メタデータの `offset` と `length` で指す）のどれか 1 つ |
| `chunkResponse` | 型 | 同上 | `result`（`stored`・`duplicate`・`trimmed`）・`next_offset`・`inputs`（空の配列。#400 が中身を入れる）・`request_interval_seconds` |
| `request_interval_seconds` | 型 | 同上 | 秒の整数。`heartbeatResponse`・`chunkResponse`・`uploadResponse` のどれにも入れる。値は 2 か 15（設計書の決定 11） |
| `heartbeatResponse` に足す項目 | 型 | 同上 | `registered_by_name`（登録した人の呼び名）。登録待ちからの最初のハートビートの応答にだけ載せる。`register` が表示して確かめさせる（remote.md の決定 218） |
| `heartbeatRequest` に足す項目 | 型 | 同上 | `sessions`（セッションファイルの `session_id`・`role`・`started_at`・`ndf_version` の並び。最大 50）・`no_organizer`（役割 `organizer` のセッションファイルが無いか）・`rejected_sessions`（`checkTranscriptPath` で読まなかったセッションファイルの件数。0 以上の整数） |
| `LOCAL_READ_OPERATIONS` | 定数 | `packages/contracts/src/operations/local.ts` | `local_sessions.list`・`local_messages.list` |
| マシンの行に足す列 | 型 | `rows/teams.ts` の `machineRow` | `registered_by`（利用者の ID）・`fingerprint`・`token_sha256`（使用中の値 1 つ・送った未使用の値 1 つ・ローテーション済みの値を新しい順に最大 5 つ、の組。machine.md の決定 163）・`server_nonce`・`recent_jtis`（450 個まで）・`state`（`pending`・`online`・`suspended`・`deleted`）・`suspended_at`・`suspend_reason`・`deleted_at`・`removal_kind`・`runtime_version`・`version`。名前と型は machine.md の「データ構造」の表の列を #7 と同じ名前で置く |
| 失効処理のジョブの行 | 型 | `rows/teams.ts` の `registrantRevokeRow` と `registrantRevokeKey` | キーは `TEAM#<チーム>` / `REGISTRANT_REVOKE#<利用者>`（execution.md の「登録した人が持ち主でなくなったとき」）。列は `user_id`・`changed_at`（席を変えた時刻）・`change`（`role_changed`・`seat_deleted`）・`revoke_pending`（スパースインデックス `registrant-revoke-pending` のパーティションキー。値は定数）・終えたマシンの ID の並び。`db-teams` にスパースインデックス `registrant-revoke-pending` を足す（定期ジョブが残っている行を引くため） |
| nd ランタイムの使う NDF の契約 | 設定値 | `packages/contracts/data/ndf-contract-use.json` | `entrypoints` に `relay` の 2 つのインタフェース（役割のフラグとセッションファイル）、`env` に `site: "local"` の行。インタフェースの ID は NDF が契約の一覧に載せる名前に合わせる（未確認: NDF のリリースで決まる） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `localSessionKey`・`chunkKey`・`purgeMarkKey`・`readMarkKey` | `rowCodec`・`overwriteRow` と、行ごとのキーの関数（`packages/contracts/src/rows/teams.ts` の `machineKey` など） | ファイルを読んだ | 同じ形で書く。行の形の検査と版の扱いは `rowCodec` を使う |
| マシンの行の列 | `machineRow`・`machineKey`・`machineCodec`（`rows/teams.ts`） | ファイルを読んだ | 使う。列を足し、版を 2 に上げて `repair` を書く |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `localSessionKey` ほか 2 つ | 見本の行からキーを作り、表の行の種類の `skPattern` に当たる | ラッパーの ID が 64 字。連番が 12 桁 | ID に `#` を含む行は形の検査で落ちる |
| 操作の表（`packages/contracts/test/local-operations.test.ts`） | 足した行の経路が `/v1/local_messages/list`・`/v1/machine/local_messages/create` などになる。見本が形に合う | `local_messages.list` の `limit` が 50 | `machines.create`・`delete` を `read` の委任の種類で引くと `human_only` になる |
| `chunkRequest` | 本文か `upload_id` の片方を持つ見本が通る | 本文が 1 MB ちょうど | 両方を持つ・どちらも無い・1 MB を超える本文は落ちる |

## DPoP の部品

満たす決定: 決定 1・2、受け入れ条件 6

分け方の理由: 決定 2 のとおり、照合は [machine.md の「要求の検証の判定」](../../docs/design/machine.md#要求の検証の判定) の行を上から順に当てる 1 つの関数にする。行の読み込み・止める書き込み・通知はポート（`DpopPort`）として受ける。照合を通った要求で書く値（新しいサーバーの nonce・記す `jti`・token の差し替え）は、関数が書かずに結果として返す。呼ぶ側が、その要求の書き込みと同じ条件付きの書き込みで書くためである（machine.md の決定 163）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createDpopProof` | `packages/core/src/auth/dpop.ts` | 新設 | `(input: ProofInput) => Promise<string>` | 端末キー（P-256。machine.md の決定 163）で、`htm`・`htu`・`iat`・`jti`・`ath`・`bdh`・`rqn`・`nonce` を持つ proof の JWS を作る |
| `verifyDpopRequest` | 同上 | 新設 | `(req: DpopRequest, port: DpopPort, options: DpopOptions) => Promise<DpopVerdict>` | 判定テーブルの行を順に当て、最初に当たった行の扱いを返し、通る行なら書く値を返す |
| `bodyDigest` | 同上 | 新設 | `(body: Uint8Array) => Promise<string>` | 本文のバイト列の SHA-256 を base64url で返す（`bdh` と `ath` の計算） |

この文書で「<数> の行」と書くのは、machine.md の「要求の検証の判定」の表の「順」の番号である。API はこの表を上の行から順に照合し、最初に当たった行で扱いを決める。この文書が番号で引く行は次のとおりである。

| 行 | 当たる要求 | 扱い |
| --- | --- | --- |
| 2 の行 | 登録を解除したマシン・止めたマシン・登録の token の期限を過ぎたマシンからの要求 | 401 `machine_deleted` か `machine_suspended`。マシンの状態は変えない |
| 10 の行 | proof の `nonce` が、マシンの行の今のサーバーの nonce と合わない要求 | 401 `use_dpop_nonce`。応答のヘッダで今の nonce を返す。マシンは止めない |
| 11 の行 | 600 秒以内に受けた `jti` の数が上限（450 個）に達した後に来た、登録したキーの正しい proof つきの要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |
| 12 の行 | 使い終えた（退いた）token か、組に無い token を、登録したキーの正しい proof つきで出した要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |

- `verifyDpopRequest`
  - 事前条件: `req.token` は Bearer の値、`req.body` は受けたままのバイト列（JSON に読む前）
  - 事後条件: 拒む行に当たったときは `{ ok: false, status: 401, reason, row, nonce?, suspend? }` を返す。止める行（11・12）では `port.suspend` を呼び終えている。通る行では `{ ok: true, subject, accept: { jti, iat, nextServerNonce, tokenUse: "current" \| "unused" } }` を返し、行は書いていない
  - 副作用: `port.load`（行の読み込み）・`port.suspend`（止める行）・`port.notify`（通知の列が「しない」でない行）

型 `DpopRequest`・`DpopPort`・`DpopSubject`・`DpopOptions`・`DpopVerdict` の項目は `dpop.ts` の型の定義に書き、ここには写さない。`DpopSubject` は、状態・登録したキーのフィンガープリント・token の要約値の組・今のサーバーの nonce・600 秒以内の `jti` の並び・登録待ちのフラグを持つ。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `verifyDpopRequest` | 判定テーブルの拒む行 | token・proof・nonce・`jti` の誤り | 関数の中 | 呼び出し元へ返す（401 と理由） | nd ランタイムは 401 の理由ごとに扱う（「nd ランタイム」の節） | 10 の行は同じ token で proof を作り直して送り直せる。11・12 の行は登録し直すまで再実行できない |
| `verifyDpopRequest` | `port.load` が投げる | DynamoDB の障害 | 関数の中 | 呼び出し元へ投げる | 呼ぶ側が 503 にする | nd ランタイムが送り直す |
| `verifyDpopRequest` | `port.suspend` が条件に外れる | 同じ行を別の要求が先に書いた | `port.suspend` | 行を読み直して 2 の行から判定し直す（machine.md の「2 の行の状態の読み方」） | 401 | 再実行の可否は判定し直した結果による |
| `verifyDpopRequest` | `port.notify` が投げる | 通知の書き込みの障害 | 関数の中 | 既定値で続ける（通知を落としても 401 は返す。ログに警告） | 401 | 通知は落ちる |
| `createDpopProof` | キーが P-256 の秘密鍵でない | 状態ファイルの壊れ | jose の署名 | 呼び出し元へ投げる | nd ランタイムの `run` が「キーが読めません。`init --new-key` からやり直してください」をログに出し、終了コード 1 | キーを作り直して登録し直す |

通知を落としても 401 を返すのは、通知の障害で正規でない要求を通さないためである。

### 分岐の条件と結果

判定テーブルの行の中身は machine.md にあり、ここには写さない。この課題で読み替える点だけを並べる。

| 条件 | 結果 |
| --- | --- |
| 応答の署名の行と、最後に検証できたハートビートの nonce の行 | 当てない（#7 が足す。remote.md の決定 220） |
| 通知先の列 | machine.md の通知先（チームの持ち主など）を `port.notify` に渡す。通知の仕組みがまだ無いので、呼ぶ側はチームの操作の記録へ残す（「手元のマシンのモジュール」の決めたこと） |
| 11 の行の `jti` の上限 | `options.jtiLimit`。450（remote.md の決定 218） |
| 2 の行の経路の例外（消去の通知） | 当てない。この課題に消去の通知の経路は無い（#7） |
| 登録待ちの最初のハートビート | machine.md の「登録待ちのマシンの最初のハートビート」のとおり。本文の公開鍵は `req.registrationJwk` で受ける |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createDpopProof`・`verifyDpopRequest` | jose（LIB1）の `SignJWT`・`jwtVerify`・`EmbeddedJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `verifyDpopRequest` | `secretMatches`・`parseMachineToken`（`packages/core/src/auth/tokens.ts`） | ファイルを読んだ | token の読み取りと、秘密の部分と要約値の照合に使う |
| `bodyDigest` | `packages/contracts/src/sha256.ts` | ファイルの頭の注記を読んだ | 使わない（秘密に関わる値には使わない決まり）。WebCrypto の `crypto.subtle.digest` を使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createDpopProof` | 作った proof を `verifyDpopRequest` が通す | サーバーの nonce を持たない最初のハートビート | 公開鍵だけを渡すと投げる |
| `verifyDpopRequest` | 使用中の値と送った未使用の値でそれぞれ通り、`tokenUse` が合う | `iat` が前後 300 秒ちょうど。`jti` の並びが 449 個と 450 個 | 拒む行を 1 つずつ起こし、行の番号・状態・理由・通知・止めるかが表のとおり。11・12 の行で `suspend` が 1 回呼ばれる。`notify` が投げても 401 |
| `bodyDigest` | 既知の本文の値と合う | 空の本文 | — |

## 手元のマシンのモジュール

満たす決定: 決定 1・5・7、受け入れ条件 1・6

分け方の理由: 上の「モジュールマップ」の分け方の理由のとおり。#7 は、このモジュールに `machine.lane_claims.create` とレーンの扱いを足す。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createMachineHandlers` | `apps/api/src/modules/machines/index.ts` | 新設 | `(deps: MachineDeps) => Readonly<Record<string, Handler>>` | `machines.create`・`list`・`delete`・`machine_downloads.list` のハンドラーの表を組む |
| `createMachineHandler` | 同上 | 新設 | `(deps: MachineDeps, local: LocalMachineRoutes) => (event: HttpEvent) => Promise<HttpResponse>` | エンドポイント `machine` の要求を照合し、経路ごとの処理へ渡し、応答と操作の記録を書く |
| `machinesCreateHandler` | `registry.ts` | 新設 | `Handler` | マシンの行（登録待ち）を作り、`registered_by` に呼んだ人を書き、token と登録のコマンドを返す。チームの持ち主とメンバーのどちらからも受ける（remote.md の決定 218） |
| `machinesListHandler` | 同上 | 新設 | `Handler` | チームのマシンを返し、状態を導き、`registered_by_me` を入れる |
| `machinesDeleteHandler` | 同上 | 新設 | `Handler` | 呼んだ人がチームの持ち主か、そのマシンを登録した本人のときだけ、マシンの行を「登録解除」にし、`db-local` の削除待ちのフラグを同じトランザクションで作る |
| `machineDownloadsListHandler` | 同上 | 新設 | `Handler` | 環境変数の配布物の URL・SHA-256・API の URLを返す |
| `authenticateMachine` | `machine-auth.ts` | 新設 | `(event: HttpEvent, deps: MachineDeps) => Promise<MachineAuth>` | token と proof を `verifyDpopRequest` で照合し、`DpopPort` をマシンの行と操作の記録で満たす。照合を通ったら、マシンの行の `registered_by` の席の行を `readRegistrantSeat` で強整合で読み、席が無ければ何も書かずに 401 `machine_deleted` を返す |
| `readRegistrantSeat` | `rows.ts` | 新設 | `(db: Db, teamId: Id<"tem">, userId: Id<"usr">) => Promise<SeatRow \| null>` | 登録した人の席の行（`TEAM#<チーム>` / `SEAT#<利用者>`）を強整合で 1 回読む。手元の会話のモジュールの読み出しも使う |
| `buildRegistrantRevoke` | 同上 | 新設 | `(teamId: Id<"tem">, userId: Id<"usr">, change: "role_changed" \| "seat_deleted", nowMs: number) => TransactItem` | 失効処理のジョブの行を、条件を付けずに上書きする書き込みにする（同じ鍵の行が残っていれば、未完了に戻して上書きする） |
| `seatsUpdateHandler`・`seatsDeleteHandler` | `apps/api/src/modules/teams/seats.ts`（#4 が作る） | 変更 | 変えない | 責務を足す: 役割を持ち主からメンバーへ変える `seats.update` と、すべての `seats.delete` は、席を書き換えるトランザクションに `buildRegistrantRevoke` の 1 件を足す。新しい役割を持ち主にする `seats.update` には足さない |
| `suspendMachine` | 同上 | 新設 | `(db: Db, key: RowKey, expectedVersion: number, nowMs: number) => Promise<boolean>` | 状態を「止めた」（理由 `token_reused`）にする条件付きの書き込み。条件に外れたら `false` |
| `heartbeatsCreate` | `heartbeats.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: MachineDeps, local: LocalMachineRoutes) => Promise<MachineReply>` | 応答に `local.intervalFor` の値を入れる。照合の書き込みに、状態・版・最後のハートビートの時刻・token の差し替えを重ね、`local.writeSessions` で手元の会話の行を書く |
| `readMachine` | `rows.ts` | 新設 | `(db: Db, teamId: Id<"tem">, machineId: Id<"mch">) => Promise<MachineRow \| null>` | マシンの行を強い整合で 1 回読む |
| `commitMachineRequest` | 同上 | 新設 | `(db: Db, row: MachineRow, accept: DpopAccept, extra: MachineRowPatch) => Promise<"ok" \| "conflict">` | 版と token の組と状態を条件に、`jti`・サーバーの nonce・token の差し替え・経路ごとの列を 1 回で書く（machine.md の書き込みの状態の条件の表） |
| `buildRegister` | 同上 | 新設 | `(input: RegisterInput) => readonly TransactItem[]` | マシンの行（登録待ち）を「無いときだけ作る」書き込みにする |
| `buildRetire` | 同上 | 新設 | `(row: MachineRow, kind: "no_longer_used" \| "compromised", nowMs: number) => readonly TransactItem[]` | 状態を「登録解除」にし、`db-local` の削除待ちのフラグを作る書き込みにする |
| `createApiHandler` | `apps/api/src/entries/api-fn.ts` | 変更 | 変えない | 責務を足す: `rawPath` の頭が `/v1/machine/` なら `readHttpCall` を通さずに `deps.machine` へ渡す。ほかの経路は今のとおり |
| `defaultApiDeps` | 同上 | 変更 | 変えない | 責務を足す: `createMachineHandlers` と `createLocalHandlers` をハンドラーの表へ、`localTargetOf` を `ScopeReader` の `projectOfTarget` へ、`createMachineHandler` を `machine` へ入れる |

決めたことと理由:

- 登録の token の形は今の `ndfm_`（チームとマシンの 2 つの ID と秘密の部分）を使う。token の頭からチームとマシンの ID を読み、マシンの行を 1 回で引ける
- 登録のコマンドは `sudo -u nd-runtime node nd-runtime.mjs register --api <API の URL>` の形にし、token は標準入力で渡す。配布キーの公開鍵と起点の世代は #7 が足す
- 止めたキーの全チームの行（machine.md の `MACHINEKEY#`）と 409 `machine_key_retired` は #7 に残す。この課題で止まったマシンは、登録を解除し、キーを作り直して登録し直す（`init --new-key`）。同じキーで別のチームに登録し直せる隙は、#7 が入るまで残る（「未確認のまま残ること」は設計書）
- 検証の失敗の通知は、通知の仕組み（`notices`）がまだ無いので、チームの操作の記録へ残す。通知の仕組みができた後に、そちらへ足す
- `machines.delete` は今の api.md の `removal_kind` を受ける。`compromised` の扱いのうち止めたキーの行は #7 が足す
- 席を外された人のマシンを、登録を解除する前から拒むため、`authenticateMachine` が登録した人の席を照合する（execution.md の「登録した人が持ち主でなくなったとき」の「席を外した後のマシンの要求」）。席の行を読むのは照合を通った要求だけで、照合で拒む要求には読みを足さない。役割だけを見て拒むことはしない。メンバーに変わった人のマシンは、手元の会話の中継を続ける（remote.md の決定 218）
- 失効処理のジョブの行を足すのはこの課題である。#4 は、マシンの行が無いので席の操作のトランザクションを 7 件（新しい役割を持ち主にする `seats.update` は 6 件）で作り、この課題がマシンの行を作るときに 1 件を足して 8 件にする（execution.md の同じ節）。この課題は #4 が `develop` へ入った後に始めるので、`seats.ts` は既にある
- ジョブのうち、この課題が入れるのは `seats.delete` のときの登録の解除（execution.md の表の 4 の順）だけである。レーンを失敗にする・GitHub の token を失効させる・交換用トークンを無効にする（1〜3 の順）は、レーンと一緒に #7 が足す（remote.md の決定 220）。この課題の間はレーンが無いので、1〜3 の順で扱うものは無い

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `machinesCreateHandler` | フィンガープリントの形が違う | 写し間違い | 入力の形の検査 | 呼び出し元へ返す | 400 と入力欄の誤り | 入れ直す |
| `machinesDeleteHandler` | 無いマシン・すでに登録解除した | 2 回目の要求 | 行に保存した `state` | 呼び出し元へ返す | 404 `not_found` | 無し |
| `machinesDeleteHandler` | メンバーが、ほかの人が登録したマシンを解除しようとした | 権限の外 | 席の役割と `registered_by` | 呼び出し元へ返す | 403 `role_insufficient` | 無し |
| `authenticateMachine` | 判定テーブルの拒む行 | token・proof の誤り | `verifyDpopRequest` | 呼び出し元へ返す | 401 と理由。10 の行は `DPoP-Nonce` のヘッダに今のサーバーの nonce | 10 の行は送り直せる |
| `authenticateMachine` | 登録した人の席が無い | 登録した人がチームの席を外された | `readRegistrantSeat` | 呼び出し元へ返す（マシンの行に何も書かない） | 401 `machine_deleted` | 登録し直すまで再実行できない。失効処理のジョブが後で登録を解除する |
| `seatsUpdateHandler`・`seatsDeleteHandler`（足す分） | 失効処理のジョブの行を足したトランザクションが条件に外れる | 並んだ席の変更 | #4 の条件の外れ | #4 の扱いのまま（呼び直すか 409） | #4 のとおり | 行は席の変更と一緒にしか書かれないので、席だけが変わって行が無い状態は起きない |
| `createMachineHandler` | 本文が JSON でない・形が違う | 不正な送信 | 形の検査（照合の後） | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `createMachineHandler` | 知らない経路・POST でない | 誤った要求 | 経路の表 | 呼び出し元へ返す | 404・405 | 無し |
| `commitMachineRequest` | 条件に外れる | 同じマシンの別の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（machine.md の決定 163） | nd ランタイムは待ってから同じ token で送り直す |
| `heartbeatsCreate` | 手元の会話の行の書き込みの障害 | DynamoDB の障害 | 書き込み | 止める（照合の書き込みは確定済み） | 503 | nd ランタイムが次のハートビートを送る。手元の会話の行は上書きなので重ならない |
| `createApiHandler` | `deps.machine` が投げる | 想定の外の障害 | `try` | 止める | 503（今の `unavailable()`） | nd ランタイムが送り直す |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じマシンの 2 つの要求 | マシンの行 | `commitMachineRequest` の版と token の組の条件 | 負けた側は 409 `token_conflict`。nd ランタイムは 1 本ずつ送るので、正規の動きでは起きない |
| nd ランタイムのリクエストと `machines.delete` | マシンの行 | 登録解除の書き込みも版を条件にする | 登録を解除した後の要求は 2 の行で 401 |
| nd ランタイムのリクエストと `seats.delete` | 登録した人の席の行 | 取らない。席を読んでから書く形なので、席の削除と並んだ 1 件は通りうる（execution.md の同じ節が許す幅） | 席の削除が確定した後の要求は 401 `machine_deleted` |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createMachineHandler` | 経路・マシンの ID・判定の行の番号・結果の状態・受けたチャンクの長さ | ログの info。401 は warn | token・proof・本文・会話ログのパス |
| `createMachineHandler` | 入口「手元のマシン」・操作の名前・件数（要求 1 回に 1 件） | 操作の記録（`db-audit` のチームの記録と、会話の経路では `USER#<登録した人>`。保存期間は api.md の既定 1 年） | 本文・token |
| `authenticateMachine` | 止めたこと・理由 `token_reused` | ログの warn と操作の記録 | 同上 |

nd ランタイムのリクエストは、変化が無くても 1 回ごとに操作の記録へ 1 件を書く。読み取りを含むすべての要求を記録に残すと決めている（MVV の Value 4、overview.md の I9）ためである。会話が続いている間の件数は設計書の決定 11 の代償のとおりである。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createMachineHandler` | `readHttpCall`・`writeHttpResponse`・`decodeHttpBody`（`packages/core/src/dispatch/http.ts`） | ファイルを読んだ | `writeHttpResponse` の problem の形と `decodeHttpBody` を使う。`readHttpCall` は本文を配列として読むので使えない |
| `machinesCreateHandler` | `newId`（`packages/core/src/ids.ts`）・委任の token の秘密の作り方・`machineToken`（`tokens.ts`） | ファイルを読んだ | ID は `newId("mch", clock)`。秘密の部分は委任の発行と同じ作り方（32 バイトの乱数の base64url） |
| `buildRegister`・`buildRetire`・`commitMachineRequest` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う |
| `authenticateMachine` | `authenticate`（`packages/core/src/auth/authenticate.ts`） | 同上 | 使えない（DPoP の入力を持たない）。照合は `verifyDpopRequest` を使う |

### 単体テストの観点

`apps/api/test/modules/machines.test.ts` に置く。表は `apps/api/test/fake-store.ts` のフェイクのテーブルで持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `machinesCreateHandler` | 登録待ちの行ができ、`registered_by` が呼んだ人で、token が `machineToken` に合う。メンバーが呼んでも同じ | 冪等のキーの 2 回目は token が `null` | 委任からは 403 `human_only` |
| `machinesListHandler` | `registered_by_me` が登録した人だけで真 | 要求の検証を通った最後のハートビートから 600 秒ちょうどは `online`、601 秒で `offline`（remote.md の「マシンの状態」） | 登録した人の利用者の ID を返さない |
| `machinesDeleteHandler` | 登録を解除した後に削除待ちのフラグが立つ。メンバーは自分が登録したマシンを解除できる | — | 2 回目は 404。メンバーがほかの人のマシンを解除すると 403 `role_insufficient` |
| `authenticateMachine` | 正しい proof で通る。登録した人をメンバーへ変えた後も通る | — | ローテーション済みの token と正しい proof で「止めた」になり、次のリクエストが 401 `machine_suspended`。登録した人の席を消した後は、正しい token と proof でも 401 `machine_deleted` で、マシンの行も手元の会話の行も変わらない |
| `seatsUpdateHandler`・`seatsDeleteHandler`（足す分。#4 の `apps/api/test/modules/teams.test.ts`） | 持ち主からメンバーへの変更と席の削除で、失効処理のジョブの行が席の変更と同じトランザクションで書かれ、件数が 8 件 | 新しい役割を持ち主にする変更は行を書かず 6 件。行が残っているときの 2 回目の変更は、行を未完了に戻して上書きする | トランザクションが条件に外れたら、席も行も変わらない |
| `heartbeatsCreate` | 登録待ちから `online` へ移り、サーバーの nonce と差し替えた token を返し、手元の会話の行ができる | 最初のハートビートで本文の公開鍵とフィンガープリントが合う | フィンガープリントが違えば 401 `dpop_invalid` |

## 手元の会話のモジュール

満たす決定: 決定 3・4・6・10・12、受け入れ条件 2・4・5・7、I30

分け方の理由: I30 の判定は `localReadAllowed` の 1 か所に置き、2 操作のハンドラーがどれもこれを呼ぶ。範囲が空の委任を手元の会話の外で拒む判定は、`core` の `requestReject` の 1 か所に置く（決定 6）。このモジュールは本文の中身を読まない。読むのはメタデータと、本文の長さと SHA-256 だけである（決定 4）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createLocalHandlers` | `apps/api/src/modules/local/index.ts` | 新設 | `(deps: LocalDeps) => Readonly<Record<string, Handler>>` | 2 操作のハンドラーの表を組む |
| `createLocalMachineRoutes` | 同上 | 新設 | `(deps: LocalDeps) => LocalMachineRoutes` | 手元のマシンのモジュールが照合の後に呼ぶ `messagesCreate`・`uploadsCreate`・`writeSessions`・`intervalFor`（`requestIntervalOf` に登録した人の ID と今の時刻を渡す）をまとめて返す。手元のマシンのモジュールは、どのルートの 2xx の応答にも、`intervalFor` が返した `request_interval_seconds` を入れる |
| `localTargetOf` | 同上 | 新設 | `(op: OperationDef) => Target \| null` | 2 操作の対象を `{ kind: "none" }` にする |
| `localReadAllowed` | `visibility.ts` | 新設 | `(principal: Principal, registeredBy: Id<"usr">, registrantSeated: boolean) => boolean` | 主体がそのマシンの会話を読めるかを、主体の種類ごとに決める（I30）。登録した人がそのチームの席を持たなければ、どの主体も読めない |
| `localSessionsListHandler` | `reads.ts` | 新設 | `Handler` | 読めるマシンの手元の会話を返す。マシンごとに、登録した人の席の行を `readRegistrantSeat` で強整合で読み、`localReadAllowed` へ渡す。主体が人のログインなら `touchReadMark` を呼ぶ |
| `localMessagesListHandler` | 同上 | 新設 | `Handler` | 登録した人の席の行を `readRegistrantSeat` で強整合で読んで `localReadAllowed` へ渡し、読めればカーソルの次から新しい方へ最大 50 チャンクを返す。主体が人のログインなら `touchReadMark` を呼ぶ |
| `touchReadMark` | 同上 | 新設 | `(db: Db, userId: Id<"usr">, nowMs: number) => Promise<void>` | 最終閲覧時刻の行を、保存した時刻が 10 秒より古いか行が無いときだけ今の時刻で上書きする（条件付き書き込み、TTL は 1 日）。条件に外れた書き込みと書き込みの障害は投げずにログの debug・warn に残す |
| `bodyOf` | 同上 | 新設 | `(chunk: ChunkRow, s3: BodyStore) => Promise<{ body: string } \| { body_url: string }>` | 256 KB までなら本文を UTF-8 の文で、それより大きければ 5 分の署名つき GET の URL を返す |
| `messagesCreate` | `accept.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: LocalDeps) => Promise<MachineReply>` | メタデータを確かめ、次のオフセットと照合し、`placeChunk` で本文を置き、インデックスと位置を 1 回で書く |
| `placeChunk` | 同上 | 新設 | `(input: PlaceInput, s3: BodyStore) => Promise<PlacedBody>` | 本文なら S3 へそのまま置き、`upload_id` なら置かれたオブジェクトの大きさと SHA-256 をメタデータと照合する。重なりを除くときは、バイトの切り出しで残りを置く |
| `uploadsCreate` | `uploads.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: LocalDeps) => Promise<MachineReply>` | 5 分の署名つき PUT の URL を、大きさと SHA-256 を条件にして返す |
| `readSession` | `rows.ts` | 新設 | `(db: Db, machineId: Id<"mch">, sessionId: string) => Promise<LocalSessionRow \| null>` | 手元の会話の行を強整合で読む |
| `buildAccept` | 同上 | 新設 | `(session: LocalSessionRow, envelope: ChunkEnvelope, placed: PlacedBody, nowMs: number) => readonly TransactItem[]` | 次のオフセットと連番を条件付きで進め、インデックスを作る書き込みにする |
| `bodyKey` | 同上 | 新設 | `(machineId: Id<"mch">, envelope: ChunkEnvelope) => string` | `<マシン>/<ラッパーの ID>/<ファイルの ID>/<開始オフセット>-<長さ>` を返す |
| `writeSessions` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, sessions: readonly HeartbeatSession[], nowMs: number) => Promise<void>` | ハートビートのセッションファイルごとに手元の会話の行を上書きする（受ける位置の列は変えない） |
| `requestIntervalOf` | 同上 | 新設 | `(db: Db, registeredBy: Id<"usr">, nowMs: number) => Promise<2 \| 15>` | 最終閲覧時刻の行を読み、30 秒以内なら 2、そうでなければ 15 を返す。読み取りの障害では 15 を返す |
| `requestReject` | `packages/core/src/authorize.ts` | 変更 | 変えない | 責務を足す: 委任の範囲の並びが空なら、操作が `LOCAL_READ_OPERATIONS` に無いときに `scope_insufficient`（403）を返す |

- `messagesCreate`
  - 事前条件: `auth` は照合を通ったマシンで、行の列 `state` が `online`。`suspended`・`deleted` のマシンと最初のハートビートの前の `pending` のマシンは、照合（`auth`）で拒まれてここへ来ない。画面に出る「offline」は列の値ではなく、最後のハートビートの時刻から導く表示なので、この条件に関わらない
  - 事後条件: `stored`・`trimmed` のとき、インデックスが 1 行でき、そのファイルの次のオフセットが `offset + length` に進み、連番が 1 進んでいる。`duplicate` のとき、何も書いていない
  - 副作用: S3 の保存先へ置く。`db-local` へ書く。操作の記録を `db-audit` へ書く（入口・操作の名前・長さだけ）

決めたことと理由:

- 本文を S3 に置いてからインデックスを書く。インデックスの書き込みが条件に外れたとき（別の要求が先に進めた）、置いた本文は使われず、30 日のライフサイクルで消える
- `role` が `organizer` でないメタデータは、この課題では 400 にする（conductor の会話は #402）
- 読み出しでも登録した人の席を照合する。2 つの読み出しの対象は `{ kind: "none" }` なので、今の認可はチームの席を照合しない。照合しないと、チームから外された人が、自分で登録したマシンの会話を、登録が解除されるまで読み続けられる（execution.md の「登録した人が持ち主でなくなったとき」）。マシンの行の `registered_by` と主体を比べるだけでは、この場合を拒めない
- `local_messages.list` の `next_cursor` は、50 チャンクを返したときか、応答の大きさで切ったときだけ最後の連番を入れ、ほかは `null` にする

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | 読めない主体・登録を解除したマシン・無いマシン | I30 | `localReadAllowed` と行の状態 | 呼び出し元へ返す（一覧は空、1 件を指す要素は 404 `not_found`） | 画面は「見つかりません」 | 無し |
| `messagesCreate` | 開始オフセットが次のオフセットより後 | 抜け（nd ランタイムの位置の誤り） | 位置の照合 | 呼び出し元へ返す | 409 `offset_gap` と `next_offset` | nd ランタイムがその位置から読み直す |
| `messagesCreate` | 終わりまで受け済み | 応答を失った送り直し | 位置の照合 | 既定値で続ける（`duplicate`） | 200 | 無し |
| `messagesCreate` | 本文の長さか SHA-256 がメタデータと合わない | 転送の壊れ・誤り | `placeChunk` | 呼び出し元へ返す | 400 | nd ランタイムが同じ位置から送り直す |
| `messagesCreate` | 役割が `organizer` でない | この課題の範囲の外 | メタデータの検査 | 呼び出し元へ返す | 400 | 無し |
| `messagesCreate` | インデックスの書き込みが条件に外れる | 同じ会話の別の要求が先に進めた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（理由のコードは token の競合と同じものを使う） | nd ランタイムが token の競合と同じ扱いで送り直す（2 回目は `duplicate` か `trimmed`） |
| `placeChunk` | S3 の障害 | S3 の障害 | 書き込み | 止める | 503 | nd ランタイムが送り直す |
| `placeChunk` | `upload_id` のオブジェクトが無い | PUT の前に送った・期限 | S3 の読み取り | 呼び出し元へ返す | 400 | nd ランタイムがアップロード先を取り直す |
| `bodyOf` | S3 の障害 | S3 の障害 | 読み取り | 止める | 503 | 画面が次の間隔で読み直す |
| `touchReadMark` | 条件に外れる・書き込みの障害 | 10 秒以内の 2 回目・DynamoDB の障害 | 書き込み | 既定値で続ける（読み出しの応答を変えない） | 無し | 次の読み出しで書く |
| `requestIntervalOf` | 読み取りの障害 | DynamoDB の障害 | 読み取り | 既定値で続ける（15 を返す） | 無し | 次のリクエストで読み直す |

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `localReadAllowed` | 登録した人がそのチームの席を持たない（`registrantSeated` が偽） | どの主体も読めない |
| `localReadAllowed` | 人のログインで、利用者の ID が登録した人 | 読める |
| `localReadAllowed` | ふつうの委任で、委任した人が登録した人で、フラグ `localMachines`（委任の行の列 `scope_local_machines` を、認証が主体へ写したもの）が立つ | 読める |
| `localReadAllowed` | ふつうの委任で、フラグが立たない | 読めない |
| `localReadAllowed` | オーガナイザー専用の委任 | 読めない |
| `localReadAllowed` | 同じチームのほかの人・ほかの人の委任・ランナー・マシン・ほかの主体 | 読めない |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` にある | 今の判定へ進む（委任の種類 `read` の照合） |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` に無い | 403 `scope_insufficient` |
| `messagesCreate`（位置） | `offset` = 次のオフセット | `stored` |
| `messagesCreate`（位置） | `offset` < 次のオフセット < `offset + length` | 次のオフセットより前の分を除いて置き、`trimmed` |
| `messagesCreate`（位置） | `offset + length` ≤ 次のオフセット | `duplicate` |
| `messagesCreate`（位置） | `offset` > 次のオフセット | 409 `offset_gap` |
| `messagesCreate`（位置） | その `file_id` が手元の会話の行に無く、`offset` = 0 | 新しい ID として受け、`stored`。行の ID が 32 個あれば、最後に受けた時刻が最も古い ID を同じ書き込みで落とす |
| `messagesCreate`（位置） | その `file_id` が手元の会話の行に無く、`offset` > 0 | 行から落とした ID とみなし、409 を返さずに `offset` から受けて `stored`。ID が 32 個あれば同じく最も古い ID を落とす |
| `messagesCreate`（欠落範囲） | `gap: true` で、`offset` = 次のオフセット | 本文の保存先が空のインデックスを書き、位置を `offset + length` に進め、`stored` |
| `messagesCreate`（欠落範囲） | `gap: true` で、`offset` が次のオフセットと違う | 本文のあるチャンクと同じ位置の照合（`trimmed`・`duplicate`・409） |
| `requestIntervalOf` | 保存した時刻が今から 30 秒以内 | 2 |
| `requestIntervalOf` | 30 秒より前・行が無い | 15 |
| `touchReadMark` の呼び出し | 主体が人のログイン（本人） | 呼ぶ |
| `touchReadMark` の呼び出し | 主体が委任 | 呼ばない |
| `bodyOf` | 長さが 256 KB 以下 | `body` |
| `bodyOf` | 長さが 256 KB を超える | `body_url` |

オーガナイザー専用の委任は、`Principal` の型にまだ無い（#10 が「オーガナイザー専用」のフラグとして足す）。`localReadAllowed` には、このフラグが立つ委任を読めないとする分岐を今のうちに入れる。単体テストでは、このフラグを立てた主体をテストの中で作り、4 つの主体を通す（決定 6）。

### 内部のデータと定数

列の名前と型の唯一の保存先は `packages/contracts/src/rows/local.ts` である。

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| 手元の会話の行の列 | 型 | `rows/local.ts` の `localSessionRow` | `machine_id`・`session_id`・`role`・`started_at`・`ndf_version`・`next_offsets`（`file_id` から、次のオフセットと最後にチャンクを受けた時刻への写像。最大 32 個。33 個目を受けたら最後に受けた時刻が最も古い `file_id` を落とす。設計書の決定 12）・`next_seq`・`last_chunk_at`・`version`・TTL の列（最後のチャンクかハートビートの遅い方から 30 日） |
| チャンクのインデックスの行の列 | 型 | `chunkRow` | `machine_id`・`session_id`・`seq`・`file_id`・`offset`・`length`・`read_at`・`received_at`・`body_key`・TTL の列（`received_at` から 30 日）。本文から作った値を持たない |
| 最終閲覧時刻の列 | 型 | `readMarkRow` | `user_id`・`read_at`・TTL の列（`read_at` から 1 日）。マシンの行とは別の行にし、マシンの行の条件付き書き込みと競合させない |
| 削除待ちのフラグの列 | 型 | `purgeMarkRow` | `machine_id`・`deleted_at`・`purge_pending`（スパースインデックス `purge-pending` のパーティションキー） |
| `INLINE_BODY_LIMIT` | 定数 | `accept.ts` | 1 MB（要求の本文。base64 にして Lambda の 6 MB に余裕を残す） |
| `INLINE_READ_LIMIT` | 定数 | `reads.ts` | 256 KB |
| `RESPONSE_LIMIT` | 定数 | `reads.ts` | 4 MB |
| `SIGNED_URL_TTL` | 定数 | `uploads.ts`・`reads.ts` | 300 秒 |
| `LOCAL_TRANSCRIPTS_BUCKET` | 設定値 | API の関数の環境変数（スタックが合成で入れる） | 無し |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ会話の 2 つのチャンク | 手元の会話の行の `next_offsets`・`next_seq` | 版を条件にした 1 回の書き込み（`buildAccept`） | 負けた側は送り直しで `duplicate` か `trimmed` になる |
| 画面の読み出しとエンドポイント `machine` の要求 | 最終閲覧時刻の行 | 書くのは `touchReadMark` の条件付き書き込みだけで、エンドポイント `machine` は読むだけ | 書き込みの負けは失敗にしない |
| チャンクの受け取りとハートビートの `writeSessions` | 手元の会話の行 | `writeSessions` は `next_offsets`・`next_seq` を書かず、ほかの列だけを更新式で書く | 重ならない |
| チャンクの受け取りと `machines.delete` | マシンの行 | 照合の書き込みが状態を条件にする | 登録を解除した後は 401 |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `messagesCreate` | マシンの ID・結果（`stored` など）・長さ | ログの info | 本文・会話ログのパス・`file_id` の元のパス |
| `localMessagesListHandler` | 返したチャンクの数・大きさ | ログの info と操作の記録（入口「画面」） | 本文 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | `okList`・`pageItem`（`packages/contracts`） | ファイルを読んだ | 使う |
| `localReadAllowed` | `authorize` の `visibility`（`packages/core/src/authorize.ts`） | 同上 | 使えない（委任のフラグとオーガナイザー専用の委任を見分けない） |
| `buildAccept` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う |
| `placeChunk`・`uploadsCreate`・`bodyOf` | AWS SDK の S3 のクライアントと署名つき URL の部品（`@aws-sdk/client-s3`・`@aws-sdk/s3-request-presigner`） | `apps/api/package.json` を読む（実装の最初に確かめる） | 使う（未確認: 今の依存にあるか。無ければ足す） |
| `createLocalHandlers`・`localTargetOf` | ハンドラーの表と認可の読み手の組み方（`api-fn.ts` の `defaultApiDeps`・`closedScope`） | ファイルを読んだ | 同じ形で組む |

### 単体テストの観点

`apps/api/test/modules/local.test.ts` に置く。表はフェイクのテーブル、S3 はフェイクの保存先で持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `localReadAllowed` | 登録した人本人のログイン・フラグ `localMachines` の立つふつうの委任が読める。登録した人をメンバーへ変えた後も読める | — | 同じチームのほかの人・フラグの無い委任・オーガナイザー専用の委任が読めない。登録した人の席が無ければ、本人のログインとその人の委任も読めない |
| `requestReject`（`packages/core/test/authorize.test.ts`） | プロジェクトの並びが空でフラグの立つ委任が 2 つの読み出しを呼べる | プロジェクトの並びが 1 件以上ある委任は今のとおり | 操作の表のほかの全操作を表から並べて呼ぶと、どれも 403 か 404 |
| `touchReadMark`・`requestIntervalOf` | 本人のログイン（委任でない）の読み出しの後、`requestIntervalOf` が 2 を返す | 読んでから 30 秒ちょうどは 2、31 秒で 15。10 秒以内の 2 回目は書かない | 委任の読み出しでは書かない。書き込みの障害で読み出しの応答が変わらない。読み取りの障害で 15 |
| `localMessagesListHandler` | 連番の順に出る。本文が受けたバイト列と同じ | 50 チャンクちょうどで `next_cursor` が入る。256 KB ちょうどは `body`、超えると `body_url`。4 MB で切る | 登録を解除したマシンは 404。登録した人の席を消した後は、登録を解除する前でも 404 |
| `messagesCreate` | チャンクが保存され、次のオフセットが進む。保存した本文が送ったバイト列と同じ（秘密の形の文字列・ツールの結果を含む見本で） | 同じチャンクの 2 回目が `duplicate`。重なったチャンクが `trimmed` で、重なりの無い残りだけが置かれる。会話ログが変わると 0 から受ける。33 個目の ID で最も古い ID が落ち、新しい ID が受けられる。落とした ID の続き（`offset` > 0）が 409 にならずに受けられる | 「欠落範囲」のマーカーで本文の無いインデックスができ位置が進む。位置が後なら 409 `offset_gap`。長さか SHA-256 の違いで 400。conductor のメタデータで 400。インデックスに本文から作った値が無い |
| `uploadsCreate` | 署名つき URL が大きさと SHA-256 を条件に持つ | — | 1 MB 以下のチャンクでは拒む |

## 定期ジョブ

満たす決定: 決定 7、設計書の非機能の運用・保守性の行

分け方の理由: 起点（`createScheduledHandler`）と仕事（`purgeRetiredMachines`・`revokeRegistrants`）を分け、後の課題が同じ関数へ仕事を足すときは起点の仕事の並びに 1 行を足すだけにする。1 つのマシンの分を消す処理（`purgeMachine`）を分けるのは、途中で失敗したマシンだけを次の回へ残すためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/scheduled-fn.ts` | 新設 | `(deps: ScheduledDeps) => (event: unknown, context: Context) => Promise<void>` | 仕事の並びを順に呼び、1 つの仕事の失敗でほかの仕事を止めない |
| `purgeRetiredMachines` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<PurgeReport>` | インデックス `purge-pending` でフラグの立つマシンを引き、1 つずつ `purgeMachine` を呼び、24 時間を超えて残る件数を数える |
| `revokeRegistrants` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<RevokeReport>` | インデックス `registrant-revoke-pending` で失効処理のジョブの行を引き、1 行ずつ `revokeRegistrant` を呼ぶ。仕事の並びで `purgeRetiredMachines` より前に置き、同じ回で解除したマシンの分を消し始める |
| `revokeRegistrant` | 同上 | 新設 | `(deps: ScheduledDeps, row: RegistrantRevokeRow) => Promise<"done" \| "partial" \| "superseded">` | `change` が `seat_deleted` なら、チームのマシンの行のうち `registered_by` がその人で、`changed_at` より前に登録したものを、`buildRetire`（理由 `no_longer_used`）で 1 台ずつ登録解除にし、終えたマシンの ID を行に書く。`role_changed` なら、この課題ではすることが無い。すべて終えたら行を消す。行への書き込みと削除は、読んだ `changed_at` が行に残っていることを条件にする |
| `purgeMachine` | 同上 | 新設 | `(deps: ScheduledDeps, machineId: Id<"mch">, remainingMs: () => number) => Promise<"done" \| "partial">` | S3 の接頭辞 `<マシン>/` のオブジェクトを 1,000 件ずつ消し、パーティション `MACHINE#<マシン>` のフラグを除く行を 25 件ずつ消し、残りが無ければフラグを消す |

- `purgeMachine`
  - 事後条件: `"done"` のとき、S3 に接頭辞 `<マシン>/` のオブジェクトが無く、パーティション `MACHINE#<マシン>` に行が無い
  - 副作用: S3 のオブジェクトと `db-local` の行を消す

マシンの行（`db-teams`）は消さない。machine.md のとおり登録を解除した後も残す。

失効処理のジョブは、execution.md では実行の制御が席の変更の直後に打つ。この課題の間は実行の制御が無いので、定期ジョブ（10 分ごと）が打つ。登録を解除するまで最大 10 分と処理の時間が掛かるが、その間も、席を外された人のマシンの要求は `authenticateMachine` が 401 で拒み、会話の読み出しは `localReadAllowed` が拒む。#7 は、レーンを失敗にする・GitHub の token を失効させる・交換用トークンを無効にする順（execution.md の表の 1〜3）を `revokeRegistrant` に足し、席の変更の直後に打つ起点を足す。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `purgeMachine` | 消す途中の障害 | DynamoDB か S3 の障害 | 書き込み | 止める（フラグを残して `"partial"`） | 無し | 次の回が残りを消す |
| `purgeMachine` | 関数の残り時間が 30 秒を切る | 行とオブジェクトが多い | `remainingMs` | 止める（フラグを残して `"partial"`） | 無し | 次の回が続きを消す |
| `purgeRetiredMachines` | フラグを立ててから 24 時間を超えて残る | 削除処理が続けて失敗する | `deleted_at` と今の時刻 | 既定値で続ける（件数をログの error に出す） | 運用の通知（ログの error を拾う警報） | 次の回も続ける |
| `createScheduledHandler` | 仕事が投げる | 想定の外の障害 | `try` | 既定値で続ける（ログの error、次の仕事へ） | 同上 | 次の回 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 失効処理のジョブと、次の席の変更 | 失効処理のジョブの行 | 書き込みと削除に、読んだ `changed_at` が残っていることの条件を掛ける | 外れたら `"superseded"` を返して何も書かない。上書きされた行は次の回に最初から打ち直す。すでに登録解除にしたマシンは `buildRetire` の版の条件で 2 回目を書かない |
| 前の回が終わる前の次の回 | 同じマシンの行とオブジェクト | 取らない。消す処理は何度行っても同じ結果になる | フラグは残りが無いときだけ消すので、消し残らない |
| 削除処理と nd ランタイムのリクエスト | 登録を解除したマシンの行 | 登録を解除したマシンの要求は 2 の行で 401 になり、何も書かない | 無し |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `purgeRetiredMachines` | 引いたマシンの数・消し終えた数・残した数・24 時間を超えた数 | ログの info。24 時間を超えた数が 1 以上なら error | マシンの名前・利用者の ID・本文 |
| `revokeRegistrant` | 引いた行の数・登録を解除したマシンの ID・上書きされて止めた数 | ログの info | 利用者の ID・マシンの名前 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/` の起点（`api-fn.ts`・`census.ts`） | `ls apps/api/src/entries` | 定期の起点は無い。ログと時計の作り方は `api-fn.ts` に倣う |
| `purgeRetiredMachines` | `Db.queryIndex`（`packages/core/src/db.ts`） | ファイルを読んだ | 使う |
| `purgeMachine` | `Db.query`・`Db.transactWrite`・S3 の `ListObjectsV2`・`DeleteObjects` | 同上 | 使う |

### 単体テストの観点

`apps/api/test/scheduled-fn.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `revokeRegistrant` | `seat_deleted` の行で、その人が登録したマシンだけが登録解除になり、削除待ちのフラグが立ち、行が消える。`role_changed` の行は何もせずに消える | 席を変えた時刻ちょうどに登録したマシンは対象にしない | 途中の障害で終えたマシンだけが行に残り、次の回は残りから続ける。途中で行が上書きされたら何も書かずに `"superseded"` |
| `purgeMachine` | 会話・インデックス・S3 のオブジェクトが消え、フラグが消える | 行が 0 件。25 件ちょうど。オブジェクトが 1,000 件ちょうど | 途中の障害でフラグが残り、次の呼び出しで残りが消える |
| `purgeRetiredMachines` | フラグの立つマシンだけを消す | 登録を解除してから 24 時間ちょうどは error を出さない | 24 時間を超えた件数が error に出る |
| `createScheduledHandler` | 仕事を順に呼ぶ | — | 仕事が投げても関数は正常に終わる |

## nd ランタイム

満たす決定: 決定 2・4・5・8・9・10・11・12、受け入れ条件 2・6・7・8

分け方の理由: 打つ人の権限ごとにファイルを分ける（`setup` は管理者、`grant` は利用者、`init`・`register`・`run` は `nd-runtime`）。セッションファイルとパスの確かめ（`sessions.ts`）と、会話ログのバイト列を読む部分（`tail.ts`）を分け、`tail.ts` は改行の位置だけを見て中身を読まない（決定 4）。要求を 1 本送る部分（`client.ts`）を 1 つにして、送る時刻・token の差し替え・サーバーの nonce を 1 か所で進める。何を送るかの選び方（`nextSend`）は、時計と状態だけを受ける関数にして、単体テストで規則を確かめる。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `main` | `apps/nd-runtime/src/main.ts` | 新設 | `(argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>` | `setup`・`grant`・`init`・`register`・`run`・`--version` を振り分け、終了コードを返す |
| `setupPlan` | `src/setup.ts` | 新設 | `(platform: NodeJS.Platform, user: string, paths: SetupPaths) => readonly SetupStep[]` | OS ごとに作るもの（OS ユーザー・グループ・ディレクトリと権限・常駐サービスの設定）を並べる。副作用を持たない |
| `setupCommand` | 同上 | 新設 | `(opts: { user: string; yes: boolean }, io: Io) => Promise<number>` | root で動いていることを確かめ、`setupPlan` を表示し、確認を受けてから順に行う。完了済みのステップは飛ばす |
| `aclCommands` | `src/grant.ts` | 新設 | `(platform: NodeJS.Platform, home: string, revoke: boolean) => readonly string[][]` | 次の権限を与えるコマンドを並べる（`revoke` が真なら、取り除くコマンドを並べる）。ホームと `~/.claude` には、グループ `nd-relay` がディレクトリを通るだけの権限（x）。`~/.claude/projects/` の下には、読む権限（r・x）と、後から作られるファイルにも同じ権限を継ぐ既定の ACL（default ACL）。副作用を持たない |
| `grantCommand` | 同上 | 新設 | `(opts: { revoke: boolean; yes: boolean }, io: Io) => Promise<number>` | root でないことを確かめ、`aclCommands` を表示し、確認を受けてから打つ |
| `stateDir` | `src/state.ts` | 新設 | `(platform: NodeJS.Platform) => string` | Linux は `/var/lib/nd-runtime/`、macOS は `/Library/Application Support/nd-runtime/` |
| `readState` | 同上 | 新設 | `(dir: string) => Promise<RuntimeState \| null>` | `state.json` を読み、形が違えば `null` |
| `writeState` | 同上 | 新設 | `(dir: string, state: RuntimeState) => Promise<void>` | 一時ファイルへ 0600 で書いてリネームする |
| `acquireLock` | 同上 | 新設 | `(dir: string) => Promise<() => Promise<void>>` | `lock` を排他で作り、解く関数を返す。取れなければ投げる |
| `initCommand` | `src/keys.ts` | 新設 | `(dir: string, opts: { newKey: boolean }, out: Writable) => Promise<number>` | P-256 のキーペアを作って `state.json` に置き、フィンガープリントを出す |
| `registerCommand` | `src/register.ts` | 新設 | `(dir: string, opts: { api: string }, io: Io) => Promise<number>` | 接続先を表示して確かめを受け、標準入力の token を受け、最初のハートビートを送る。応答の `registered_by_name` を「この PC の Claude Code の会話ログを画面で読めるのはこの人だけ」と表示して続けるかを問い、「続けない」を選ばれたら状態に「送らない」と書いて終わる（`run` は会話ログを送らない） |
| `readSecretLine` | 同上 | 新設 | `(input: Readable) => Promise<string>` | 標準入力から 1 行を読み、端末なら入力を表示しない |
| `runCommand` | `src/run.ts` | 新設 | `(dir: string, io: Io) => Promise<number>` | ロックを取り、セッションファイルと会話ログを監視、`nextSend` が選んだ要求を 1 本ずつ送り、シグナルで止まる |
| `nextSend` | 同上 | 新設 | `(s: SendView, nowMs: number) => { kind: "heartbeat" \| "chunk" \| "wait"; atMs: number }` | 次に送るものと送ってよい時刻を決める |
| `sendSigned` | `src/client.ts` | 新設 | `(route: MachineRoute, body: unknown, ctx: ClientContext) => Promise<SendResult>` | 送る時刻をファイルへ書いてから proof を付けて送り、応答の nonce と token と `request_interval_seconds` を状態へ書く |
| `putUpload` | 同上 | 新設 | `(url: string, bytes: Uint8Array, sha256: string) => Promise<void>` | 署名つき URL へバイト列をそのまま PUT する。リダイレクトを追わない |
| `listOrganizerSessions` | `src/sessions.ts` | 新設 | `(relayDir: string) => Promise<readonly SessionNotice[]>` | `sessions/*.json` を読み、形式の合うセッションファイルを返す（役割が `organizer` のものに絞るのは呼ぶ側） |
| `checkTranscriptPath` | 同上 | 新設 | `(path: string, home: string) => Promise<{ ok: true; fileId: string } \| { ok: false; reason: string }>` | 実パス（realpath）が `<home>/.claude/projects/` の下の `.jsonl` で、リンクでない通常のファイルかを確かめ、ファイルの ID の前半（パスの SHA-256 の先頭 16 字）を返す。世代の番号をつなぐのは呼ぶ側 |
| `readChunk` | `src/tail.ts` | 新設 | `(path: string, offset: number, maxBytes: number) => Promise<{ bytes: Uint8Array; truncatedFile: boolean } \| null>` | `O_NOFOLLOW` で開き、`offset` から読み、最後の改行までのバイト列を返す。改行が無ければ `null`。ファイルが `offset` より短ければ `truncatedFile` |
| `watchFiles` | 同上 | 新設 | `(paths: readonly string[], onChange: () => void) => () => void` | `fs.watch` の通知と、1 秒ごとの大きさの確かめで変化を通知する |
| `bundle` | `scripts/bundle.ts` | 新設 | `() => Promise<void>` | esbuild で `src/main.ts` を `dist/nd-runtime.mjs` にバンドルする（Node.js 24 の ESM） |

- `runCommand`
  - 副作用: 共有ディレクトリの `sessions/` と、そこに載った会話ログを読む。どこにも書かない（状態ディレクトリを除く）。API と、API が返した署名つき URL へだけ HTTPS で送る
- `sendSigned`
  - 事後条件: 応答の 2xx の後は、状態のサーバーの nonce と token（差し替えたら新しい値）と送信済みのオフセットとリクエストの間隔が、応答の値になっている。ほかの応答では送信済みのオフセットを進めず、リクエストの間隔は最後に受けた値のままにする

決めたことと理由:

- 状態ファイルは `state.json`（接続先・マシンの ID・token・キー・サーバーの nonce・会話ログの ID ごとの送信済みのオフセット）、`send-at`（直近 600 秒に送った要求の時刻の並び。最後の要素が直前に送った時刻）、`lock` の 3 つにする。`send-at` を別のファイルにするのは、送るたびに書くので、キーを含む `state.json` を書き直す回数を減らすためである
- リクエストの間隔は、サーバーの応答の `request_interval_seconds` に従う（設計書の決定 11）。起動の後にまだ受けていなければ 2 秒、2 秒より短い値と読めない値も 2 秒として扱う。間隔はメモリに持ち、起動のたびに 2 秒から始める
- 送信済みのオフセットは、サーバーの応答の `next_offset` で進める。nd ランタイム自身の数えより、サーバーの値を正とする（決定 12）
- チャンクの大きさごとの送り方は次のとおりにする。どの場合も中身を切らない
  - 1 回に読むチャンクの上限は 1 MB で、1 MB 以下のチャンクは `local_messages.create` の本文に入れて送る
  - 1 MB を超えるチャンク（1 行が 1 MB を超えるときを含む）は、`local_message_uploads.create` と `putUpload` を通す。このときに 1 回に読むチャンクの上限は 64 MB にする
  - 1 行が 64 MB を超えるときは、その行の終わりまでを 1 つのチャンクにし、同じく `putUpload` を通す
- 共有ディレクトリ（`sessions/` と `in/` を含む親のディレクトリ。NDF の `NDF_RELAY_EXPORT_DIR` が指す場所と同じ。remote.md の「NDF に足す契約」）は、`setup` が状態ファイルに書いた値から読む

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `setupCommand` | root でない | `sudo` を付けていない | 起動の時 | 止める | 「管理者の権限で打ってください」。終了コード 2 | `sudo` を付けて打つ |
| `setupCommand` | 手順の途中で失敗 | OS のコマンドの失敗 | 子プロセスの終了コード | 止める（完了済みのステップは残し、何を済ませたかを出す） | 失敗した手順とコマンドの出力。終了コード 1 | 直して打ち直す（完了済みのステップは飛ばす） |
| `grantCommand` | root で動いている | `sudo` を付けた | 起動の時 | 止める | 「自分の OS ユーザーで打ってください」。終了コード 2 | 付けずに打つ |
| `grantCommand` | ACL を使えないファイルシステム | `setfacl` の失敗 | 子プロセスの終了コード | 止める | コマンドの出力。終了コード 1 | 設置の文書の対処を見る |
| `initCommand` | すでにキーがある | 2 回目の `init` | `readState` | 止める（`--new-key` なら作り直す） | 「すでにキーがあります」と今のフィンガープリント。終了コード 1 | `--new-key` で作り直す |
| `registerCommand` | token の形が違う | 写し間違い | `machineToken` の検査 | 止める | 「登録の token の形が違います」。終了コード 2 | 画面で登録し直す |
| `registerCommand` | 401 | フィンガープリントの違い・登録解除 | `sendSigned` | 止める | 401 の理由と、画面で登録し直す案内。終了コード 1 | 同上 |
| `runCommand` | ロックを取れない | 別の `run` が動いている | `acquireLock` | 止める | ログに「別の nd ランタイムが動いています」。終了コード 1 | 片方を止める |
| `runCommand` | 役割が `organizer` のセッションファイルが無い | `ndf relay run` の外で起動している | `listOrganizerSessions` | 既定値で続ける（ハートビートだけ送り、`no_organizer` を真にする） | R2 のセクションに起動の仕方が出る | セッションファイルが現れたら読み始める |
| `checkTranscriptPath` | 範囲の外・リンク・`.jsonl` でない | セッションファイルの誤りか、細工 | 実パス（realpath）の照合 | 既定値で続ける（そのラッパーを読まない） | ログに理由の種類だけ。次のハートビートの `rejected_sessions`（読まなかったセッションファイルの件数）で送り、チームの操作の記録に件数を残す | 無し |
| `readChunk` | 読めない（権限） | `grant` をしていない | `open` の `EACCES` | 既定値で続ける（そのラッパーを読まない） | ハートビートで伝え、R2 のセクションに `grant` の案内が出る | `grant` を打つ |
| `readChunk` | ファイルが送信済みのオフセットより短い・消えた・置き換わった | Claude Code が古い会話ログを消した・書き直した | `truncatedFile`・`open` の `ENOENT`・inode の変化 | 既定値で続ける（読めない範囲の「欠落範囲」のマーカーを送り、残りがあれば世代を進めた新しいファイルの ID として 0 から読む） | R17 に「この間の会話は手元に残っていません」 | 自動 |
| `sendSigned` | 409 `offset_gap` の位置がもう読めない | 会話ログが消えた後の送り直し | `readChunk` の結果 | 既定値で続ける（応答の位置から読める位置までの「欠落範囲」のマーカーを送る） | 同上 | 自動 |
| `sendSigned` | つながらない・5xx | API の障害 | `fetch` | 再試行（送信済みのオフセットを進めず、最後に受けたリクエストの間隔を倍にして 60 秒まで延ばす） | ログに 1 分に 1 回まで | 自動 |
| `sendSigned` | 409 `offset_gap` | 位置の食い違い | 応答 | 既定値で続ける（応答の `next_offset` から読み直す） | 無し | 自動 |
| `sendSigned` | 401 `use_dpop_nonce` | サーバーの nonce が古い | 応答 | 再試行（`DPoP-Nonce` の値で作り直し、間隔の後に送る） | 無し | 自動 |
| `sendSigned` | 401 `machine_suspended`・`machine_deleted`・`unauthorized` | 止めた・登録解除・token の誤り | 応答 | 止める | ログに理由と「画面で登録し直してください」。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 401 `dpop_invalid`（理由 `clock_skew`） | 手元の時計のずれ | 応答 | 止める | ログに「時計を合わせてください」。終了コード 1 | 時計を合わせて起動し直す |
| `sendSigned` | 401 `dpop_invalid`（ほか）・`dpop_replayed` | proof の不一致・`jti` の重なり | 応答 | 再試行（新しい `jti` で作り直す）。同じ 401 が 3 回続いたら止める | 止めるときだけログに理由。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 409 `token_conflict`・応答を受けられない | 並行の要求・応答の喪失 | 応答 | 再試行（machine.md の決定 163 の待ちの時間の後、同じ token で） | 無し | 自動 |
| `putUpload` | PUT の失敗・期限 | S3 の障害・5 分を過ぎた | 応答 | 再試行（アップロード先を取り直す） | 無し | 自動 |

終了コードは、0 が正常、1 が手元で直せる失敗、2 が入力の形の誤り、3 が登録し直しの要る状態とする。常駐サービスの設定は、終了コード 3 のときに再起動しないようにする。Linux の systemd では `RestartPreventExitStatus=3` を書く。macOS の launchd は終了コードで再起動を分けられないので、次のように組み合わせる。

- nd ランタイムは、終了コード 3 で終わる前に、状態ディレクトリに「登録し直しが要る」ことを示すフラグファイルを書く
- launchd の設定は `KeepAlive` の `SuccessfulExit` を `false` にする（0 以外で終わったときだけ起こし直す）
- `run` は起動したときにフラグファイルがあれば、何も送らずに終了コード 0 で終わる。launchd はそれ以上起こし直さない
- フラグファイルは、`register` が登録を終えたときに消す

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `nextSend` | 前のリクエストからリクエストの間隔（2 秒か 15 秒）が過ぎていない | `wait`（`atMs` は前のリクエストの時刻 + リクエストの間隔） |
| `nextSend` | 前のハートビートから 60 秒以上たった | `heartbeat` |
| `nextSend` | 前のハートビートから 60 秒たっておらず、送っていないバイト列がある | `chunk` |
| `nextSend` | どちらも無い | `wait`（#400 が入力の読み取りを足す） |
| `checkTranscriptPath` | 実パス（realpath）が `<home>/.claude/projects/` の下・拡張子 `.jsonl`・通常のファイル・`lstat` でリンクでない | 通す |
| `checkTranscriptPath` | 上のどれかに外れる | 通さない（理由の種類を返す） |
| `readChunk` | 読んだ範囲に改行が無い | `null`（行の途中なので次の変化を待つ） |

- 繰り返しの終わる条件: `run` は SIGINT・SIGTERM か、終了コード 3 の応答で止まる。止まるときはロックを解く
- 起動のとき: 送る時刻のファイル（`send-at`）を読み直し、最後の時刻から 2 秒が過ぎるまで待つ。直近 600 秒に送った本数が 301 本に達していれば、下回るまで待つ。`register` は登録のコマンドを受けたときに `send-at` を空で作るので、登録の直後の最初のハートビートは待たずに送る。それ以外で `send-at` が無いか読めないか壊れているときは、最初の要求の前に 600 秒待つ（machine.md の決定 163 の「再起動の後も数を引き継ぐ」）

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `sendSigned` | `createDpopProof`（この詳細設計）・`callHttp`（detail.md の「外部の呼び出しと再試行」） | 全体の詳細設計の nd ランタイムの節 | `createDpopProof` を使う。`callHttp` は、本文のバイト列と `DPoP-Nonce` のヘッダを扱えるかを実装の最初に確かめ、扱えれば使う（未確認） |
| `initCommand` | jose の `generateKeyPair`・`exportJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `bundle` | esbuild（LIB3。`infra` が依存している） | 設計書の LIB3 | 使う |
| `setupPlan`・`aclCommands` | 既存の設置の部品 | `infra/` の設置のコマンドを読んだ | 使えない（AWS へ反映する設置で、手元の OS の設定を扱わない）。自分で書く |
| `main`・`registerCommand`・`readSecretLine` | Node.js の `node:util` の `parseArgs`・`node:readline` | Node.js 24 の標準の部品 | 使う |
| `readState`・`writeState`・`acquireLock`・`readChunk` | `node:fs/promises` の `open`（`wx`・`O_NOFOLLOW`）・`rename`・`realpath`・`lstat` | 同上 | 使う |
| `watchFiles` | `node:fs` の `watch` | 同上 | 使う。通知の来ない OS とファイルシステムのため、1 秒ごとの大きさの確かめを重ねる |

### 単体テストの観点

`apps/nd-runtime/test/` に置き、共有ディレクトリと会話ログは一時のディレクトリの偽のファイルで、API は偽の HTTP のサーバーで差し替える。`setup` と `grant` は、副作用を持たない `setupPlan`・`aclCommands` を単体テストで確かめ、実際の OS への適用は完了判定の手動の確認で見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `setupPlan` | Linux と macOS で、OS ユーザー・グループ・2770 のディレクトリ・0700 の状態ディレクトリ・常駐サービスの設定が並ぶ | 完了済みのステップを飛ばす | 対応しない OS で投げる |
| `aclCommands` | Linux は `setfacl`、macOS は `chmod +a` で、ホームと `~/.claude` には通るだけの権限（x）、`~/.claude/projects/` の下には読む権限（r・x）と後から作られるファイルに継ぐ既定の ACL | `revoke` で ACL を外すコマンド | `~/.claude` の全体や書く権限を与えるコマンドを並べない |
| `writeState` | 書いたファイルが 0600 | — | 書けない場所で投げる |
| `acquireLock` | 取れて解ける | プロセスの無い古いロックを取り直す | 動いているプロセスのロックで投げる |
| `initCommand` | フィンガープリントを出す | `--new-key` で作り直す | 2 回目は終了コード 1 |
| `registerCommand` | 接続先を表示し、最初のハートビートで `online` になり状態を書く | — | 形の違う token は 2、401 は 1 |
| `checkTranscriptPath` | `~/.claude/projects/` の下の `.jsonl` を通す | — | 範囲の外・`..` を含むパス・シンボリックリンク・`.jsonl` でないファイルを通さない |
| `readChunk` | 最後の改行までを返し、返したバイト列が元のファイルの同じ範囲と同じ | 改行がちょうど末尾。1 MB を超える 1 行 | 改行が無ければ `null`。ファイルが短くなれば `truncatedFile`。消えたか置き換わったファイルで、`run` が「欠落範囲」のマーカーを送り世代を進める |
| `nextSend` | 60 秒でハートビート、新しいバイト列があれば `chunk` | 間隔が 2 秒と 15 秒のそれぞれでちょうどの時刻・59 秒と 60 秒 | 間隔が過ぎる前は `wait` |
| `sendSigned` | 応答の nonce と token と `next_offset` と `request_interval_seconds` を状態へ書く。2 秒より短い値と読めない値は 2 秒 | `offset_gap` の後に応答の位置から読み直す | つながらない・5xx で位置が進まない。`machine_suspended` などで終了コード 3 |
| `runCommand` | 役割が `organizer` のセッションファイルが指す会話ログだけを読み、送ったバイト列が会話ログと同じ | セッションファイルが無いとき `no_organizer` を送る | セッションファイルのパスが範囲の外なら開かない |

## 会話ログのパーサー

満たす決定: 決定 4、受け入れ条件 3・4・7

分け方の理由: Claude Code の会話ログの形式を読むのは、この 1 つのモジュールだけにする（決定 4）。画面の部品は、このモジュールの出す表示単位だけを読み、会話ログの行の形を知らない。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `splitLines` | `apps/web/src/transcript/read-chunk.ts` | 新設 | `(body: string) => readonly string[]` | チャンクの文を改行で行に分ける。最後の空の要素は捨てる |
| `toDisplayUnits` | 同上 | 新設 | `(line: string) => readonly DisplayUnit[]` | 1 行を JSON として読み、知っている形なら表示単位（`human`・`assistant_text`・`tool_call`・`tool_result`・`thinking`・`other`）の並びへ写し、知らない形か読めない行は `{ kind: "raw", text: line }` の 1 つにする |

- `toDisplayUnits`
  - 事後条件: どの単位の文も、元の行の中の値をそのまま持つ（切り詰め・置き換えをしない）。`raw` の文は元の行と同じ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `toDisplayUnits` | JSON として読めない | 会話ログの破損・形式の変化 | `JSON.parse` | 既定値で続ける（`raw`） | 行の文がそのまま出る | 無し |
| `toDisplayUnits` | 知らない形 | Claude Code の形の変化 | 形の照合 | 既定値で続ける（`raw`） | 同上 | 読み手を直す |

### 単体テストの観点

`apps/web/test/transcript.test.ts` に置く。見本の行は作り物の値で書く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `splitLines` | 3 行のチャンクを 3 つに分ける | 末尾の改行の有無 | — |
| `toDisplayUnits` | 人の発言・AI の応答・ツールの呼び出しと結果・思考の見本が、それぞれの単位になり、文が元の値と同じ | 秘密の形の文字列を含む行が、そのまま出る | 知らない `type` と壊れた JSON が `raw` で元の行のまま出る |

## 画面

満たす決定: 決定 4・5・6・10、受け入れ条件 1・3・4・5・9

分け方の理由: R17 の会話の流れは、R15 の `Conversation` から流れの部分を `ConversationFlow` として切り出して使う。2 秒ごとの読み出しは、フォアグラウンドにある間だけ動かす `useForegroundPolling` に分け、R2 のセクションと R17 から使う。R11 の登録のダイアログは、今のダミーの一覧の画面（`execution.tsx`）に足す。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ConversationFlow` | `apps/web/src/screens/conversation.tsx` | 新設 | `(props: { rows: readonly FlowRow[]; now: number }) => JSX.Element` | 会話の項目を書いた順に並べる。畳める項目を畳んで出す |
| `Conversation` | 同上 | 変更 | 変えない | 責務を移す: 会話の流れの描画を `ConversationFlow` に任せ、送る操作・取り下げる操作と入力欄だけを持つ |
| `LocalSession` | `apps/web/src/screens/local-session.tsx` | 新設 | `(props: { client: RouteClient<"R17">; io: ScreenIo; machineId: string; sessionId: string }) => JSX.Element` | R17。端末のキャッシュを先に出し、2 秒ごとに `local_messages.list` を読み、チャンクを `splitLines`・`toDisplayUnits` で写して足す。「欠落範囲」のマーカーは「この間の会話は手元に残っていません」の 1 行として出す。`body_url` のチャンクは、開くまで本文を取らない。利用者がそのチャンクを開いた（展開した）ときに、URL から本文を取る |
| `useForegroundPolling` | 同上 | 新設 | `(read: () => Promise<void>, intervalMs: number) => { lastReadAt: number \| null; online: boolean }` | ページがフォアグラウンドにある間だけ間隔ごとに読み、バックグラウンドに回ったら止める |
| `LocalMachinesSection` | `apps/web/src/screens/organizers.tsx` | 新設 | `(props: { client: RouteClient<"R2">; io: ScreenIo }) => JSX.Element` | R2 の「手元のマシン」のセクション。本人が登録したマシンごとの見出しと、オーガナイザーの行を出す |
| `RegisterMachineDialog` | `apps/web/src/screens/execution.tsx` | 新設 | `(props: { client: RouteClient<"R11">; downloads: readonly Download[]; onClose: () => void }) => JSX.Element` | 登録の 3 ステップ（中身は設計書の「入出力のコントラクト」の画面の表の R11 の行）を順に出し、token を 1 度だけ出す |

- `RegisterMachineDialog`
  - 事後条件: ダイアログを閉じたら、token を画面の状態から消している。token を端末のキャッシュ（ブラウザの IndexedDB）と localStorage に書かない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `LocalSession` | 読み出しが 404 | 登録解除・本人でない | 応答 | 止める（読み出しを止める） | 「見つかりません」 | 無し |
| `LocalSession` | つながらない | 画面の端末の回線 | `useForegroundPolling` | 再試行（次の間隔） | 端末のキャッシュの分と最後に読んだ時刻 | 自動 |
| `LocalSession` | `body_url` の取得の失敗・期限 | 5 分を過ぎた | 取得の応答 | 再試行（`local_messages.list` を読み直して新しい URL を受ける） | そのチャンクに「読み直す」 | 自動 |
| `RegisterMachineDialog` | 配布物の値が無い | スタックが配布物を置いていない | `machine_downloads.list` の応答 | 止める（手順 (1) を出さない） | 「nd ランタイムのファイルを用意できていません」 | 反映の後に開き直す |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| R17 の行 | 定数 | `apps/web/src/routes/route-table.ts` | `["R17", "/m/:machineId/sessions/:sessionId", "main", "localSession", true, "organizers"]` |
| 写しの種類 | 定数 | `apps/web/src/offline/snapshot-kinds.ts` | `local-sessions`（`machines.list`・`local_sessions.list`）、`local-messages`（`local_messages.list`、上限 200 チャンク。`body_url` のチャンクは写さない） |
| 読み出しの間隔 | 定数 | `local-session.tsx` | 2,000 ミリ秒（決定 205） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `ConversationFlow` | `Conversation`（`apps/web/src/screens/conversation.tsx`） | ファイルを読んだ | 流れの描画を切り出して使う |
| `useForegroundPolling` | `visible-reload.ts`・`read.ts`（`apps/web/src/screens/shared/`） | `ls apps/web/src/screens/shared` | フォアグラウンドに戻ったときの読み直しは `visible-reload.ts` を使い、間隔の読み出しだけを足す（未確認: `visible-reload.ts` の中身を読んでいない。実装で合わなければ自分で書く） |
| `LocalSession`・`LocalMachinesSection` | 端末のキャッシュ（`apps/web/src/offline/cache-store.ts`）と `read-state.tsx` | `ls apps/web/src/offline`・`ls apps/web/src/screens/shared` | 使う（写しの種類を足すだけ） |
| `RegisterMachineDialog` | `execution.tsx` の手元のマシンの一覧・`settings-parts.tsx`・`form.ts` | `ls apps/web/src/screens`・`ls apps/web/src/screens/shared` | 使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ConversationFlow` | 書いた順に並ぶ。畳んだ項目を開くと会話ログのとおりに出る | — | — |
| `useForegroundPolling` | フォアグラウンドで 2 秒ごとに読む | バックグラウンドに回ると止まり、戻ると読み直す | 読み出しの失敗で止まらない |
| `LocalSession`（e2e `apps/web/e2e/local-machines.spec.ts`） | 開いている間に足したチャンクが、再読み込みなしで末尾に出る | 50 チャンクを超える分がカーソルで続けて出る。`body_url` のチャンクを開くと出る | 登録を解除した後は「見つかりません」 |
| `RegisterMachineDialog` | 3 つの手順が順に出る。閉じると token が消える | — | 配布物の値が無いと手順 (1) を出さない |
| ルートの表（`apps/web/test/route-table.test.ts`・`apps/web/e2e/routes.spec.ts`） | 17 本を前提にし、生成物と一致する | — | 本数が食い違うと落ちる |

## スタック

満たす決定: 決定 1・3・5・7・10

分け方の理由: 表は今の `ServiceTable` が `TABLES` の定義から作るので、`tables.ts` に `local` を足せば `app-stack.ts` は 1 行を足すだけになる。本文の S3・定期ジョブ・配布物は、`AppStack` のコンストラクターが長いので private のメソッドに分ける（今の `addGithubIdpFunction` に倣う）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ndRuntimeDownloadName` | `infra/lib/naming.ts` | 新設 | `(sha256Hex: string) => string` | `downloads/nd-runtime-<SHA-256 の先頭 12 字>.mjs` を返す |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | 変えない（`AppStackProps` に任意の `ndRuntimeBundlePath` を足す） | 責務を足す: 表 `local`・本文の S3・エンドポイント `machine` の経路（JWT の認可なし）・定期ジョブ・配布物 |
| `addLocalTranscripts` | 同上 | 新設 | `(props: { names: Names; webOrigin: string }) => IBucket` | 本文の S3 の保存先を作る。公開を止め、30 日のライフサイクル、画面の宛先からの GET だけの CORS、API の関数に読み書きと署名の権限、定期ジョブに消す権限 |
| `addLocalPurgeSchedule` | 同上 | 新設 | `(props: { table: ServiceTable; bucket: IBucket; names: Names }) => NodejsFunction` | 定期ジョブの関数と、EventBridge Scheduler の 10 分ごとのスケジュールを作る |
| `addNdRuntimeDownload` | 同上 | 新設 | `(props: { bucket: IBucket; distribution: IDistribution; bundlePath: string }) => { url: string; sha256: string }` | バンドルしたファイルの SHA-256 を合成のときに求め、`/downloads/` へ置き、URL と値を返す |

- `addNdRuntimeDownload`
  - 事前条件: `npm run build:web` の前段で `apps/nd-runtime/dist/nd-runtime.mjs` ができている。そのために、`package.json` の `build:web` に `npm run build -w apps/nd-runtime` を前置きする
  - 副作用: 合成のときにファイルを読む。置き場所は画面の配信のバケットで、`prune: false` のまま古いファイルを残す

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `addNdRuntimeDownload` | バンドルしたファイルが無い | nd ランタイムをバンドルしていない | 合成 | 止める（合成で投げる） | `npm run nd-setup -- diff` と準備のステージが失敗する | `npm run build:web` を打ってやり直す |

`addLocalTranscripts`・`addLocalPurgeSchedule` は、合成の時に失敗する入力を持たない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `addLocalPurgeSchedule` | `aws-cdk-lib/aws-scheduler` の `Schedule`・`ScheduleExpression.rate` と `aws-scheduler-targets` の `LambdaInvoke` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 2.277.0 で安定版であることを実装で型から確かめる） |
| `addLocalTranscripts` | `aws-s3` の `Bucket`（`blockPublicAccess`・`lifecycleRules`・`cors`）と今のバケットの作り方 | `infra/lib/app-stack.ts` を読んだ | 使う。名前は AGENTS.md の決まりのとおり実際の値をリポジトリに書かない |
| `addNdRuntimeDownload` | `BucketDeployment`・`Source.asset`（今の `WebDeployment`） | 同上 | 使う。`destinationKeyPrefix` で `downloads/` に置く |
| `ndRuntimeDownloadName` | `naming.ts` の名前の関数 | ファイルを読んだ | 同じ形で足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `AppStack`（`infra/test/app-stack.test.ts`） | 表 `local` が TTL とインデックス `purge-pending` を持つ。本文の S3 が公開を止め、30 日のライフサイクルと CORS を持つ。API の関数が `LOCAL_TABLE`・`LOCAL_TRANSCRIPTS_BUCKET`・`ND_RUNTIME_DOWNLOAD_URL`・`ND_RUNTIME_SHA256` を持つ | — | — |
| `ApiRoutes`（`infra/test/api-routes.test.ts`） | エンドポイント `machine` の 3 経路が JWT の認可を持たずに作られる | — | 知らないエンドポイントで投げる |
| `addLocalPurgeSchedule`（`infra/test/scheduled.test.ts`） | rate 10 分のスケジュールが定期ジョブの関数を指す | — | — |
| `addNdRuntimeDownload` | 置き場の名前が SHA-256 の先頭 12 字を持つ | — | ファイルが無いと合成で投げる |
