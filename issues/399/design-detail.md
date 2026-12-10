# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする詳細設計（#399）

元の設計書は [issue-399-design.md](design.md)、要求は [issue-399-requirements.md](requirements.md) にある。受け入れ条件の番号は要求仕様書のもの、決定 1〜14 は設計書のもの、決定 200〜221 と不変条件 I30〜I35 は [remote.md](../../docs/design/remote.md) のものである。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。

作るものは、nd ランタイム（利用者の PC で、インストールした利用者の OS ユーザーの常駐サービスとして動き、サービスとだけ HTTPS と WSS で話すプログラム。`apps/nd-runtime/`）の最小構成・開発コンテナの会話ログを読む収集の役目（収集コンテナの中で動く `collect`）と開発コンテナの設置の手順・端末キーの保管庫・手元のマシンのモジュール・メタデータとバイトオフセットによる受け取り（複数の手元の会話のチャンクをまとめた要求）・WebSocket で起こす仕組み・フロントエンドの会話ログのパーサーである（下のモジュールマップ）。

新設する関数は 88 個、シグネチャか責務を変える既存の関数は 7 個ある。新設する関数が 2 つ以上あるときは詳細設計を設計書と別のファイルにする決まりなので、この文書を設計書から分けた。

R2・R14・R17 の画面の番号と、ラッパー・メタデータ・マシンの持ち主などの言葉の意味は、設計書の「今の姿」の用語の表と「入出力のコントラクト」の画面の表にある。

## モジュールマップ

触るファイルだけを並べる（`*` は新設）。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

```text
packages/contracts/
  src/operation.ts                 # エンドポイント machine の行の作り手を使う（型は今のまま）
  src/tables.ts                    # テーブル local と行の種類・スパースインデックス purge-pending。teams からマシンの行を外す
  src/tokens.ts                    # 登録の token を ndfm_<利用者>.<マシン>.<秘密> にする
  src/rows/local.ts *              # db-local の 7 種類の行の形とキー
  src/rows/teams.ts                # マシンの行の形を外す
  src/rows/users.ts                # 委任の行のフラグ scope_local_machines
  src/operations/local.ts *        # 手元の会話の 2 操作と machine_downloads.list
  src/operations/machines.ts       # machines.* を自分のマシンに対する操作にする（create・delete は human_only）
  src/operations/machine-endpoint.ts  # HTTP の 2 ルート・メタデータ・WebSocket の通知の形
  src/operations/delegations.ts  src/operations/index.ts
  data/ndf-contract-use.json
  data/nd-relay-container-setup.sh *  # 開発コンテナの設置の手順（R14 のダイアログと運用の文書が出す）
packages/core/
  src/auth/dpop.ts *               # proof を組み立てる・要求を照合する
  src/auth/authenticate.ts  src/auth/tokens.ts  src/authorize.ts  src/audit.ts  src/db.ts
apps/api/src/
  modules/machines/ *  index.ts  machine-auth.ts  registry.ts  heartbeats.ts  socket.ts  rows.ts
  modules/local/ *     index.ts  visibility.ts  reads.ts  accept.ts  wake.ts  rows.ts
  entries/api-fn.ts                # /v1/machine/ を手元のマシンのモジュールへ渡す
  entries/machine-socket-fn.ts *   # WebSocket API の $connect・$default
  entries/scheduled-fn.ts *        # 定期ジョブ
apps/nd-runtime/ *  src/main.ts  src/install.ts  src/state.ts  src/keystore.ts  src/keys.ts
                    src/register.ts  src/run.ts  src/client.ts  src/socket.ts  src/sessions.ts
                    src/tail.ts  src/collect.ts  helpers/se-helper.swift  scripts/bundle.ts
apps/web/
  scripts/build-route-operations.ts
  src/routes/route-table.ts  src/routes/router.tsx  src/app/compose.ts
  src/transcript/read-chunk.ts *   # 会話ログの形式を読むただ 1 か所
  src/screens/organizers.tsx  src/screens/me.tsx  src/screens/execution.tsx  src/screens/conversation.tsx
  src/screens/local-session.tsx *
  src/offline/snapshot-kinds.ts  src/i18n/ja.json  src/i18n/en.json
infra/lib/
  api-routes.ts  app-stack.ts  service-table.ts  naming.ts
docs/operations/nd-runtime-setup.md *
```

依存の向き: `packages/core` は `packages/contracts` だけに依存し、jose を足す（決定 2）。`apps/api`・`apps/nd-runtime`・`apps/web` は `core` と `contracts` に依存し、互いには依存しない。nd ランタイムは API のコードを読まず、HTTP と WebSocket の形だけを `contracts` の `machine-endpoint.ts` から読む。`apps/api/src/modules/local/` は、マシンの照合の結果（`MachineAuthOk`）を `modules/machines/` の入口から引数で受け、`modules/machines/` のファイルを import しない。会話ログの形式を読むのは `apps/web/src/transcript/` だけで、`apps/api` と `apps/nd-runtime` は読まない（決定 4）。`infra` は `contracts` の表とルートの生成物を読み、`apps/nd-runtime` のバンドルした結果のファイルを合成のときに読む。循環は無い。

分け方の理由:

- DPoP の照合を `core` に置くのは決定 2 による。nd ランタイム（proof を組み立てる）と API（照合する）と、後の #7（nd ランタイムの全体を作る課題。サービスから受けたレーンを動かす部分と、止めたキーを全マシンで記録する行を足す）が同じ関数を使う
- エンドポイント `machine` の要求は、利用者向けの振り分け（`dispatch`）を通さない。`api-fn.ts` でパスのプレフィックスが `/v1/machine/` の要求を、手元のマシンのモジュールの `createMachineHandler` へ渡す。`dispatch` を通さない理由は次の 3 つである。(1) 今の `dispatch` の認証の入力（`InboundRequest`）は、本文のバイト列・メソッド・URL・要求の nonce のヘッダを持たない。(2) エンドポイント `machine` の応答には `DPoP-Nonce` のヘッダが要る。(3) エンドポイント `machine` の応答の本文は要素の配列ではない。照合の後、経路が `local_messages` なら手元の会話のモジュールの入口へ渡す
- WebSocket API の `$connect` は API の関数と別の関数（`machine-socket-fn.ts`）で受ける。API Gateway の WebSocket の要求は HTTP API と形が違うので、起点を分け、照合は同じ `authenticateMachine` を使う
- 手元のマシンのモジュール（`modules/machines/`）は、#7 がレーンの受け取りとチームへの結び付けを足す場所である。この課題は、登録・一覧・登録解除・配布物・照合・ハートビート・WebSocket の接続だけを置く
- 手元の会話のモジュール（`modules/local/`）は、利用者向けの読み出し（`reads.ts`）と、nd ランタイムからの受け取り（`accept.ts`）と、起こす通知（`wake.ts`）をファイルで分ける。I30 の判定（`visibility.ts`）と行の読み書き（`rows.ts`）は両方から使う
- nd ランタイムは、常駐サービスを入れる `install`・`uninstall`、端末キーを作る `init`、`register`・`run` をファイルで分け、鍵の保管庫（`keystore.ts`）と WebSocket（`socket.ts`）を別のファイルにする。会話ログのバイト列を読む部分（`tail.ts`）は中身を読まず、改行の位置だけを見る。収集コンテナとのやり取り（`collect.ts`）は、ホストの側で `docker exec` を打つ関数と、収集コンテナの中で動く `collect` の関数を同じファイルに置き、両方が `sessions.ts` と `tail.ts` の同じ関数を使う（設計書の決定 13）

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/tables.ts` | 変更 | 表 `local` とスパースインデックス `purge-pending` を足し、`teams` からマシンの行を外す | `rows/local.ts` | `tables` | 定数 `TABLE_PURPOSES`・`TABLES`（変更） |
| `packages/contracts/src/tokens.ts` | 変更 | 登録の token の形を利用者とマシンの ID にする | — | `tokens` | 値 `machineToken`（変更） |
| `packages/contracts/src/rows/local.ts` | 新設 | `db-local` の行の形とキー（手元の会話・チャンク・末尾のキーはコンテナの ID とラッパーの ID を持つ） | `row-codec.ts`・`ids.ts` | `rows/local` | `machineKey`・`connectionKey`・`localSessionKey`・`chunkKey`・`tailKey`・`purgeMarkKey`・`readMarkKey`（新設） |
| `packages/contracts/src/rows/teams.ts` | 変更 | マシンの行の形とキーを外す | — | `rows/teams` | 値 `machineRow`・`machineKey`・`machineCodec`（外す） |
| `packages/contracts/src/rows/users.ts` | 変更 | 委任の行にフラグを足し、範囲の並びの `.min(1)` をフラグのあるときだけ外す | — | `rows/users` | 値 `delegationRow`（変更） |
| `packages/contracts/src/operations/local.ts` | 新設 | 手元の会話の 2 操作と配布物の読み取りの行と、範囲が空の委任が呼べる操作の並び | `marks.ts`・`paging.ts` | `operations/local` | 定数 `LOCAL_OPERATIONS`・`LOCAL_READ_OPERATIONS`（新設） |
| `packages/contracts/src/operations/machines.ts` | 変更 | `machines.*` を自分のマシンに対する操作にし（`create`・`delete` は `human_only`）、`create` の入力と結果を決める | `marks.ts` | `operations/machines` | 定数 `MACHINE_OPERATIONS`（変更） |
| `packages/contracts/src/operations/machine-endpoint.ts` | 変更 | エンドポイント `machine` のルートを 2 つにし、要求と応答とメタデータと WebSocket の通知の形を持つ | `marks.ts` | `operations/machine-endpoint` | 定数 `MACHINE_ENDPOINT_OPERATIONS`（変更）、値 `heartbeatRequest`・`heartbeatResponse`・`chunkEnvelope`・`chunkItem`・`chunkRequest`・`chunkResponse`・`socketMessage`・`collectRequest`・`collectResponse`（新設） |
| `packages/contracts/src/operations/delegations.ts` | 変更 | 委任の一覧の行と発行の入力欄にフラグを足す | — | `operations/delegations` | 値 `delegationRow`・`CREATE_FIELDS`（変更） |
| `packages/contracts/src/operations/index.ts` | 変更 | 操作の表に 4 行を足す | `local.ts`・`machine-endpoint.ts` | `operations` | 定数 `OPERATIONS`（変更） |
| `packages/contracts/data/ndf-contract-use.json` | 変更 | nd ランタイムが頼る NDF の契約を足す | — | — | — |
| `packages/contracts/data/nd-relay-container-setup.sh` | 新設 | 開発コンテナの中で 1 回だけ打つ設置の手順（コンテナの ID・`/nd-relay/<コンテナの ID>/`・`container.json`・`~/.claude/projects` のリンク・NDF の環境変数） | — | — | — |
| `packages/core/src/auth/dpop.ts` | 新設 | proof を組み立て、要求を判定テーブルの順に照合する | jose・`clock.ts` | `auth/dpop` | `createDpopProof`・`verifyDpopRequest`・`bodyDigest`（新設） |
| `packages/core/src/auth/authenticate.ts` | 変更 | 委任の主体の範囲にフラグを写す | — | `auth/authenticate` | 型 `DelegationRecord`・`Principal`（変更） |
| `packages/core/src/authorize.ts` | 変更 | 範囲が空の委任を `LOCAL_READ_OPERATIONS` の外で拒む | `contracts/operations` | `authorize` | `requestReject`（変更） |
| `packages/core/src/audit.ts` | 変更 | 入口に `machine` があることを確かめ、無ければ足す | — | `audit` | 型 `AuditChannel`（変更） |
| `packages/core/src/db.ts` | 変更 | 表の用途に `local` を足す | — | `db` | 定数 `TABLE_PURPOSES`（変更） |
| `apps/api/src/modules/machines/index.ts` | 新設 | 4 操作のハンドラーとエンドポイント `machine` の入口を組む | 同じ階層の各ファイル・`modules/local` の入口の型 | `machines` | `createMachineHandlers`・`createMachineHandler`（新設） |
| `apps/api/src/modules/machines/registry.ts` | 新設 | 登録・一覧・登録解除・配布物 | `rows.ts`・`modules/local/visibility.ts` | `machines/registry` | `machinesCreateHandler`・`machinesListHandler`・`machinesDeleteHandler`・`machineDownloadsListHandler`（新設） |
| `apps/api/src/modules/machines/machine-auth.ts` | 新設 | token と proof の照合と、止める書き込み | `core/auth/dpop`・`core/auth/tokens` | `machines/machine-auth` | `authenticateMachine`・`suspendMachine`（新設） |
| `apps/api/src/modules/machines/heartbeats.ts` | 新設 | ハートビートの処理 | `machine-auth.ts`・`rows.ts` | `machines/heartbeats` | `heartbeatsCreate`（新設） |
| `apps/api/src/modules/machines/socket.ts` | 新設 | WebSocket の `$connect` の照合と接続の行の書き込み | `machine-auth.ts`・`rows.ts` | `machines/socket` | `socketConnect`（新設） |
| `apps/api/src/modules/machines/rows.ts` | 新設 | マシンと接続の行の読み書きの組み立て | `contracts/rows/local` | `machines/rows` | `readMachine`・`commitMachineRequest`・`buildRegister`・`buildRetire`（新設） |
| `apps/api/src/modules/local/index.ts` | 新設 | 2 操作のハンドラーと、エンドポイント `machine` から渡る入口を組む | 同じ階層の各ファイル | `local` | `createLocalHandlers`・`createLocalMachineRoutes`・`localTargetOf`（新設） |
| `apps/api/src/modules/local/visibility.ts` | 新設 | I30 の判定 | `core/auth` | `local/visibility` | `localReadAllowed`（新設） |
| `apps/api/src/modules/local/reads.ts` | 新設 | 会話の一覧・チャンクの読み出しと、最終閲覧時刻の書き込み | `rows.ts`・`visibility.ts`・`wake.ts` | `local/reads` | `localSessionsListHandler`・`localMessagesListHandler`・`touchReadMark`（新設） |
| `apps/api/src/modules/local/accept.ts` | 新設 | メタデータの照合とチャンクの受け取り | `rows.ts` | `local/accept` | `messagesCreate`・`judgeOffset`（新設） |
| `apps/api/src/modules/local/wake.ts` | 新設 | 持ち主のマシンの接続へ `wake` を送る | `rows.ts`・API Gateway の管理 API の部品 | `local/wake` | `wakeMachines`（新設） |
| `apps/api/src/modules/local/rows.ts` | 新設 | 手元の会話・チャンク・最終閲覧時刻の行の読み書きの組み立て | `contracts/rows/local` | `local/rows` | `readSession`・`readTail`・`buildAccept`・`buildSessionWrites`・`requestIntervalOf`（新設） |
| `apps/api/src/entries/api-fn.ts` | 変更 | `/v1/machine/` の経路を手元のマシンのモジュールへ渡し、ハンドラーと読み手をつなぐ | `modules/machines`・`modules/local` | `entries/api-fn` | `createApiHandler`・`defaultApiDeps`（変更） |
| `apps/api/src/entries/machine-socket-fn.ts` | 新設 | WebSocket API の起点 | `modules/machines` | `entries/machine-socket-fn` | `createSocketHandler`（新設） |
| `apps/api/src/entries/scheduled-fn.ts` | 新設 | 定期ジョブの起点と、登録を解除したマシンの分の削除処理 | `core/db`・`contracts/rows/local` | `entries/scheduled-fn` | `createScheduledHandler`・`purgeRetiredMachines`・`purgeMachine`（新設） |
| `apps/nd-runtime/src/main.ts` | 新設 | サブコマンドの振り分けと終了コード（収集コンテナの中で動く `collect` を含む） | 同じ階層の各ファイル | `main` | `main`（新設） |
| `apps/nd-runtime/src/install.ts` | 新設 | `install`・`uninstall`（利用者の常駐サービスと共有ディレクトリ） | `node:child_process`・`node:fs` | `install` | `installPlan`・`installCommand`・`uninstallCommand`（新設） |
| `apps/nd-runtime/src/state.ts` | 新設 | 状態ディレクトリ・状態ファイル・ロック | `node:fs` | `state` | `stateDir`・`readState`・`writeState`・`acquireLock`（新設） |
| `apps/nd-runtime/src/keystore.ts` | 新設 | 鍵の保管庫を選び、端末キーを作り、署名器を返す | `node:child_process`・`node:crypto` | `keystore` | `detectKeyStore`・`buildHelper`・`createDeviceKey`・`loadSigner`・`derToRaw`（新設） |
| `apps/nd-runtime/helpers/se-helper.swift` | 新設 | Secure Enclave のキーを作り、署名する小さなヘルパー（バンドルのときに文字列として入れる） | CryptoKit | — | 標準入出力のサブコマンド `create`・`public`・`sign` |
| `apps/nd-runtime/src/keys.ts` | 新設 | `init`（端末キーを作り、フィンガープリントと保存先を出す） | jose・`keystore.ts`・`state.ts` | `keys` | `initCommand`（新設） |
| `apps/nd-runtime/src/register.ts` | 新設 | `register`（token を受け、接続先を確かめさせ、最初のハートビートを送る） | `client.ts` | `register` | `registerCommand`・`readSecretLine`（新設） |
| `apps/nd-runtime/src/run.ts` | 新設 | `run`（常駐し、送るものを選んで 1 本ずつ送る。1 本に複数の手元の会話のチャンクをまとめる） | `client.ts`・`socket.ts`・`sessions.ts`・`tail.ts`・`collect.ts` | `run` | `runCommand`・`nextSend`・`pickBatch`（新設） |
| `apps/nd-runtime/src/client.ts` | 新設 | proof を付けた要求を 1 本送り、token と nonce と間隔を進める | `core/auth/dpop`・`state.ts` | `client` | `sendSigned`（新設） |
| `apps/nd-runtime/src/socket.ts` | 新設 | WebSocket API へ 1 本つなぎ、`wake` を受ける | `core/auth/dpop`・`state.ts` | `socket` | `connectWake`（新設） |
| `apps/nd-runtime/src/sessions.ts` | 新設 | 共有ディレクトリの `sessions/` を読み、会話ログのパスを確かめる（ホストと収集コンテナの中の両方で使う） | `node:fs` | `sessions` | `listSessions`・`checkTranscriptPath`（新設） |
| `apps/nd-runtime/src/collect.ts` | 新設 | ホストの側で収集コンテナへ `docker exec` を打って開発コンテナの会話ログの増えた分を受け、1 日に 1 回後片付けを頼む。収集コンテナの中では `collect` として、`/nd-relay` のセッションファイルと増えた分を返し、消したコンテナのディレクトリを消す | `node:child_process`・`sessions.ts`・`tail.ts` | `collect` | `collectOnce`・`ensureCollectorBundle`・`sweepOnce`・`collectCommand`・`sweepContainers`（新設） |
| `apps/nd-runtime/src/tail.ts` | 新設 | 会話ログを、送信済みのオフセットから 256 KB までのチャンクに切って読む | `node:fs`・`node:crypto` | `tail` | `readChunk`・`tailDigest`・`watchFiles`（新設） |
| `apps/nd-runtime/scripts/bundle.ts` | 新設 | esbuild で `dist/nd-runtime.mjs` にバンドルする | esbuild | — | `bundle`（新設） |
| `apps/web/scripts/build-route-operations.ts` | 変更 | ルートの本数を 17 にする | — | — | 定数 `ROUTE_IDS`（変更） |
| `apps/web/src/routes/route-table.ts` | 変更 | R17 の行（コンテナの ID を経路に持つ）を足す | — | `route-table` | 定数 `ROWS`（変更） |
| `apps/web/src/transcript/read-chunk.ts` | 新設 | チャンクをつないで行に分け、会話ログの形式を表示単位へ変換する | — | `transcript/read-chunk` | `appendChunk`・`toDisplayUnits`・`lastHumanUtterance`（新設） |
| `apps/web/src/screens/conversation.tsx` | 変更 | 会話の流れを入力欄から切り離す | — | `conversation` | `ConversationFlow`（新設）、`Conversation`（変更。責務の一部を `ConversationFlow` へ移す） |
| `apps/web/src/screens/local-session.tsx` | 新設 | R17 | `conversation.tsx`・`transcript/read-chunk.ts` | `local-session` | `LocalSession`・`useForegroundPolling`（新設） |
| `apps/web/src/screens/organizers.tsx` | 変更 | R2 に「手元のマシン」のセクション（マシン → コンテナ → オーガナイザーとレーン）を足す | `transcript/read-chunk.ts` | `organizers` | `LocalMachinesSection`（新設） |
| `apps/web/src/screens/me.tsx` | 変更 | R14 に「手元のマシン」のセクション（集めているコンテナの一覧を含む）と登録のダイアログ（収集コンテナと開発コンテナの設置の手順を含む）を足す | — | `me` | `LocalMachinesSettings`・`RegisterMachineDialog`（新設） |
| `apps/web/src/screens/execution.tsx` | 変更 | R11 から手元のマシンの一覧（ダミー）を外す | — | `execution` | 手元のマシンの一覧の部品（変更。外す） |
| `apps/web/src/offline/snapshot-kinds.ts` | 変更 | 写しにする種類を 2 つ足す | — | `snapshot-kinds` | 定数 `SNAPSHOT_KINDS`（変更） |
| `infra/lib/api-routes.ts` | 変更 | エンドポイント `machine` の経路を JWT の認可なしで作る | — | `api-routes` | 定数 `API_ENDPOINTS`（変更があれば） |
| `infra/lib/service-table.ts` | 変更 | 表に任意の暗号化のキーを受ける | — | `ServiceTable` | コンストラクター（変更。`ServiceTableProps` に任意の `encryptionKey` を足す） |
| `infra/lib/naming.ts` | 変更 | 配布物のファイルの名前を作る | — | `naming` | `ndRuntimeDownloadName`（新設） |
| `infra/lib/app-stack.ts` | 変更 | 表・KMS のキー・WebSocket API・定期ジョブ・経路・配布物を足す | `naming.ts`・`service-table.ts` | `AppStack` | コンストラクター（変更）、`addLocalKey`・`addMachineSocket`・`addLocalPurgeSchedule`・`addNdRuntimeDownload`（新設） |

次のファイルは、上の関数を呼ぶ配線・文言・注記・版・文書だけを変える。新設する関数もシグネチャを変える関数も無いため、表に名前を置かない。

- `packages/core/src/auth/tokens.ts`（`parseMachineToken` の注記を利用者とマシンの ID に直す。読み方は今の `splitOpaque` のまま）
- `router.tsx`・`compose.ts`・`ja.json`・`en.json`
- `ndf-pin.json`・`package-lock.json`・`package.json`・`apps/api/package.json`
- 全体の設計の文書（`docs/design/` の 6 本）と運用の文書（`docs/operations/nd-runtime-setup.md`。ホストの nd ランタイムの設置・収集コンテナの起こし方・開発コンテナの定義に足す数行の例。設計の承認の時点の版をこの PR に置き、実装で直す）

全体の設計の文書へ移す中身と順は remote.md の「全体の文書へのまとめ直し」にある。

## 形の正本

満たす決定: 決定 1・3・5・6・8・10・11・12・13・14、受け入れ条件 1〜9

分け方の理由: エンドポイント `machine` の 2 ルートは操作の表に行として置き、ルートの生成物（`routes.json`）とスタックの経路はそこから作る（今の `machine-endpoint.ts` と同じ）。2 行（行の作り手 `self`）は操作の表の入力と結果の形を決めないでおき、要求と応答とメタデータと WebSocket の通知の形は同じファイルの zod の値として別に持つ。nd ランタイムのリクエストは `dispatch` を通らず、操作の表の「要素の配列」の決まり（I12）に当てはまらないためである。`LOCAL_READ_OPERATIONS` を `local.ts` に置くのは、`core` の認可（範囲が空の委任の判定）とモジュールの両方が同じ並びを読むためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `machineKey` | `packages/contracts/src/rows/local.ts` | 新設 | `(row: MachineRow) => RowKey` | `USER#<持ち主>` / `MACHINE#<マシン>` を返す |
| `connectionKey` | 同上 | 新設 | `(row: ConnectionRow) => RowKey` | `USER#<持ち主>` / `CONNECTION#<マシン>` を返す |
| `localSessionKey` | 同上 | 新設 | `(row: LocalSessionRow) => RowKey` | `MACHINE#<マシン>` / `SESSION#<コンテナの ID>#<ラッパーの ID>` を返す |
| `chunkKey` | 同上 | 新設 | `(row: ChunkRow) => RowKey` | `MACHINE#<マシン>` / `SESSION#<コンテナの ID>#<ラッパーの ID>#CHUNK#<連番を 16 桁で 0 詰め>` を返す |
| `tailKey` | 同上 | 新設 | `(row: TailRow) => RowKey` | `MACHINE#<マシン>` / `TAIL#<コンテナの ID>#<ラッパーの ID>#<会話ログの ID>` を返す（末尾の行。手元の会話の行と TTL を分けるため別の行にする） |
| `purgeMarkKey` | 同上 | 新設 | `(row: PurgeMarkRow) => RowKey` | `MACHINE#<マシン>` / `PURGE` を返す |
| `readMarkKey` | 同上 | 新設 | `(row: ReadMarkRow) => RowKey` | `USER#<利用者>` / `LOCAL_READ` を返す（最終閲覧時刻。設計書の決定 11） |

操作の表に足す・直す行は次のとおりにする。「行の作り手」の列の関数（`read`・`human`・`self`）と、その引数の意味は `marks.ts` のとおりである。

| 操作 | 行の作り手 | 結果の形 |
| --- | --- | --- |
| `machine_downloads.list` | `read(…, ["F18"])` | `okList`（`url`・`sha256`・`api_endpoint`）。値が無ければ空の一覧 |
| `machines.create`（直す） | `human(…, ["F18"], "machines.list", IDEMPOTENT)` | `okItem`（`machine_id`・`token`・`register_command`）。入力は `fingerprint`・`name`。チームの ID を受けない。`token` は `onceOnly` にして、冪等のキーの 2 回目は `null` を返す（委任の発行と同じ） |
| `machines.list`（直す） | `read(…, ["F18"])` | 人のログインと委任から呼べる（`human_only` にしない）。入力からチームの ID を外す。行は `machine_id`・`name`・`state`・`last_heartbeat_at`・`key_storage`（`secure_enclave`・`tpm`・`file`）・`collector_state`（`running`・`not_running`・`docker_unavailable`・`not_used`。最後のハートビートの値）・`suspended_reason`・`runtime_version`・`clock_skew_seconds`。`max_lanes` は #7 がチームへ結ぶときに足す |
| `machines.delete`（直す） | `human(…, ["F18"], "machines.list", IDEMPOTENT)` | 入力からチームの ID を外す。入力は `machine_id`・`removal_kind`・`reason` |
| `local_sessions.list` | `read(…, ["F27"])` | `okList`（`machine_id`・`container_id`・`session_id`・`name`・`role`・`started_at`・`last_chunk_at`）。`container_id` はホストなら `host` |
| `local_messages.list` | `read(…, ["F27"])` | `okList`（`seq`・`file_id`・`offset`・`length`・`read_at`・`gap`・`body`）。`body` は本文のバイト列の base64 で、欠落範囲のマーカーでは `null`。入力は `machine_id`・`container_id`・`session_id`・`pageItem`（`cursor` は最後に読んだ `seq`）。`limit` の上限は 50 |
| `machine.heartbeats.create`（形を埋める） | 今のまま | 形は `heartbeatRequest`・`heartbeatResponse` |
| `machine.local_messages.create` | `self("machine", …, "write")` | 形は `chunkRequest`・`chunkResponse` |

表の `F18`・`F27` は remote.md の機能の番号である（F18: 手元のマシンを登録し、登録解除する。F27: 手元の会話をマシンごとに読む）。`machines.*` の 3 つは、どれも呼んだ人（`machines.list` を委任から呼んだときは委任した人）のマシンだけを対象にし（対象の種類は `{ kind: "none" }`）、ほかの人のマシンは 404 `not_found` にする。チームの持ち主だけに許す指定（`OWNER_ONLY`）は外す。

`machine.local_messages.create` の応答のチャンクごとの結果として、`offset_gap`（`expected_offset` を添える）と `log_changed`（`expected_offset` を添える）を足す。この 2 つは要求の全体を 409 にせず、200 の応答の中のそのチャンクの結果として返す。404 `not_found` と 403 `human_only` は、ほかの操作と共通の理由のコードを使う。`machines.create` の 409 `machine_key_retired` は machine.md のとおり #7 が全マシンの止めたキーの行と共に足す（この課題は止めたキーの行を作らない。下の「手元のマシンのモジュール」）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| ラッパーの ID とコンテナの ID を持つキーの関数（`localSessionKey`・`chunkKey`・`tailKey`） | ラッパーの ID かコンテナの ID に `#` が入る | 形の外の値 | `rows/local.ts` の行の形（`session_id`・`container_id` の正規表現） | 呼び出し元へ返す（行の形の検査で投げる） | 無し（受け取りの前にメタデータの形の検査で 400 にする） | 無し |
| 操作の表の読み込み | 経路の重なり・エンドポイントの形の違い | 定義の誤り | `indexOperations`・`splitName` | 止める（モジュールの読み込みで投げる） | `npm run check` が落ちる | 定義を直す |

ラッパーの ID は `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` に限る。コンテナの ID は `host` か `^[a-z0-9][a-z0-9_.-]{0,63}$` に限る（`host` は開発コンテナの ID には使わない）。どちらも、ソートキーの区切りの `#` と重ならないようにするためである。NDF のラッパーの ID の決まりはこの形より広いかもしれない（未確認: NDF のリポジトリ devbasex/ai-plugins の変更を受け持つ並列開発のレーン（ai-plugins のレーン）で、この課題の実装と同時に決まる）。形に外れたセッションファイルは、nd ランタイムが送らずに操作の記録へ残す。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `chunkEnvelope` | 型 | `operations/machine-endpoint.ts` | `container_id`（ホストで直に動くラッパーなら `host`、開発コンテナなら、セッションファイルの置かれた `/nd-relay/<コンテナの ID>/` のコンテナの ID。nd ランタイムが決め、セッションファイルの値は使わない。表示のための情報で、認可に使わない。設計書の決定 13）・`session_id`・`role`（`organizer`・`conductor`。どちらも受ける）・`file_id`（会話ログの絶対パスの SHA-256 の先頭 16 字の 16 進と、世代の番号を `-` でつないだ文字列。世代は 0 から始め、書き換え・縮み・置き換えのたびに 1 進める。nd ランタイムが世代をパスごとに状態ファイルに持つ）・`offset`（0 以上の整数）・`length`（1 以上 262,144 以下）・`sha256`（本文の SHA-256 の 16 進）・`prev_tail_sha256`（`offset` の直前の 4,096 バイト（`offset` が 4,096 より小さければ 0 からの全部）の SHA-256。`offset` が 0 なら空の文字列）・`read_at`（nd ランタイムが会話ログからそのチャンクを読んだ時刻。最終閲覧時刻の行の `read_at` とは別のもの） |
| `chunkItem` | 型 | 同上 | `envelope` と、`body`（本文を base64 で。復号した長さが `length` と等しく 256 KB まで）・`gap: true`（「欠落範囲」のマーカー。本文を持たない。会話ログから読めなくなった範囲を、メタデータの `offset` と `length` で指す。`sha256` は空の文字列）のどちらか 1 つ |
| `chunkRequest` | 型 | 同上 | `chunks`（`chunkItem` の並び。1 個以上 `BATCH_MAX_CHUNKS` 個まで、復号した本文の合計が `BATCH_BODY_LIMIT` まで。同じ `container_id` と `session_id` の組は 1 つまで。設計書の決定 14） |
| `chunkResponse` | 型 | 同上 | `results`（`chunks` と同じ順の並び。要素は `result`（`stored`・`duplicate`・`offset_gap`・`log_changed`・`deferred`）と、`stored`・`duplicate` なら `next_offset`、`offset_gap`・`log_changed` なら `expected_offset`。`deferred` はこの要求では書かなかったことを示し、nd ランタイムは同じチャンクを次の要求で送る）・`inputs`（画面から手元のオーガナイザーへ送る入力。後の課題 #400 が中身を入れる。この課題では常に空の配列）・`request_interval_seconds` |
| `request_interval_seconds` | 型 | 同上 | 秒の整数。`heartbeatResponse`・`chunkResponse` のどちらにも入れる。値は 2 か 60（設計書の決定 11） |
| `heartbeatRequest` に足す項目 | 型 | 同上 | `sessions`（セッションファイルの `container_id`・`session_id`・`name`・`role`・`started_at`・`ndf_version` の並び。ホストと全コンテナで最大 50）・`collector`（`running`・`not_running`・`docker_unavailable`・`not_used`。`not_used` は収集コンテナを置いていないとき）・`no_organizer`（役割 `organizer` のセッションファイルがホストにもコンテナにも無いか）・`rejected_sessions`（`checkTranscriptPath` で読まなかったセッションファイルの件数。0 以上の整数）・`key_storage`（`secure_enclave`・`tpm`・`file`）・`registration_jwk`（登録待ちの最初のハートビートだけ。端末キーの公開鍵）。#400 が、セッションファイルの「答えを待つ問いの ID」を `sessions` の要素に足す |
| `heartbeatResponse` に足す項目 | 型 | 同上 | `owner_name`（持ち主の呼び名。登録待ちからの最初のハートビートの応答にだけ載せ、`register` が表示して確かめさせる。remote.md の決定 218）・`socket_url`（WebSocket API の URL） |
| `socketMessage` | 型 | 同上 | `{ type: "wake" }`。#400 が `input` を足す |
| `collectRequest` | 型 | 同上（nd ランタイムと収集コンテナの間の形。サービスへは送らない） | `op`（`collect`・`sweep`）。`collect` は `cursors`（会話ログごとの `container_id`・実パス・device・inode・送信済みのオフセット）と `max_bytes`（合計の上限。`BATCH_BODY_LIMIT`）。`sweep` は `docker_ids`（`docker ps -a --no-trunc` の ID の並び）と `now`（ミリ秒） |
| `collectResponse` | 型 | 同上 | `collect` は `containers`（`/nd-relay` の下のコンテナの ID と、`container.json` を読めたか）・`sessions`（コンテナの ID を付けたセッションファイルの中身。読まなかったものは理由の種類だけ）・`reads`（`cursors` の会話ログごとの、device・inode・大きさと、`readChunk` の結果（本文は base64）と、`prev_tail_sha256`）。`sweep` は消したコンテナの ID の並び |
| `BATCH_MAX_CHUNKS` | 定数 | 同上 | 16 |
| `BATCH_BODY_LIMIT` | 定数 | 同上 | 1,048,576 バイト（1 MB。復号した本文の合計） |
| `SWEEP_AFTER_DAYS` | 定数 | 同上 | 30 日（消したコンテナのディレクトリを消すまで） |
| `LOCAL_READ_OPERATIONS` | 定数 | `packages/contracts/src/operations/local.ts` | `machines.list`・`local_sessions.list`・`local_messages.list`（範囲が空の委任が呼べる操作） |
| `machineToken` | 値 | `packages/contracts/src/tokens.ts` | `ndfm_<利用者の ID>.<マシンの ID>.<秘密>`（`tokenPattern("ndfm", "usr", "mch")`） |
| マシンの行の列 | 型 | `rows/local.ts` の `machineRow` | `user_id`（持ち主）・`machine_id`・`name`・`fingerprint`・`key_storage`・`token_sha256`（使用中の値 1 つ・送った未使用の値 1 つ・ローテーション済みの値を新しい順に最大 5 つ、の組。machine.md の決定 163）・`server_nonce`・`recent_jtis`（450 個まで）・`state`（`pending`・`online`・`suspended`・`deleted`）・`suspended_at`・`suspend_reason`・`deleted_at`・`removal_kind`・`last_heartbeat_at`・`runtime_version`・`clock_skew_seconds`・`collector_state`・`created_at`・`version`。名前と型は machine.md の「データ構造」の表の列を #7 と同じ名前で置く。チームの ID は持たない |
| 接続の行の列 | 型 | `rows/local.ts` の `connectionRow` | `user_id`・`machine_id`・`connection_id`・`connected_at`・TTL の列（`connected_at` から 2 時間） |
| nd ランタイムの使う NDF の契約 | 設定値 | `packages/contracts/data/ndf-contract-use.json` | `entrypoints` に `relay` の 2 つのインタフェース（役割のフラグとセッションファイル）、`env` に `site: "local"` の行。インタフェースの ID は NDF が契約の一覧に載せる名前に合わせる（未確認: ai-plugins のレーンで決まる） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `machineKey` ほか 6 つ（`rows/local.ts` のキーの関数） | `rowCodec`・`overwriteRow` と、行ごとのキーの関数（`packages/contracts/src/rows/teams.ts` の今の `machineKey` など） | ファイルを読んだ | 同じ形で書く。行の形の検査と版の扱いは `rowCodec` を使う。今の `teams` のマシンの行はダミーデータでしか使っていないので、移行を書かずに外す |
| `machineToken` | `tokenPattern`（`packages/contracts/src/tokens.ts`）・委任の token の形 | ファイルを読んだ | 同じ関数でプレフィックスと 2 つの ID の種類を変える |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `machineKey` ほか 6 つ（`rows/local.ts` のキーの関数） | 見本の行からキーを作り、表の行の種類の `skPattern` に当たる。コンテナの ID だけが違う 2 つの手元の会話のキーが違う | ラッパーの ID とコンテナの ID が 64 字。コンテナの ID が `host`。連番が 16 桁（受けた時刻のミリ秒の値） | ID に `#` を含む行は形の検査で落ちる |
| 操作の表（`packages/contracts/test/local-operations.test.ts`） | 足した行の経路が `/v1/local_messages/list`・`/v1/machine/local_messages/create` などになる。見本が形に合う | `local_messages.list` の `limit` が 50 | `machines.create`・`machines.delete` を委任で引くと `human_only` になり、`machines.list` はならない。`machines.*` の入力にチームの ID が無い |
| `chunkRequest` | 本文か `gap` の片方を持つチャンクの並びの見本が通る。`role` が `conductor` のチャンクも通る | チャンクが 16 個ちょうど。本文の合計が 1 MB ちょうど。本文が 256 KB ちょうど。`offset` が 0 で `prev_tail_sha256` が空 | 両方を持つ・どちらも無い・256 KB を超える本文・復号した長さと `length` の違い・17 個・合計が 1 MB を超える・同じ `container_id` と `session_id` の組が 2 つ・`container_id` が無いか形の外は落ちる |
| `machineToken` | `ndfm_usr_….mch_….<秘密>` が通る | — | チームの ID を持つ token が通らない |

## DPoP の部品

満たす決定: 決定 1・2、受け入れ条件 6

分け方の理由: 決定 2 のとおり、照合は [machine.md の「要求の検証の判定」](../../docs/design/machine.md#要求の検証の判定) の行を上から順に当てる 1 つの関数にする。行の読み込み・止める書き込み・通知はポート（`DpopPort`）として受ける。照合を通った要求で書く値（新しいサーバーの nonce・記す `jti`・token の差し替え）は、関数が書かずに結果として返す。呼ぶ側が、その要求の書き込みと同じ条件付きの書き込みで書くためである（machine.md の決定 163）。proof の署名は引数の署名器に任せ、端末キーの値を受けない（決定 9）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createDpopProof` | `packages/core/src/auth/dpop.ts` | 新設 | `(input: ProofInput, sign: (data: Uint8Array) => Promise<Uint8Array>) => Promise<string>` | `typ: "dpop+jwt"`・`alg: "ES256"`・`jwk`（端末キーの公開鍵）のヘッダと、`htm`・`htu`・`iat`・`jti`・`ath`・`bdh`・`rqn`・`nonce` を持つペイロードを base64url で組み、署名器が返す 64 バイトの署名（r と s を並べた形）を付けた JWS を返す |
| `verifyDpopRequest` | 同上 | 新設 | `(req: DpopRequest, port: DpopPort, options: DpopOptions) => Promise<DpopVerdict>` | 判定テーブルの行を順に当て、最初に当たった行の扱いを返し、通る行なら書く値を返す |
| `bodyDigest` | 同上 | 新設 | `(body: Uint8Array) => Promise<string>` | 本文のバイト列の SHA-256 を base64url で返す（`bdh` と `ath` の計算） |

この文書で「<数> の行」と書くのは、machine.md の「要求の検証の判定」の表の「順」の番号である。API はこの表を上の行から順に照合し、最初に当たった行で扱いを決める。この文書が番号で引く行は次のとおりである。

| 行 | 当たる要求 | 扱い |
| --- | --- | --- |
| 2 の行 | 登録を解除したマシン・止めたマシン・登録の token の期限を過ぎたマシンからの要求 | 401 `machine_deleted` か `machine_suspended`。マシンの状態は変えない |
| 4 の行 | token は受ける値か退いた値で、proof のキー（ヘッダの JWK のフィンガープリント）が登録したキーと違う要求（署名の正否を問わない） | 401 `dpop_invalid`。マシンは止めない |
| 10 の行 | proof の `nonce` が、マシンの行の今のサーバーの nonce と合わない要求 | 401 `use_dpop_nonce`。応答のヘッダで今の nonce を返す。マシンは止めない |
| 11 の行 | 600 秒以内に受けた `jti` の数が上限（450 個）に達した後に来た、登録したキーの正しい proof つきの要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |
| 12 の行 | 使い終えた（退いた）token か、組に無い token を、登録したキーの正しい proof つきで出した要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |

- `verifyDpopRequest`
  - 事前条件: `req.token` は Bearer の値、`req.body` は受けたままのバイト列（JSON に読む前。WebSocket の `$connect` では空のバイト列）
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
| `createDpopProof` | 署名器が投げるか 64 バイトでない値を返す | 鍵の保管庫の障害・ヘルパーの失敗 | 関数の中 | 呼び出し元へ投げる | nd ランタイムの `run` が「端末キーで署名できません」をログに出し、終了コード 1 | 保管庫の状態を直して起動し直す。キーが失われていれば `init --new-key` から登録し直す |

通知を落としても 401 を返すのは、通知の障害で正規でない要求を通さないためである。

### 分岐の条件と結果

判定テーブルの行の中身は machine.md にあり、ここには写さない。この課題で読み替える点だけを並べる。

| 条件 | 結果 |
| --- | --- |
| 応答の署名の行と、最後に検証できたハートビートの nonce の行 | 当てない（#7 が足す。remote.md の決定 220） |
| 通知先の列 | machine.md の通知先の代わりに、マシンの持ち主本人を `port.notify` に渡す。通知の仕組みがまだ無いので、呼ぶ側は持ち主の操作の記録（`USER#<持ち主>`）へ残す（「手元のマシンのモジュール」の決めたこと） |
| 11 の行の `jti` の上限 | `options.jtiLimit`。450（remote.md の決定 201） |
| 2 の行の経路の例外（消去の通知） | 当てない。この課題に消去の通知の経路は無い（#7） |
| 登録待ちの最初のハートビート | machine.md の「登録待ちのマシンの最初のハートビート」のとおり。本文の公開鍵は `req.registrationJwk` で受ける |
| WebSocket の `$connect` | `htm` は `GET`、`htu` は WebSocket API の URL、`bdh` は空のバイト列の要約値で照合する |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `verifyDpopRequest` | jose（LIB1）の `compactVerify`・`EmbeddedJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `createDpopProof` | jose の `SignJWT` | 設計書の決定 2 | 使えない（キーの値を受けて署名するので、取り出せない端末キーでは署名できない）。ヘッダとペイロードの組み立てを自分で書き、作った proof を `verifyDpopRequest` で通すテストで縛る |
| `verifyDpopRequest` | `secretMatches`・`parseMachineToken`（`packages/core/src/auth/tokens.ts`） | ファイルを読んだ | token の読み取りと、秘密の部分と要約値の照合に使う |
| `bodyDigest` | `packages/contracts/src/sha256.ts` | ファイルの頭の注記を読んだ | 使わない（秘密に関わる値には使わない決まり）。WebCrypto の `crypto.subtle.digest` を使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createDpopProof` | WebCrypto で作った P-256 のキーの署名器で作った proof を `verifyDpopRequest` が通す | サーバーの nonce を持たない最初のハートビート。空の本文（`$connect`） | 署名器が 64 バイトでない値を返すと投げる |
| `verifyDpopRequest` | 使用中の値と送った未使用の値でそれぞれ通り、`tokenUse` が合う | `iat` が前後 300 秒ちょうど。`jti` の並びが 449 個と 450 個 | 拒む行を 1 つずつ起こし、行の番号・状態・理由・通知・止めるかが表のとおり。11・12 の行で `suspend` が 1 回呼ばれる。`notify` が投げても 401 |
| `bodyDigest` | 既知の本文の値と合う | 空の本文 | — |

## 手元のマシンのモジュール

満たす決定: 決定 1・3・5・7・11、受け入れ条件 1・5・6

分け方の理由: 上の「モジュールマップ」の分け方の理由のとおり。#7 は、このモジュールに `machine.lane_claims.create` とレーンの扱いとチームへの結び付けを足す。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createMachineHandlers` | `apps/api/src/modules/machines/index.ts` | 新設 | `(deps: MachineDeps) => Readonly<Record<string, Handler>>` | `machines.create`・`list`・`delete`・`machine_downloads.list` のハンドラーの表を組む |
| `createMachineHandler` | 同上 | 新設 | `(deps: MachineDeps, local: LocalMachineRoutes) => (event: HttpEvent) => Promise<HttpResponse>` | エンドポイント `machine` の要求を照合し、経路ごとの処理へ渡し、応答と操作の記録を書く。経路 `local_messages/create` では、`local.messagesCreate` が返した書き込みを `commitMachineRequest` の `also` に渡し、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる |
| `machinesCreateHandler` | `registry.ts` | 新設 | `Handler` | 呼んだ人を持ち主にしてマシンの行（登録待ち）を作り、token と登録のコマンドを返す。チームの席も役割も見ない（remote.md の決定 218） |
| `machinesListHandler` | 同上 | 新設 | `Handler` | 主体が人のログインなら本人、委任なら委任した人を持ち主とし、`localReadAllowed` が偽なら空の一覧を返す（I30）。持ち主のパーティションの `MACHINE#` の行を問い合わせ、登録を解除していないマシンを返し、状態を導く |
| `machinesDeleteHandler` | 同上 | 新設 | `Handler` | 呼んだ人のマシンのときだけ、`buildRetire` の書き込みを 1 回で行い、その後に WebSocket の接続を切る（`DeleteConnection`。失敗はログに残して続ける） |
| `machineDownloadsListHandler` | 同上 | 新設 | `Handler` | 環境変数の配布物の URL・SHA-256・API の URL を返す |
| `authenticateMachine` | `machine-auth.ts` | 新設 | `(input: MachineRequestInput, deps: MachineDeps) => Promise<MachineAuth>` | token から持ち主とマシンの ID を読み、マシンの行を `readMachine` で読み、`verifyDpopRequest` で照合し、`DpopPort` をマシンの行と持ち主の操作の記録で満たす。HTTP の要求と WebSocket の `$connect` の両方から呼ぶ |
| `suspendMachine` | 同上 | 新設 | `(db: Db, key: RowKey, expectedVersion: number, nowMs: number) => Promise<boolean>` | 状態を「止めた」（理由 `token_reused`）にする条件付きの書き込み。条件に外れたら `false` |
| `heartbeatsCreate` | `heartbeats.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: MachineDeps, local: LocalMachineRoutes) => Promise<MachineReply>` | 照合の書き込みに、状態・版・最後のハートビートの時刻・キーの保存先・収集コンテナの状態（`collector_state`）・token の差し替えを重ねる。`local.buildSessionWrites` が返した手元の会話の行の書き込みを `commitMachineRequest` の `also` に渡し、同じトランザクションで書く。応答に `local.intervalFor` の値と `socket_url` を入れ、登録待ちからの最初の応答には `owner_name` を入れる |
| `socketConnect` | `socket.ts` | 新設 | `(input: SocketConnectInput, deps: MachineDeps) => Promise<{ status: 200 \| 401 \| 409 \| 503 }>` | `authenticateMachine` で照合し、`jti` だけを記す照合の書き込み（token の差し替えとサーバーの nonce の前進をしない）と、接続の行の上書きを 1 回で行う |
| `readMachine` | `rows.ts` | 新設 | `(db: Db, userId: Id<"usr">, machineId: Id<"mch">) => Promise<MachineRow \| null>` | マシンの行を強整合で 1 回読む |
| `commitMachineRequest` | 同上 | 新設 | `(db: Db, row: MachineRow, accept: DpopAccept, extra: MachineRowPatch, also?: readonly TransactItem[]) => Promise<"ok" \| "conflict">` | 版と token の組と状態を条件に、`jti`・サーバーの nonce・token の差し替え・経路ごとの列を 1 回で書く（machine.md の書き込みの状態の条件の表）。`also` があれば同じトランザクションに足す |
| `buildRegister` | 同上 | 新設 | `(input: RegisterInput) => readonly TransactItem[]` | マシンの行（登録待ち）を「無いときだけ作る」書き込みにする |
| `buildRetire` | 同上 | 新設 | `(row: MachineRow, kind: "no_longer_used" \| "compromised", nowMs: number) => readonly TransactItem[]` | 状態を「登録解除」にし、削除待ちのフラグを作り、接続の行を消す書き込みにする（版を条件にする） |
| `createApiHandler` | `apps/api/src/entries/api-fn.ts` | 変更 | 変えない | 責務を足す: `rawPath` の頭が `/v1/machine/` なら `readHttpCall` を通さずに `deps.machine` へ渡す。ほかの経路は今のとおり |
| `defaultApiDeps` | 同上 | 変更 | 変えない | 責務を足す: `createMachineHandlers` と `createLocalHandlers` をハンドラーの表へ、`localTargetOf` を `ScopeReader` の `projectOfTarget` へ、`createMachineHandler` を `machine` へ入れる |
| `createSocketHandler` | `apps/api/src/entries/machine-socket-fn.ts` | 新設 | `(deps: MachineDeps) => (event: WebSocketEvent) => Promise<{ statusCode: number }>` | 経路のキーが `$connect` なら `socketConnect` を呼び、`$default`（ping）なら何もせずに 200 を返す |

決めたことと理由:

- 登録の token の形は `ndfm_<利用者>.<マシン>.<秘密>` にする。token の頭から持ち主とマシンの ID を読み、マシンの行を 1 回で引ける
- 登録のコマンドは `node nd-runtime.mjs register --api <API の URL>` の形にし、token は標準入力で渡す。配布キーの公開鍵と起点の世代は #7 が足す
- 止めたキーの全マシンの行（machine.md の `MACHINEKEY#`）と 409 `machine_key_retired` は #7 に残す。この課題で止まったマシンは、登録を解除し、キーを作り直して登録し直す（`init --new-key`）。同じキーで登録し直せる隙は、#7 が入るまで残る（設計書の「影響と危険」）
- 検証の失敗と止めたことの通知は、通知の仕組み（`notices`）がまだ無いので、持ち主の操作の記録へ残す。通知の仕組みができた後に、持ち主の通知先へ足す
- `machines.delete` は `removal_kind` を受ける。`compromised` の扱いのうち止めたキーの行は #7 が足す
- `$connect` は応答で新しい token とサーバーの nonce を返せないので、token の差し替えとサーバーの nonce の前進をしない。`jti` は記す。nd ランタイムは直近 600 秒に送る要求を 301 本までに抑えており（下の「nd ランタイム」の節の「起動のとき」）、`$connect` もこの 301 本に数える
- 接続の行は `$connect` のたびに上書きする。nd ランタイムは 1 台で 1 本しかつながないので、前の接続の行は新しい接続で置き換わる
- チームの席と役割は見ない。マシンをチームへ結ぶ形と、結んだマシンの席の条件は #7 が決める（remote.md の決定 218）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `machinesCreateHandler` | フィンガープリントの形が違う | 写し間違い | 入力の形の検査 | 呼び出し元へ返す | 400 と入力欄の誤り | 入れ直す |
| `machinesDeleteHandler` | 無いマシン・ほかの人のマシン・すでに登録解除した | 2 回目の要求・持ち主でない | 持ち主のパーティションの行と `state` | 呼び出し元へ返す | 404 `not_found` | 無し |
| `machinesDeleteHandler` | 接続を切る要求の失敗 | 接続がもう無い・API Gateway の障害 | 管理 API の応答 | 既定値で続ける（ログの debug か warn） | 無し（登録解除は確定済み） | 接続は 2 時間で切れ、`$connect` は 2 の行で拒まれる |
| `authenticateMachine` | 判定テーブルの拒む行 | token・proof の誤り | `verifyDpopRequest` | 呼び出し元へ返す | 401 と理由。10 の行は `DPoP-Nonce` のヘッダに今のサーバーの nonce | 10 の行は送り直せる |
| `socketConnect` | 照合で拒む | token・proof・nonce の誤り | `authenticateMachine` | 呼び出し元へ返す | 接続を 401 で拒む（ヘッダで nonce を返せない） | nd ランタイムが次の HTTP の応答の後につなぎ直す |
| `socketConnect` | 照合の書き込みが条件に外れる | 同じマシンの HTTP の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 で接続を拒む | nd ランタイムが待ってつなぎ直す |
| `createMachineHandler` | 本文が JSON でない・形が違う | 不正な送信 | 形の検査（照合の後） | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `createMachineHandler` | 知らない経路・POST でない | 誤った要求 | 経路の表 | 呼び出し元へ返す | 404・405 | 無し |
| `commitMachineRequest` | 条件に外れる | 同じマシンの別の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（machine.md の決定 163） | nd ランタイムは待ってから同じ token で送り直す |
| `heartbeatsCreate` | 手元の会話の行の書き込みの障害 | DynamoDB の障害 | 書き込み | 止める（照合の書き込みと同じトランザクションなので、どちらも書かれない） | 503 | nd ランタイムが同じ token で次のハートビートを送る |
| `commitMachineRequest`（`also` つき） | トランザクションが取り消される | マシンの行の条件（状態・版・token の組）か、手元の会話の行の条件（版・行が無いこと）に外れた | DynamoDB の取り消しの理由（項目ごと） | 呼び出し元へ返す。マシンの行の条件で外れたときは行を読み直し、登録解除か止めた状態なら判定テーブルの 2 の行の 401、そうでなければ 409 `token_conflict`。手元の会話の行の条件で外れたときは 409 `token_conflict` | 401 か 409 | 401 は止める。409 は nd ランタイムが送り直す（チャンクの 2 回目は `duplicate` か `offset_gap`） |
| `createApiHandler`・`createSocketHandler` | 中の処理が投げる | 想定の外の障害 | `try` | 止める | 503（今の `unavailable()`） | nd ランタイムが送り直す・つなぎ直す |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じマシンの 2 つの要求（HTTP と `$connect` を含む） | マシンの行 | `commitMachineRequest` の版と token の組の条件 | 負けた側は 409。nd ランタイムは要求を 1 本ずつ送り、`$connect` も同じ順番に並べるので、正規の動きでは起きない |
| nd ランタイムのリクエストと `machines.delete` | マシンの行 | 登録解除の書き込みも版を条件にする。チャンクとハートビートの手元の会話の行の書き込みは、マシンの行の状態・版を条件にした照合の書き込みと同じトランザクションで行う | 登録を解除した後の要求は 2 の行で 401。照合を通った後に登録を解除された要求は、トランザクションが取り消され、手元の会話の行もチャンクの行も書かない。そのため、削除待ちのフラグを消した後に会話の行が作り直されることは無い |
| `$connect` と `machines.delete` | 接続の行 | 接続の行の上書きは、マシンの行の照合の書き込みと同じトランザクションで行い、マシンの行の状態を条件にする | 登録を解除した後の `$connect` は 2 の行で拒まれ、接続の行を作らない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createMachineHandler`・`createSocketHandler` | 経路・マシンの ID・判定の行の番号・結果の状態・受けたチャンクの長さ | ログの info。401 は warn | token・proof・本文・会話ログのパス・接続 ID |
| `createMachineHandler`・`createSocketHandler` | 入口「手元のマシン」・操作の名前・件数（要求 1 回に 1 件） | 操作の記録（`db-audit` の持ち主の記録 `USER#<持ち主>`。保存期間は api.md の既定 1 年） | 本文・token |
| `authenticateMachine` | 止めたこと・理由 `token_reused` | ログの warn と持ち主の操作の記録 | 同上 |

nd ランタイムのリクエストは、変化が無くても 1 回ごとに操作の記録へ 1 件を書く。読み取りを含むすべての要求を記録に残すと決めている（MVV の Value 4、overview.md の I9）ためである。見ていない間は 60 秒に 1 件ほどになる（設計書の決定 11）。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createMachineHandler` | `readHttpCall`・`writeHttpResponse`・`decodeHttpBody`（`packages/core/src/dispatch/http.ts`） | ファイルを読んだ | `writeHttpResponse` の problem の形と `decodeHttpBody` を使う。`readHttpCall` は本文を配列として読むので使えない |
| `machinesCreateHandler` | `newId`（`packages/core/src/ids.ts`）・委任の token の秘密の作り方・`machineToken`（`tokens.ts`） | ファイルを読んだ | ID は `newId("mch", clock)`。秘密の部分は委任の発行と同じ作り方（32 バイトの乱数の base64url） |
| `buildRegister`・`buildRetire`・`commitMachineRequest` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う |
| `authenticateMachine` | `authenticate`（`packages/core/src/auth/authenticate.ts`） | 同上 | 使えない（DPoP の入力を持たない）。照合は `verifyDpopRequest` を使う |
| `machinesDeleteHandler` | AWS SDK の API Gateway の管理 API のクライアント（`@aws-sdk/client-apigatewaymanagementapi`） | `apps/api/package.json` を読む（実装の最初に確かめる） | 使う（未確認: 今の依存にあるか。無ければ足す） |

### 単体テストの観点

`apps/api/test/modules/machines.test.ts` と `apps/api/test/modules/machine-socket.test.ts` に置く。表は `apps/api/test/fake-store.ts` のフェイクのテーブルで持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `machinesCreateHandler` | 持ち主のパーティションに登録待ちの行ができ、token が `machineToken` に合う。チームの席を持たない人でも呼べる | 冪等のキーの 2 回目は token が `null` | 委任からは 403 `human_only` |
| `machinesListHandler` | 呼んだ人のマシンだけが出る。フラグの立つ委任では委任した人のマシンが出る | 要求の検証を通った最後のハートビートから 600 秒ちょうどは `online`、601 秒で `offline`（remote.md の「マシンの状態」） | ほかの人のマシンが出ない。フラグの無い委任とオーガナイザー専用の委任では空の一覧 |
| `machinesDeleteHandler` | 登録を解除した後に削除待ちのフラグが立ち、接続の行が消え、接続を切る要求が出る | 接続の行が無いマシン | 2 回目は 404。ほかの人のマシンは 404 |
| `authenticateMachine` | 正しい proof で通る | — | ローテーション済みの token と正しい proof で「止めた」になり、次のリクエストが 401 `machine_suspended`。止めたことが持ち主の操作の記録に残る |
| `heartbeatsCreate` | 登録待ちから `online` へ移り、サーバーの nonce と差し替えた token と `owner_name` と `socket_url` を返し、手元の会話の行ができ、キーの保存先と収集コンテナの状態が行に残る。ホストと 2 つのコンテナのセッションファイルが、それぞれのコンテナの ID の手元の会話の行になる | 最初のハートビートで本文の公開鍵とフィンガープリントが合う | フィンガープリントが違えば 401 `dpop_invalid`。照合の後、書き込みの前に `machines.delete` を挟むと 401 `machine_deleted` になり、手元の会話の行が書かれない（チャンクの経路も同じく、チャンクの行と手元の会話の行が書かれない） |
| `socketConnect` | 正しい proof で接続の行ができ、`jti` が記され、サーバーの nonce と token は変わらない | 2 回目の `$connect` で接続の行が新しい接続 ID に置き換わる | 登録を解除したマシン・古い nonce・偽の token で 401 になり、接続の行を作らない |

## 手元の会話のモジュール

満たす決定: 決定 3・4・6・10・11・12・13・14、受け入れ条件 2・3・4・5・7、I30

分け方の理由: I30 の判定は `localReadAllowed` の 1 か所に置き、2 操作のハンドラーがどれもこれを呼ぶ。範囲が空の委任を手元の会話の外で拒む判定は、`core` の `requestReject` の 1 か所に置く（決定 6）。位置の判定は、行を読み書きしない `judgeOffset` に分け、組み合わせを単体テストで確かめる。このモジュールは本文の中身を読まない。読むのはメタデータと、本文の長さと SHA-256 だけである（決定 4）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createLocalHandlers` | `apps/api/src/modules/local/index.ts` | 新設 | `(deps: LocalDeps) => Readonly<Record<string, Handler>>` | 2 操作のハンドラーの表を組む |
| `createLocalMachineRoutes` | 同上 | 新設 | `(deps: LocalDeps) => LocalMachineRoutes` | 手元のマシンのモジュールが照合の後に呼ぶ `messagesCreate`・`buildSessionWrites`・`intervalFor`（`requestIntervalOf` に持ち主の ID と今の時刻を渡す）をまとめて返す。手元のマシンのモジュールは、どのルートの 2xx の応答にも、`intervalFor` が返した `request_interval_seconds` を入れる |
| `localTargetOf` | 同上 | 新設 | `(op: OperationDef) => Target \| null` | 2 操作の対象を `{ kind: "none" }` にする |
| `localReadAllowed` | `visibility.ts` | 新設 | `(principal: Principal, ownerId: Id<"usr">) => boolean` | 主体がそのマシンの会話を読めるかを、主体の種類ごとに決める（I30） |
| `localSessionsListHandler` | `reads.ts` | 新設 | `Handler` | 読めるマシンの手元の会話を返す。主体が人のログインなら `touchReadMark` を呼ぶ |
| `localMessagesListHandler` | 同上 | 新設 | `Handler` | マシンの行を読んで `localReadAllowed` へ渡し、読めればカーソルの次から新しい方へ、50 チャンクか本文の合計 4 MB の早い方までを返す。主体が人のログインなら `touchReadMark` を呼ぶ |
| `touchReadMark` | 同上 | 新設 | `(deps: LocalDeps, userId: Id<"usr">, nowMs: number) => Promise<void>` | 最終閲覧時刻の行を読み、保存した時刻が 10 秒より古いか行が無いときだけ、読んだ値を条件に今の時刻で上書きする（TTL は 1 日）。上書きの前の時刻が 30 秒より古いか行が無かったときは `wakeMachines` を呼ぶ。条件に外れた書き込みと障害は投げずにログの debug・warn に残す |
| `messagesCreate` | `accept.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: LocalDeps) => Promise<{ reply: MachineReply; writes: readonly TransactItem[] }>` | チャンクの並び（`chunkRequest`）の形を確かめる。チャンクごとに、メタデータと本文の長さ・SHA-256 を確かめ、手元の会話の行と、その会話ログの ID の末尾の行（`readTail`）を読み、`judgeOffset` で決め、受けるチャンクは `buildAccept` の書き込みを並びに足す。足すとトランザクションの項目が 100 個か 4 MB を超えるチャンクからは足さず、`deferred` にする。チャンクごとの結果を並べた応答と、受けるチャンクの書き込みをまとめた並びを返す。自分では書かない。手元のマシンのモジュールが、返した書き込みをマシンの行の照合の書き込みと 1 回のトランザクションで書く |
| `judgeOffset` | 同上 | 新設 | `(file: FileCursor \| undefined, tail: Uint8Array, env: ChunkEnvelope, gap: boolean) => OffsetVerdict` | 位置と、末尾の 4 KB（`tail`。末尾の行が無いか TTL を過ぎていれば空）の要約値から `accept`・`duplicate`・`gap`（`expected_offset`）・`changed`（`expected_offset`）のどれかを返す。行を読み書きしない |
| `wakeMachines` | `wake.ts` | 新設 | `(deps: LocalDeps, ownerId: Id<"usr">) => Promise<number>` | 持ち主のパーティションの `CONNECTION#` の行を問い合わせ、接続ごとに `{"type":"wake"}` を送る。410（接続が無い）が返った接続の行は、接続 ID を条件に消す。送った数を返し、障害は投げずにログに残す |
| `readSession` | `rows.ts` | 新設 | `(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string) => Promise<LocalSessionRow \| null>` | 手元の会話の行を強整合で読む |
| `readTail` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, fileId: string, nowMs: number) => Promise<TailRow \| null>` | その会話ログの ID の末尾の行を強整合で読む。TTL を過ぎてまだ消えていない行は `null` として返す |
| `buildAccept` | 同上 | 新設 | `(machineId: Id<"mch">, session: LocalSessionRow \| null, tail: TailRow \| null, envelope: ChunkEnvelope, body: Uint8Array \| null, nowMs: number) => readonly TransactItem[]` | 手元の会話の行の版を条件に、その会話ログの ID の次のオフセット・最後のチャンク・最後に受けた時刻（`last_at`）と連番を進め、本文つきのチャンクの行を作り、末尾の行を新しい末尾の 4 KB と、末尾の 4 KB の最も古いバイトを受けた時刻（`tail_since`）で上書きする書き込みにする。行とチャンクの行と末尾の行のキーは、引数の `machineId` とメタデータのコンテナの ID とラッパーの ID と会話ログの ID で組む。`machineId` は、`messagesCreate` が照合の結果の `auth`（token から読んだマシンの ID）から渡す。メタデータはマシンの ID を持たないためである。行が無い（`null`）ときは、メタデータのコンテナの ID とラッパーの ID と役割で行を「無いときだけ作る」書き込みにし、連番の初めの値を `nowMs` にする。`tail` は `readTail` の結果で、`null` なら空の末尾の 4 KB として扱う。`last_at` が 30 日より前の ID と、新しい ID を受けて ID が 33 個になるときの最も古い ID（ID は 32 個まで持つ） を、手元の会話の行から落とし、その ID の末尾の行を消す書き込みを同じ並びに入れる。手元の会話の行の TTL は今から 30 日（このチャンクの行と同じ期限）、末尾の行の TTL は `tail_since` から 30 日にする |
| `buildSessionWrites` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, sessions: readonly HeartbeatSession[], nowMs: number) => Promise<readonly TransactItem[]>` | ハートビートのセッションファイル（コンテナの ID とラッパーの ID の組）ごとに手元の会話の行をまとめて強整合で読み、行ごとの書き込みを返す。自分では書かない。行があり TTL を過ぎていなければ、読んだ版を条件に名前・役割・起動の時刻・NDF のバージョンだけを書き、会話ログの ID ごとの位置の列（`files`）・連番・TTL は変えない。行が無いか TTL を過ぎていれば、`files` を空にして行を作り直し、版を 1 進め、TTL を今から 30 日にする。TTL を過ぎてまだ消えていない行では連番の次の値を残し、行が無いときは今の時刻のミリ秒の値から始める（下の「連番の決め方」） |
| `requestIntervalOf` | 同上 | 新設 | `(db: Db, ownerId: Id<"usr">, nowMs: number) => Promise<2 \| 60>` | 最終閲覧時刻の行を読み、30 秒以内なら 2、そうでなければ 60 を返す。読み取りの障害では 60 を返す |
| `requestReject` | `packages/core/src/authorize.ts` | 変更 | 変えない | 責務を足す: 委任の範囲の並びが空なら、操作が `LOCAL_READ_OPERATIONS` に無いときに `scope_insufficient`（403）を返す |

- `messagesCreate`
  - 事前条件: `auth` は照合を通ったマシンで、行の列 `state` が `online`。`suspended`・`deleted` のマシンと最初のハートビートの前の `pending` のマシンは、照合（`auth`）で拒まれてここへ来ない。画面に出る「offline」は列の値ではなく、最後のハートビートの時刻から導く表示なので、この条件に関わらない
  - 事後条件: `stored` のチャンクごとに、返した書き込みがマシンの行の照合の書き込みと一緒に確定すれば、チャンクの行が 1 行でき、その会話ログの ID の次のオフセットが `offset + length` に進み、末尾の行の末尾の 4 KB が「持っていた末尾の 4 KB（末尾の行が無いか TTL を過ぎていれば空）と本文をつないだものの最後の 4,096 バイト」になり、チャンクの行の連番が `max(next_seq, nowMs)` になり、`next_seq` がその値に 1 を足した値になっている。手元の会話の行が無かったときは、このチャンクで行ができている。`duplicate`・`offset_gap`・`log_changed`・`deferred` のチャンクの書き込みは返さない。並びのどのチャンクも `stored` でなければ、書き込みは空で、マシンの行の照合の書き込みだけが確定する
  - 副作用: 無し（テーブル `local` へは、手元のマシンのモジュールが書く）。操作の記録は手元のマシンのモジュールが `db-audit` へ書く（入口・操作の名前・長さだけ）

決めたことと理由:

- 本文の長さと SHA-256 は、受けたバイト列から求めてメタデータと照合する。合わないチャンクがあれば、要求の全体を 400 にする（転送の壊れは要求の全体に及びうるため）
- チャンクの並びは、同じ手元の会話（`container_id` と `session_id` の組）を 1 つまでにする。1 つのトランザクションで同じ手元の会話の行を 2 回書けないためである。違反は要求の全体を 400 にする
- 位置と要約値の照合は、チャンクごとに独立に行う。`offset_gap` と `log_changed` は、そのチャンクの結果として返し、要求の全体を 409 にしない（設計書の決定 14）
- トランザクションの項目の数と大きさは、チャンクを並びの順に足しながら数える。マシンの行の照合の書き込みの 1 項目を先に数え、次のチャンクを足すと 100 個か 4 MB を超えるときは、そのチャンクと後ろのチャンクを `deferred` にする
- 末尾の要約値は、サーバーが受けたバイト列から求める（remote.md の「会話ログの照合」）。会話ログの ID ごとに、次のオフセットの直前の最大 4,096 バイトのバイト列（`tail`）を末尾の行に持つ。照合では `SHA-256(tail)` を `prev_tail_sha256` と比べ、受けたら `tail` と本文をつないだものの最後の 4,096 バイトを新しい `tail` にする。要約値でなくバイト列を持つのは、4,096 バイトより短いチャンクを受けたときに、前のバイト列が無いと次の要約値を求められないためである。チャンクを受けるたびに読み書きする末尾の行は、受ける ID の 1 行（4 KB まで）だけなので、ID の数が増えても 1 回の書き込みの量は増えない
- `tail` の長さが `min(次のオフセット, 4096)` に足りないとき（欠落範囲のマーカーの後と、行から落とした ID を `offset` > 0 で受け直した後と、末尾の行が TTL で消えた後）は、直前のバイト列がそろっていないので照合しない。受けた本文を `tail` に足していき、4,096 バイトにそろった後のチャンクから照合する
- `tail` は会話ログの本文の一部なので、チャンクの本文と同じく、受けてから 30 日を超えて残さない（設計書の決定 12 の「末尾の 4 KB の保存期間」）。一方、手元の会話の行の会話ログの ID ごとの次のオフセット・最後のチャンク・`last_at` は本文ではなく、会話の一覧（`local_sessions.list`）と送り直しの照合（`duplicate`）に、保存期間の中のチャンクがある限り要る。この 2 つを 1 つの行の TTL で消すと、`tail` の期限で会話の一覧と照合の情報まで消える。例えば同じラッパーで 1 日目に会話ログ A、29 日目に会話ログ B を送り、その後 PC を止めると、A の `tail` の期限（31 日目）で行が消え、59 日目まで残る B のチャンクを会話の一覧から開けなくなる。そこで `tail` を末尾の行に分け、TTL を次のように分ける
  - `last_at` だけで `tail` の期限を決めると、古い本文が残る。例えば 4 KB を受け、20 日後と 40 日後に同じ ID へ各 100 バイトを足すと、`last_at` は進むが、最初の 4 KB の大部分は `tail` に残り続ける。そこで、`tail` に残るバイトのうち最も古いものを受けた時刻を `tail_since` として末尾の行に持ち、末尾の行の TTL を `tail_since` から 30 日にする。上の例では、20 日後の書き込みで末尾の行の TTL が「最初の受信から 30 日」になり、40 日後のチャンクが来る前に末尾の行が TTL で消える。手元の会話の行は残る
  - チャンクを受けて `tail` を進めるとき、新しい `tail` がこのチャンクの本文だけでできていれば（本文が 4,096 バイト以上か、前の `tail` が空）、`tail_since` を今の時刻にする。前の `tail` のバイトが 1 バイトでも残るなら、`tail_since` は前の値のままにする。押し出された古いバイトの時刻は持たないので、実際より古い時刻を残すことになり、早めに捨てる側へ倒れる
  - DynamoDB が TTL を過ぎた行を実際に消すまでには遅れがある。`readTail` は TTL を過ぎた末尾の行を `null` として返し、`buildAccept` はそれを空の `tail` として扱う。`tail` が `min(次のオフセット, 4096)` に足りなくなるので、上の行のとおり照合せずに受け、4,096 バイトにそろった後のチャンクから照合を再開する。次のオフセットと最後のチャンクは手元の会話の行に残るので、重複と抜けの照合（`duplicate`・チャンクの結果 `offset_gap`）は続けられる
  - 手元の会話の行の TTL は、チャンクを受けるたびに今から 30 日にする。これは最後に受けたチャンクの行の TTL と同じなので、保存期間の中のチャンクがある間は行が残り、会話の一覧に出る。上の A と B の例では、行は B を受けた 29 日目から 30 日（59 日目）まで残る
  - ハートビートは TTL を延ばさず、`files` を書かない。`last_at` が 30 日より前の ID は、次のチャンクを受ける書き込み（`buildAccept`）で行から落とし、その ID の末尾の行も消す。その ID のチャンクの行もすべて TTL を過ぎているので、照合の情報を落としても重複を見分ける相手は無い。行が TTL を過ぎたら（最後のチャンクから 30 日）、その後のハートビート（`buildSessionWrites`）が `files` を空にして行を作り直す。TTL を過ぎてまだ消えていない行を `messagesCreate` が読んだときも、`files` が空の行として扱う。どちらの場合も、`tail_since` は最後のチャンクを受けた時刻より後にならないので、末尾の行もすべて TTL を過ぎている。落とした ID の続きは、行に無い ID として `offset` > 0 で受け、`tail` が 4,096 バイトにそろった後のチャンクから照合する（上の行と分岐の表）
- 連番の決め方: 行が TTL で消えた後に作り直しても、R17 が持つ前のカーソルより大きい連番を振るため、連番は「受けた時刻のミリ秒の値」を下限にする。チャンクを受けるたびに `max(next_seq, nowMs)` をそのチャンクの連番にし、`next_seq` をその値に 1 を足した値にする。行を新しく作るときは `next_seq` を `nowMs` から始める。行は、最後にチャンクを受けた後でしか TTL で消えないので、作り直した時刻のミリ秒の値は、前の行で振った連番より大きい。そのため、カーソルの形も R17 の読み直しの手順も変えずに、作り直した後のチャンクを前のカーソルの続きとして読める。値は 13 桁なので、キーの 0 詰めは 16 桁にする
- 新しいセッションの最初のチャンクが、そのセッションのハートビートより先に届くことがある。nd ランタイムは新しいセッションファイルを見つけると次の要求でハートビートを送るが、送っていないバイト列が先にあればチャンクを先に送るためである（「nd ランタイム」の節の `nextSend`）。そのため、手元の会話の行が無くても `messagesCreate` は 409 にせず、`buildAccept` がメタデータのラッパーの ID と役割で行を作る。名前・起動の時刻・NDF のバージョンは次のハートビートで入り、それまでは画面の行の名前の決め方（設計書の R2 の行）で、パーサーが出した最後の人の発言を出す
- 重複の照合は、その会話ログの ID で最後に受けたチャンクの開始オフセット・長さ・SHA-256 とだけ比べる。nd ランタイムは要求を 1 本ずつ送る（窓 1）ので、重複しうるのは最後のチャンクだけである（設計書の決定 12）
- `role` は `organizer` と `conductor` のどちらも受ける。役割とコンテナの ID は画面に並べるための値で、読み出しの認可（`localReadAllowed`）には使わない（設計書の決定 13）
- `local_messages.list` の `next_cursor` は、50 チャンクを返したときか、本文の合計で切ったときだけ最後の連番を入れ、ほかは `null` にする。本文の合計は復号したバイト数で数え、base64 で増えた応答が Lambda の応答の上限 6 MB に収まるようにする
- 読み出しの認可はマシンの行の `user_id`（持ち主）と主体だけで決め、チームの席を読まない（remote.md の決定 218）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | 読めない主体・登録を解除したマシン・無いマシン | I30 | `localReadAllowed` と行の状態 | 呼び出し元へ返す（一覧は空、1 件を指す要素は 404 `not_found`） | 画面は「見つかりません」 | 無し |
| `messagesCreate` | 開始オフセットが次のオフセットより後、または前で最後のチャンクと違う | 抜け・nd ランタイムの位置の誤り | `judgeOffset` | 既定値で続ける（そのチャンクの結果にする。ほかのチャンクは受ける） | 200 と、そのチャンクの結果 `offset_gap` と `expected_offset` | nd ランタイムがその位置から切り直して送る |
| `messagesCreate` | `prev_tail_sha256` が `SHA-256(tail)` と違う | 会話ログが書き換わった | `judgeOffset` | 既定値で続ける（そのチャンクの結果にする） | 200 と、そのチャンクの結果 `log_changed` と `expected_offset` | nd ランタイムが世代を進め、0 から送る |
| `messagesCreate` | トランザクションの項目が 100 個か 4 MB を超える | 落とす ID の末尾の行が多いチャンクが重なった | 項目の数え上げ | 既定値で続ける（超えるチャンクから後ろを `deferred` にする） | 200 と、そのチャンクの結果 `deferred` | nd ランタイムが次の要求で送る |
| `messagesCreate` | 同じ手元の会話のチャンクが 2 つ・17 個以上・本文の合計が 1 MB を超える | nd ランタイムの誤り | 並びの検査 | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `messagesCreate` | 最後のチャンクと同じ | 応答を失った送り直し | `judgeOffset` | 既定値で続ける（`duplicate`） | 200 | 無し |
| `messagesCreate` | 本文の長さ・SHA-256 がメタデータと合わない | 転送の壊れ・誤り | 本文の照合 | 呼び出し元へ返す | 400 | nd ランタイムが同じ位置から読み直して送る |
| `messagesCreate` | 書き込みが条件に外れる | 同じ会話の別の要求が先に進めた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（理由のコードは token の競合と同じものを使う） | nd ランタイムが token の競合と同じ扱いで送り直す（2 回目は `duplicate` か `offset_gap`） |
| `messagesCreate` | 書き込みの障害 | DynamoDB の障害 | 書き込み | 止める | 503 | nd ランタイムが送り直す |
| `touchReadMark` | 条件に外れる・書き込みの障害 | 10 秒以内の 2 回目・並んだ読み出し・DynamoDB の障害 | 書き込み | 既定値で続ける（読み出しの応答を変えず、起こさない） | 無し | 次の読み出しで書く |
| `wakeMachines` | 送る要求の失敗 | 接続が無い（410）・API Gateway の障害 | 管理 API の応答 | 既定値で続ける（410 なら接続の行を消す。ほかはログの warn） | 無し（遅れは最大で nd ランタイムの間隔） | 次の読み出しで 30 秒を過ぎていればまた起こす |
| `requestIntervalOf` | 読み取りの障害 | DynamoDB の障害 | 読み取り | 既定値で続ける（60 を返す） | 無し | 次のリクエストで読み直す |

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `localReadAllowed` | 人のログインで、利用者の ID が持ち主 | 読める |
| `localReadAllowed` | ふつうの委任で、委任した人が持ち主で、フラグ `localMachines`（委任の行の列 `scope_local_machines` を、認証が主体へ写したもの）が立つ | 読める |
| `localReadAllowed` | ふつうの委任で、フラグが立たない | 読めない |
| `localReadAllowed` | オーガナイザー専用の委任 | 読めない |
| `localReadAllowed` | 同じチームの人を含むほかの人・ほかの人の委任・ランナー・マシン・ほかの主体 | 読めない |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` にある | 今の判定へ進む（委任の種類 `read` の照合） |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` に無い | 403 `scope_insufficient` |
| `judgeOffset` | その `file_id` が行に無く、`offset` = 0 | `accept`（新しい ID） |
| `judgeOffset` | その `file_id` が行に無く、`offset` > 0 | `accept`（行から落とした ID とみなし、要約値を照合しない） |
| `judgeOffset` | `offset` = 次のオフセットで、`tail` の長さが `min(次のオフセット, 4096)` に足りない | `accept`（照合しない） |
| `judgeOffset` | `offset` = 次のオフセットで、`prev_tail_sha256` = `SHA-256(tail)` | `accept` |
| `judgeOffset` | `offset` = 次のオフセットで、`prev_tail_sha256` ≠ `SHA-256(tail)` | `changed`（チャンクの結果 `log_changed`） |
| `judgeOffset` | `offset` < 次のオフセットで、最後のチャンクと `offset`・`length`・`sha256` が同じ | `duplicate` |
| `judgeOffset` | `offset` < 次のオフセットで、最後のチャンクと違う | `gap`（チャンクの結果 `offset_gap`、`expected_offset` は次のオフセット） |
| `judgeOffset` | `offset` > 次のオフセット | `gap`（チャンクの結果 `offset_gap`） |
| `judgeOffset`（欠落範囲） | `gap: true` で、`offset` = 次のオフセット | `accept`（照合しない。`tail` を空にする） |
| `judgeOffset`（欠落範囲） | `gap: true` で、`offset` が次のオフセットと違う | 本文のあるチャンクと同じ位置の照合（`duplicate`・チャンクの結果 `offset_gap`） |
| `requestIntervalOf` | 保存した時刻が今から 30 秒以内 | 2 |
| `requestIntervalOf` | 30 秒より前・行が無い | 60 |
| `touchReadMark` の呼び出し | 主体が人のログイン（本人） | 呼ぶ |
| `touchReadMark` の呼び出し | 主体が委任 | 呼ばない |
| `touchReadMark` の起こし | 上書きできて、前の時刻が 30 秒より古いか無い | `wakeMachines` を呼ぶ |
| `touchReadMark` の起こし | 上書きしなかった・前の時刻が 30 秒以内 | 起こさない |

オーガナイザー専用の委任は、`Principal` の型にまだ無い（#10 が「オーガナイザー専用」のフラグとして足す）。`localReadAllowed` には、このフラグが立つ委任を読めないとする分岐を今のうちに入れる。単体テストでは、このフラグを立てた主体をテストの中で作り、4 つの主体を通す（決定 6）。

### 内部のデータと定数

列の名前と型の唯一の保存先は `packages/contracts/src/rows/local.ts` である。

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| 手元の会話の行の列 | 型 | `rows/local.ts` の `localSessionRow` | `machine_id`・`session_id`・`name`・`role`・`started_at`・`ndf_version`・`files`（`file_id` から、`next_offset`・`last`（最後に受けたチャンクの `offset`・`length`・`sha256`）・`last_at` への写像。最大 32 個。設計書の決定 12。本文の一部（`tail`）は持たない）・`next_seq`（次に振る連番の下限。行を作った時刻のミリ秒の値から始める）・`last_chunk_at`・`version`・TTL の列（最後にチャンクを受けてから 30 日で、最後に受けたチャンクの行と同じ期限。ハートビートでは延ばさない。行を作り直したときは作り直した時刻から 30 日） |
| 末尾の行の列 | 型 | `tailRow` | `machine_id`・`session_id`・`file_id`・`tail`（Binary。次のオフセットの直前の最大 4,096 バイト）・`tail_since`（`tail` に残るバイトのうち最も古いものを受けた時刻）・TTL の列（`tail_since` から 30 日） |
| チャンクの行の列 | 型 | `chunkRow` | `machine_id`・`session_id`・`seq`・`file_id`・`offset`・`length`・`sha256`・`read_at`・`received_at`・`gap`・`body`（Binary。欠落範囲のマーカーでは持たない）・TTL の列（`received_at` から 30 日）。本文から作った値を持たない |
| 最終閲覧時刻の列 | 型 | `readMarkRow` | `user_id`・`read_at`・TTL の列（`read_at` から 1 日）。マシンの行とは別の行にし、マシンの行の条件付き書き込みと競合させない |
| 削除待ちのフラグの列 | 型 | `purgeMarkRow` | `machine_id`・`user_id`・`deleted_at`・`purge_pending`（スパースインデックス `purge-pending` のパーティションキー） |
| `CHUNK_LIMIT` | 定数 | `packages/contracts/src/operations/machine-endpoint.ts` | 262,144 バイト（256 KB） |
| `TAIL_BYTES` | 定数 | 同上 | 4,096 バイト |
| `RESPONSE_BODY_LIMIT` | 定数 | `reads.ts` | 4 MB（復号した本文の合計） |
| `READ_MARK_MIN_GAP` | 定数 | `reads.ts` | 10 秒 |
| `WATCHING_WINDOW` | 定数 | `rows.ts`・`reads.ts` | 30 秒 |
| `MACHINE_SOCKET_ENDPOINT` | 設定値 | API の関数の環境変数（スタックが合成で入れる） | 無し。WebSocket API の管理 API の URL |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ会話の 2 つのチャンク（別々の要求） | 手元の会話の行の `files`・`next_seq` と末尾の行 | 手元の会話の行の版を条件にした 1 回のトランザクション（`buildAccept`）。末尾の行は、このトランザクションの中でだけ書くので、手元の会話の行の版の条件で一緒に守られる | 負けた側は送り直しで `duplicate` かチャンクの結果 `offset_gap` になる |
| フロントエンドの読み出しとエンドポイント `machine` の要求 | 最終閲覧時刻の行 | 書くのは `touchReadMark` の条件付き書き込みだけで、エンドポイント `machine` は読むだけ | 書き込みの負けは失敗にしない。並んだ 2 つの読み出しのうち勝った方だけが起こす |
| `wakeMachines` と `$connect` | 接続の行 | 410 の後の削除は、読んだ接続 ID を条件にする | 新しい接続で置き換わった行は消さない |
| チャンクの受け取りとハートビートの `buildSessionWrites` | 手元の会話の行 | `buildSessionWrites` は、ふだんは `files`・`next_seq`・TTL を書かず、ほかの列だけを読んだ版を条件に更新式で書く。行を作り直すときは版を 1 進める | 作り直しとチャンクが重なれば、版の条件で負けた側が 409 `token_conflict` になり、送り直しで `duplicate` か `offset_gap` になる |
| チャンクの受け取り・ハートビートと `machines.delete` | マシンの行 | チャンクの行と手元の会話の行の書き込みを、マシンの行の状態と版を条件にした照合の書き込みと 1 回のトランザクションで行う（手元のマシンのモジュールの `commitMachineRequest` の `also`） | 登録を解除した後は 401。照合を通った後に登録を解除されたときは、トランザクションが取り消されて何も書かない。定期ジョブが消し終えた後に会話の行が作り直されない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `messagesCreate` | マシンの ID・チャンクの数・結果ごとの数（`stored` など）・長さの合計 | ログの info | 本文・会話ログのパス・`file_id` の元のパス |
| `localMessagesListHandler` | 返したチャンクの数・大きさ | ログの info と操作の記録（入口「画面」） | 本文 |
| `wakeMachines` | 持ち主の数ではなく、送った数と 410 の数 | ログの info | 利用者の ID・接続 ID |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | `okList`・`pageItem`（`packages/contracts`） | ファイルを読んだ | 使う |
| `localReadAllowed` | `authorize` の `visibility`（`packages/core/src/authorize.ts`） | 同上 | 使えない（委任のフラグとオーガナイザー専用の委任を見分けない） |
| `buildAccept` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う。Binary の列を書けるかを実装の最初に確かめ、無ければ `Db` の値の型に足す（未確認） |
| `wakeMachines` | AWS SDK の API Gateway の管理 API のクライアントの `PostToConnection` | 手元のマシンのモジュールと同じ | 使う |
| `createLocalHandlers`・`localTargetOf` | ハンドラーの表と認可の読み手の組み方（`api-fn.ts` の `defaultApiDeps`・`closedScope`） | ファイルを読んだ | 同じ形で組む |

### 単体テストの観点

`apps/api/test/modules/local.test.ts` に置く。表はフェイクのテーブル、管理 API はフェイクの送り先で持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `localReadAllowed` | 持ち主本人のログイン・フラグ `localMachines` の立つふつうの委任が読める | — | 同じチームの人を含むほかの人・フラグの無い委任・オーガナイザー専用の委任が読めない |
| `requestReject`（`packages/core/test/authorize.test.ts`） | プロジェクトの並びが空でフラグの立つ委任が `LOCAL_READ_OPERATIONS` の 3 つを呼べる | プロジェクトの並びが 1 件以上ある委任は今のとおり | 操作の表のほかの全操作を表から並べて呼ぶと、どれも 403 か 404 |
| `touchReadMark`・`requestIntervalOf`・`wakeMachines` | 本人のログイン（委任でない）の読み出しの後、`requestIntervalOf` が 2 を返し、持ち主の接続へ `wake` が 1 回ずつ送られる | 読んでから 30 秒ちょうどは 2、31 秒で 60。10 秒以内の 2 回目は書かず、起こさない。前の時刻が 30 秒以内なら書いても起こさない | 委任の読み出しでは書かず、起こさない。410 の接続の行が消える。書き込みと送信の障害で読み出しの応答が変わらない。読み取りの障害で 60 |
| `buildSessionWrites` | 行があれば名前などだけが変わり、`files`・連番・TTL が変わらない | TTL を過ぎてまだ消えていない行と無い行で、`files` が空の行ができ TTL が今から 30 日になる。その後に落とした ID の続きを `offset` > 0 で送ると、照合せずに受け、`tail` が 4 KB にそろった後は照合する | 読んだ後に版が変わっていれば、トランザクションが取り消される |
| `localMessagesListHandler` | 連番の順に出る。本文が受けたバイト列と同じ。コンテナの ID が違う同じ名前のラッパーの会話が混ざらない | 50 チャンクちょうどで `next_cursor` が入る。本文の合計が 4 MB を超える手前で切る。行が TTL で消えて作り直された後のチャンクが、前の行のカーソルの続きとして出る | 登録を解除したマシンは 404。ほかの人のマシンは 404 |
| `judgeOffset` | 位置と要約値が合えば `accept` | `offset` が 0 で空の要約値。行に無い ID で `offset` > 0 | 表の組み合わせごとに `duplicate`・`gap`・`changed` を返す |
| `messagesCreate` | チャンクが保存され、次のオフセットと `tail` が進む。ホストと 2 つのコンテナの 4 本の会話のチャンクをまとめた要求で、4 つとも `stored` になり、それぞれのコンテナの ID のパーティションのキーに行ができる。`conductor` のチャンクも `stored` になる。保存した本文が送ったバイト列と同じ（秘密の形の文字列・ツールの結果・UTF-8 の文字の途中で切れたバイト列を含む見本で） | 同じチャンクの 2 回目が `duplicate`。4,096 バイトより短いチャンクが続いても `tail` が元のファイルの直前の 4 KB と同じになる。欠落範囲のマーカーの後は `tail` が 4 KB にそろうまで照合しない。256 KB ちょうどのチャンク。33 個目の ID で最も古い ID が落ち、新しい ID が受けられる。`last_at` から 30 日ちょうどの ID は残り、30 日を過ぎた ID は次のチャンクの書き込みで落ちる。手元の会話の行が無いときの最初のチャンクで、引数の `machineId` のパーティションに行ができて `stored` になり、連番が `nowMs` になる。4 KB を受けた 20 日後と 40 日後に同じ ID へ 100 バイトずつ足すと、20 日後の書き込みで `tail_since` が最初の受信の時刻のまま残り、末尾の行の TTL が最初の受信から 30 日、手元の会話の行の TTL が 20 日後から 30 日になる。TTL を過ぎてまだ消えていない末尾の行は、`last_at` が新しくても空の `tail` として扱い、照合せずに受ける。1 日目に会話ログ A、29 日目に会話ログ B を受けると、手元の会話の行の TTL は 29 日目から 30 日になり、A の末尾の行だけが 31 日目に期限を迎える。その後に B の最後のチャンクを送り直すと `duplicate` になる。落とす ID の末尾の行が、同じ書き込みで消える | 「欠落範囲」のマーカーで本文の無い行ができ位置が進む。位置が後・前で違うチャンクなら、そのチャンクの結果が `offset_gap` で、同じ要求のほかのチャンクは `stored`。要約値が違えば、そのチャンクの結果が `log_changed`。落とす ID の末尾の行が多く項目が 100 個を超える要求で、超えるチャンクから後ろが `deferred` になり、`deferred` のチャンクの行は書かれない（それより前のチャンクは `stored` として書かれる）。長さ・SHA-256 の違い・同じ手元の会話のチャンクが 2 つ・17 個で 400。インデックスに本文から作った値が無い |

## 定期ジョブ

満たす決定: 決定 7、設計書の非機能の運用・保守性の行

分け方の理由: 起点（`createScheduledHandler`）と仕事（`purgeRetiredMachines`）を分け、後の課題が同じ関数へ仕事を足すときは起点の仕事の並びに 1 行を足すだけにする。1 つのマシンの分を消す処理（`purgeMachine`）を分けるのは、途中で失敗したマシンだけを次の回へ残すためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/scheduled-fn.ts` | 新設 | `(deps: ScheduledDeps) => (event: unknown, context: Context) => Promise<void>` | 仕事の並びを順に呼び、1 つの仕事の失敗でほかの仕事を止めない |
| `purgeRetiredMachines` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<PurgeReport>` | インデックス `purge-pending` でフラグの立つマシンを引き、1 つずつ `purgeMachine` を呼び、24 時間を超えて残る件数を数える |
| `purgeMachine` | 同上 | 新設 | `(deps: ScheduledDeps, machineId: Id<"mch">, remainingMs: () => number) => Promise<"done" \| "partial">` | パーティション `MACHINE#<マシン>` のフラグを除く行（手元の会話・末尾・チャンク）を 25 件ずつ消し、残りが無ければフラグを消す |

- `purgeMachine`
  - 事後条件: `"done"` のとき、パーティション `MACHINE#<マシン>` に行が無い
  - 副作用: テーブル `local` の行を消す

マシンの行（`USER#<持ち主>` / `MACHINE#<マシン>`）は消さない。machine.md のとおり登録を解除した後も残す。接続の行は `machines.delete` が同じトランザクションで消している。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `purgeMachine` | 消す途中の障害 | DynamoDB の障害 | 書き込み | 止める（フラグを残して `"partial"`） | 無し | 次の回が残りを消す |
| `purgeMachine` | 関数の残り時間が 30 秒を切る | 行が多い | `remainingMs` | 止める（フラグを残して `"partial"`） | 無し | 次の回が続きを消す |
| `purgeRetiredMachines` | フラグを立ててから 24 時間を超えて残る | 削除処理が続けて失敗する | `deleted_at` と今の時刻 | 既定値で続ける（件数をログの error に出す） | 運用の通知（ログの error を拾う警報） | 次の回も続ける |
| `createScheduledHandler` | 仕事が投げる | 想定の外の障害 | `try` | 既定値で続ける（ログの error、次の仕事へ） | 同上 | 次の回 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 前の回が終わる前の次の回 | 同じマシンの行 | 取らない。消す処理は何度行っても同じ結果になる | フラグは残りが無いときだけ消すので、消し残らない |
| 削除処理と nd ランタイムのリクエスト | 登録を解除したマシンの行 | 登録を解除したマシンの要求は 2 の行で 401 になり、何も書かない | 無し |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `purgeRetiredMachines` | 引いたマシンの数・消し終えた数・残した数・24 時間を超えた数 | ログの info。24 時間を超えた数が 1 以上なら error | マシンの名前・利用者の ID・本文 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/` の起点（`api-fn.ts`・`census.ts`） | `ls apps/api/src/entries` | 定期の起点は無い。ログと時計の作り方は `api-fn.ts` に倣う |
| `purgeRetiredMachines` | `Db.queryIndex`（`packages/core/src/db.ts`） | ファイルを読んだ | 使う |
| `purgeMachine` | `Db.query`・`Db.transactWrite` | 同上 | 使う |

### 単体テストの観点

`apps/api/test/scheduled-fn.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `purgeMachine` | 手元の会話とチャンクの行が消え、フラグが消える。マシンの行は残る | 行が 0 件。25 件ちょうど | 途中の障害でフラグが残り、次の呼び出しで残りが消える |
| `purgeRetiredMachines` | フラグの立つマシンだけを消す | 登録を解除してから 24 時間ちょうどは error を出さない | 24 時間を超えた件数が error に出る |
| `createScheduledHandler` | 仕事を順に呼ぶ | — | 仕事が投げても関数は正常に終わる |

## nd ランタイム

満たす決定: 決定 2・4・5・8・9・10・11・12・13・14、受け入れ条件 2・3・6・7・8

分け方の理由: 打つ場面ごとにファイルを分ける（`install`・`uninstall` は常駐サービス、`init` は端末キー、`register` は登録、`run` は常駐）。どのコマンドも利用者の OS ユーザーで打ち、`main` が root で動いていることを見つけたら止める。セッションファイルとパスの確かめ（`sessions.ts`）と、会話ログのバイト列を読む部分（`tail.ts`）を分け、`tail.ts` は改行の位置だけを見て中身を読まない（決定 4）。要求を 1 本送る部分（`client.ts`）を 1 つにして、送る時刻・token の差し替え・サーバーの nonce・間隔を 1 か所で進める。WebSocket（`socket.ts`）は `wake` を受けて `run` に伝えるだけにする。何を送るかの選び方（`nextSend`）と、1 本の要求に載せるチャンクの選び方（`pickBatch`）は、時計と状態だけを受ける関数にして、単体テストで規則を確かめる。収集コンテナとのやり取り（`collect.ts`）は、`docker` のコマンドを子プロセスで呼ぶ部分を引数の実行器に任せ、テストで偽の実行器に差し替える。収集コンテナの中で動く `collectCommand` は、ホストの `run` と同じ `listSessions`・`checkTranscriptPath`・`readChunk`・`tailDigest` を使うので、パスの確かめと切り方は 1 か所にある（設計書の決定 13）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `main` | `apps/nd-runtime/src/main.ts` | 新設 | `(argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>` | `collect` のほかは root で動いていれば止め、`init`・`register`・`install`・`uninstall`・`run`・`collect`・`--version` を振り分け、終了コードを返す。`collect` は収集コンテナの中で `docker exec` から root で呼ばれる。状態ディレクトリ・端末キー・token に触れず、`/nd-relay` が無ければ終了コード 2 で止まる |
| `installPlan` | `src/install.ts` | 新設 | `(platform: NodeJS.Platform, paths: InstallPaths) => readonly InstallStep[]` | OS ごとに作るもの（状態ディレクトリと共有ディレクトリと権限・`nd-runtime.mjs` の写し・常駐サービスの設定のファイル・サービスを起こすコマンド）を並べる。副作用を持たない |
| `installCommand` | 同上 | 新設 | `(opts: { yes: boolean }, io: Io) => Promise<number>` | 登録を終えていることを確かめ、`installPlan` を表示し、確認を受けてから順に行う。完了済みのステップは飛ばす。最後に `NDF_RELAY_EXPORT_DIR` の行を表示する |
| `uninstallCommand` | 同上 | 新設 | `(opts: { yes: boolean; purge: boolean }, io: Io) => Promise<number>` | サービスを止めて設定を消す。`purge` なら状態ディレクトリ（端末キーのファイルと状態）も消す |
| `stateDir` | `src/state.ts` | 新設 | `(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string) => string` | Linux・WSL2 は `$XDG_STATE_HOME/nd-runtime/`（既定 `~/.local/state/nd-runtime/`）、macOS は `~/Library/Application Support/nd-runtime/` |
| `readState` | 同上 | 新設 | `(dir: string) => Promise<RuntimeState \| null>` | `state.json` を読み、形が違えば `null` |
| `writeState` | 同上 | 新設 | `(dir: string, state: RuntimeState) => Promise<void>` | 一時ファイルへ 0600 で書いてリネームする。ディレクトリが無ければ 0700 で作る |
| `acquireLock` | 同上 | 新設 | `(dir: string) => Promise<() => Promise<void>>` | `lock` を排他で作り、解く関数を返す。取れなければ投げる |
| `initCommand` | `src/keys.ts` | 新設 | `(dir: string, opts: { newKey: boolean; force: boolean }, io: Io) => Promise<number>` | `detectKeyStore` で保管庫を選び、`createDeviceKey` で端末キーを作り、公開鍵とキーの保存先を `state.json` に置き、フィンガープリントと保存先を出す。キーがすでにあるときは、machine.md の決定 163 の「キーを作り直す」の条件を満たすときだけ作り直す（「決めたことと理由」と異常系の表） |
| `registerCommand` | `src/register.ts` | 新設 | `(dir: string, opts: { api: string }, io: Io) => Promise<number>` | 接続先を表示して確かめを受け、標準入力の token を受け、最初のハートビートを送る。応答の `owner_name` を「この PC の Claude Code の会話ログを画面で読めるのはこの人だけ」と表示して続けるかを問い、「続けない」を選ばれたら状態に「送らない」と書いて終わる（`run` は会話ログを送らない）。続けるなら `install` を打つよう案内する |
| `readSecretLine` | 同上 | 新設 | `(input: Readable) => Promise<string>` | 標準入力から 1 行を読み、端末なら入力を表示しない |
| `runCommand` | `src/run.ts` | 新設 | `(dir: string, io: Io) => Promise<number>` | ロックを取り、`connectWake` を始め、ホストのセッションファイルと会話ログを監視し、`nextSend` が選んだ要求を 1 本ずつ送り、シグナルで止まる。チャンクの回の頭で `collectOnce` を 1 回呼び、開発コンテナの分を送っていないバイト列に足してから `pickBatch` で載せるチャンクを選ぶ。1 日に 1 回 `sweepOnce` を呼ぶ |
| `nextSend` | 同上 | 新設 | `(s: SendView, nowMs: number) => { kind: "connect" \| "heartbeat" \| "chunk" \| "wait"; atMs: number }` | 次に送るもの（WebSocket の `$connect` を含む）と送ってよい時刻を決める。HTTP の要求と `$connect` を 1 本の列に並べる |
| `pickBatch` | 同上 | 新設 | `(pending: readonly PendingChunk[], limits: { maxChunks: number; maxBytes: number }) => readonly PendingChunk[]` | 送っていないバイト列のある手元の会話（コンテナの ID とラッパーの ID の組）ごとに次のチャンクを 1 つずつ、最後に送った時刻の古い順に、`BATCH_MAX_CHUNKS` 個・本文の合計 `BATCH_BODY_LIMIT` まで選ぶ。前の要求で `deferred` になったチャンクを先にする（設計書の決定 14） |
| `sendSigned` | `src/client.ts` | 新設 | `(route: MachineRoute, body: unknown, ctx: ClientContext) => Promise<SendResult>` | 送る時刻をファイルへ書いてから proof を付けて送り、応答の nonce と token と `request_interval_seconds` と `socket_url` を状態へ書く |
| `connectWake` | `src/socket.ts` | 新設 | `(ctx: ClientContext, onWake: () => void) => { close: () => void; connected: () => boolean }` | `nextSend` が `connect` を選んだときに、`socket_url` へ token と proof（`htm` は `GET`）のヘッダを付けて 1 本つなぐ。つなぐ要求もほかの要求と同じく送る時刻のファイルに書いてから送り、600 秒に 301 本の数に入れる。`wake` を受けたら `onWake` を呼ぶ。9 分ごとに ping を送る。切れたら、次につなぐまでの待ち（1 秒から 5 分までの指数）を `nextSend` に渡す |
| `listSessions` | `src/sessions.ts` | 新設 | `(relayDir: string, containerId: string) => Promise<readonly SessionNotice[]>` | `sessions/*.json` を読み、形式の合うセッションファイルを、引数のコンテナの ID を付けて返す。役割は `organizer` と `conductor` のどちらも返す。ファイルに書かれたコンテナの ID が引数と違うものは、理由 `container_mismatch` を付けて読まない側に回す。ホストでは `containerId` に `host` を、収集コンテナの中ではディレクトリ `/nd-relay/<コンテナの ID>/` の名前を渡す |
| `checkTranscriptPath` | 同上 | 新設 | `(path: string, projectsRoot: string) => Promise<{ ok: true; fileId: string; dev: number; ino: number } \| { ok: false; reason: string }>` | 実パス（realpath）が `projectsRoot` の下の `.jsonl` で、リンクでない通常のファイルかを確かめ、ファイルの ID の前半（パスの SHA-256 の先頭 16 字）と同一性（device と inode）を返す。世代の番号をつなぐのは呼ぶ側 |
| `readChunk` | `src/tail.ts` | 新設 | `(path: string, offset: number) => Promise<{ bytes: Uint8Array; size: number } \| { shrunk: true; size: number } \| null>` | `O_NOFOLLOW` で開き、`offset` から最大 256 KB を読む。改行があれば最後の改行までを返し、改行が無く 256 KB を読めたらその 256 KB を返す（長い行をバイトで切る）。改行が無く 256 KB に満たなければ `null`（行の途中なので次の変化を待つ）。ファイルが `offset` より短ければ `shrunk` |
| `tailDigest` | 同上 | 新設 | `(path: string, end: number) => Promise<string>` | `end` の直前の 4,096 バイト（`end` が 4,096 より小さければ 0 からの全部）の SHA-256 を返す。`end` が 0 なら空の文字列 |
| `watchFiles` | 同上 | 新設 | `(paths: readonly string[], onChange: () => void) => () => void` | `fs.watch` の通知と、1 秒ごとの大きさの確かめで変化を通知する（ホストの会話ログだけ。開発コンテナの会話ログは送る回ごとの `collectOnce` で知る） |
| `collectOnce` | `src/collect.ts` | 新設 | `(ctx: CollectorContext, cursors: readonly Cursor[]) => Promise<CollectResult \| { unavailable: "not_running" \| "docker_unavailable" \| "not_used" }>` | `ensureCollectorBundle` の後、`docker exec -i <収集コンテナ> node /opt/nd-runtime/nd-runtime-<SHA-256 の先頭 12 字>.mjs collect` を 1 回打ち、標準入力に `collectRequest`（`op: "collect"`）を書き、標準出力の `collectResponse` を形の検査をしてから返す。10 秒で打ち切る。収集コンテナの名前は環境変数 `ND_RUNTIME_COLLECTOR`（既定 `nd-relay-collector`）。その名前のコンテナが無ければ `not_used`、止まっていれば `not_running`、`docker` を呼べなければ `docker_unavailable` を返す |
| `ensureCollectorBundle` | 同上 | 新設 | `(ctx: CollectorContext) => Promise<void>` | 収集コンテナに `/opt/nd-runtime/nd-runtime-<SHA-256 の先頭 12 字>.mjs` が無ければ、`docker exec <収集コンテナ> mkdir -p /opt/nd-runtime` で置き先を作ってから、状態ディレクトリの `nd-runtime.mjs` を `docker cp` で入れる（`docker cp` は置き先の親ディレクトリを作らない）。名前に要約値を入れるので、ホストの nd ランタイムを入れ直すと別の名前になり、古い版を使わない |
| `sweepOnce` | 同上 | 新設 | `(ctx: CollectorContext, nowMs: number) => Promise<readonly string[]>` | `docker ps -a --no-trunc --format '{{.ID}}'` で Docker のコンテナの ID の並びを得て、`op: "sweep"` の `docker exec` を 1 回打ち、消したコンテナの ID の並びを返す。前の成功から 24 時間たっていなければ何もしない |
| `collectCommand` | 同上 | 新設 | `(root: string, stdin: Readable, stdout: Writable) => Promise<number>` | 収集コンテナの中でだけ動く。`op: "collect"` では、`root`（`/nd-relay`）の下のコンテナごとに `listSessions` を呼び、各セッションファイルのパスを `checkTranscriptPath(path, "<root>/<コンテナの ID>/projects")` で確かめ、`cursors` の会話ログごとに `readChunk` と `tailDigest` を呼んで、合計 `max_bytes` までの結果を `collectResponse` で書く。`op: "sweep"` では `sweepContainers` を呼ぶ。会話ログと共有ディレクトリに書かない |
| `sweepContainers` | 同上 | 新設 | `(root: string, dockerIds: ReadonlySet<string>, nowMs: number) => Promise<readonly string[]>` | `root` の下のコンテナのディレクトリごとに、`container.json` の Docker のコンテナの ID が `dockerIds` に無く、ディレクトリの下のどのファイルとディレクトリの変更の時刻（`lstat` の `mtime`）も `nowMs` から `SWEEP_AFTER_DAYS` 日より前のときだけ、そのディレクトリを消す（`rm` の再帰。シンボリックリンクはたどらず、リンクそのものを消す）。`container.json` が無いか読めないディレクトリは消さない。消したコンテナの ID を返す |
| `bundle` | `scripts/bundle.ts` | 新設 | `() => Promise<void>` | esbuild で `src/main.ts` を `dist/nd-runtime.mjs` にバンドルする（Node.js 24 の ESM）。`helpers/se-helper.swift` を文字列として入れる |

- `runCommand`
  - 副作用: ホストの共有ディレクトリの `sessions/` と、そこに載った会話ログを読む。収集コンテナへ `docker exec`（と、配布物が無ければ `docker cp`）を打つ。書くのは次の 3 つだけである。状態ディレクトリ。`ensureCollectorBundle` が収集コンテナの `/opt/nd-runtime/` に置く配布物の写し。`sweepOnce` が収集コンテナに頼む、消したコンテナのディレクトリの後片付け。API と WebSocket API へだけ HTTPS と WSS で送る
- `collectCommand`
  - 副作用: `/nd-relay` の下を読む。`op: "sweep"` のときだけ、条件に合うコンテナのディレクトリを消す。ネットワークを使わない
- `sendSigned`
  - 事後条件: 応答の 2xx の後は、状態のサーバーの nonce と token（差し替えたら新しい値）と送信済みのオフセットとリクエストの間隔が、応答の値になっている。ほかの応答では送信済みのオフセットを進めず、リクエストの間隔は最後に受けた値のままにする

決めたことと理由:

- 状態ファイルは `state.json`（接続先・マシンの ID・token・最後に受けたマシンの状態・端末キーの公開鍵とキーの保存先・サーバーの nonce・WebSocket の URL・会話ログ（コンテナの ID と実パスの組）ごとの世代・同一性・送信済みのオフセット・最後の後片付けの時刻）、`send-at`（直近 600 秒に送った要求の時刻の並び。最後の要素が直前に送った時刻）、`lock` の 3 つにする。`send-at` を別のファイルにするのは、送るたびに書くので、`state.json` を書き直す回数を減らすためである。端末キーのファイルは保管庫ごとに `keystore.ts` が持つ
- 最後に受けたマシンの状態は、`sendSigned` が応答ごとに書く。2xx なら `online`、401 `machine_deleted` なら `deleted`、401 `machine_suspended` なら `suspended` にする。`register` が token を受けた直後は `pending` にする。この課題では応答に署名が無い（#7 が足す）ので、TLS で受けた応答をそのまま使う
- `init --new-key` は、machine.md の決定 163 の「キーを作り直す」に従う。最後に受けた状態が `deleted` か `suspended` のとき（登録の token を持たないときを含む）だけ作り直す。それ以外では理由を出して止まり、キーを消さない。作り直すと、以後の要求が登録と違うキーの proof になり、判定テーブルの 4 の行で拒まれ続けるためである。`--new-key --force` は、マシンの ID を表示し、利用者が標準入力に同じ ID を打ち込んだときだけ作り直し、作り直した時刻とマシンの ID を状態ディレクトリの `rekey.log` に残す。決定 163 のもう 1 つの条件（消去の通知が残っている間は作り直さない）は、消去の通知の経路が無いので、この課題では当てない（#7 が足す）
- リクエストの間隔は、サーバーの応答の `request_interval_seconds` に従う（設計書の決定 11）。WebSocket がつながっていない間は、その値と 15 秒の小さい方を使う。起動の後にまだ受けていなければ 2 秒、2 秒より短い値と読めない値も 2 秒として扱う。間隔はメモリに持ち、起動のたびに 2 秒から始める
- 送信済みのオフセットは、サーバーの応答の `next_offset` で進める。nd ランタイム自身の数えより、サーバーの値を正とする（決定 12）
- チャンクを送るときは、`readChunk` の結果から `sha256`・`prev_tail_sha256`（`tailDigest(path, offset)`）を求めて付ける。`prev_tail_sha256` は送る時点のファイルから求めるので、送信済みの範囲が書き換わっていればサーバーの値と合わない
- 会話ログの世代は、`log_changed` を受けたとき・同一性（device と inode）が変わったとき・大きさが送信済みのオフセットより小さくなったときに 1 進め、新しい ID で 0 から送る。進める前の ID の読めなくなった範囲は、「欠落範囲」のマーカーで伝える
- ホストの共有ディレクトリ（`sessions/` と `in/` を含む親のディレクトリ。NDF の `NDF_RELAY_EXPORT_DIR` が指す場所と同じ。remote.md の「NDF に足す契約」）は、状態ディレクトリの下の `relay/` である。開発コンテナの共有ディレクトリは `/nd-relay/<コンテナの ID>/` で、nd ランタイムは収集コンテナを通してだけ読む
- 開発コンテナの会話ログの「どこまで送ったか」は、ホストの会話ログと同じく `state.json` に持ち、`collectOnce` の `cursors` で渡す。収集コンテナは状態を持たない。新しく見つけたセッションファイルの会話ログは、次の回の `cursors` に、サーバーの次のオフセット（無ければ 0）から入れる
- 収集コンテナが無い・止まっている・Docker を使えない間も、ホストの会話ログは送り続け、ハートビートの `collector` で状態を伝える。exec が失敗した回は、開発コンテナの分の位置を進めない
- 常駐サービスの設定は、Linux・WSL2 は `~/.config/systemd/user/nd-runtime.service`（`ExecStart` に `install` を打った Node.js の絶対パスと、状態ディレクトリに写した `nd-runtime.mjs` の `run`）を書いて `systemctl --user enable --now` を打つ。macOS は `~/Library/LaunchAgents/` の plist を書いて `launchctl bootstrap gui/<uid>` を打つ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `main` | root で動いている | `sudo` を付けた | 起動の時 | 止める | 「自分の OS ユーザーで打ってください」。終了コード 2 | 付けずに打つ |
| `installCommand` | 登録を終えていない | `register` の前に打った | `readState` | 止める | 「先に register を打ってください」。終了コード 1 | `register` を打つ |
| `installCommand` | 手順の途中で失敗 | `systemctl --user`・`launchctl` の失敗 | 子プロセスの終了コード | 止める（完了済みのステップは残し、何を済ませたかを出す） | 失敗した手順とコマンドの出力。終了コード 1 | 直して打ち直す（完了済みのステップは飛ばす）。運用の文書の対処（linger など）を見る |
| `initCommand` | すでにキーがある | 2 回目の `init` | `readState` | 止める | 「すでにキーがあります」と今のフィンガープリント。終了コード 1 | 作り直すなら `--new-key`（下の 2 行の条件に従う） |
| `initCommand` | `--new-key` で、マシンが登録解除か止めた状態だと分かっていない | 持ち主がまだ画面で登録を解除していない | `state.json` の最後に受けた状態 | 止める（キーを消さない） | 「このマシン（マシンの ID）は登録待ちか使用中です。先に画面で登録を解除してください。それでも作り直すときは `--new-key --force` を打ってください」。終了コード 1 | 画面で登録を解除した後、nd ランタイムが 401 `machine_deleted` を受けてから打ち直す |
| `initCommand` | `--new-key --force` で、打ち込んだマシンの ID が表示した ID と違う・入力が無い | 打ち間違い・確認を取りやめた | 標準入力の 1 行 | 止める（キーを消さない） | 「マシンの ID が一致しないので、キーを作り直しません」。終了コード 1 | 打ち直す |
| `registerCommand` | token の形が違う | 写し間違い | `machineToken` の検査 | 止める | 「登録の token の形が違います」。終了コード 2 | 画面で登録し直す |
| `registerCommand` | 401 | フィンガープリントの違い・登録解除 | `sendSigned` | 止める | 401 の理由と、画面で登録し直す案内。終了コード 1 | 同上 |
| `runCommand` | ロックを取れない | 別の `run` が動いている | `acquireLock` | 止める | ログに「別の nd ランタイムが動いています」。終了コード 1 | 片方を止める |
| `runCommand` | 役割が `organizer` のセッションファイルがホストにもコンテナにも無い | `ndf relay run` の外で起動している | `listSessions` | 既定値で続ける（レーンの会話は送り、`no_organizer` を真にする） | R2 のセクションに起動の仕方が出る | セッションファイルが現れたら読み始める |
| `collectOnce` | 収集コンテナが無い・止まっている・`docker` を呼べない・10 秒で終わらない・出力の形が違う | 収集コンテナを起こしていない・Docker Desktop が止まっている | 子プロセスの終了コードと出力の検査 | 既定値で続ける（開発コンテナの分の位置を進めず、ホストの分は送る。ハートビートの `collector` に状態を入れる） | R14 と R2 に「コンテナの中の会話を集められません」。ログに 1 分に 1 回まで | 次の回に同じ位置から続ける |
| `ensureCollectorBundle` | `docker cp` の失敗 | 収集コンテナが止まっている | 子プロセスの終了コード | 既定値で続ける（`collectOnce` が `not_running` を返す） | 同上 | 次の回 |
| `sweepOnce`・`sweepContainers` | 消す途中の失敗 | ファイルの権限・Docker の障害 | 子プロセスの終了コード・`rm` の例外 | 既定値で続ける（消せた分だけ返し、ログの warn） | 無し | 24 時間後の次の回 |
| `collectCommand` | セッションファイルのパスが同じコンテナの `projects/` の外・リンク・`.jsonl` でない・コンテナの ID の不一致 | ほかのコンテナの細工か誤り | `checkTranscriptPath`・`listSessions` | 既定値で続ける（そのセッションファイルを読まない側に回し、理由の種類だけを返す） | 次のハートビートの `rejected_sessions` に数える | 無し |
| `checkTranscriptPath` | 範囲の外・リンク・`.jsonl` でない | セッションファイルの誤りか、細工 | 実パス（realpath）の照合 | 既定値で続ける（そのラッパーを読まない） | ログに理由の種類だけ。次のハートビートの `rejected_sessions` で送り、持ち主の操作の記録に件数を残す | 無し |
| `readChunk` | ファイルが送信済みのオフセットより短い・消えた・置き換わった | Claude Code が古い会話ログを消した・書き直した | `shrunk`・`open` の `ENOENT`・同一性の変化 | 既定値で続ける（読めない範囲の「欠落範囲」のマーカーを送り、残りがあれば世代を進めた新しいファイルの ID として 0 から読む） | R17 に「この間の会話は手元に残っていません」 | 自動 |
| `sendSigned` | チャンクの結果 `log_changed` | 送信済みの範囲が書き換わった | 応答 | 既定値で続ける（世代を進めて 0 から送る） | 無し | 自動 |
| `sendSigned` | チャンクの結果 `offset_gap` | 位置の食い違い | 応答 | 既定値で続ける（応答の `expected_offset` から切り直して読む。その位置がもう読めなければ「欠落範囲」のマーカーを送る） | 無し | 自動 |
| `sendSigned` | つながらない・5xx | API の障害 | `fetch` | 再試行（送信済みのオフセットを進めず、最後に受けたリクエストの間隔を倍にして 60 秒まで延ばす） | ログに 1 分に 1 回まで | 自動 |
| `sendSigned` | 401 `use_dpop_nonce` | サーバーの nonce が古い | 応答 | 再試行（`DPoP-Nonce` の値で作り直し、間隔の後に送る） | 無し | 自動 |
| `sendSigned` | 401 `machine_suspended`・`machine_deleted`・`unauthorized` | 止めた・登録解除・token の誤り | 応答 | 止める | ログに理由と「画面で登録し直してください」。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 401 `dpop_invalid`（理由 `clock_skew`） | 手元の時計のずれ | 応答 | 止める | ログに「時計を合わせてください」。終了コード 1 | 時計を合わせて起動し直す |
| `sendSigned` | 401 `dpop_invalid`（ほか）・`dpop_replayed` | proof の不一致・`jti` の重なり | 応答 | 再試行（新しい `jti` で作り直す）。同じ 401 が 3 回続いたら止める | 止めるときだけログに理由。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 409 `token_conflict`・応答を受けられない | 並行の要求・応答の喪失 | 応答 | 再試行（machine.md の決定 163 の待ちの時間の後、同じ token で） | 無し | 自動 |
| `connectWake` | つながらない・401・409・切れた | 回線・nonce が古い・アイドル 10 分・接続の最長 2 時間 | WebSocket のイベント | 再試行（指数の待ち。401 は次の HTTP の応答で nonce を受けた後につなぐ） | 無し（つながらない間は間隔が 15 秒以下になる） | 自動 |

終了コードは、0 が正常、1 が手元で直せる失敗、2 が入力の形の誤り、3 が登録し直しの要る状態とする。常駐サービスの設定は、終了コード 3 のときに再起動しないようにする。systemd の `--user` のサービスでは `RestartPreventExitStatus=3` を書く。macOS の launchd は終了コードで再起動を分けられないので、次のように組み合わせる。

- nd ランタイムは、終了コード 3 で終わる前に、状態ディレクトリに「登録し直しが要る」ことを示すフラグファイルを書く
- LaunchAgent の設定は `KeepAlive` の `SuccessfulExit` を `false` にする（0 以外で終わったときだけ起こし直す）
- `run` は起動したときにフラグファイルがあれば、何も送らずに終了コード 0 で終わる。launchd はそれ以上起こし直さない
- フラグファイルは、`register` が登録を終えたときに消す

### 分岐の条件と結果

`nextSend` は次の表の行を上から順に当て、最初に当たった行の結果を返す。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `nextSend` | 前の要求（`$connect` を含む）から 2 秒たっていない | `wait`（`atMs` は前の要求の時刻 + 2 秒。要求と要求の間は常に 2 秒以上空ける） |
| `nextSend` | WebSocket がつながっておらず、つなぎ直しの待ちが過ぎた | `connect` |
| `nextSend` | 前のハートビートから 70 秒以上たった | `heartbeat`（送っていないバイト列があっても送る） |
| `nextSend` | 前のハートビートから 60 秒以上たち、送っていないバイト列が無い | `heartbeat` |
| `nextSend` | 前の要求がチャンクで、その回にたまったバイト列か `deferred` のチャンクがまだ残る | `chunk`（`pickBatch` で選び直し、2 秒ずつ空けて続けて送る） |
| `nextSend` | `wake` を受けてから、まだ要求を送っていない | 送っていないバイト列があれば `chunk`、無ければ `heartbeat`（応答で 2 秒の間隔を受けるため） |
| `nextSend` | セッションファイル（役割が `organizer` と `conductor` のどちらでも）のうち、2xx の応答を受けたハートビートでまだ送っていないものがある | `heartbeat`（名前・起動の時刻・NDF のバージョンを手元の会話の行へ早く書くため。この行より上の行で先にチャンクを送ったときは、そのチャンクが手元の会話の行を作っている） |
| `nextSend` | 前の回からリクエストの間隔（2 秒か 60 秒。WebSocket がつながっていなければその値と 15 秒の小さい方）が過ぎた | `chunk`（新しい回を始める。回の頭で `collectOnce` を打ち、ホストと開発コンテナの送っていないバイト列が無ければ、要求を送らずに次の回を待つ） |
| `nextSend` | どれにも当たらない | `wait`（`atMs` は次の回と次のハートビートの早い方。#400 が入力の読み取りを足す） |
| `checkTranscriptPath` | 実パス（realpath）が `projectsRoot`（ホストは `<home>/.claude/projects/`、収集コンテナの中は `/nd-relay/<コンテナの ID>/projects/`）の下・拡張子 `.jsonl`・通常のファイル・`lstat` でリンクでない | 通す |
| `checkTranscriptPath` | 上のどれかに外れる | 通さない（理由の種類を返す） |
| `readChunk` | 読んだ範囲に改行がある | 最後の改行までを返す |
| `readChunk` | 改行が無く、256 KB を読めた | 256 KB をそのまま返す（長い行をバイトで切る） |
| `readChunk` | 改行が無く、256 KB に満たない | `null`（行の途中なので次の変化を待つ） |

- 繰り返しの終わる条件: `run` は SIGINT・SIGTERM か、終了コード 3 の応答で止まる。止まるときはロックを解き、WebSocket を閉じる
- 起動のとき: 送る時刻のファイル（`send-at`）を読み直し、最後の時刻から 2 秒が過ぎるまで待つ。直近 600 秒に送った本数（WebSocket の接続を含む）が 301 本に達していれば、下回るまで待つ。`register` は登録のコマンドを受けたときに `send-at` を空で作るので、登録の直後の最初のハートビートは待たずに送る。それ以外で `send-at` が無いか読めないか壊れているときは、最初の要求の前に 600 秒待つ（machine.md の決定 163 の「再起動の後も数を引き継ぐ」）

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `sendSigned` | `createDpopProof`（この詳細設計）・`callHttp`（detail.md の「外部の呼び出しと再試行」） | 全体の詳細設計の nd ランタイムの節 | `createDpopProof` を使う。`callHttp` は、本文のバイト列と `DPoP-Nonce` のヘッダを扱えるかを実装の最初に確かめ、扱えれば使う（未確認） |
| `connectWake` | Node.js 24 の組み込みの `WebSocket` | Node.js 24 の標準の部品 | 使う（未確認: 接続のときにヘッダを付けられるか。付けられなければ WebSocket の部品を同梱する。設計書の「未確認のまま残ること」） |
| `initCommand` | jose の `calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `bundle` | esbuild（LIB2。`infra` が依存している） | 設計書の LIB2 | 使う。Swift のソースは esbuild の `text` のローダーで文字列にする |
| `installPlan` | 既存の設置の部品 | `infra/` の設置のコマンドを読んだ | 使えない（AWS へ反映する設置で、手元の OS の設定を扱わない）。自分で書く |
| `main`・`registerCommand`・`readSecretLine` | Node.js の `node:util` の `parseArgs`・`node:readline` | Node.js 24 の標準の部品 | 使う |
| `readState`・`writeState`・`acquireLock`・`readChunk` | `node:fs/promises` の `open`（`wx`・`O_NOFOLLOW`）・`rename`・`realpath`・`lstat` | 同上 | 使う |
| `watchFiles` | `node:fs` の `watch` | 同上 | 使う。通知の来ない OS とファイルシステムのため、1 秒ごとの大きさの確かめを重ねる |
| `collectOnce`・`ensureCollectorBundle`・`sweepOnce` | dockerode（Docker Engine API の Node.js のクライアント）と `docker` のコマンド | 設計書の決定 13 | dockerode は使わない（1 ファイルの配布物に依存が増え、Docker Desktop のソケットの場所と利用者の Docker の設定（context）を自分で扱うことになる）。`node:child_process` の `execFile` で `docker` のコマンドを呼び、利用者の設定をそのまま使う |

### 単体テストの観点

`apps/nd-runtime/test/` に置き、共有ディレクトリと会話ログは一時のディレクトリの偽のファイルで、API と WebSocket API は偽のサーバーで差し替える。`install` は、副作用を持たない `installPlan` を単体テストで確かめ、実際の OS への適用は完了判定の手動の確認で見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `main` | サブコマンドを振り分ける | `collect` は root でも動く | `collect` のほかは root で動いていると終了コード 2。`/nd-relay` の無い所の `collect` は終了コード 2 |
| `installPlan` | Linux と macOS で、0700 の状態ディレクトリと共有ディレクトリ・`nd-runtime.mjs` の写し・常駐サービスの設定のファイル（systemd の `--user` のサービスか LaunchAgent の plist）・起こすコマンドが並ぶ。`sudo` を含むステップが無い | 完了済みのステップを飛ばす | 対応しない OS で投げる |
| `stateDir` | Linux は `XDG_STATE_HOME` を使い、無ければ `~/.local/state/nd-runtime/`。macOS は `~/Library/Application Support/nd-runtime/` | — | — |
| `writeState` | 書いたファイルが 0600、ディレクトリが 0700 | — | 書けない場所で投げる |
| `acquireLock` | 取れて解ける | プロセスの無い古いロックを取り直す | 動いているプロセスのロックで投げる |
| `initCommand` | フィンガープリントとキーの保存先を出す。登録の token を持たない状態で `--new-key` を打つと作り直す | 最後に受けた状態が `deleted`（401 `machine_deleted`）か `suspended`（401 `machine_suspended`）なら `--new-key` で作り直し、前と違うフィンガープリントを出す。`--new-key --force` で表示したマシンの ID を打ち込むと作り直し、作り直したことを状態ディレクトリの記録に残す | `--new-key` を付けない 2 回目は終了コード 1。最後に受けた状態が登録待ち・`online` のときの `--new-key` は終了コード 1 で、キーのファイルと `state.json` が変わらない。`--force` でマシンの ID が違うか空なら終了コード 1 で、キーが変わらない |
| `registerCommand` | 接続先を表示し、最初のハートビートで `online` になり状態を書き、`owner_name` を表示する | 「続けない」を選ぶと「送らない」を書く | 形の違う token は 2、401 は 1 |
| `checkTranscriptPath` | `~/.claude/projects/` の下の `.jsonl` と、`/nd-relay/<コンテナの ID>/projects/` の下の `.jsonl`（一時のディレクトリで作る）を通す | — | 範囲の外・`..` を含むパス・シンボリックリンク・`.jsonl` でないファイル・ほかのコンテナの `projects/` の下のパスを通さない |
| `listSessions` | 役割が `organizer` と `conductor` のセッションファイルを、引数のコンテナの ID を付けて返す | コンテナの ID が書かれていないホストのセッションファイルは `host` | 書かれたコンテナの ID がディレクトリと違うものを読まない側に回す |
| `collectOnce`・`ensureCollectorBundle` | 偽の `docker` の実行器に、`exec -i <収集コンテナ> node /opt/nd-runtime/nd-runtime-<要約値>.mjs collect` が 1 回だけ渡り、`cursors` が標準入力に入る。ファイルが無ければ先に `exec <収集コンテナ> mkdir -p /opt/nd-runtime` と `cp` が渡る | コンテナが 0 個・3 個でも `collect` の exec は 1 回 | コンテナが無ければ `not_used`、止まっていれば `not_running`、`docker` が無ければ `docker_unavailable`。10 秒で終わらなければ打ち切る。出力の形が違えば位置を進めない |
| `collectCommand` | 一時のディレクトリの `/nd-relay` に 2 つのコンテナを作ると、両方のセッションファイルと `cursors` の会話ログの増えた分が返り、`prev_tail_sha256` が元のファイルの直前の 4 KB と合う | 合計が `max_bytes` を超える手前で止める | ほかのコンテナの `projects/` を指すセッションファイルとリンクを読まない。会話ログと共有ディレクトリに書かない |
| `sweepContainers`・`sweepOnce` | `container.json` のコンテナが並びに無く、どのファイルも 30 日を過ぎたディレクトリだけを消す | 29 日 23 時間のファイルを 1 つでも持つディレクトリは残る。30 日ちょうどを過ぎたら消す。前の成功から 24 時間たっていなければ何もしない | 並びにあるコンテナ・`container.json` の無いディレクトリを消さない。`projects/` の中のリンクの先を消さない |
| `pickBatch` | 4 本の会話に送っていないバイト列があれば、4 つのチャンクを 1 つずつ選ぶ。`deferred` のチャンクを先にする | 16 個ちょうど・本文の合計 1 MB ちょうど。17 本目の会話は次の要求に回る。同じ会話の 2 つ目のチャンクは選ばない | 送っていないバイト列が無ければ空 |
| `readChunk`・`tailDigest` | 最後の改行までを返し、返したバイト列が元のファイルの同じ範囲と同じ。`tailDigest` が元のファイルの直前の 4 KB の値と合う | 改行がちょうど末尾。256 KB ちょうど。256 KB を超える 1 行が 256 KB ずつに切れ、つなぐと元の行と同じ。UTF-8 の文字の途中で切れる。`offset` が 4,096 より小さい | 改行が無く 256 KB に満たなければ `null`。ファイルが短くなれば `shrunk`。消えたか置き換わったファイルで、`run` が「欠落範囲」のマーカーを送り世代を進める |
| `nextSend` | 60 秒でハートビート、新しいバイト列があれば `chunk`。送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す。`wake` の後は 2 秒で送る。前のハートビートから 60 秒たっていなくても、新しいセッションファイルを見つけたら次の要求が `heartbeat` になる | 間隔が 2 秒・15 秒・60 秒のそれぞれでちょうどの時刻・59 秒と 60 秒。たまった分を 2 秒ずつ続けて送る。`wake` の直後でも前の要求から 2 秒は待つ。`connect` も 2 秒の間を空ける | 間隔が過ぎる前は `wait` |
| `sendSigned` | 応答の nonce と token と `next_offset` と `request_interval_seconds` と `socket_url` を状態へ書く。2 秒より短い値と読めない値は 2 秒 | `offset_gap` の後に `expected_offset` から読み直す。`log_changed` の後に世代を進めて 0 から送る | つながらない・5xx で位置が進まない。`machine_suspended` などで終了コード 3 |
| `connectWake` | 偽の WebSocket API につながり、`wake` で `onWake` が呼ばれる。つなぐ要求が送る時刻のファイルに入る | 9 分ごとに ping を送る | 切れると待ってつなぎ直す。401 の後は次の HTTP の応答を待つ |
| `runCommand` | 役割が `organizer` と `conductor` のセッションファイルが指す会話ログを読み、送ったバイト列が会話ログと同じ。偽の収集コンテナの開発コンテナの分も、同じ回の要求に `container_id` を付けて載る | セッションファイルが無いとき `no_organizer` を送る。WebSocket がつながらない間は 15 秒を上限にする。偽の収集コンテナが失敗した回の後も、ホストの分は送られ、次の回に開発コンテナの分が同じ位置から送られる | セッションファイルのパスが範囲の外なら開かない。共有ディレクトリと会話ログに書かない |

## 端末キーの保管庫

満たす決定: 決定 2・9、受け入れ条件 6・8

分け方の理由: 保管庫ごとの違いを `keystore.ts` の 1 か所に閉じ込め、ほかの部分は署名器（バイト列を受けて 64 バイトの署名を返す関数）だけを見る。どの保管庫も子プロセスで呼び、ネイティブの addon を使わない（決定 9）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `detectKeyStore` | `apps/nd-runtime/src/keystore.ts` | 新設 | `(platform: NodeJS.Platform, probe: KeyStoreProbe) => Promise<"secure_enclave" \| "tpm" \| "file">` | macOS で Apple Silicon かつヘルパーをビルドできれば `secure_enclave`、Linux で WSL2 でなく `/dev/tpmrm0` を読み書きでき `openssl` の `tpm2` のプロバイダが読み込めれば `tpm`、ほかは `file` を返す |
| `buildHelper` | 同上 | 新設 | `(dir: string, source: string) => Promise<string \| null>` | Swift のソースを状態ディレクトリへ書き、`swiftc` でビルドし、実行ファイルのパスを返す。`swiftc` が無いかビルドに失敗すれば `null` |
| `createDeviceKey` | 同上 | 新設 | `(store: KeyStoreKind, dir: string) => Promise<JWK>` | 保管庫ごとに P-256 のキーを作り、公開鍵の JWK を返す。`secure_enclave` はヘルパーの `create`（包まれたキーを 0600 のファイルへ）、`tpm` は `openssl genpkey -provider tpm2`（TPM のキーのファイルを 0600 で）、`file` は WebCrypto で作った秘密鍵を JWK で 0600 のファイルへ |
| `loadSigner` | 同上 | 新設 | `(store: KeyStoreKind, dir: string) => (data: Uint8Array) => Promise<Uint8Array>` | 保管庫ごとの署名器を返す。どの署名器も、受けたバイト列（JWS の署名入力）の SHA-256 に P-256 の ECDSA で署名する（ES256）。`secure_enclave` はヘルパーの `sign`（`signature(for:)` が SHA-256 を掛け、r と s の 64 バイトを返す）。`tpm` は、nd ランタイムが受けたバイト列の SHA-256（32 バイト）を求め、それを `openssl pkeyutl -provider tpm2 -provider default -sign -pkeyopt digest:sha256` の入力に渡し、返った DER を `derToRaw` で直す。`file` は WebCrypto の ECDSA（`{ name: "ECDSA", hash: "SHA-256" }`） |
| `derToRaw` | 同上 | 新設 | `(der: Uint8Array) => Uint8Array` | ECDSA の DER の署名を r と s を 32 バイトずつ並べた 64 バイトに直す |

`openssl pkeyutl -sign` は、ECDSA の入力を要約値として扱い、自分では SHA-256 を掛けない。JWS の署名入力をそのまま渡すと、ES256 の署名にならない（OpenSSL の版によって、先頭を切り詰めて署名するか、入力の長さで失敗する）。そのため `tpm` の署名器は、SHA-256 を nd ランタイムが求めてから渡す。偽の実行ファイルを使う単体テストではこの誤りを見つけられないので、TPM を使える Linux の実機で作った proof を `verifyDpopRequest` が通すことを、完了判定の手動の確認で見る（実装計画の完了の定義）

Swift のヘルパー（`helpers/se-helper.swift`）は、標準入出力だけで話す 3 つのサブコマンドを持つ。`create` は `SecureEnclave.P256.Signing.PrivateKey` を `AfterFirstUnlockThisDeviceOnly` のアクセス制御で作り、包まれたキー（`dataRepresentation`）を指定のファイルへ 0600 で書き、公開鍵を出す。`public` は包まれたキーから公開鍵を出す。`sign` は標準入力のバイト列に署名し、`rawRepresentation`（64 バイト）を出す。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `buildHelper` | `swiftc` が無い・ビルドの失敗 | Xcode のコマンドラインツールが無い | 子プロセスの終了コード | 既定値で続ける（`null`。保管庫は `file`） | `init` が「Secure Enclave を使えないので、端末キーをファイルに置きます」と理由を出す | ツールを入れて `init --new-key` から登録し直せば保管庫を使える |
| `createDeviceKey` | 保管庫でキーを作れない | ヘルパーの署名の条件・TPM の権限 | 子プロセスの終了コード | 既定値で続ける（`file` で作り直す） | 同上 | 同上 |
| `loadSigner` の署名器 | 署名できない | 画面のロックの前の起動・TPM の障害・キーのファイルが消えた | 子プロセスの終了コード | 呼び出し元へ投げる | `run` のログに「端末キーで署名できません」。終了コード 1（常駐サービスが起こし直す） | ログインの後か障害の後に自動で戻る。キーが消えていれば登録し直す |

### 単体テストの観点

`apps/nd-runtime/test/keystore.test.ts` に置く。子プロセスは偽の実行ファイルで差し替え、Secure Enclave と TPM の実機での動きは完了判定の手動の確認で見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `detectKeyStore` | macOS の Apple Silicon でヘルパーがあれば `secure_enclave`、Linux で `/dev/tpmrm0` と `tpm2` のプロバイダがあれば `tpm` | WSL2 は TPM の有無を見ずに `file` | Intel の Mac・`swiftc` が無い・TPM の権限が無いと `file` |
| `createDeviceKey`・`loadSigner` | `file` の署名器で作った proof を `verifyDpopRequest` が通す。キーのファイルが 0600。`tpm` の署名器が偽の `openssl` に渡す入力が、署名入力の SHA-256 の 32 バイトで、引数に `-pkeyopt digest:sha256` がある（偽の `openssl` は渡された 32 バイトにテスト用の鍵で署名した DER を返し、その proof を `verifyDpopRequest` が通す） | — | 偽のヘルパーが失敗すると投げる |
| `derToRaw` | 既知の DER の署名が r と s の 64 バイトになる | r か s の先頭が 0 で 31 バイト・符号の 0 で 33 バイト | 形の違う DER で投げる |

## 会話ログのパーサー

満たす決定: 決定 4・10、受け入れ条件 3・4・7

分け方の理由: Claude Code の会話ログの形式を読むのは、この 1 つのモジュールだけにする（決定 4）。フロントエンドの部品は、このモジュールの出す表示単位だけを読み、会話ログの行の形を知らない。チャンクは行の途中や UTF-8 の文字の途中で切れることがあるので、会話ログの ID ごとにバイト列のままつなぎ、改行までそろってから 1 行として UTF-8 で読む（決定 10）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `appendChunk` | `apps/web/src/transcript/read-chunk.ts` | 新設 | `(buffer: LineBuffer, chunk: { fileId: string; body: Uint8Array }) => { buffer: LineBuffer; lines: readonly string[] }` | 会話ログの ID ごとの残りのバイト列にチャンクを足し、改行までそろった行を UTF-8 で読んで返し、残りを次へ持ち越す |
| `toDisplayUnits` | 同上 | 新設 | `(line: string) => readonly DisplayUnit[]` | 1 行を JSON として読み、知っている形なら表示単位（`human`・`assistant_text`・`tool_call`・`tool_result`・`thinking`・`other`）の並びへ写し、知らない形か読めない行は `{ kind: "raw", text: line }` の 1 つにする |
| `lastHumanUtterance` | 同上 | 新設 | `(units: readonly DisplayUnit[]) => string \| null` | 表示単位の並びから最後の人の発言の文を返す（R2 の行の名前に使う） |

- `toDisplayUnits`
  - 事後条件: どの単位の文も、元の行の中の値をそのまま持つ（切り詰め・置き換えをしない）。`raw` の文は元の行と同じ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `toDisplayUnits` | JSON として読めない | 会話ログの破損・形式の変化 | `JSON.parse` | 既定値で続ける（`raw`） | 行の文がそのまま出る | 無し |
| `toDisplayUnits` | 知らない形 | Claude Code の形の変化 | 形の照合 | 既定値で続ける（`raw`） | 同上 | 読み手を直す |
| `appendChunk` | 改行がまだ来ない | 長い行の途中のチャンク | 残りのバイト列 | 既定値で続ける（持ち越す） | 次のチャンクが来るまでその行は出ない | 無し |

### 単体テストの観点

`apps/web/test/transcript.test.ts` に置く。見本の行は作り物の値で書く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `appendChunk` | 3 行のチャンクから 3 行が出る | 1 行が 3 つのチャンクに分かれ、UTF-8 の文字の途中で切れても、つないだ 1 行が元の行と同じ。会話ログの ID が違うチャンクは別々につなぐ | — |
| `toDisplayUnits` | 人の発言・AI の応答・ツールの呼び出しと結果・思考の見本が、それぞれの単位になり、文が元の値と同じ | 秘密の形の文字列を含む行が、そのまま出る | 知らない `type` と壊れた JSON が `raw` で元の行のまま出る |
| `lastHumanUtterance` | 最後の人の発言を返す | 人の発言が無ければ `null` | — |

## 画面

満たす決定: 決定 4・5・6・10・11・13、受け入れ条件 1・3・4・5・9

分け方の理由: R17 の会話の流れは、R15 の `Conversation` から流れの部分を `ConversationFlow` として切り出して使う。2 秒ごとの読み出しは、フォアグラウンドにある間だけ動かす `useForegroundPolling` に分け、R2 のセクションと R17 から使う。登録と登録解除は R14（`me.tsx`）の「手元のマシン」のセクションに置き、R11（`execution.tsx`）からは手元のマシンの一覧（ダミー）を外す（remote.md の決定 218）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ConversationFlow` | `apps/web/src/screens/conversation.tsx` | 新設 | `(props: { rows: readonly FlowRow[]; now: number }) => JSX.Element` | 会話の項目を書いた順に並べる。畳める項目を畳んで出す |
| `Conversation` | 同上 | 変更 | 変えない | 責務を移す: 会話の流れの描画を `ConversationFlow` に任せ、送る操作・取り下げる操作と入力欄だけを持つ |
| `LocalSession` | `apps/web/src/screens/local-session.tsx` | 新設 | `(props: { client: RouteClient<"R17">; io: ScreenIo; machineId: string; containerId: string; sessionId: string }) => JSX.Element` | R17。見出しにマシンの名前と「ホスト」かコンテナの ID を出す。役割が `conductor` なら「レーンの会話は読むだけです」を出す。端末のキャッシュを先に出し、2 秒ごとに `local_messages.list` を読み、チャンクを `appendChunk`・`toDisplayUnits` で写して足す。「欠落範囲」のマーカーは「この間の会話は手元に残っていません」の 1 行として出す。「最後に受けた時刻」と、マシンのハートビートが途絶えたときの「つながっていません」と、その表示が手元の Claude Code が止まったことを示さない旨を出す |
| `useForegroundPolling` | 同上 | 新設 | `(read: () => Promise<void>, intervalMs: number) => { lastReadAt: number \| null; online: boolean }` | `document.visibilityState` が `visible` の間だけ間隔ごとに読む。`visibilitychange` で `hidden` になったらタイマーを止め、`visible` に戻ったらすぐ 1 回読んでから間隔の読み出しを再開する。マウントのときに `visible` ならすぐ 1 回読む。ウィンドウのフォーカス（`focus`・`blur`）は見ない（設計書の決定 11） |
| `LocalMachinesSection` | `apps/web/src/screens/organizers.tsx` | 新設 | `(props: { client: RouteClient<"R2">; io: ScreenIo }) => JSX.Element` | R2 の「手元のマシン」のセクション。マシン → コンテナ → オーガナイザーとレーン、の 3 段で出す。自分のマシンごとの見出し（オンラインかを示す点）の下に、`local_sessions.list` の行をコンテナの ID でまとめた段（`host` は「ホスト」を先に、ほかはコンテナの ID の順）を置き、段ごとにオーガナイザーの行を先に、レーンの行を後に出す（役割のバッジで見分ける）。会話の行が残らないコンテナの段は出さない。コンテナの段には、コンテナの区別が表示のためのものだという注記を出す。マシンの `collector_state` が `not_running`・`docker_unavailable` なら、マシンの見出しの下に「コンテナの中の会話を集められません」を出す。行の名前はラッパーの名前、無ければ端末のキャッシュのチャンクから `lastHumanUtterance` で出した文、それも無ければ起動の時刻 |
| `LocalMachinesSettings` | `apps/web/src/screens/me.tsx` | 新設 | `(props: { client: RouteClient<"R14">; io: ScreenIo }) => JSX.Element` | R14 の「手元のマシン」のセクション。自分のマシンの一覧（名前・点・最後のハートビート・キーの保存先・収集コンテナの状態・集めているコンテナの一覧（`local_sessions.list` をコンテナの ID でまとめ、最後に受けた時刻を添える））・登録のダイアログを開くボタン・登録解除の確認を出す。キーの保存先が `file` なら理由の候補を添える |
| `RegisterMachineDialog` | 同上 | 新設 | `(props: { client: RouteClient<"R14">; downloads: readonly Download[]; onClose: () => void }) => JSX.Element` | 登録の 3 ステップ（中身は設計書の「入出力のコントラクト」の画面の表の R14 の行）を順に出し、token を 1 度だけ出す。手順 (3) の後に、開発コンテナを使う人向けに、収集コンテナを起こすコマンドと、開発コンテナの定義に足す数行と、設置の手順（`packages/contracts/data/nd-relay-container-setup.sh` の中身。手で写さず読み込む）を出す |
| 手元のマシンの一覧の部品 | `apps/web/src/screens/execution.tsx` | 変更 | — | 外す（`machines.*` を R11 の操作から外す） |

- `RegisterMachineDialog`
  - 事後条件: ダイアログを閉じたら、token を画面の状態から消している。token を端末のキャッシュ（ブラウザの IndexedDB）と localStorage に書かない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `LocalSession` | 読み出しが 404 | 登録解除・本人でない | 応答 | 止める（読み出しを止める） | 「見つかりません」 | 無し |
| `LocalSession` | つながらない | フロントエンドの端末の回線 | `useForegroundPolling` | 再試行（次の間隔） | 端末のキャッシュの分と最後に読んだ時刻 | 自動 |
| `RegisterMachineDialog` | 配布物の値が無い | スタックが配布物を置いていない | `machine_downloads.list` の応答 | 止める（手順 (1) を出さない） | 「nd ランタイムのファイルを用意できていません」 | 反映の後に開き直す |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| R17 の行 | 定数 | `apps/web/src/routes/route-table.ts` | `["R17", "/m/:machineId/c/:containerId/sessions/:sessionId", "main", "localSession", true, "organizers"]` |
| 写しの種類 | 定数 | `apps/web/src/offline/snapshot-kinds.ts` | `local-sessions`（`machines.list`・`local_sessions.list`）、`local-messages`（`local_messages.list`、上限 200 チャンク） |
| 読み出しの間隔 | 定数 | `local-session.tsx` | 2,000 ミリ秒（remote.md の決定 205） |
| ルートごとの操作 | 生成物 | `route-operations.generated.ts` | R14 に `machines.list`・`machines.create`・`machines.delete`・`machine_downloads.list`・`local_sessions.list`、R2 に `machines.list`・`local_sessions.list`、R17 に `local_sessions.list`・`local_messages.list`。R11 から `machines.*` を外す |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `ConversationFlow` | `Conversation`（`apps/web/src/screens/conversation.tsx`） | ファイルを読んだ | 流れの描画を切り出して使う |
| `useForegroundPolling` | `useVisibleReload`（`apps/web/src/screens/shared/visible-reload.ts`） | ファイルを読んだ | 使わない。`useVisibleReload` はそろえ方の間隔のタイマーの中で `visibilityState` を見るだけで、`visible` に戻ったときにすぐ読まず、隠れている間もタイマーが動く。`useForegroundPolling` は `visibilitychange` を受けて止め・再開する |
| `LocalSession`・`LocalMachinesSection` | 端末のキャッシュ（`apps/web/src/offline/cache-store.ts`）と `read-state.tsx` | `ls apps/web/src/offline`・`ls apps/web/src/screens/shared` | 使う（写しの種類を足すだけ） |
| `LocalMachinesSettings`・`RegisterMachineDialog` | `execution.tsx` の今の手元のマシンの一覧の状態の表示（`MACHINE_STATES`）・`settings-parts.tsx`・`form.ts` | `ls apps/web/src/screens`・`ls apps/web/src/screens/shared`・`execution.tsx` を読んだ | 状態の表示は `execution.tsx` から `me.tsx` へ移して使う。ほかは使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ConversationFlow` | 書いた順に並ぶ。畳んだ項目を開くと会話ログのとおりに出る | — | — |
| `useForegroundPolling` | `visible` の間は 2 秒ごとに読む。マウントのときに `visible` ならすぐ 1 回読む | `visibilitychange` で `hidden` にすると、その後の間隔で読まない（フェイクのタイマーで 10 秒進めても 0 回）。`visible` に戻すと、間隔を待たずにすぐ 1 回読み、その後 2 秒ごとに戻る。マウントのときに `hidden` なら読まない。`blur` だけでは止まらない | 読み出しの失敗で止まらない。アンマウントでタイマーとリスナーを外す |
| `LocalSession`（e2e `apps/web/e2e/local-machines.spec.ts`） | 開いている間に足したチャンクが、再読み込みなしで末尾に出る | 50 チャンクを超える分がカーソルで続けて出る。複数のチャンクに分かれた 1 行が 1 行で出る | 登録を解除した後は「見つかりません」。ハートビートが途絶えたマシンで「つながっていません」と添え書きが出る |
| `LocalMachinesSettings`・`RegisterMachineDialog`（`apps/web/test/me-screen.test.tsx`） | 3 つの手順が順に出る。開発コンテナ向けの手順に、収集コンテナのコマンドと設置の手順の中身が出る。閉じると token が消える。一覧にキーの保存先と、集めているコンテナの ID と最後に受けた時刻が出る | キーの保存先が `file` で理由の候補が出る。収集コンテナの状態が `not_running` で文言が出る | 配布物の値が無いと手順 (1) を出さない |
| `LocalMachinesSection` | 自分のマシンの下に「ホスト」と 2 つのコンテナの段が出て、段ごとにオーガナイザーとレーンの行が出る。行から R17（経路にコンテナの ID）を開く。名前がラッパーの名前、無ければ最後の人の発言 | 自分のマシンが無ければセクションを出さない。別のコンテナの同じ名前のラッパーが別の行で出る。会話の行が無いコンテナの段は出ない | 収集コンテナが `docker_unavailable` で文言が出る |
| ルートの表（`apps/web/test/route-table.test.ts`・`apps/web/e2e/routes.spec.ts`） | 17 本を前提にし、生成物と一致する | — | 本数が食い違うと落ちる |

## スタック

満たす決定: 決定 1・3・5・7・10・11

分け方の理由: 表は今の `ServiceTable` が `TABLES` の定義から作るので、`tables.ts` に `local` を足せば `app-stack.ts` は 1 行を足すだけになる。暗号化のキーだけは表の定義に持たず、`ServiceTable` の任意の引数で受ける。KMS のキー・WebSocket API・定期ジョブ・配布物は、`AppStack` のコンストラクターが長いので private のメソッドに分ける（今の `addGithubIdpFunction` に倣う）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ndRuntimeDownloadName` | `infra/lib/naming.ts` | 新設 | `(sha256Hex: string) => string` | `downloads/nd-runtime-<SHA-256 の先頭 12 字>.mjs` を返す |
| `ServiceTable` のコンストラクター | `infra/lib/service-table.ts` | 変更 | 変えない（`ServiceTableProps` に任意の `encryptionKey` を足す） | 責務を足す: `encryptionKey` があれば、表の暗号化をそのキーのカスタマーマネージドキーにする |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | 変えない（`AppStackProps` に任意の `ndRuntimeBundlePath` を足す） | 責務を足す: 表 `local`（専用の KMS のキー）・エンドポイント `machine` の経路（JWT の認可なし）・WebSocket API・定期ジョブ・配布物 |
| `addLocalKey` | 同上 | 新設 | `(props: { names: Names }) => IKey` | 表 `local` を暗号化する KMS のキーを作る。キーの自動の入れ替えを有効にし、スタックを消してもキーを残す。使えるのは表を読み書きする関数のロールだけにする |
| `addMachineSocket` | 同上 | 新設 | `(props: { names: Names; table: ServiceTable; apiFunction: IFunction }) => { url: string; managementEndpoint: string }` | WebSocket API とステージを作り、`$connect` と `$default` を `machine-socket-fn` の関数へつなぐ。API の関数に接続を管理する権限（`execute-api:ManageConnections`）を与え、両方の関数に `MACHINE_SOCKET_URL`・`MACHINE_SOCKET_ENDPOINT` を渡す |
| `addLocalPurgeSchedule` | 同上 | 新設 | `(props: { table: ServiceTable; names: Names }) => NodejsFunction` | 定期ジョブの関数と、EventBridge Scheduler の 10 分ごとのスケジュールを作る |
| `addNdRuntimeDownload` | 同上 | 新設 | `(props: { bucket: IBucket; distribution: IDistribution; bundlePath: string }) => { url: string; sha256: string }` | バンドルしたファイルの SHA-256 を合成のときに求め、`/downloads/` へ置き、URL と値を返す |

- `addNdRuntimeDownload`
  - 事前条件: `npm run build:web` の前段で `apps/nd-runtime/dist/nd-runtime.mjs` ができている。そのために、`package.json` の `build:web` に `npm run build -w apps/nd-runtime` を前置きする
  - 副作用: 合成のときにファイルを読む。置き場所は画面の配信のバケットで、`prune: false` のまま古いファイルを残す

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `addNdRuntimeDownload` | バンドルしたファイルが無い | nd ランタイムをバンドルしていない | 合成 | 止める（合成で投げる） | `npm run nd-setup -- diff` と準備のステージが失敗する | `npm run build:web` を打ってやり直す |

`addLocalKey`・`addMachineSocket`・`addLocalPurgeSchedule` は、合成の時に失敗する入力を持たない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `addLocalPurgeSchedule` | `aws-cdk-lib/aws-scheduler` の `Schedule`・`ScheduleExpression.rate` と `aws-scheduler-targets` の `LambdaInvoke` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 2.277.0 で安定版であることを実装で型から確かめる） |
| `addMachineSocket` | `aws-cdk-lib/aws-apigatewayv2` の `WebSocketApi`・`WebSocketStage` と `aws-apigatewayv2-integrations` の `WebSocketLambdaIntegration` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 実装で型から確かめる）。名前は AGENTS.md の決まりのとおり実際の値をリポジトリに書かない |
| `addLocalKey`・`ServiceTable` | `aws-kms` の `Key` と `aws-dynamodb` の `TableEncryptionV2.customerManagedKey` | 同上 | 使う |
| `addNdRuntimeDownload` | `BucketDeployment`・`Source.asset`（今の `WebDeployment`） | `infra/lib/app-stack.ts` を読んだ | 使う。`destinationKeyPrefix` で `downloads/` に置く |
| `ndRuntimeDownloadName` | `naming.ts` の名前の関数 | ファイルを読んだ | 同じ形で足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `AppStack`（`infra/test/app-stack.test.ts`） | 表 `local` が TTL とインデックス `purge-pending` とカスタマーマネージドキーの暗号化を持つ。WebSocket API が `$connect` と `$default` を持ち、API の関数が接続を管理する権限を持つ。API の関数が `LOCAL_TABLE`・`MACHINE_SOCKET_URL`・`MACHINE_SOCKET_ENDPOINT`・`ND_RUNTIME_DOWNLOAD_URL`・`ND_RUNTIME_SHA256` を持つ。本文の S3 の保存先が無い | — | — |
| `ServiceTable` | `encryptionKey` を渡すとカスタマーマネージドキーになり、渡さなければ今のまま | — | — |
| `ApiRoutes`（`infra/test/api-routes.test.ts`） | エンドポイント `machine` の 2 経路が JWT の認可を持たずに作られる | — | 知らないエンドポイントで投げる |
| `addLocalPurgeSchedule`（`infra/test/scheduled.test.ts`） | rate 10 分のスケジュールが定期ジョブの関数を指す | — | — |
| `addNdRuntimeDownload` | 置き場の名前が SHA-256 の先頭 12 字を持つ | — | ファイルが無いと合成で投げる |
