# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする詳細設計（#399）

元の設計書は [issue-399-design.md](./issue-399-design.md)、要求は [issue-399-requirements.md](./issue-399-requirements.md) にある。受け入れ条件の番号は要求仕様書のもの、決定 1〜9 は設計書のもの、決定 200〜214 と不変条件 I30〜I35 は [remote.md](../docs/design/remote.md) のものである。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。

新設する関数は 61 個、シグネチャか責務を変える既存の関数は 5 個ある。新設する関数が 2 つ以上あるときは詳細設計を設計書と別のファイルにする決まりなので、この文書を設計書から分けた。

R2・R14・R17 の画面の番号と、ラッパー・手元の会話などの言葉の意味は、設計書の「今の姿」の用語の表と「入出力のコントラクト」の画面の表にある。

この詳細設計では、設計書の構成要素を関数まで下ろすために、設計書の「設計の結果」に次の 11 個のファイルを足した。決定は変えていない。

| 足したファイル | 足した理由 |
| --- | --- |
| `packages/contracts/src/rows/users.ts` | 委任の行に「自分の手元のマシン」の印の列を足す（決定 6） |
| `packages/core/src/db.ts` | 表の用途の並び（`TABLE_PURPOSES`）を `packages/contracts/src/tables.ts` と別に持っているため、`local` を両方に足す（決定 3） |
| `packages/core/src/audit.ts` | 操作の記録の入口の型に `bridge` を足す（非機能のセキュリティの行） |
| `packages/core/src/auth/authenticate.ts` | 委任の主体の範囲に印を写す（決定 6） |
| `packages/core/src/authorize.ts` | 範囲が空の委任を、手元の会話の 3 つの読み出しの外で拒む（決定 6 の「範囲が空の委任の扱い」） |
| `packages/core/test/authorize.test.ts` | 上の判定の単体テスト（テスト設計の「5・I30（範囲が空の委任）」の行） |
| `apps/web/src/screens/conversation.tsx` | R15 の会話の流れを、入力欄から切り離して R17 でも使う（設計書の画面の表の R17 の行） |
| `apps/web/src/offline/snapshot-kinds.ts` | R2 の区画と R17 の会話を端末のキャッシュに置く（設計書の構成要素の「画面」の行） |
| `apps/web/test/route-table.test.ts` | ルートの本数の前提を 16 本から 17 本にする（テスト設計の 9 の行） |
| `package.json` | 画面のビルドの前にブリッジを束ねる（決定 5） |
| `infra/test/scheduled.test.ts`（新設） | 定期ジョブのスケジュールの合成のテスト（決定 7） |

## モジュールマップ

触るファイルだけを並べる（`*` は新設）。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

```text
packages/contracts/
  src/operation.ts                 # 受け口の型 Endpoint に bridge を足す
  src/ids.ts  src/tokens.ts        # ID の頭 brg、token の形 ndfb_
  src/tables.ts                    # 表 local と、その行の種類
  src/rows/local.ts *              # db-local の 6 種類の行の形とキー
  src/rows/users.ts                # 委任の行の印 scope_local_machines
  src/operations/local.ts *        # 手元の会話の 5 操作
  src/operations/bridge-endpoint.ts *  # ブリッジの 2 ルートと、その入出力の形
  src/operations/delegations.ts  src/operations/index.ts
  data/secret-shapes.json  data/ndf-contract-use.json
packages/core/
  src/redact.ts                    # 文の伏せ字 redactText を足す
  src/auth/dpop.ts *               # proof を作る・要求を照合する
  src/auth/authenticate.ts  src/authorize.ts  src/audit.ts  src/db.ts
apps/api/src/
  modules/local/ *  index.ts  visibility.ts  machines.ts  reads.ts
                    bridge-auth.ts  bridge-routes.ts  accept.ts  rows.ts
  entries/api-fn.ts                # /v1/bridge/ を手元の会話のモジュールへ渡す
  entries/scheduled-fn.ts *        # 定期ジョブ
apps/bridge/ *  src/main.ts  src/config.ts  src/keys.ts  src/register.ts
                src/run.ts  src/client.ts  src/ndf.ts  src/convert.ts
                scripts/bundle.ts
apps/web/
  scripts/build-route-operations.ts
  src/routes/route-table.ts  src/routes/router.tsx  src/app/compose.ts
  src/screens/organizers.tsx  src/screens/me.tsx  src/screens/conversation.tsx
  src/screens/local-session.tsx *
  src/offline/snapshot-kinds.ts  src/i18n/ja.json  src/i18n/en.json
infra/lib/
  api-routes.ts  app-stack.ts  naming.ts
```

依存の向き: `packages/core` は `packages/contracts` だけに依存し、jose を足す（決定 2）。`apps/api`・`apps/bridge`・`apps/web` は `core` と `contracts` に依存し、互いには依存しない。ブリッジは API のコードを読まず、HTTP の形だけを `contracts` の `bridge-endpoint.ts` から読む。`apps/api/src/modules/local/` は、ほかの `modules/` を読まない。利用者の ID と委任の範囲は、認証が作る主体（`Principal`）から受ける（remote.md の「コンテキスト」の顧客と供給者の関係）。`infra` は `contracts` の表と経路の生成物を読み、`apps/bridge` の束ねた結果のファイルを合成のときに読む。循環は無い。

分け方の理由:

- DPoP の照合を `core` に置くのは決定 2 による。ブリッジ（proof を作る）と API（照合する）と、後の #7 が同じ関数を使う
- ブリッジの要求は、利用者向けの振り分け（`dispatch`）を通さない。`api-fn.ts` で経路の頭が `/v1/bridge/` の要求を、手元の会話のモジュールの `createBridgeHandler` へ渡す。理由は 3 つある。`dispatch` の認証の入力（`InboundRequest`）は本文のバイト列・メソッド・URL・要求の nonce のヘッダを持たない。応答には DPoP-Nonce のヘッダが要る。応答の本文は要素の配列ではない。#7 の受け口 `machine` は形だけで、まだ `dispatch` に DPoP の経路が無いので、この課題で `dispatch` を変えると #7 の設計を先取りする（決定 1 の「関数は今の API の関数と同じものを使う」は守る）
- 手元の会話のモジュールは、利用者向けの操作（`machines.ts`・`reads.ts`）とブリッジのルート（`bridge-auth.ts`・`bridge-routes.ts`・`accept.ts`）をファイルで分ける。I30 の判定（`visibility.ts`）と行の読み書き（`rows.ts`）は両方から使う

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/operation.ts` | 変更 | 受け口の型に `bridge` を足す | — | `operation` | 型 `Endpoint`（変更） |
| `packages/contracts/src/ids.ts` | 変更 | ID の頭に `brg` を足す | — | `ids` | 定数 `ID_KINDS`（変更） |
| `packages/contracts/src/tokens.ts` | 変更 | ブリッジの token の形を足す | `ids.ts` | `tokens` | 値 `bridgeToken`（新設） |
| `packages/contracts/src/tables.ts` | 変更 | 表 `local` と疎な索引 `purge-pending` を足す | `rows/local.ts` | `tables` | 定数 `TABLE_PURPOSES`・`TABLES`（変更） |
| `packages/contracts/src/rows/local.ts` | 新設 | `db-local` の行の形とキー | `row-codec.ts`・`ids.ts` | `rows/local` | `bridgeKey`・`bridgeOwnerKey`・`localSessionKey`・`localMessageKey`・`sourceMarkKey`・`readMarkKey`（新設） |
| `packages/contracts/src/rows/users.ts` | 変更 | 委任の行に印を足し、範囲の並びの `.min(1)` を印のあるときだけ外す | — | `rows/users` | 値 `delegationRow`（変更） |
| `packages/contracts/src/operations/local.ts` | 新設 | 手元の会話の 5 操作の行 | `marks.ts`・`paging.ts` | `operations/local` | 定数 `LOCAL_OPERATIONS`・`LOCAL_READ_OPERATIONS`（新設） |
| `packages/contracts/src/operations/bridge-endpoint.ts` | 新設 | ブリッジの 2 ルートの行と、要求と応答の形 | `marks.ts` | `operations/bridge-endpoint` | 定数 `BRIDGE_ENDPOINT_OPERATIONS`、値 `heartbeatRequest`・`heartbeatResponse`・`messagesRequest`・`messagesResponse`（新設） |
| `packages/contracts/src/operations/delegations.ts` | 変更 | 委任の一覧の行と発行の入力欄に印を足す | — | `operations/delegations` | 値 `delegationRow`・`CREATE_FIELDS`（変更） |
| `packages/contracts/src/operations/index.ts` | 変更 | 操作の表に 7 行を足す | `local.ts`・`bridge-endpoint.ts` | `operations` | 定数 `OPERATIONS`（変更） |
| `packages/contracts/data/secret-shapes.json` | 変更 | 秘密の形を 5 つ足す | — | — | — |
| `packages/contracts/data/ndf-contract-use.json` | 変更 | ブリッジが使う NDF のコマンドを足す | — | — | — |
| `packages/core/src/redact.ts` | 変更 | 文の中の当たった部分だけを替える | `contracts/data` | `redact` | `redactText`（新設） |
| `packages/core/src/auth/dpop.ts` | 新設 | proof を作り、要求を判定の表の順に照合する | jose・`clock.ts` | `auth/dpop` | `createDpopProof`・`verifyDpopRequest`・`bodyDigest`（新設） |
| `packages/core/src/auth/authenticate.ts` | 変更 | 委任の主体の範囲に印を写す | — | `auth/authenticate` | 型 `DelegationRecord`・`Principal`（変更） |
| `packages/core/src/authorize.ts` | 変更 | 範囲が空の委任を 3 つの読み出しの外で拒む | `contracts/operations` | `authorize` | `requestReject`（変更） |
| `packages/core/src/audit.ts` | 変更 | 入口に `bridge` を足す | — | `audit` | 型 `AuditChannel`（変更） |
| `packages/core/src/db.ts` | 変更 | 表の用途に `local` を足す | — | `db` | 定数 `TABLE_PURPOSES`（変更） |
| `apps/api/src/modules/local/index.ts` | 新設 | 5 操作のハンドラーとブリッジの入口を組む | 同じ階層の各ファイル | `local` | `createLocalHandlers`・`createBridgeHandler`・`localTargetOf`（新設） |
| `apps/api/src/modules/local/visibility.ts` | 新設 | I30 の判定 | `core/auth` | `local/visibility` | `localReadAllowed`（新設） |
| `apps/api/src/modules/local/machines.ts` | 新設 | 登録・一覧・外す | `rows.ts`・`visibility.ts` | `local/machines` | `localMachinesListHandler`・`localMachinesCreateHandler`・`localMachinesDeleteHandler`・`bridgeStateOf`（新設） |
| `apps/api/src/modules/local/reads.ts` | 新設 | 会話の一覧・項目の読み出しと、画面で読んだ時刻 | `rows.ts`・`visibility.ts` | `local/reads` | `localSessionsListHandler`・`localMessagesListHandler`・`touchReadMark`（新設） |
| `apps/api/src/modules/local/bridge-auth.ts` | 新設 | ブリッジの要求の token と proof の照合と、止める書き込み | `core/auth/dpop` | `local/bridge-auth` | `parseBridgeToken`・`authenticateBridge`・`suspendBridge`（新設） |
| `apps/api/src/modules/local/bridge-routes.ts` | 新設 | 2 つのルートの処理 | `bridge-auth.ts`・`accept.ts` | `local/bridge-routes` | `heartbeatsCreate`・`messagesCreate`・`requestIntervalOf`（新設） |
| `apps/api/src/modules/local/accept.ts` | 新設 | 会話の項目 1 件の受け取りの判定 | `core/redact` | `local/accept` | `acceptMessageItem`（新設） |
| `apps/api/src/modules/local/rows.ts` | 新設 | `db-local` の読み書きの組み立て | `contracts/rows/local` | `local/rows` | `readBridge`・`commitBridgeRequest`・`buildRegister`・`buildRetire`（新設） |
| `apps/api/src/entries/api-fn.ts` | 変更 | ブリッジの経路を手元の会話のモジュールへ渡し、ハンドラーと読み手をつなぐ | `modules/local` | `entries/api-fn` | `createApiHandler`・`defaultApiDeps`（変更） |
| `apps/api/src/entries/scheduled-fn.ts` | 新設 | 定期ジョブの起点と、外したブリッジの分を消す仕事 | `core/db`・`contracts/rows/local` | `entries/scheduled-fn` | `createScheduledHandler`・`purgeRetiredBridges`・`purgeBridge`（新設） |
| `apps/bridge/src/main.ts` | 新設 | サブコマンドの振り分けと終了コード | 同じ階層の各ファイル | `main` | `main`（新設） |
| `apps/bridge/src/config.ts` | 新設 | 設定のディレクトリ・状態のファイル・ロック | `node:fs` | `config` | `configDir`・`readState`・`writeState`・`acquireLock`（新設） |
| `apps/bridge/src/keys.ts` | 新設 | `init`（端末の鍵を作り、フィンガープリントを出す） | jose・`config.ts` | `keys` | `initCommand`（新設） |
| `apps/bridge/src/register.ts` | 新設 | `register`（token を受け、最初のハートビートを送る） | `client.ts` | `register` | `registerCommand`・`readSecretLine`（新設） |
| `apps/bridge/src/run.ts` | 新設 | `run`（前面で動き、送るものを選んで 1 本ずつ送る） | `client.ts`・`ndf.ts`・`convert.ts` | `run` | `runCommand`・`nextSend`・`intervalFrom`（新設） |
| `apps/bridge/src/client.ts` | 新設 | proof を付けた要求を 1 本送り、token と nonce を進める | `core/auth/dpop`・`config.ts` | `client` | `sendSigned`（新設） |
| `apps/bridge/src/ndf.ts` | 新設 | `ndf relay ls`・`ndf relay log` を呼ぶ | `node:child_process` | `ndf` | `listOrganizerWrappers`・`followLog`・`ndfVersion`（新設） |
| `apps/bridge/src/convert.ts` | 新設 | NDF の行を会話の項目へ直し、伏せ字にする | `core/redact` | `convert` | `toMessageItem`（新設） |
| `apps/bridge/scripts/bundle.ts` | 新設 | esbuild で `dist/nd-bridge.mjs` に束ねる | esbuild | — | `bundle`（新設） |
| `apps/web/scripts/build-route-operations.ts` | 変更 | ルートの本数を 17 にする | — | — | 定数 `ROUTE_IDS`（変更） |
| `apps/web/src/routes/route-table.ts` | 変更 | R17 の行を足す | — | `route-table` | 定数 `ROWS`（変更） |
| `apps/web/src/screens/conversation.tsx` | 変更 | 会話の流れを入力欄から切り離す | — | `conversation` | `ConversationFlow`（新設）、`Conversation`（変更。責務の一部を `ConversationFlow` へ移す） |
| `apps/web/src/screens/local-session.tsx` | 新設 | R17 | `conversation.tsx` | `local-session` | `LocalSession`・`useForegroundPolling`（新設） |
| `apps/web/src/screens/organizers.tsx` | 変更 | R2 に「手元のマシン」の区画を足す | — | `organizers` | `LocalMachinesSection`（新設） |
| `apps/web/src/screens/me.tsx` | 変更 | R14 に「手元のマシン」の節と登録のダイアログを足す | — | `me` | `LocalMachinesSettings`・`RegisterBridgeDialog`（新設） |
| `apps/web/src/offline/snapshot-kinds.ts` | 変更 | 写しにする種類を 2 つ足す | — | `snapshot-kinds` | 定数 `SNAPSHOT_KINDS`（変更） |
| `infra/lib/api-routes.ts` | 変更 | 受け口の集まりに `bridge` を足す | — | `api-routes` | 定数 `API_ENDPOINTS`（変更） |
| `infra/lib/naming.ts` | 変更 | 配布物のファイルの名前を作る | — | `naming` | `bridgeDownloadName`（新設） |
| `infra/lib/app-stack.ts` | 変更 | 表・定期ジョブ・経路・配布物を足す | `naming.ts`・`service-table.ts` | `AppStack` | コンストラクター（変更）、`addLocalPurgeSchedule`・`addBridgeDownload`（新設） |

次のファイルは、上の関数を呼ぶ配線・文言・版・文書だけを変える。新設する関数もシグネチャを変える関数も無いため、表に名前を置かない。

- `router.tsx`・`compose.ts`・`ja.json`・`en.json`
- `ndf-pin.json`・`package-lock.json`・`package.json`
- 全体の設計の文書（`docs/design/` の 6 本）

全体の設計の文書へ移す中身と順は remote.md の「全体の文書へのまとめ直し」にある。

## 形の正本

満たす決定: 決定 1・3・4・6・8、受け入れ条件 1〜9

分け方の理由: ブリッジの 2 ルートは操作の表に行として置き、経路の生成物（`routes.json`）とスタックの経路はそこから作る（今の `machine-endpoint.ts` と同じ）。ただし、ブリッジの 2 行（行の作り手 `self`）は操作の表の入力と結果の形を決めないでおき、要求と応答の形は同じファイルの zod の値として別に持つ。ブリッジの要求は `dispatch` を通らず、操作の表の「要素の配列」の決まり（I12）に当てはまらないためである。`LOCAL_READ_OPERATIONS` を `local.ts` に置くのは、`core` の認可（範囲が空の委任の判定）とモジュールの両方が同じ並びを読むためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `bridgeKey` | `packages/contracts/src/rows/local.ts` | 新設 | `(row: BridgeRow) => RowKey` | `BRIDGE#<ブリッジ>` / `BRIDGE` を返す |
| `bridgeOwnerKey` | 同上 | 新設 | `(row: BridgeOwnerRow) => RowKey` | `USER#<利用者>` / `BRIDGE#<ブリッジ>` を返す |
| `localSessionKey` | 同上 | 新設 | `(row: LocalSessionRow) => RowKey` | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>` を返す |
| `localMessageKey` | 同上 | 新設 | `(row: LocalMessageRow) => RowKey` | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>#MSG#<項目の ID>` を返す |
| `sourceMarkKey` | 同上 | 新設 | `(row: SourceMarkRow) => RowKey` | `BRIDGE#<ブリッジ>` / `SESSION#<ラッパーの名前>#SRC#<元の行の ID>` を返す |
| `readMarkKey` | 同上 | 新設 | `(row: ReadMarkRow) => RowKey` | `USER#<利用者>` / `READ` を返す |

操作の表の 7 行は次のとおりにする。「行の作り手」の列の関数（`read`・`human`・`self`）と、その引数の意味は `marks.ts` のとおりである。

| 操作 | 行の作り手 | 結果の形 |
| --- | --- | --- |
| `local_machines.list` | `read(…, ["F26"])` | `ok`・`items`（マシンの行）・`next_cursor`・`download`（`url`・`sha256`）の strict な包み。`okList` は余分なキーを拒むので、包みを `local.ts` に書く。マシンの行は、token の期限を過ぎて `deleted` と導いたときだけ `delete_reason: "expired"` を持つ |
| `local_machines.create` | `human(…, ["F26"], "local_machines.list", IDEMPOTENT)` | `okItem`（`bridge_id`・`token`・`register_command`）。`token` は `onceOnly` にして、冪等の鍵の 2 回目は `null` を返す（委任の発行と同じ） |
| `local_machines.delete` | `human(…, ["F26"], "local_machines.list")` | `okItem`（`bridge_id`・`state: "deleted"`）。理由 `retired`・`compromised` |
| `local_sessions.list` | `read(…, ["F27"])` | `okList`（`bridge_id`・`session_name`・`role`・`cwd_tail`・`wrapper_state`・`last_item_at`） |
| `local_messages.list` | `read(…, ["F27"])` | `okList`（`message_id`・`kind`・`body`・`truncated`・`written_at`）。入力は `bridge_id`・`session_name`・`pageItem`（`cursor` は最後に読んだ項目の ID） |
| `bridge.heartbeats.create` | `self("bridge", …, "write")` | 形は `heartbeatRequest`・`heartbeatResponse` |
| `bridge.messages.create` | `self("bridge", …, "write")` | 形は `messagesRequest`・`messagesResponse` |

操作ごとの理由は `local_machines.create` の 409 `local_machine_limit` の 1 つだけを足す。404 `not_found` と 403 `human_only` は共通の理由である。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| ラッパーの名前を持つキーの関数（`localSessionKey`・`localMessageKey`・`sourceMarkKey`） | ラッパーの名前に `#` が入る | 形の外の値 | `rows/local.ts` の行の形（`session_name` の正規表現） | 呼び出し元へ返す（行の形の検査で投げる） | 無し（受け取りの前に `accept.ts` が `rejected` にする） | 無し |
| 操作の表の読み込み | 経路の重なり・受け口の形の違い | 定義の誤り | `indexOperations`・`splitName` | 止める（モジュールの読み込みで投げる） | `npm run check` が落ちる | 定義を直す |

ラッパーの名前は `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` に限る。ソートキーの区切りの `#` と重ならないようにするためである。NDF のラッパーの名前の決まりはこの形より広いかもしれない（未確認: NDF 11.3.4 の名前の検査を読んでいない）。形に外れたラッパーは、ブリッジが送らずに端末へ名前を変えるよう出す。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `bridgeToken` | 型 | `packages/contracts/src/tokens.ts` | `^ndfb_brg_<UUIDv7>\.[A-Za-z0-9_-]{43}$`（設計書の入出力の表の `ndfb_<ブリッジの ID>.<秘密の部分>`。秘密の部分は委任の token と同じ 43 字） |
| 項目の ID | 型 | `rows/local.ts` | `msg_<UUIDv7>`。下の理由 |
| `LOCAL_READ_OPERATIONS` | 定数 | `packages/contracts/src/operations/local.ts` | `local_machines.list`・`local_sessions.list`・`local_messages.list` |
| 秘密の形の 5 行 | 設定値 | `packages/contracts/data/secret-shapes.json` | `bridge_token`: `ndfb_[A-Za-z0-9_.-]+`、`aws_access_key`: `AKIA[0-9A-Z]{16}`、`anthropic_key`: `sk-ant-[A-Za-z0-9_-]+`、`slack_token`: `xox[abposr]-[A-Za-z0-9-]+`、`secret_assignment`: `(?:token\|secret\|password)=[^\s&"']+` |
| ブリッジの使う NDF の契約 | 設定値 | `packages/contracts/data/ndf-contract-use.json` | `entrypoints` に `relay` の 3 つのインタフェース、`env` に `site: "local"` の行。インタフェースの ID は NDF が契約の一覧に載せる名前に合わせる（未確認: NDF のリリースで決まる。設計書の「未確認のまま残ること」の 2 行目） |

項目の ID は設計書の「データ構造」で ULID としている。この詳細設計では、その性質（書いた時刻の順にソートキーが並ぶ）を、今の ID の作り方 `newId("msg", clock)`（UUIDv7。同じ実行環境の中では単調に増える）で満たす。ULID のライブラリを足さずに済み、会話の項目の ID を R15 の会話の流れと同じ形で扱えるためである。実行環境をまたぐと時計のずれで順が入れ替わりうるが、ブリッジは 1 本ずつ、2 秒以上空けて送る（remote.md の「ブリッジが要求を送る順と数」）。そのため、関数の実行環境の時計のずれ（ミリ秒の桁）では、前の要求の項目より前に並ばない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `bridgeKey`・`bridgeOwnerKey`・`localSessionKey`・`localMessageKey`・`sourceMarkKey`・`readMarkKey` | `rowCodec`・`overwriteRow` と、行ごとのキーの関数（`packages/contracts/src/rows/users.ts` の `delegationKey` など） | ファイルを読んだ | 同じ形で書く。行の形の検査と版の扱いは `rowCodec` を使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `bridgeKey` ほか 5 つ | 見本の行からキーを作り、表の行の種類の `skPattern` に当たる | ラッパーの名前が 64 字 | 名前に `#` を含む行は形の検査で落ちる |
| 操作の表（`packages/contracts/test/local-operations.test.ts`） | 7 行の経路が `/v1/local_machines/list`・`/v1/bridge/heartbeats/create` などになる。見本が形に合う | `local_messages.list` の `limit` が 100 | `create`・`delete` を `read` の委任の種類で引くと `human_only` になる |
| `bridgeToken` | 作り物の ID と秘密で作った値に当たる | 秘密の部分が 43 字 | 42 字・`ndfm_` の頭は当たらない |

## 文の伏せ字

満たす決定: 決定 4、受け入れ条件 7、I34

分け方の理由: 今の `redact` は値の木を丸ごと伏せる関数で、ログと操作の記録が使う。文の伏せ字は役目が違うので、同じファイルに別の関数として足し、秘密の形のデータ（`SECRET_SHAPES`）だけを共にする（決定 4）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `redactText` | `packages/core/src/redact.ts` | 新設 | `(text: string) => { readonly text: string; readonly kinds: readonly string[] }` | 文の中の秘密の形に当たった範囲だけを `[伏せ字: <形の名前>]` に替え、当たった形の名前を重ねずに返す |

- `redactText`
  - 事後条件: 返した `text` を、もう一度 `redactText` に通しても変わらない（ブリッジと API で 2 回掛けるため）。`kinds` は本文を含まない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `redactText` | 秘密の形の正規表現を組めない | データの誤り | モジュールの読み込み | 止める（読み込みで投げる） | `npm run check` が落ちる | データを直す |

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `redactText` | `-----BEGIN … PRIVATE KEY-----` の行があり、対応する `-----END … PRIVATE KEY-----` の行がある | BEGIN の行の頭から END の行の終わりまでを 1 つの当たり（`private_key`）にする |
| `redactText` | BEGIN の行があり、END の行が無い | BEGIN の行の頭から文の終わりまでを 1 つの当たりにする |
| `redactText` | 2 つの当たりが重なる | 先に始まる方を採る。同じ位置から始まるなら長い方を採る。採らなかった方は捨てる |
| `redactText` | 当たりが無い | 元の文をそのまま返し、`kinds` は空 |

重なりを元の文の上で解くのは、形を順に当てて置き換えると、`token=ndfb_…` のように、前の置き換えの結果（`[伏せ字: bridge_token]`）へ後の形（`secret_assignment`）が当たるためである。

- 繰り返しの終わる条件: 形ごとに `g` の正規表現で元の文を 1 回走査する
- 計算量の注意: 文は 16,000 字まで、形は 15 個なので、当たりの並べ替えを含めても 1 回の呼び出しで足りる

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `redactText` | `redact`・`isSecretText`（`packages/core/src/redact.ts`） | ファイルを読んだ | 形のデータの読み込みだけを使う。`isSecretText` は真偽だけを返し範囲を返さないので使えない |
| `redactText` | secretlint（LIB2） | 設計書の決定 4 | 使わない（形が 2 か所に分かれる） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `redactText` | 5 つの足した形と既存の 10 の形が、当たった部分だけ `[伏せ字: <名前>]` になり、前後の文が残る | 文の頭と終わりの当たり。空の文。`END` の無い秘密鍵。`token=ndfb_…` の重なり。2 回通しても変わらない | 形のデータの正規表現が壊れていると読み込みで投げる |
| `redact`（今の関数） | `token=…` を含む文字列が丸ごと `[redacted]` になる（足した形が今の関数にも効く） | — | — |

## DPoP の部品

満たす決定: 決定 1・2、受け入れ条件 6

分け方の理由: 決定 2 のとおり、照合は [machine.md の「要求の検証の判定」](../docs/design/machine.md#要求の検証の判定) の 1〜12 の行を上から順に当てる 1 つの関数にする。行の読み込み・止める書き込み・通知は窓口（`DpopPort`）として受け、`jti` の上限は呼ぶ側が渡す。照合を通った要求で書く値（新しいサーバーの nonce・記す `jti`・token の差し替え（使用中の token と退いた token の組の入れ替え））は、関数が書かずに結果として返す。呼ぶ側が、その要求の書き込みと同じ条件付きの書き込みで書くためである（決定 3 の代償の「同じトランザクション」と、machine.md の決定 163 の「`jti` を記す書き込み」）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createDpopProof` | `packages/core/src/auth/dpop.ts` | 新設 | `(input: ProofInput) => Promise<string>` | 端末の鍵（P-256。machine.md の決定 163）で、`htm`・`htu`・`iat`・`jti`・`ath`・`bdh`・`rqn`・`nonce` を持つ proof の JWS を作る |
| `verifyDpopRequest` | 同上 | 新設 | `(req: DpopRequest, port: DpopPort, options: DpopOptions) => Promise<DpopVerdict>` | 判定の表の 1〜12 の行を順に当て、最初に当たった行の扱いを返し、13 の行なら書く値を返す |
| `bodyDigest` | 同上 | 新設 | `(body: Uint8Array) => Promise<string>` | 本文のバイト列の SHA-256 を base64url で返す（`bdh` と `ath` の計算） |

- `verifyDpopRequest`
  - 事前条件: `req.token` は Bearer の値、`req.body` は受けたままのバイト列（JSON に読む前）
  - 事後条件: 1〜12 の行に当たったときは `{ ok: false, status: 401, reason, row, nonce?, suspend? }` を返す。11・12 の行では `port.suspend` を呼び終えている。13 の行では `{ ok: true, subject, accept: { jti, iat, nextServerNonce, tokenUse: "current" \| "unused" } }` を返し、行は書いていない
  - 副作用: `port.load`（行の読み込み）・`port.suspend`（11・12 の行）・`port.notify`（通知の列が「しない」でない行）

型 `DpopRequest`・`DpopPort`・`DpopSubject`・`DpopOptions`・`DpopVerdict` の項目は `dpop.ts` の型の定義に書き、ここには写さない。`DpopSubject` は、状態・登録した鍵のフィンガープリント・token の要約値の組（使用中・送った未使用・退いた値 5 つ）・今のサーバーの nonce・600 秒以内の `jti` の並び・登録待ちの印・token の期限を持つ。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `verifyDpopRequest` | 判定の表の 1〜12 の行 | token・proof・nonce・`jti` の誤り | 関数の中 | 呼び出し元へ返す（401 と理由） | ブリッジは 401 の理由ごとに扱う（「ブリッジ」の節） | 10 の行は同じ token で proof を作り直して送り直せる。11・12 の行は登録し直すまで再実行できない |
| `verifyDpopRequest` | `port.load` が投げる | DynamoDB の障害 | 関数の中 | 呼び出し元へ投げる | 呼ぶ側が 503 にする | ブリッジが送り直す |
| `verifyDpopRequest` | `port.suspend` が条件に外れる | 同じ行を別の要求が先に書いた | `port.suspend` | 行を読み直して 2 の行から判定し直す（machine.md の「2 の行の状態の読み方」） | 401 | 再実行の可否は判定し直した結果による |
| `verifyDpopRequest` | `port.notify` が投げる | 通知の書き込みの障害 | 関数の中 | 既定値で続ける（通知を落としても 401 は返す。ログに警告） | 401 | 通知は落ちる |
| `createDpopProof` | 鍵が P-256 の秘密鍵でない | 状態のファイルの壊れ | jose の署名 | 呼び出し元へ投げる | ブリッジの `run` が「鍵が読めません。`init` からやり直してください」を出し、終了コード 1 | 設定のディレクトリを消して登録し直す |

通知を落としても 401 を返すのは、通知の障害で正規でない要求を通さないためである。

### 分岐の条件と結果

判定の表の行の中身は machine.md にあり、ここには写さない。ブリッジで読み替える点だけを並べる（remote.md の「ブリッジの HTTP のルート」）。

| 条件 | 結果 |
| --- | --- |
| 応答の署名の行と、最後に検証できたハートビートの nonce の行 | 当てない（決定 202） |
| 通知先の列の「チームの持ち主」「持ち主」 | `port.notify` に「登録した本人」を渡す。宛先は呼ぶ側が決め、チームの持ち主には送らない |
| 11 の行の `jti` の上限 | `options.jtiLimit`。ブリッジは 450 |
| 2 の行の経路の例外（消去の通知） | 当てない。ブリッジに消去の通知の経路は無い |
| 登録待ちの最初のハートビート | machine.md の「登録待ちのマシンの最初のハートビート」のとおり。本文の公開鍵は `req.registrationJwk` で受ける |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createDpopProof`・`verifyDpopRequest` | jose（LIB1）の `SignJWT`・`jwtVerify`・`EmbeddedJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `verifyDpopRequest` | `secretMatches`（`packages/core/src/auth/tokens.ts`） | ファイルを読んだ | token の秘密の部分と要約値の照合に使う |
| `bodyDigest` | `packages/contracts/src/sha256.ts` | ファイルの頭の注記を読んだ | 使わない（秘密に関わる値には使わない決まり）。WebCrypto の `crypto.subtle.digest` を使う。Node.js と画面のどちらにもあり、`node:` の組み込みを読まずに済む |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createDpopProof` | 作った proof を `verifyDpopRequest` が 13 の行で通す | サーバーの nonce を持たない最初のハートビート | 公開鍵だけを渡すと投げる |
| `verifyDpopRequest` | 使用中の値と送った未使用の値でそれぞれ通り、`tokenUse` が合う | `iat` が前後 300 秒ちょうど。`jti` の並びが 449 個と 450 個 | 1〜12 の行を 1 つずつ起こし、行の番号・状態・理由・通知・止めるかが表のとおり。11・12 の行で `suspend` が 1 回呼ばれる。`notify` が投げても 401 |
| `bodyDigest` | 既知の本文の値と合う | 空の本文 | — |

## 手元の会話のモジュール

満たす決定: 決定 1・3・4・6・7、受け入れ条件 1・2・4・5・6・7、I30・I34

分け方の理由: 上の「モジュールマップ」の分け方の理由のとおり。I30 の判定は `localReadAllowed` の 1 か所に置き、5 操作のハンドラーがどれもこれを呼ぶ（設計書の非機能のセキュリティの行）。この文書の「範囲が空の委任」は、プロジェクトの並び（委任が使えるプロジェクトの一覧）が空で、印 `localMachines`（自分の手元のマシン）だけを持つ委任を指す。範囲が空の委任を手元の会話の外で拒む判定は、`core` の `requestReject` の 1 か所に置く（決定 6）。この 2 つは向きが違う。`localReadAllowed` は「手元の会話を読めるのは誰か」を、`requestReject` は「範囲が空の委任がほかの操作を呼べないこと」を受け持つ。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createLocalHandlers` | `apps/api/src/modules/local/index.ts` | 新設 | `(deps: LocalDeps) => Readonly<Record<string, Handler>>` | 5 操作のハンドラーの表を組む |
| `createBridgeHandler` | 同上 | 新設 | `(deps: LocalDeps) => (event: HttpEvent) => Promise<HttpResponse>` | ブリッジの要求を照合し、経路ごとの処理へ渡し、応答と操作の記録を書く |
| `localTargetOf` | 同上 | 新設 | `(op: OperationDef) => Target \| null` | 5 操作の対象を `{ kind: "none" }` にする（認可が操作の対象の範囲を引く部品 `ScopeReader`（`defaultApiDeps` の `scope`）の `projectOfTarget` が呼ぶ） |
| `localReadAllowed` | `apps/api/src/modules/local/visibility.ts` | 新設 | `(principal: Principal, ownerUserId: Id<"usr">) => boolean` | 主体がそのブリッジを読めるかを、主体の種類ごとに決める（I30） |
| `localMachinesListHandler` | `apps/api/src/modules/local/machines.ts` | 新設 | `Handler` | 本人のブリッジを `USER#` の行から引き、状態を導いて返し、配布物の URL と SHA-256 を包みに入れる |
| `localMachinesCreateHandler` | 同上 | 新設 | `Handler` | token の期限を過ぎた本人のブリッジを外し、上限を数え、ブリッジの行と利用者の登録の行を 1 つのトランザクションで作り、token と登録のコマンドを返す |
| `localMachinesDeleteHandler` | 同上 | 新設 | `Handler` | 呼んだ本人の登録の行（`USER#<利用者>` / `BRIDGE#<ブリッジ>`）を引けたブリッジだけを対象に、「外した」にし、消し終えていない印を立て、利用者の登録の行を消す（1 つのトランザクション） |
| `bridgeStateOf` | 同上 | 新設 | `(row: BridgeRow, nowMs: number) => "pending" \| "online" \| "offline" \| "suspended" \| "deleted"` | 最後に受けた時刻から 180 秒を過ぎた `online` を `offline` として返す（決定 7）。token の期限を過ぎた行は `deleted` として返す |
| `localSessionsListHandler` | `apps/api/src/modules/local/reads.ts` | 新設 | `Handler` | 読めるブリッジの手元の会話を返し、本人の人のログインなら画面で読んだ時刻を書く |
| `localMessagesListHandler` | 同上 | 新設 | `Handler` | カーソルの次から新しい方へ最大 100 件の項目を返し、同じく画面で読んだ時刻を書く |
| `touchReadMark` | 同上 | 新設 | `(db: Db, userId: Id<"usr">, nowMs: number, log: Logger) => Promise<void>` | 保存した時刻が 10 秒より古いか行が無いときだけ、今の時刻で上書きし、失敗を外へ出さない |
| `parseBridgeToken` | `apps/api/src/modules/local/bridge-auth.ts` | 新設 | `(token: string \| null) => { bridgeId: Id<"brg">; secret: string } \| null` | `bridgeToken` の形で読み、ブリッジの ID と秘密の部分に分ける |
| `authenticateBridge` | 同上 | 新設 | `(event: HttpEvent, deps: LocalDeps) => Promise<BridgeAuth>` | token と proof を `verifyDpopRequest` で照合し、`DpopPort` を `db-local` と通知で満たす |
| `suspendBridge` | 同上 | 新設 | `(db: Db, bridgeId: Id<"brg">, expectedVersion: number, nowMs: number) => Promise<boolean>` | 状態を「止めた」（理由 `token_reused`）にする条件付きの書き込み。条件に外れたら `false` |
| `heartbeatsCreate` | `apps/api/src/modules/local/bridge-routes.ts` | 新設 | `(auth: BridgeAuthOk, body: unknown, deps: LocalDeps) => Promise<BridgeReply>` | 照合の書き込みに、状態・版・最後に受けた時刻・token の差し替えを重ね、ラッパーごとの手元の会話の行を書く |
| `messagesCreate` | 同上 | 新設 | `(auth: BridgeAuthOk, body: unknown, deps: LocalDeps) => Promise<BridgeReply>` | 照合の書き込みの後、項目ごとに `acceptMessageItem` で判定して書き、項目ごとの結果と、手元の入力の空の配列を返す（手元の入力は画面から手元のオーガナイザーへ渡す答えと会話で、#400・#401 が作る。この課題では形だけを持つ） |
| `requestIntervalOf` | 同上 | 新設 | `(readAt: string \| null, nowMs: number) => 2 \| 15` | 画面で読んだ時刻が 30 秒以内なら 2、そうでなければ 15 |
| `acceptMessageItem` | `apps/api/src/modules/local/accept.ts` | 新設 | `(item: unknown) => AcceptOutcome` | 送らない種類と上限を超えた本文を `rejected` にし、本文に伏せ字をもう一度掛け、16,000 字を超えたら切る |
| `readBridge` | `apps/api/src/modules/local/rows.ts` | 新設 | `(db: Db, bridgeId: Id<"brg">) => Promise<BridgeRow \| null>` | ブリッジの行を強い整合で 1 回読む |
| `commitBridgeRequest` | 同上 | 新設 | `(db: Db, row: BridgeRow, accept: DpopAccept, extra: BridgeRowPatch) => Promise<"ok" \| "conflict">` | 版と token の組を条件に、`jti`・サーバーの nonce・token の差し替え（使用中の token と退いた token の組の入れ替え）・経路ごとの列をブリッジの行へ 1 回で書く |
| `buildRegister` | 同上 | 新設 | `(input: RegisterInput) => readonly TransactItem[]` | ブリッジの行（登録待ち）と利用者の登録の行を「無いときだけ作る」書き込みにする |
| `buildRetire` | 同上 | 新設 | `(row: BridgeRow, reason: "retired" \| "compromised" \| "expired", nowMs: number) => readonly TransactItem[]` | 状態を「外した」にし、消し終えていない印（`purge_pending`）を立て、利用者の登録の行を消す書き込みにする。理由 `expired` は `localMachinesCreateHandler` だけが使う |
| `createApiHandler` | `apps/api/src/entries/api-fn.ts` | 変更 | 変えない | 責務を足す: `rawPath` の頭が `/v1/bridge/` なら `readHttpCall` を通さずに `deps.bridge` へ渡す。ほかの経路は今のとおり |
| `defaultApiDeps` | 同上 | 変更 | 変えない | 責務を足す: `createLocalHandlers` をハンドラーの表へ、`localTargetOf` を `ScopeReader`（`scope`）の `projectOfTarget` へ、`createBridgeHandler` を `bridge` へ入れる |
| `requestReject` | `packages/core/src/authorize.ts` | 変更 | 変えない | 責務を足す: 委任の範囲の並びが空なら、操作が `LOCAL_READ_OPERATIONS` に無いときに `scope_insufficient`（403）を返す |

- `localMachinesCreateHandler`
  - 事前条件: 主体は本人の人のログイン（`human_only` は `dispatch` が先に拒む）
  - 事後条件: ブリッジの行が登録待ちで、token の要約値が使用中の値に入り、token の期限は作ってから 1 時間。利用者の登録の行がある
  - 副作用: 無し（書き込みは `HandlerOutput.writes` で返し、`dispatch` が書く）
- `localMachinesDeleteHandler`
  - 事前条件: 主体は本人の人のログイン。対象は、呼んだ本人の `USER#<利用者>` / `BRIDGE#<ブリッジ>` の登録の行を強い整合で引けたブリッジだけである。引けなければ、ブリッジの行を読まずに 404 `not_found` を返す。ブリッジの ID だけでブリッジの行を引いて外す実装にしない（remote.md の「ほかの人は 404」）
  - 事後条件: ブリッジの行の状態が `deleted`、`purge_pending` の列が立つ、利用者の登録の行が無い
  - token の期限を過ぎた行も外せる。「すでに外した」は、`bridgeStateOf` の導いた状態ではなく、行に保存した `state` が `deleted` かで判定する。期限を過ぎた行は画面に `deleted` と出るが、保存した状態は `deleted` でないので外せる
- `touchReadMark`
  - 副作用: `db-local` の `USER#<利用者>` / `READ` の行を条件付きで書く。読み出しの応答は変えない
- `authenticateBridge`
  - 副作用: `db-local` のブリッジの行を読む。11・12 の行では `suspendBridge` で書く。通知は操作の記録に「ブリッジの検証の失敗」を本人の `USER#<利用者>` の下へ残す（下の理由）
- `heartbeatsCreate`・`messagesCreate`
  - 副作用: `db-local` へ書く。操作の記録を `db-audit` へ書く（入口 `bridge`・操作の名前・件数だけ。本文と token を載せない）

決めたことと理由:

- `localMachinesCreateHandler` は、上限を数える前に、本人の登録の行が指すブリッジのうち token の期限を過ぎ、保存した状態が `deleted` でないものを、同じトランザクションで `buildRetire(row, "expired", now)` で外す。数えるのは、外した後に残る行である。登録のコマンドの打ち間違いやフィンガープリントの違いで登録し直すたびに、期限の切れた登録待ちが上限の枠を使い続けないようにするためである。定期ジョブで外す案は採らない。10 分の間は枠が戻らず、上限に達した利用者がすぐに登録し直せないためである。一覧に出る `deleted` は期限を過ぎた行だけである（外したブリッジは登録の行が消えるので一覧に出ない）。画面は `delete_reason: "expired"` でこの行を見分ける。外す行は最大 10 件で、1 件につき 2 項目（ブリッジの行と登録の行）なので、数の行と作る 2 行を足しても、トランザクションの上限の 100 項目に収まる
- 登録の token の期限を 1 時間にする。設計書の決定 5 が倣う GitHub のセルフホストのランナーの登録の token と同じ長さである（PRD1）。登録の後の token の期限は、machine.md の 2 の行のとおり最後のハートビートから 90 日にする
- ブリッジの検証の失敗の通知先を「登録した本人の操作の記録」にする。本人へ届く通知の仕組み（`notices`）は、それを受け持つ子の課題がまだ作っていない。操作の記録なら本人だけが読める（I30）。通知の仕組みができた後に、そちらへ足す
- 画面で読んだ時刻を `HandlerOutput.writes` に入れず `touchReadMark` で直に書く。`writes` の条件に外れると、`dispatch` が読み出しの結果を失敗にするからである（remote.md の「条件に外れた書き込みは失敗として扱わず、読み出しの応答も変えない」）
- `local_messages.list` の `next_cursor` は、100 件を返したときだけ最後の項目の ID を入れ、ほかは `null` にする。画面は、受けた最後の項目の ID を次の読み出しのカーソルに使う

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `localMachinesListHandler`・`localSessionsListHandler`・`localMessagesListHandler` | 読めない主体・外したブリッジ・無いブリッジ | I30 | `localReadAllowed` と行の状態 | 呼び出し元へ返す（一覧は空、1 件を指す要素は 404 `not_found`） | 画面は「見つかりません」 | 無し |
| `localMachinesCreateHandler` | 上限を超える | 利用者の登録の行が 10 件 | ハンドラーの中で、利用者の登録の数を持つ行（`USER#<利用者>` / `BRIDGE_COUNT`。「並行と排他」の表）を強い整合で読む | 呼び出し元へ返す | 409 `local_machine_limit`。画面は上限の文言 | マシンを外せば再実行できる |
| `localMachinesCreateHandler` | 同時の作成で数え漏れる | 2 つの要求が同時に 10 件目を作る | `dispatch` の書き込みの条件（利用者の登録の数の行の版） | 呼び出し元へ返す（`dispatch` が呼び直し、2 回目で 409） | 409 `local_machine_limit` | 同上 |
| `localMachinesDeleteHandler` | ほかの人のブリッジ・無いブリッジ | 他人のブリッジの ID を指定した・ID の誤り | 呼んだ本人の `USER#<利用者>` / `BRIDGE#<ブリッジ>` の登録の行が無い | 呼び出し元へ返す（ブリッジの行を読まず、書かない） | 404 `not_found`（ほかの人のブリッジと無いブリッジを区別しない。I30） | 無し |
| `localMachinesDeleteHandler` | すでに外した | 2 回目の要求 | 行に保存した `state` が `deleted`（導いた状態は見ない） | 呼び出し元へ返す | 404 `not_found` | 無し |
| `touchReadMark` | 条件に外れる・書き込みの障害 | 10 秒以内に書いた・DynamoDB の障害 | `db.update` | 既定値で続ける（障害だけログに警告） | 無し | 次の読み出しで書く |
| `authenticateBridge` | 判定の表の 1〜12 の行 | token・proof の誤り | `verifyDpopRequest` | 呼び出し元へ返す | 401 と理由。10 の行は `DPoP-Nonce` のヘッダに今のサーバーの nonce | 10 の行は送り直せる |
| `createBridgeHandler` | 本文が JSON でない・形が違う・100 件か 256 KB を超える | 不正な送信 | `messagesRequest` の検査（照合の後） | 呼び出し元へ返す | 400 | ブリッジが 1 件ずつに分けて送り直す |
| `createBridgeHandler` | 知らない経路・POST でない | 誤った要求 | 経路の表 | 呼び出し元へ返す | 404・405 | 無し |
| `commitBridgeRequest` | 条件に外れる | 同じブリッジの別の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（machine.md の決定 163） | ブリッジは待ってから同じ token で送り直す |
| `heartbeatsCreate` | 本文の形が違う | 不正な送信 | `heartbeatRequest` の検査（照合の後） | 呼び出し元へ返す | 400 | ブリッジは送り直さず、ログに種類だけを書いて次のハートビートを待つ |
| `heartbeatsCreate` | 手元の会話の行の書き込みの障害 | DynamoDB の障害 | 書き込み | 止める（照合の書き込みは確定済み） | 503 | ブリッジが次のハートビートを送る。手元の会話の行は上書きなので重ならない |
| `messagesCreate` | 項目の書き込みが条件に外れる | 同じ元の行の ID を受け済み | 元の行の ID の印の「無いときだけ作る」 | 既定値で続ける（項目の結果を `duplicate`） | 200 と項目ごとの結果 | 無し |
| `messagesCreate` | 項目の書き込みの障害 | DynamoDB の障害 | 書き込み | 止める（それより後の項目を書かない） | 503 | ブリッジが同じ送信を送り直す。書き終えた項目は `duplicate` になる |
| `acceptMessageItem` | 送らない種類・本文が 16,000 字を超える | 送る種類と本文の上限（remote.md の決定 207）に合わない項目 | 関数の中 | 既定値で続ける（その項目だけ `rejected`。理由 `kind_not_sent`・`body_too_long`） | 200 と項目ごとの結果 | 無し |
| `createApiHandler` | `deps.bridge` が投げる | 想定の外の障害 | `try` | 止める | 503（今の `unavailable()`） | ブリッジが送り直す |

`commitBridgeRequest` を項目の書き込みより先に行うのは、照合の書き込み（`jti` を記す）を確定させてから項目を書くためである。項目の書き込みが途中で失敗しても、元の行の ID の印で 2 回目を除くので、送り直しで重ならない。

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `localReadAllowed` | 人のログインで、利用者の ID が登録した人 | 読める |
| `localReadAllowed` | ふつうの委任で、委任した人が登録した人で、印 `localMachines`（委任の行の列 `scope_local_machines` を主体へ写した値）が立つ | 読める |
| `localReadAllowed` | ふつうの委任で、印が立たない | 読めない |
| `localReadAllowed` | オーガナイザー専用の委任 | 読めない |
| `localReadAllowed` | ほかの人・ほかの人の委任・ランナー・マシン・ほかの主体 | 読めない |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` にある | 今の判定へ進む（委任の種類 `read` の照合） |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` に無い | 403 `scope_insufficient` |
| `bridgeStateOf` | 行の状態が `online` で、最後に受けた時刻から 180 秒を過ぎた | `offline` |
| `bridgeStateOf` | 行の状態が `deleted` か、token の期限を過ぎた | `deleted`。`local_machines.list` の行には、期限を過ぎて導いた `deleted` のときだけ `delete_reason: "expired"` を載せる |
| `requestIntervalOf` | 画面で読んだ時刻の行があり、今から 30 秒以内 | 2 |
| `requestIntervalOf` | 行が無いか、30 秒より前 | 15 |

オーガナイザー専用の委任は、`Principal` の型にまだ無い（#10 が「オーガナイザー専用」の印として足す）。`localReadAllowed` には、この印が立つ委任を読めないとする分岐を今のうちに入れる。#10 が入るまでは、どの委任にもこの印が立たないので、委任はすべてふつうの委任として判定する。単体テストでは、この印を立てた主体をテストの中で作り、4 つの主体（本人の人のログイン・印 `localMachines` の立つふつうの委任・印の無いふつうの委任・オーガナイザー専用の委任）を通す（決定 6）。

範囲が空の委任を `requestReject` で拒むのは、今の `authorize` の対象の判定（`visibility`）が、利用者を対象にする操作（`users.get` など）と対象の無い操作を、範囲の並びによらず通すためである。テスト設計の「5・I30（範囲が空の委任）」の行のとおり、操作の表のほかの全操作を 403 か 404 にするには、要求の全体の判定で止める必要がある。

### 内部のデータと定数

列の名前と型の唯一の保存先は `packages/contracts/src/rows/local.ts` である。ここでは、設計書が「詳細設計が決める」とした列の細部だけを並べる。

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| ブリッジの行の列 | 型 | `rows/local.ts` の `bridgeRow` | `bridge_id`・`owner_user_id`・`name`・`fingerprint`・`token_sha256`（使用中・送った未使用・退いた値 5 つの組。移り方は machine.md の決定 163）・`token_expires_at`・`server_nonce`・`recent_jtis`（`jti` と受けた時刻の組。450 個まで）・`state`（`pending`・`online`・`suspended`・`deleted`）・`suspended_at`・`suspend_reason`・`deleted_at`・`delete_reason`・`last_seen_at`・`bridge_version`・`ndf_version`・`purge_pending`・`version` |
| `purge_pending` | 型 | 同上 | 外したときに `"pending"`、消し終えたら列ごと消す。表 `local` の疎な索引 `purge-pending` のパーティションキー |
| 手元の会話の行の列 | 型 | `localSessionRow` | `bridge_id`・`session_name`・`role`（`organizer`・`conductor`）・`cwd_tail`・`claude_session_id`・`wrapper_state`・`last_item_at`・TTL の列（最後の項目かハートビートの遅い方から 30 日） |
| 会話の項目の行の列 | 型 | `localMessageRow` | `bridge_id`・`session_name`・`message_id`・`source_id`・`kind`・`body`・`truncated`・`written_at`・TTL の列（`written_at` から 30 日） |
| 会話の項目の種類 | 定数 | `operations/bridge-endpoint.ts` | `human`・`assistant_text`・`tool_name`・`question`・`question_closed`・`segment`・`gap`（remote.md の「会話の項目」の 7 種類）。要求の形は `kind` を文字列で受け、この 7 つの外を `rejected` にする |
| `LOCAL_MACHINE_LIMIT` | 設定値 | 設置の設定のファイル（`docs/operations/settings.md` の形）から API の関数の環境変数へ | 10 |
| `BRIDGE_JTI_LIMIT` | 定数 | `apps/api/src/modules/local/bridge-auth.ts` | 450（remote.md） |
| `BRIDGE_DOWNLOAD_URL`・`BRIDGE_SHA256` | 設定値 | API の関数の環境変数（スタックが合成で入れる） | 無し（無ければ `local_machines.list` の `download` を `null` にする） |
| 要求の nonce のヘッダ | 定数 | `operations/bridge-endpoint.ts` | `ND-Request-Nonce`。サーバーの nonce は RFC 9449 の `DPoP-Nonce` のヘッダで返す |

`messages/create` の 100 件を 1 つのトランザクションにしないのは、項目ごとに 2 行（項目と元の行の ID の印）を書くと、トランザクションの上限の 100 項目を超えるためである。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じブリッジの 2 つの要求 | ブリッジの行 | `commitBridgeRequest` の版と token の組の条件 | 負けた側は 409 `token_conflict`。ブリッジは 1 本ずつ送るので、正規の動きでは起きない |
| ブリッジの要求と `local_machines.delete` | ブリッジの行 | 外す書き込みも版を条件にする | 外した後の要求は 2 の行で 401 |
| 同じ利用者の 2 つの `local_machines.create` | 上限 | 利用者の登録の数を持つ行（`USER#<利用者>` / `BRIDGE_COUNT`）の版を条件にする | `dispatch` が呼び直し、数え直す |
| 同じ元の行の ID の 2 回の送信 | 元の行の ID の印 | 「無いときだけ作る」 | 2 回目は `duplicate` |
| 画面の読み出しの重なり | 画面で読んだ時刻の行 | 10 秒の条件 | 外れても失敗にしない |

上限の数を `USER#<利用者>` / `BRIDGE_COUNT` の行に持つのは、利用者の登録の行を数える問い合わせだけでは、同時の 2 つの作成を書き込みの条件で止められないためである。この行は設計書の「データ構造」の表に無いが、利用者の登録の行と同じパーティションに置き、作る・外すと同じトランザクションで増減する（決定 3 の代償の「同じトランザクション」）。

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createBridgeHandler` | 経路・ブリッジの ID・判定の行の番号・結果の状態・項目の件数（受けた・重複・拒んだ） | ログの info。401 は warn | token・proof・本文・ラッパーの名前の中身 |
| `createBridgeHandler` | 入口 `bridge`・操作の名前・件数（要求 1 回に 1 件） | 操作の記録（`db-audit` の `USER#<登録した人>`。保存期間は api.md の「保存期間と見られる人」の既定 1 年） | 本文・token・ブリッジの名前 |
| `authenticateBridge` | 止めたこと・理由 `token_reused` | ログの warn と操作の記録 | 同上 |
| `touchReadMark` | 書き込みの障害 | ログの warn | 利用者の ID 以外の値 |
| `acceptMessageItem` | 拒んだ種類と理由の種類 | 呼ぶ側の件数に入る | 本文 |

ブリッジの要求は、変化が無くても 1 回ごとに操作の記録へ 1 件を書く。読み取りを含むすべての要求を記録に残すと決めている（MVV の Value 4、overview.md の I9、api.md の「操作の記録」）ので、件数をまとめる案と、変化があったときだけ書く案は採らない。

- 件数: 画面を読んでいる間は 2 秒ごとなので、1 台のブリッジで 1 日に最大約 43,000 件になる。画面を読んでいない間は 15 秒ごとで、約 5,800 件になる。2 秒ごとの件数は、画面が 2 秒ごとに読み出すときの記録と同じ割合で、remote.md の決定 205 が代償として受けている
- 保存期間: ほかの操作の記録と同じく、api.md の「保存期間と見られる人」の既定 1 年で TTL で消える。データ構造の表の「操作の記録と同じ期間残す」はブリッジの行の保存期間で、この記録の行には当てない
- 人の操作との区別: どの行にも入口 `bridge` を載せるので、人の操作（入口「画面」など）の行と入口で見分けられる

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createBridgeHandler` | `readHttpCall`・`writeHttpResponse`（`packages/core/src/dispatch/http.ts`） | ファイルを読んだ | `writeHttpResponse` の problem の形だけを使う。`readHttpCall` は本文を配列として読むので使えない |
| `createBridgeHandler` | `decodeHttpBody`（同上） | 同上 | 使う（本文の Base64 を戻す） |
| `parseBridgeToken` | `parseMachineToken`（`packages/core/src/auth/tokens.ts`） | 同上 | 使えない（ID を 2 つ持つ形を前提にしている）。`bridgeToken` の形を使う |
| `localMachinesCreateHandler` | `newId`（`packages/core/src/ids.ts`）・委任の token の秘密の作り方 | ファイルを読んだ | ID は `newId("brg", clock)`。秘密の部分は委任の発行と同じ作り方（32 バイトの乱数の base64url）にする |
| `localMachinesListHandler` ほか | `okList`・`pageItem`（`packages/contracts`） | 同上 | 使う（`local_machines.list` だけは包みを自分で書く） |
| `localReadAllowed` | `authorize` の `visibility`（`packages/core/src/authorize.ts`） | 同上 | 使えない（委任の印とオーガナイザー専用の委任を見分けない） |
| `buildRegister`・`buildRetire`・`commitBridgeRequest` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う |
| `createLocalHandlers`・`localTargetOf` | ハンドラーの表と認可の読み手の組み方（`api-fn.ts` の `defaultApiDeps`・`closedScope`） | ファイルを読んだ | 同じ形で組む。ほかの子のモジュールは `develop` にまだ無い（`ls apps/api/src/modules` は `github-idp` だけ） |
| `localMachinesDeleteHandler`・`localSessionsListHandler`・`localMessagesListHandler`・`readBridge` | `Db.get`・`Db.query`（`packages/core/src/db.ts`） | 同上 | 使う |
| `touchReadMark` | `Db.update` の条件付きの書き込み | 同上 | 使う |
| `authenticateBridge`・`suspendBridge` | `authenticate`（`packages/core/src/auth/authenticate.ts`） | 同上 | 使えない（DPoP の入力を持たない。モジュールマップの分け方の理由）。照合は `verifyDpopRequest` を使う |
| `heartbeatsCreate`・`messagesCreate` | `heartbeatRequest`・`messagesRequest`（この詳細設計の形の正本） | この詳細設計 | 使う（本文の検査） |
| `acceptMessageItem` | `redactText` | 同上 | 使う |
| `requestIntervalOf`・`bridgeStateOf` | `Clock`（`packages/core/src/clock.ts`） | ファイルを読んだ | 時刻は呼ぶ側が `clock.epochMs()` で渡す。判定は自分で書く（似た関数は無い。`apps/` と `packages/` を `offline` と `interval` で検索した） |

### 単体テストの観点

`apps/api/test/modules/local.test.ts` に置く。表は `apps/api/test/fake-store.ts` の偽の表で持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `localReadAllowed` | 本人の人のログイン・印 `localMachines` の立つふつうの委任（設計書が「範囲を選んだ委任」と呼ぶもの。この「範囲」は手元のマシンを選んだかで、プロジェクトの並びとは別）が読める | — | ほかの人・同じチームの人・印の無い委任・オーガナイザー専用の委任が読めない |
| `requestReject`（`packages/core/test/authorize.test.ts`） | プロジェクトの並びが空で印 `localMachines` の立つ委任が 3 つの読み出しを呼べる | プロジェクトの並びが 1 件以上ある委任は今のとおり | 操作の表のほかの全操作を表から並べて呼ぶと、どれも 403 か 404 |
| `localMachinesCreateHandler` | 登録待ちの行と登録の行ができ、token が `bridgeToken` に合う | 10 件目は通り、11 件目は 409。期限を過ぎた登録待ちが 10 件あっても 11 件目を作れ、期限を過ぎた 10 件は理由 `expired` で外され、数の行が 1 になる | 委任からは 403 `human_only` |
| `localMachinesDeleteHandler` | 外した後の 3 つの読み出しが 404 か空、印が立つ | token の期限を過ぎた登録待ち（一覧で `deleted`）を外せ、数の行が 1 減る | 2 回目は 404。ほかの人のブリッジの ID で呼ぶと 404 で、そのブリッジの行・登録の行・数の行が変わらず、印も立たない |
| `localMessagesListHandler` | 書いた順に出る | 100 件ちょうどで `next_cursor` が入り、101 件目が次の読み出しで出る | 外したブリッジは 404 |
| `touchReadMark` | 行が無ければ書く | 9 秒前なら書かず、11 秒前なら書く | 書き込みの障害でも読み出しの結果が変わらない |
| `authenticateBridge` | 正しい proof で通る | — | 退いた token と正しい proof で「止めた」になり、次の要求が 401 `machine_suspended`。401 の前に項目を書かない |
| `heartbeatsCreate` | 登録待ちから `online` へ移り、サーバーの nonce と差し替えた token を返す | 最初のハートビートで本文の公開鍵とフィンガープリントが合う | フィンガープリントが違えば 401 `dpop_invalid` |
| `messagesCreate` | 項目が保存され、応答の手元の入力が空の配列 | 同じ元の行の ID の 2 回目が `duplicate`。100 件 | 送らない種類の項目だけが `rejected` で、ほかは保存される。途中の障害で 503 |
| `acceptMessageItem` | 伏せ字が掛かる | 16,000 字ちょうど。伏せ字で 16,000 字を超えたら切って `truncated` | 送らない種類・16,001 字は `rejected` |
| `requestIntervalOf` | 10 秒前で 2 | 30 秒ちょうどで 2、31 秒で 15 | 行が無ければ 15 |
| `bridgeStateOf` | 60 秒前で `online` | 180 秒ちょうどで `online`、181 秒で `offline` | 期限の後は `deleted`（保存した状態が `pending` でも同じ） |

## 定期ジョブ

満たす決定: 決定 7、設計書の非機能の運用・保守性の行

分け方の理由: 起点（`createScheduledHandler`）と仕事（`purgeRetiredBridges`）を分け、後の課題が同じ関数へ仕事を足すときは起点の仕事の並びに 1 行を足すだけにする（決定 7）。1 つのブリッジの分を消す処理（`purgeBridge`）を分けるのは、途中で失敗したブリッジだけを次の回へ残すためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/scheduled-fn.ts` | 新設 | `(deps: ScheduledDeps) => (event: unknown, context: Context) => Promise<void>` | 仕事の並びを順に呼び、1 つの仕事の失敗でほかの仕事を止めない |
| `purgeRetiredBridges` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<PurgeReport>` | 索引 `purge-pending` で印の立つブリッジを引き、1 つずつ `purgeBridge` を呼び、24 時間を超えて残る件数を数える |
| `purgeBridge` | 同上 | 新設 | `(db: Db, bridgeId: Id<"brg">, remainingMs: () => number) => Promise<"done" \| "partial">` | パーティション `BRIDGE#<ブリッジ>` の、ブリッジの行を除く行を 25 件ずつ消し、残りが無ければ印を消す |

- `purgeBridge`
  - 事後条件: `"done"` のとき、パーティション `BRIDGE#<ブリッジ>` にはブリッジの行だけが残り、その行に `purge_pending` が無い
  - 副作用: `db-local` の行を消す

ブリッジの行そのものは消さない。操作の記録と同じ期間残す（設計書の「データ構造」の表）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `purgeBridge` | 消す途中の障害 | DynamoDB の障害 | 書き込み | 止める（印を残して `"partial"`） | 無し | 次の回が残りを消す |
| `purgeBridge` | 関数の残り時間が 30 秒を切る | 項目が多い | `remainingMs` | 止める（印を残して `"partial"`） | 無し | 次の回が続きを消す |
| `purgeRetiredBridges` | 印を立ててから 24 時間を超えて残る | 消す仕事が続けて失敗する | `deleted_at` と今の時刻 | 既定値で続ける（件数をログの error に出す） | 運用の通知（ログの error を拾う警報） | 次の回も続ける |
| `createScheduledHandler` | 仕事が投げる | 想定の外の障害 | `try` | 既定値で続ける（ログの error、次の仕事へ） | 同上 | 次の回 |

24 時間を超えた件数をログの error で出すのは、運用の通知の送り先（プラットフォームの設計の SNS。#13）がまだスタックに無いためである。ログの error を拾う警報が入れば、そこから届く（未確認: 警報の置き場を #13 の実装で確かめる）。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 前の回が終わる前の次の回 | `db-local` の同じブリッジの行 | 取らない。消す処理は何度行っても同じ結果になる | 印は残りが無いときだけ消すので、2 つの回のどちらが先に終わっても消し残らない |
| 消す仕事とブリッジの要求 | 外したブリッジの行 | 外したブリッジの要求は 2 の行で 401 になり、何も書かない | 無し |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `purgeRetiredBridges` | 引いたブリッジの数・消し終えた数・残した数・24 時間を超えた数 | ログの info。24 時間を超えた数が 1 以上なら error | ブリッジの名前・利用者の ID・本文 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/` の起点（`api-fn.ts`・`census.ts`） | `ls apps/api/src/entries` | 定期の起点は無い。ログと時計の作り方は `api-fn.ts` に倣う |
| `purgeRetiredBridges` | `Db.queryIndex`（`packages/core/src/db.ts`） | ファイルを読んだ | 使う |
| `purgeBridge` | `Db.query`・`Db.transactWrite` | 同上 | 使う（25 件ずつ消す） |

### 単体テストの観点

`apps/api/test/scheduled-fn.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `purgeBridge` | 会話・項目・元の行の ID の印が消え、印が消える | 項目が 0 件。25 件ちょうど | 途中の障害で印が残り、次の呼び出しで残りが消える |
| `purgeRetiredBridges` | 印の立つブリッジだけを消す | 外してから 24 時間ちょうどは error を出さない | 24 時間を超えた件数が error に出る |
| `createScheduledHandler` | 仕事を順に呼ぶ | — | 仕事が投げても関数は正常に終わる |

## ブリッジ

満たす決定: 決定 2・4・5・8・9、受け入れ条件 2・6・7・8、I34

分け方の理由: サブコマンドごとにファイルを分け、NDF を呼ぶ部分（`ndf.ts`）と NDF の行を会話の項目へ直す部分（`convert.ts`）を分ける。`convert.ts` が腐敗防止層になり、NDF の語（ラッパー・セグメント）を API へ持ち込まない（remote.md の「コンテキスト」）。要求を 1 本送る部分（`client.ts`）を 1 つにして、送る時刻のファイル・token の差し替え・サーバーの nonce を 1 か所で進める。何を送るかの選び方（`nextSend`）は、時計と状態だけを受ける関数にして、単体テストで規則を確かめる。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `main` | `apps/bridge/src/main.ts` | 新設 | `(argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>` | `init`・`register`・`run`・`--version` を振り分け、終了コードを返す |
| `configDir` | `src/config.ts` | 新設 | `(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string) => string` | macOS は `~/Library/Application Support/nd-bridge/`、ほかは `$XDG_CONFIG_HOME/nd-bridge/`（無ければ `~/.config/nd-bridge/`） |
| `readState` | 同上 | 新設 | `(dir: string) => Promise<BridgeState \| null>` | `state.json` を読み、形が違えば `null` |
| `writeState` | 同上 | 新設 | `(dir: string, state: BridgeState) => Promise<void>` | 一時のファイルへ 0600 で書いて名前を替える |
| `acquireLock` | 同上 | 新設 | `(dir: string) => Promise<() => Promise<void>>` | `lock` を排他で作り、解く関数を返す。取れなければ投げる |
| `initCommand` | `src/keys.ts` | 新設 | `(dir: string, out: Writable) => Promise<number>` | P-256 の鍵の組を作って `state.json` に置き、フィンガープリントを出す |
| `registerCommand` | `src/register.ts` | 新設 | `(dir: string, opts: { api: string }, io: Io) => Promise<number>` | 標準入力の token を受け、宛先を固定し、最初のハートビートを送る |
| `readSecretLine` | 同上 | 新設 | `(input: Readable) => Promise<string>` | 標準入力から 1 行を読み、端末なら入力を表示しない |
| `runCommand` | `src/run.ts` | 新設 | `(dir: string, io: Io) => Promise<number>` | ロックを取り、ラッパーの会話を読み、`nextSend` が選んだ要求を間隔ごとに 1 本送り、シグナルで止まる |
| `nextSend` | 同上 | 新設 | `(s: SendView, nowMs: number) => { kind: "heartbeat" \| "messages" \| "wait"; atMs: number }` | 次に送るものと送ってよい時刻を決める |
| `intervalFrom` | 同上 | 新設 | `(value: unknown, last: number \| null) => number` | 応答の `request_interval_seconds` を読み、無い・読めない・2 秒より短いときの値を決める |
| `sendSigned` | `src/client.ts` | 新設 | `(route: BridgeRoute, body: unknown, ctx: ClientContext) => Promise<SendResult>` | 送る時刻をファイルへ書いてから proof を付けて送り、応答の nonce と token を状態へ書く |
| `listOrganizerWrappers` | `src/ndf.ts` | 新設 | `(exec: Exec) => Promise<readonly Wrapper[]>` | `ndf relay ls` の JSON から、役割が `organizer` の行だけを返す |
| `followLog` | 同上 | 新設 | `(name: string, after: string \| null, spawn: Spawn) => AsyncIterable<NdfLogLine>` | `ndf relay log <名前> --after <カーソル> --follow` の行を読む |
| `ndfVersion` | 同上 | 新設 | `(exec: Exec) => Promise<string \| null>` | `ndf --version` の値を返す |
| `toMessageItem` | `src/convert.ts` | 新設 | `(line: NdfLogLine) => MessageItem \| null` | NDF の行を会話の項目へ直し、本文に `redactText` を掛け、16,000 字で切る。送らない種類は `null` |
| `bundle` | `scripts/bundle.ts` | 新設 | `() => Promise<void>` | esbuild で `src/main.ts` を `dist/nd-bridge.mjs` に束ねる（Node.js 24 の ESM） |

- `writeState`・`sendSigned`
  - 副作用: 設定のディレクトリのファイルを書く（0600）。`sendSigned` は API へ HTTPS で送り、リダイレクトを追わない
- `runCommand`
  - 副作用: `ndf relay ls`・`ndf relay log` の子のプロセスを起こす。会話の記録のファイルと NDF の保存先に書かない（受け入れ条件 8）
- `sendSigned`
  - 事後条件: 応答の 2xx の後は、状態のサーバーの nonce と token（差し替えたら新しい値）と送った位置が、応答の値になっている。ほかの応答では送った位置を進めない

決めたことと理由:

- 状態のファイルは `state.json`（宛先・ブリッジの ID・token・鍵・サーバーの nonce・ラッパーごとの送った位置・最後に受けた間隔）、`send-at`（次に送る要求の時刻）、`lock` の 3 つにする。`send-at` を別のファイルにするのは、送るたびに書くので、鍵を含む `state.json` を書き直す回数を減らすためである
- `acquireLock` は `lock` を排他で作り（`open` の `wx`）、プロセスの ID を書く。そのプロセスが無ければ古いロックとして消して取り直す。remote.md の「同じ鍵で 2 つ動かさない」を満たす
- ラッパーごとの `followLog` は並べて読むが、API への要求は `sendSigned` を通る 1 本だけにする。読んだ項目はメモリのキューに入れ、送った位置は API の応答の後にだけ進める

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `initCommand` | すでに鍵がある | 2 回目の `init` | `readState` | 止める | 「すでに鍵があります」と今のフィンガープリント。終了コード 1 | 作り直すなら設定のディレクトリを消す |
| `registerCommand` | token の形が違う | 写し間違い | `bridgeToken` の検査 | 止める | 「登録の token の形が違います」。終了コード 2 | 画面で登録し直す |
| `registerCommand` | 401 | 期限の後・フィンガープリントの違い | `sendSigned` | 止める | 401 の理由と、画面で登録し直す案内。終了コード 1 | 同上 |
| `writeState` | 書けない | ディスクの空き・権限 | `fs` の書き込み | 呼び出し元へ投げる（一時のファイルを消す） | 「設定を書けません」とパス。終了コード 1 | 元の `state.json` は名前を替える前なので残る。直して起動し直す |
| `runCommand` | ロックを取れない | 同じ設定で別の `run` が動いている | `acquireLock` | 止める | 「別のブリッジが動いています」。終了コード 1 | 片方を止める |
| `runCommand` | 役割が `organizer` のラッパーが無い | `ndf relay run` の外で起動している | `listOrganizerWrappers` | 既定値で続ける（ハートビートだけ送る） | 端末に `ndf relay run --name <名前> --role organizer` での起動の仕方を 1 回出す | ラッパーが現れたら読み始める |
| `runCommand` | `ndf` が無い・NDF が古い | NDF の版 | `ndfVersion`・`ndf relay log` の終了コード | 止める | 求める NDF の版を出す。終了コード 1 | NDF を上げて起動し直す |
| `followLog` | 知らない名前（終了コード 2）・子が落ちる | ラッパーが消えた | 子の終了 | 既定値で続ける（そのラッパーの読み取りをやめ、次の `ls` で決め直す） | 無し | 自動 |
| `sendSigned` | つながらない・5xx | API の障害 | `fetch` | 再試行（送った位置を進めず、間隔を倍にして 60 秒まで延ばす） | 端末に 1 分に 1 回まで「送れません。送り直します」 | 自動 |
| `sendSigned` | 401 `use_dpop_nonce` | サーバーの nonce が古い | 応答 | 再試行（`DPoP-Nonce` の値で作り直し、間隔の後に送る） | 無し | 自動 |
| `sendSigned` | 401 `machine_suspended`・`machine_deleted` | 止めた・外した・token の期限（最後のハートビートから 90 日）を過ぎた（判定の表の 2・11・12 の行） | 応答 | 止める | 「このマシンは止められたか外されました。画面で登録し直してください」。終了コード 3 | 設定のディレクトリを消して登録し直す |
| `sendSigned` | 401 `unauthorized` | 状態のファイルの token がどの要約値とも合わない・ブリッジの行が無い（1 の行） | 応答 | 止める | 「このマシンの token が受け付けられません。画面で登録し直してください」と理由。終了コード 3 | 同上 |
| `sendSigned` | 401 `dpop_invalid`（本文の理由 `clock_skew`） | 手元の時計が API の時刻と 300 秒を超えてずれている（8 の行） | 応答 | 止める（送り直しても同じ結果になる） | 「手元の時計が API の時刻とずれています。時計を合わせて起動し直してください」。終了コード 1 | 時計を合わせて起動し直す |
| `sendSigned` | 401 `dpop_invalid`（理由 `clock_skew` でない）・`dpop_replayed` | proof の形・署名・`ath`・`htm`・`htu`・`bdh`・`rqn` の不一致、proof の鍵が登録した鍵と違う、`jti` の重なり（3〜7・9 の行） | 応答 | 再試行（送った位置を進めず、新しい `jti` で proof を作り直し、間隔の後に送る）。転送の壊れと区別できないためである（machine.md の 5 の行）。同じ 401 が 3 回続いたら止める | 止めるときだけ「要求の署名が受け付けられません（<理由>）。設定のディレクトリを消して登録し直してください」。終了コード 3 | 設定のディレクトリを消して登録し直す |
| `sendSigned` | 上に無い理由の 401 | API の版の違い | 応答 | 止める | 「API が要求を受け付けません（<理由>）」。終了コード 1 | ブリッジを上げて起動し直す |
| `sendSigned` | 409 `token_conflict`・応答を受けられない | 並行の要求・応答の喪失 | 応答 | 再試行（machine.md の決定 163 の待ちの時間の後、同じ token で） | 無し | 自動 |
| `sendSigned` | 400 | 送信の形の誤り | 応答 | 1 件ずつに分けて送り直し、なお 400 の項目は捨てて位置を進める | ログに種類だけ | 自動 |
| `toMessageItem` | 知らない種類の行 | NDF の版の違い | 種類の照合 | 既定値で続ける（`null` を返し送らない） | ログに種類だけ | 無し |

401 を受けたら、`use_dpop_nonce` を除き、応答の理由を端末へそのまま出す。2 秒ごとに同じ 401 を送り続けないように、再試行するのは `use_dpop_nonce` と、3 回までの `dpop_invalid`・`dpop_replayed` だけにする。登録の最初のハートビートの 401（フィンガープリントの違いなど）は `registerCommand` の行のとおりで、この表の再試行を当てない。

終了コードは、0 が正常、1 が手元で直せる失敗、2 が入力の形の誤り、3 が登録し直しの要る状態とする。利用者が常駐の設定（決定 9）で再起動の要否を分けられるようにするためである。

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `nextSend` | 前の要求から間隔が過ぎていない | `wait`（`atMs` は前の要求の時刻 + 間隔） |
| `nextSend` | 前のハートビートから 60 秒を過ぎた | `heartbeat` |
| `nextSend` | 60 秒を過ぎておらず、送っていない項目がある | `messages`（最大 100 件・256 KB） |
| `nextSend` | どちらも無い | `wait`（#400 が `inputs.list` を足す） |
| `intervalFrom` | 値が 2 か 15 | その秒数 |
| `intervalFrom` | 値が無い（401・409・5xx） | 最後に受けた値。まだ無ければ 2 |
| `intervalFrom` | 読めない・2 より短い | 2 |

- 繰り返しの終わる条件: `run` は SIGINT・SIGTERM か、終了コード 3 の応答で止まる。止まるときはロックを解き、子のプロセスを止める
- 起動のとき: `send-at` の時刻から 2 秒が過ぎるまで待つ。ファイルが無いか読めなければ 2 秒待つ（remote.md の「再起動の後も守る」）

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `sendSigned` | `createDpopProof`（`packages/core/src/auth/dpop.ts`） | この詳細設計 | 使う |
| `toMessageItem` | `redactText`（`packages/core/src/redact.ts`） | 同上 | 使う |
| `initCommand` | jose の `generateKeyPair`・`exportJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `bundle` | esbuild（LIB3。`infra` が依存している） | `npm view esbuild` の結果（設計書の LIB3） | 使う |
| `listOrganizerWrappers` | `ndf relay ls` の出力 | 2026-12-09 に開発のマシンで `ndf relay ls` を打った | 使う。出力は `items` の配列を持つ JSON。役割の項目の名前は NDF のリリースで確かめる（未確認: 11.3.4 の行に役割の項目を見ていない） |
| `configDir` | 既存の設定のディレクトリの部品 | `apps/` と `packages/` を `XDG_CONFIG_HOME` で検索した | 無い。自分で書く |
| `main`・`registerCommand`・`readSecretLine`・`runCommand` | Node.js の `node:util` の `parseArgs`・`node:readline` | Node.js 24 の標準の部品 | 使う。引数の読み取りと 1 行の読み取りは標準の部品で足り、ライブラリを足さない |
| `readState`・`writeState`・`acquireLock` | `node:fs/promises` の `open`（`wx`）・`rename`・`chmod` | 同上 | 使う |
| `nextSend`・`intervalFrom` | 今の手元のマシンの部品 | `apps/` と `packages/` を `heartbeat` で検索した | 無い（#7 は未実装）。自分で書く |
| `followLog`・`ndfVersion` | `node:child_process` の `spawn`・`execFile` | Node.js 24 の標準の部品 | 使う |

### 単体テストの観点

`apps/bridge/test/` に置き、`ndf` は偽のコマンド（決まった JSON を出すスクリプト）で、API は偽の HTTP のサーバーで差し替える。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `configDir` | macOS と Linux の場所 | `XDG_CONFIG_HOME` が無い | — |
| `writeState` | 書いたファイルが 0600 | — | 書けない場所で投げる |
| `acquireLock` | 取れて解ける | プロセスの無い古いロックを取り直す | 動いているプロセスのロックで投げる |
| `initCommand` | フィンガープリントを出す | — | 2 回目は終了コード 1 |
| `registerCommand` | 最初のハートビートで `online` になり状態を書く | — | 形の違う token は 2、401 は 1 |
| `nextSend` | 60 秒でハートビート、項目があれば `messages` | 間隔ちょうど・59 秒と 60 秒 | 間隔が過ぎる前は `wait` |
| `intervalFrom` | 2 と 15 | 値の無い応答で最後の値 | 1・`"2"`・負の値で 2 |
| `sendSigned` | 応答の nonce と token を状態へ書く | 401 `use_dpop_nonce` の後の送り直しも間隔を空ける。`dpop_invalid` が 2 回続いた後に通れば送り直しを続け、3 回続けば終了コード 3 で止まる | つながらない・5xx で位置が進まない。`machine_suspended`・`machine_deleted`・`unauthorized` で終了コード 3、`clock_skew` と知らない理由で終了コード 1 で止まり、どれも端末に理由が出る |
| `toMessageItem` | NDF の 7 種類の行を会話の項目の形へ変換し、伏せ字が掛かる | 16,000 字ちょうどと超え | ツールの入力・結果・考えの過程・知らない種類は `null` |
| `runCommand` | 役割が `organizer` のラッパーだけを読む。`ndf relay` の `ls`・`log` だけを呼ぶ | — | ラッパーが無いとき起動の仕方を出す |

## 画面

満たす決定: 決定 5・6、受け入れ条件 1・3・4・5・9

分け方の理由: R17 の会話の流れは、R15 の `Conversation` から流れの部分を `ConversationFlow` として切り出して使う。入力欄の無い会話を、R15 の部品に入力を隠す印を足して出すと、R15 の送る・取り下げるの処理と R17 の読むだけの処理が 1 つの部品に混ざるためである。2 秒ごとの読み出しは、前面にある間だけ動かす `useForegroundPolling` に分け、R2 の区画と R17 から使う。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ConversationFlow` | `apps/web/src/screens/conversation.tsx` | 新設 | `(props: { rows: readonly FlowRow[]; now: number }) => JSX.Element` | 会話の項目を書いた順に並べ、伏せ字と「続きは手元の端末で」を出す |
| `Conversation` | 同上 | 変更 | 変えない | 責務を移す: 会話の流れの描画を `ConversationFlow` に任せ、送る操作・取り下げる操作と入力欄だけを持つ |
| `LocalSession` | `apps/web/src/screens/local-session.tsx` | 新設 | `(props: { client: RouteClient<"R17">; io: ScreenIo; machineId: string; sessionName: string }) => JSX.Element` | R17。端末のキャッシュ（画面がブラウザの IndexedDB に置く会話の写し）を先に出し、2 秒ごとに `local_messages.list` を読んで足す |
| `useForegroundPolling` | 同上 | 新設 | `(read: () => Promise<void>, intervalMs: number) => { lastReadAt: number \| null; online: boolean }` | ページが前面にある間だけ間隔ごとに読み、背面に回ったら止める |
| `LocalMachinesSection` | `apps/web/src/screens/organizers.tsx` | 新設 | `(props: { client: RouteClient<"R2">; io: ScreenIo }) => JSX.Element` | R2 の「手元のマシン」の区画。マシンごとの見出しと、オーガナイザーの行を出す |
| `LocalMachinesSettings` | `apps/web/src/screens/me.tsx` | 新設 | `(props: { client: RouteClient<"R14">; io: ScreenIo }) => JSX.Element` | R14 の「手元のマシン」の節。名前・状態・外すボタン。`delete_reason` が `expired` の行は「外した」と出さず「登録の期限切れ」と出し、外すボタンを残す |
| `RegisterBridgeDialog` | 同上 | 新設 | `(props: { client: RouteClient<"R14">; download: Download \| null; onClose: () => void }) => JSX.Element` | 登録の 4 つの手順（中身は設計書の「入出力のコントラクト」の画面の表の R14 の行）を順に出し、token を 1 度だけ出す |

- `RegisterBridgeDialog`
  - 事後条件: ダイアログを閉じたら、token を画面の状態から消している。token を端末のキャッシュ（ブラウザの IndexedDB）と localStorage に書かない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `LocalSession` | 読み出しが 404 | 外した・本人でない | 応答 | 止める（読み出しを止める） | 「見つかりません」 | 無し |
| `LocalSession` | つながらない | 画面の端末の回線 | `useForegroundPolling` | 再試行（次の間隔） | 端末のキャッシュの分と最後に読んだ時刻 | 自動 |
| `RegisterBridgeDialog` | 409 `local_machine_limit` | 上限 | 応答 | 止める | 上限の文言 | マシンを外せば再実行できる |
| `RegisterBridgeDialog` | 配布物の値が無い（`download` が `null`） | スタックが配布物を置いていない | `local_machines.list` の応答 | 止める（手順 (1) を出さない） | 「ブリッジのファイルを用意できていません」 | 反映の後に開き直す |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| R17 の行 | 定数 | `apps/web/src/routes/route-table.ts` | `["R17", "/m/:machineId/sessions/:sessionName", "main", "localSession", true, "organizers"]` |
| 写しの種類 | 定数 | `apps/web/src/offline/snapshot-kinds.ts` | `local-machines`（`local_machines.list`・`local_sessions.list`）、`local-messages`（`local_messages.list`、上限 200 件。R15 の `organizer-messages` と同じ） |
| 読み出しの間隔 | 定数 | `local-session.tsx` | 2,000 ミリ秒（決定 205） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `ConversationFlow` | `Conversation`（`apps/web/src/screens/conversation.tsx`） | ファイルを読んだ | 流れの描画を切り出して使う |
| `useForegroundPolling` | `visible-reload.ts`・`read.ts`（`apps/web/src/screens/shared/`） | `ls apps/web/src/screens/shared` | 前面に戻ったときの読み直しは `visible-reload.ts` を使い、間隔の読み出しだけを足す（未確認: `visible-reload.ts` の中身を読んでいない。実装で合わなければ自分で書く） |
| `LocalSession`・`LocalMachinesSection`・`LocalMachinesSettings` | 端末のキャッシュ（`apps/web/src/offline/cache-store.ts`）と `read-state.tsx` | `ls apps/web/src/offline`・`ls apps/web/src/screens/shared` | 使う（写しの種類を足すだけ） |
| `RegisterBridgeDialog` | `settings-parts.tsx`・`form.ts` | `ls apps/web/src/screens/shared` | 使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ConversationFlow` | 書いた順に並ぶ。伏せ字がそのまま出る | `truncated` の項目に「続きは手元の端末で」 | — |
| `useForegroundPolling` | 前面で 2 秒ごとに読む | 背面に回ると止まり、戻ると読み直す | 読み出しの失敗で止まらない |
| `LocalSession`（e2e `apps/web/e2e/local-machines.spec.ts`） | 開いている間に足した項目が、再読み込みなしで末尾に出る | 100 件を超える分がカーソルで続けて出る | 外した後は「見つかりません」 |
| `RegisterBridgeDialog` | 4 つの手順が順に出る。閉じると token が消える | — | 409 で上限の文言 |
| ルートの表（`apps/web/test/route-table.test.ts`・`apps/web/e2e/routes.spec.ts`） | 17 本を前提にし、生成物と一致する | — | 本数が食い違うと落ちる |

## スタック

満たす決定: 決定 1・3・5・7

分け方の理由: 表は今の `ServiceTable` が `TABLES` の定義から作るので、`tables.ts` に `local` を足せば `app-stack.ts` は 1 行を足すだけになる。定期ジョブと配布物は、`AppStack` のコンストラクターが長いので private のメソッドに分ける（今の `addGithubIdpFunction` に倣う）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `bridgeDownloadName` | `infra/lib/naming.ts` | 新設 | `(sha256Hex: string) => string` | `downloads/nd-bridge-<SHA-256 の先頭 12 字>.mjs` を返す |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | 変えない（`AppStackProps` に任意の `bridgeBundlePath` を足す） | 責務を足す: 表 `local`・受け口 `bridge` の経路（JWT の認可なし）・定期ジョブ・配布物 |
| `addLocalPurgeSchedule` | 同上 | 新設 | `(props: { table: ServiceTable; names: Names }) => NodejsFunction` | 定期ジョブの関数と、EventBridge Scheduler の 10 分ごとのスケジュールを作る |
| `addBridgeDownload` | 同上 | 新設 | `(props: { bucket: IBucket; distribution: IDistribution; bundlePath: string }) => { url: string; sha256: string }` | 束ねたファイルの SHA-256 を合成のときに求め、`/downloads/` へ置き、URL と値を返す |

- `addBridgeDownload`
  - 事前条件: `npm run build:web` の前段で `apps/bridge/dist/nd-bridge.mjs` ができている。そのために、`package.json` の `build:web` に `npm run build -w apps/bridge` を前置きする
  - 副作用: 合成のときにファイルを読む。置き場は画面の配信のバケットで、`prune: false` のまま古いファイルを残す

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `addBridgeDownload` | 束ねたファイルが無い | ブリッジを束ねていない | 合成 | 止める（合成で投げる） | `npm run nd-setup -- diff` と準備の段が失敗する | `npm run build:web` を打ってやり直す |

`addLocalPurgeSchedule` は、合成の時に失敗する入力を持たない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `addLocalPurgeSchedule` | `aws-cdk-lib/aws-scheduler` の `Schedule`・`ScheduleExpression.rate` と `aws-scheduler-targets` の `LambdaInvoke` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 2.277.0 で安定版であることを実装で型から確かめる。設計書の「確かめられなかったこと」の 2 行目） |
| `addBridgeDownload` | `BucketDeployment`・`Source.asset`（今の `WebDeployment`） | `infra/lib/app-stack.ts` を読んだ | 使う。`destinationKeyPrefix` で `downloads/` に置く |
| `bridgeDownloadName` | `naming.ts` の名前の関数 | ファイルを読んだ | 同じ形で足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `AppStack`（`infra/test/app-stack.test.ts`） | 表 `local` が TTL と索引 `purge-pending` を持つ。API の関数が `LOCAL_TABLE`・`BRIDGE_DOWNLOAD_URL`・`BRIDGE_SHA256` を持つ | — | — |
| `ApiRoutes`（`infra/test/api-routes.test.ts`） | `bridge` の 2 経路が JWT の認可を持たずに作られる | — | 知らない受け口で投げる |
| `addLocalPurgeSchedule`（`infra/test/scheduled.test.ts`） | rate 10 分のスケジュールが定期ジョブの関数を指す | — | — |
| `addBridgeDownload` | 置き場の名前が SHA-256 の先頭 12 字を持つ | — | ファイルが無いと合成で投げる |
| `bridgeDownloadName` | 64 字の値から名前を作る | — | — |
