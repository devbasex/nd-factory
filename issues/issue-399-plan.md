# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする実装計画（#399）

受け入れ条件のハッシュ値: #399=bfd88ca25cf0

## 関連リンク

- 要求仕様: [issue-399-requirements.md](./issue-399-requirements.md)（元の Issue は [#399](https://github.com/devbasex/nd-factory/issues/399)）。受け入れ条件は `399:<番号>` で指す
- 設計書: [issue-399-design.md](./issue-399-design.md)。詳細設計書は [issue-399-design-detail.md](./issue-399-design-detail.md)
- モード: `standard`（工程の入力）。種類が機能追加で、公開インタフェースが変わり（要求仕様の「影響」の表）、触るファイルが 4 を超えるので、実装計画を省ける条件に当たらず、実装計画を書く

## 修正対象

詳細設計書の「モジュールマップ」の表と、構成要素ごとの関数の仕様から引き写す。関数ごとのシグネチャと責務は詳細設計書の表が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operation.ts` | 型 `Endpoint` に `bridge` を足す |
| `packages/contracts/src/ids.ts`・`packages/contracts/src/tokens.ts` | ID の頭 `brg` と、ブリッジの token の形 `bridgeToken`（`ndfb_`）を足す |
| `packages/contracts/src/tables.ts` | 表 `local` と疎な索引 `purge-pending` を足す |
| `packages/contracts/src/rows/local.ts`（新設） | `db-local` の行の形と、キーの関数 `bridgeKey`・`bridgeOwnerKey`・`localSessionKey`・`localMessageKey`・`sourceMarkKey`・`readMarkKey` |
| `packages/contracts/src/rows/users.ts`・`packages/contracts/src/operations/delegations.ts` | 委任の行と発行の入力欄に印 `scope_local_machines` を足し、範囲の並びの `.min(1)` を印のあるときだけ外す |
| `packages/contracts/src/operations/local.ts`（新設） | 手元の会話の 5 操作と `LOCAL_READ_OPERATIONS` |
| `packages/contracts/src/operations/bridge-endpoint.ts`（新設） | ブリッジの 2 ルートの行と、`heartbeatRequest`・`heartbeatResponse`・`messagesRequest`・`messagesResponse` |
| `packages/contracts/src/operations/index.ts` | 操作の表に 7 行を足す |
| `packages/contracts/data/secret-shapes.json` | 秘密の形を 5 つ足す |
| `packages/contracts/data/ndf-contract-use.json` | ブリッジが使う NDF のコマンドを足す |
| `packages/contracts/generated/` の `openapi.json`・`operations.schema.json`・`mcp-tools.json`・`reasons.json`・`routes.json`・`input-fields.md`・`dummy/` の手元の会話と委任の分 | `npm run generate` で作り直す（手で直さない） |
| `packages/core/src/redact.ts` | 文の伏せ字 `redactText` を足す |
| `packages/core/src/auth/dpop.ts`（新設）・`packages/core/package.json` | `createDpopProof`・`verifyDpopRequest`・`bodyDigest`。依存に jose を足す |
| `packages/core/src/auth/authenticate.ts`・`packages/core/src/authorize.ts` | 委任の主体の範囲に印を写す。`requestReject` が範囲の空の委任を 3 つの読み出しの外で拒む |
| `packages/core/src/audit.ts`・`packages/core/src/db.ts` | 入口の型に `bridge`、表の用途に `local` を足す |
| `apps/api/src/modules/local/`（新設）の `index.ts`・`visibility.ts`・`machines.ts`・`reads.ts`・`bridge-auth.ts`・`bridge-routes.ts`・`accept.ts`・`rows.ts` | 手元の会話のモジュール（5 操作のハンドラー・I30 の判定・ブリッジの照合と 2 ルート・項目の受け取り・行の読み書き） |
| `apps/api/src/entries/api-fn.ts` | `/v1/bridge/` の経路を `createBridgeHandler` へ渡し、ハンドラーの表と認可の読み手をつなぐ |
| `apps/api/src/entries/scheduled-fn.ts`（新設） | 定期ジョブの起点と、外したブリッジの分を消す仕事 |
| `apps/bridge/`（新設）の `src/main.ts`・`src/config.ts`・`src/keys.ts`・`src/register.ts`・`src/run.ts`・`src/client.ts`・`src/ndf.ts`・`src/convert.ts`・`scripts/bundle.ts` | ブリッジの `init`・`register`・`run` と、`nd-bridge.mjs` への束ね |
| `apps/web/scripts/build-route-operations.ts`・`apps/web/src/routes/route-table.ts`・`apps/web/src/routes/route-operations.generated.ts`・`apps/web/src/routes/router.tsx` | ルート R17 を足し、ルートの本数を 17 にする |
| `apps/web/src/screens/conversation.tsx` | 会話の流れを `ConversationFlow` として入力欄から切り離す |
| `apps/web/src/screens/local-session.tsx`（新設） | R17 の `LocalSession` と `useForegroundPolling` |
| `apps/web/src/screens/organizers.tsx`・`apps/web/src/screens/me.tsx` | R2 の `LocalMachinesSection`、R14 の `LocalMachinesSettings`・`RegisterBridgeDialog` |
| `apps/web/src/app/compose.ts`・`apps/web/src/offline/snapshot-kinds.ts`・`apps/web/src/i18n/ja.json`・`apps/web/src/i18n/en.json` | 配線・写しの種類 2 つ・文言 |
| `infra/lib/api-routes.ts`・`infra/lib/naming.ts`・`infra/lib/app-stack.ts` | 受け口 `bridge`、配布物の名前 `bridgeDownloadName`、表・定期ジョブ（`addLocalPurgeSchedule`）・配布物（`addBridgeDownload`） |
| `package.json` | `build:web` の前にブリッジを束ねる |
| `ndf-pin.json` | `ndf relay log` と `ndf relay run --role organizer` が入った NDF の版へ上げる |
| `docs/design/` の `overview.md`・`api.md`・`data.md`・`screens.md`・`detail.md`・`remote.md` | remote.md の API の操作・データ・画面・不変条件を全体の文書へ移す（remote.md の決定 213） |
| テスト | `packages/contracts/test/local-operations.test.ts`（新設）、`packages/core/test/` の `redact.test.ts`・`dpop.test.ts`（新設）・`authorize.test.ts`、`apps/api/test/modules/local.test.ts`（新設）・`apps/api/test/scheduled-fn.test.ts`（新設）、`apps/bridge/test/`（新設）、`apps/web/test/route-table.test.ts`・`apps/web/test/me-screen.test.tsx`、`apps/web/e2e/routes.spec.ts`・`apps/web/e2e/local-machines.spec.ts`（新設）、`infra/test/` の `api-routes.test.ts`・`app-stack.test.ts`・`scheduled.test.ts`（新設） |

`apps/web/test/me-screen.test.tsx` と `apps/bridge/test/` の個々のファイル名（`config.test.ts`・`register.test.ts`・`client.test.ts`・`run.test.ts`・`convert.test.ts`・偽の `ndf` の `fake-ndf.mjs`）は、詳細設計書の表に無い。前者は R14 の今の単体テストの置き場で、後者は詳細設計書の「`apps/bridge/test/` に置く」を具体的なファイルに割ったものである。

## タスク分解

分け方と順番の理由: 種類が機能追加なので、最初に今の振る舞いを縛る退行テストを置く（Task 1）。この課題が今の判定を変えるのは、委任の範囲の判定（範囲が空の委任を拒む）と秘密の形のデータ（`redact` にも足した形が効く）の 2 か所なので、その 2 つの今の振る舞いを縛る。全体の設計の文書へ移す作業（Task 2）は、remote.md の決定 213 が「実装の最初の作業」としているので早く置く。コードは依存の向きで並べる。まず形の正本と横断の部品（Task 3〜6）を作り、それを使う API のモジュール（Task 7〜11）・ブリッジ（Task 12〜13）・スタック（Task 14）・画面（Task 15〜16）を、受け入れ条件を 1 つずつ満たす機能の単位で足す。API のモジュールは「本人が登録する → 本人が読む → ブリッジが認証される → ブリッジが送ったものを受け取る」の順にし、各タスクの終わりで、偽の表の上で場面が 1 つ通るようにする。NDF の版を上げるタスク（Task 17）は、`ndf relay log` と `ndf relay run --role organizer` が入った NDF のリリースを待つので最後に置く。それより前のタスクは、偽の `ndf` で進められる（設計書の「影響と危険」の 2 行目）。

### Task 1: 今の委任の判定と伏せ字の振る舞いを退行テストで縛る

- **対象ファイル:** `packages/core/test/authorize.test.ts`、`packages/core/test/redact.test.ts`
- **変更内容:** 範囲の並びが 1 件以上の委任について、プロジェクト・チーム・利用者を対象にする操作の今の判定（通す・403・404）を縛るテストを足す。今の `redact` が、既存の 10 の形に当たった値を丸ごと `[redacted]` にし、当たらない値を残すことを縛るテストを足す。どちらも今あるテストで足りている分は足さない
- **満たす受け入れ条件:** 399:9
- **進め方:** 今のコードで通るテストを書く（退行テストなので最初から通る）。Task 4・6 の変更の後も通り続けることを、その単位で確かめる

### Task 2: remote.md の API・データ・画面・不変条件を全体の設計の文書へ移す

- **対象ファイル:** `docs/design/overview.md`、`docs/design/api.md`、`docs/design/data.md`、`docs/design/screens.md`、`docs/design/detail.md`、`docs/design/remote.md`
- **変更内容:** remote.md の「全体の文書へのまとめ直し」の表のとおりに移し、移した節を remote.md ではリンクに置き換える。api.md の決定 49（委任の範囲の種類）と screens.md の決定 21（ルートの数を 17 本にする）を直す。移す先の表に、ほかの作業の行が入っていても書き換えず、末尾に行を足す
- **満たす受け入れ条件:** 無し（設計の文書の整理。受け入れ条件の振る舞いは変えない）
- **進め方:** テスト駆動を適用しない（文書だけ）。移した後に、remote.md の「移した後も残る節」の並びと、全体の文書の表の末尾の行を読み合わせ、`npm run check` の参照の検査を通す

### Task 3: 手元の会話の操作・ブリッジのルート・db-local の行の形を形の正本に足す

- **対象ファイル:** `packages/contracts/src/operation.ts`、`packages/contracts/src/ids.ts`、`packages/contracts/src/tokens.ts`、`packages/contracts/src/tables.ts`、`packages/contracts/src/rows/local.ts`、`packages/contracts/src/operations/local.ts`、`packages/contracts/src/operations/bridge-endpoint.ts`、`packages/contracts/src/operations/index.ts`、`packages/contracts/test/local-operations.test.ts`、`packages/core/src/db.ts`、`packages/core/src/audit.ts`、`packages/contracts/generated/` の作り直す分
- **変更内容:** 詳細設計書の「形の正本」の節のとおりに足す。`core` の `db.ts` と `audit.ts` は、表の用途の並びと入口の型が `contracts` と別に持っているので、同じ変更で `local` と `bridge` を足す。生成物は `npm run generate` で作り直す
- **満たす受け入れ条件:** 無し（後のタスクが使う形。399:1〜8 の土台）
- **進め方:** 先に `local-operations.test.ts` に 7 行の経路・見本の形・`create`・`delete` の `human_only`・`bridgeToken` の境界と、キーの関数のテストを書いて落とす → 形を足して通す → `npm run generate` で生成物を作り直し、`npm run generate:check` が差を出さないことを確かめる → 整理

### Task 4: 文の中の秘密の形だけを伏せ字にする

- **対象ファイル:** `packages/contracts/data/secret-shapes.json`、`packages/core/src/redact.ts`、`packages/core/test/redact.test.ts`
- **変更内容:** 秘密の形を 5 つ足し、`redactText` を足す。足した形は今の `redact` にも効く（詳細設計書の「文の伏せ字」の単体テストの観点の 2 行目）。足した形が今の見本・文書・生成物に当たったら、作り物の値に直す（直すファイルは、このタスクの変更内容に理由を添えて足す）
- **満たす受け入れ条件:** 399:7
- **進め方:** 先に、当たった部分だけが `[伏せ字: <名前>]` になること・`END` の無い秘密鍵・`token=ndfb_…` の重なり・2 回通しても変わらないことのテストを書いて落とす → `redactText` を足して通す → `npm run check` と漏れの検査で、足した形の当たりが無いことを確かめる → 整理

### Task 5: DPoP の proof を作り、要求を判定の表の順に照合する

- **対象ファイル:** `packages/core/package.json`、`packages/core/src/auth/dpop.ts`、`packages/core/test/dpop.test.ts`、`package-lock.json`
- **変更内容:** jose を依存に足し、`createDpopProof`・`verifyDpopRequest`・`bodyDigest` を足す。照合は machine.md の「要求の検証の判定」の 1〜12 の行を上から順に当て、書く値は結果として返す（詳細設計書の「DPoP の部品」の節）
- **満たす受け入れ条件:** 399:6
- **進め方:** 先に、作った proof が 13 の行で通ること、1〜12 の行を 1 つずつ起こしたときの行の番号・理由・通知・止めるかのテストを書いて落とす → 実装して通す → 整理。`packages/core` の画面が使うモジュールは `node:` の組み込みを読まない決まり（AGENTS.md）なので、`bodyDigest` は WebCrypto を使う

### Task 6: 範囲が空の委任を手元の会話の 3 つの読み出しの外で拒む

- **対象ファイル:** `packages/contracts/src/rows/users.ts`、`packages/contracts/src/operations/delegations.ts`、`packages/core/src/auth/authenticate.ts`、`packages/core/src/authorize.ts`、`packages/core/test/authorize.test.ts`、`packages/contracts/generated/` の委任の分
- **変更内容:** 委任の行と発行の入力欄に印を足し、範囲の並びの `.min(1)` を印のあるときだけ外す。認証が主体に印を写す。`requestReject` が、範囲の並びが空の委任を `LOCAL_READ_OPERATIONS` の外で 403 `scope_insufficient` にする（設計書の決定 6）
- **満たす受け入れ条件:** 399:5
- **進め方:** 先に、範囲が空で印の立つ委任が 3 つの読み出しを呼べることと、操作の表のほかの全操作を表から機械で並べて呼ぶとどれも 403 か 404 になることのテストを書いて落とす → 判定を足して通す → Task 1 の退行テストが通り続けることを確かめる → 整理

### Task 7: 本人がマシンを登録し、一覧を読み、外す

- **対象ファイル:** `apps/api/src/modules/local/index.ts`、`apps/api/src/modules/local/visibility.ts`、`apps/api/src/modules/local/machines.ts`、`apps/api/src/modules/local/rows.ts`、`apps/api/src/entries/api-fn.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `createLocalHandlers`・`localTargetOf`・`localReadAllowed`・`localMachinesListHandler`・`localMachinesCreateHandler`・`localMachinesDeleteHandler`・`bridgeStateOf`・`buildRegister`・`buildRetire` を足し、`defaultApiDeps` にハンドラーの表と認可の読み手をつなぐ。上限の数の行（`USER#<利用者>` / `BRIDGE_COUNT`）も同じトランザクションで増減する
- **満たす受け入れ条件:** 399:1、399:5
- **進め方:** 先に、本人の登録で登録待ちの行と登録の行ができ token が `bridgeToken` に合うこと・10 件目は通り 11 件目は 409・委任からの `create` が 403・ほかの人と同じチームの人と印の無い委任とオーガナイザー専用の委任は一覧が空・外した後は 404・ほかの人のブリッジの ID で外すと 404 で行が変わらず印も立たない・期限を過ぎた登録待ちが 10 件あっても 11 件目を作れ、期限を過ぎた行を外せるのテストを、`apps/api/test/fake-store.ts` の偽の表の上で書いて落とす → 実装して通す → 整理

### Task 8: 本人が手元の会話と会話の項目を読む

- **対象ファイル:** `apps/api/src/modules/local/reads.ts`、`apps/api/src/modules/local/index.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `localSessionsListHandler`・`localMessagesListHandler`・`touchReadMark` を足し、ハンドラーの表に入れる
- **満たす受け入れ条件:** 399:4、399:5
- **進め方:** 先に、書いた順に出ること・100 件ちょうどで `next_cursor` が入り 101 件目が次で出ること・外したブリッジは 404・ほかの人は 404 か空・画面で読んだ時刻の 10 秒の条件と書き込みの障害で応答が変わらないことのテストを書いて落とす → 実装して通す → 整理

### Task 9: ブリッジの要求を照合し、ハートビートを受ける

- **対象ファイル:** `apps/api/src/modules/local/bridge-auth.ts`、`apps/api/src/modules/local/bridge-routes.ts`、`apps/api/src/modules/local/rows.ts`、`apps/api/src/modules/local/index.ts`、`apps/api/src/entries/api-fn.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `parseBridgeToken`・`authenticateBridge`・`suspendBridge`・`heartbeatsCreate`・`requestIntervalOf`・`readBridge`・`commitBridgeRequest`・`createBridgeHandler` を足す。`createApiHandler` が `/v1/bridge/` の経路を `deps.bridge` へ渡す。2 ルートの呼び出しを操作の記録に入口 `bridge` で残す
- **満たす受け入れ条件:** 399:1、399:6
- **進め方:** 先に、最初のハートビートで登録待ちから `online` へ移ること・フィンガープリントが違えば 401・token が無い・偽・`jti` の重なり・古い nonce が 401 で何も書かないこと・退いた token で「止めた」になり以後 401 `machine_suspended` になること・間隔が 30 秒の境で 2 と 15 に分かれることのテストを書いて落とす → 実装して通す → 整理

### Task 10: ブリッジが送った会話の項目を受け取って保存する

- **対象ファイル:** `apps/api/src/modules/local/accept.ts`、`apps/api/src/modules/local/bridge-routes.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `acceptMessageItem` と `messagesCreate` を足す。照合の書き込みを確定させてから、項目と元の行の ID の印を「無いときだけ作る」で書く。応答の手元の入力は空の配列にする
- **満たす受け入れ条件:** 399:2、399:7
- **進め方:** 先に、項目が保存されること・同じ元の行の ID の 2 回目が `duplicate`・送らない種類の項目だけが `rejected` でほかは保存されること・5 つの足した形と秘密鍵が当たった部分だけ伏せ字になること・16,000 字の境・途中の障害で 503 になり送り直しで重ならないことのテストを書いて落とす → 実装して通す → 操作の記録に本文が無いことを確かめる → 整理

### Task 11: 外したブリッジの分を定期ジョブで消す

- **対象ファイル:** `apps/api/src/entries/scheduled-fn.ts`、`apps/api/test/scheduled-fn.test.ts`
- **変更内容:** `createScheduledHandler`・`purgeRetiredBridges`・`purgeBridge` を足す。ブリッジの行そのものは消さない
- **満たす受け入れ条件:** 無し（非機能の運用・保守性の行）
- **進め方:** 先に、会話・項目・元の行の ID の印が消えて印が消えること・25 件ちょうど・途中の障害で印が残り次の呼び出しで残りが消えること・24 時間を超えた件数が error に出ること・仕事が投げても関数が正常に終わることのテストを書いて落とす → 実装して通す → 整理

### Task 12: ブリッジの鍵を作り、登録して最初のハートビートを送る

- **対象ファイル:** `apps/bridge/package.json`、`apps/bridge/tsconfig.json`、`apps/bridge/src/main.ts`、`apps/bridge/src/config.ts`、`apps/bridge/src/keys.ts`、`apps/bridge/src/register.ts`、`apps/bridge/src/client.ts`、`apps/bridge/scripts/bundle.ts`、`apps/bridge/test/config.test.ts`、`apps/bridge/test/register.test.ts`、`apps/bridge/test/client.test.ts`、`package-lock.json`
- **変更内容:** ワークスペース `apps/bridge` を足し、`main`（`init`・`register`・`--version` の振り分けと終了コード）・`configDir`・`readState`・`writeState`・`acquireLock`・`initCommand`・`registerCommand`・`readSecretLine`・`sendSigned`・`bundle` を足す。`package.json` と `tsconfig.json` は詳細設計書の表に無いが、新しいワークスペースを作るのに要る
- **満たす受け入れ条件:** 399:1
- **進め方:** 先に、設定のディレクトリの場所・0600 の書き込み・古いロックの取り直し・2 回目の `init` が終了コード 1・形の違う token が 2・401 が 1・応答の nonce と token を状態へ書き、つながらない間と 5xx で位置を進めないことのテストを、偽の HTTP のサーバーで書いて落とす → 実装して通す → `bundle` で `dist/nd-bridge.mjs` ができ、`node dist/nd-bridge.mjs --version` が動くことを確かめる → 整理

### Task 13: ブリッジがオーガナイザーの会話を読み、伏せ字にして 1 本ずつ送る

- **対象ファイル:** `apps/bridge/src/run.ts`、`apps/bridge/src/ndf.ts`、`apps/bridge/src/convert.ts`、`apps/bridge/src/main.ts`、`apps/bridge/test/run.test.ts`、`apps/bridge/test/convert.test.ts`、`apps/bridge/test/fake-ndf.mjs`
- **変更内容:** `runCommand`・`nextSend`・`intervalFrom`・`listOrganizerWrappers`・`followLog`・`ndfVersion`・`toMessageItem` を足し、`main` に `run` を足す。偽の `ndf` は remote.md の「NDF に足す契約」の出力の形で書く
- **満たす受け入れ条件:** 399:2、399:7、399:8
- **進め方:** 先に、役割が `organizer` のラッパーだけを読むこと・`ndf relay` の `ls` と `log` だけを呼ぶこと・ラッパーが無いとき起動の仕方を出すこと・`nextSend` の 59 秒と 60 秒の境・`intervalFrom` の値の読み方・7 種類の変換と伏せ字と 16,000 字の境・送らない種類が `null` になることのテストを書いて落とす → 実装して通す → 整理

### Task 14: 表 local・受け口 bridge の経路・定期ジョブ・配布物をスタックに足す

- **対象ファイル:** `infra/lib/api-routes.ts`、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/test/api-routes.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/scheduled.test.ts`、`package.json`
- **変更内容:** 受け口 `bridge` を JWT の認可なしで足し、表 `local`（TTL と索引 `purge-pending`）・定期ジョブの関数と 10 分ごとのスケジュール・`/downloads/` への配布物を足す。API の関数に `LOCAL_TABLE`・`BRIDGE_DOWNLOAD_URL`・`BRIDGE_SHA256`・`LOCAL_MACHINE_LIMIT` を渡す。`package.json` の `build:web` にブリッジの束ねを前置きする
- **満たす受け入れ条件:** 無し（399:1〜8 を検証環境で動かす土台。リリース後の確認で通る）
- **進め方:** 先に、表 `local` が TTL と索引を持つこと・`bridge` の 2 経路が JWT の認可を持たないこと・rate 10 分のスケジュールが定期ジョブの関数を指すこと・置き場の名前が SHA-256 の先頭 12 字を持つこと・束ねたファイルが無いと合成で投げることのテストを書いて落とす → 実装して通す → 整理。`aws-cdk-lib` 2.277.0 の `aws-scheduler` が安定版かを型から確かめる（詳細設計書の「スタック」の未確認）

### Task 15: R17 で手元の会話を開き、2 秒ごとに読んで末尾に足す

- **対象ファイル:** `apps/web/scripts/build-route-operations.ts`、`apps/web/src/routes/route-table.ts`、`apps/web/src/routes/route-operations.generated.ts`、`apps/web/src/routes/router.tsx`、`apps/web/src/app/compose.ts`、`apps/web/src/screens/conversation.tsx`、`apps/web/src/screens/local-session.tsx`、`apps/web/src/offline/snapshot-kinds.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/route-table.test.ts`、`apps/web/e2e/routes.spec.ts`、`apps/web/e2e/local-machines.spec.ts`
- **変更内容:** まず `Conversation` から会話の流れを `ConversationFlow` へ切り出す（振る舞いを変えない。R15 の今のテストで確かめる）。続けて R17 の行・`LocalSession`・`useForegroundPolling`・写しの種類 2 つを足し、ルートの本数を 17 にする
- **満たす受け入れ条件:** 399:3、399:4、399:9
- **進め方:** 切り出しは今の R15 の単体テストと e2e を通したまま行う → 次に、ルートの表が 17 本を前提にするテストと、R17 を開いている間に足した項目が再読み込みなしで末尾に出ること・100 件を超える分がカーソルで続けて出ること・背面で止まること・外した後は「見つかりません」の e2e を書いて落とす → 実装して通す → 整理。5 秒の条件は、画面を開いて 20 秒が過ぎた後に書いた項目で測る（設計書の「非機能の実現方式」の後ろの段落）

### Task 16: R14 でマシンを登録して外し、R2 にマシンとオーガナイザーの行を出す

- **対象ファイル:** `apps/web/src/screens/organizers.tsx`、`apps/web/src/screens/me.tsx`、`apps/web/src/app/compose.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/me-screen.test.tsx`、`apps/web/e2e/local-machines.spec.ts`
- **変更内容:** `LocalMachinesSection`・`LocalMachinesSettings`・`RegisterBridgeDialog` を足す。サービスのオーガナイザーの区画とは種類のバッジで見分ける（remote.md の決定 211）
- **満たす受け入れ条件:** 399:1、399:5
- **進め方:** 先に、登録のダイアログの 4 つの手順が順に出ること・閉じると token が消え端末のキャッシュと localStorage に書かれないこと・409 で上限の文言・配布物の値が無いとき手順 (1) を出さないこと・R2 の行から R17 が開くことのテストと e2e を書いて落とす → 実装して通す → 整理

### Task 17: NDF の版を上げ、ブリッジの使う NDF のコマンドを契約の照合に足す

- **対象ファイル:** `ndf-pin.json`、`packages/contracts/data/ndf-contract-use.json`、`apps/bridge/test/fake-ndf.mjs`
- **変更内容:** `ndf relay log` と `ndf relay run --role organizer` が入った NDF の版へ上げ、ブリッジの使い方（実行の場は手元）を NDF の契約の使い方に足す。インタフェースの ID は NDF が契約の一覧に載せた名前に合わせる。偽の `ndf` の出力を、リリースの出力（カーソルの形・`--follow` の止まり方）に合わせて直す
- **満たす受け入れ条件:** 399:8
- **進め方:** NDF のリリースを待って始める。CI の `ndf-contract` と同じ照合を手元で通し、Task 13 のテストを直した偽の `ndf` で通し直す

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 6,700 行になり上限の 1,000 行を超える。そこでタスクの依存の向き（形の正本と横断の部品 → API・ブリッジ・スタック・画面 → NDF の版）で分け、1 単位を 1 タスクにした。どの単位も単独でテストが通り、終えた後も今の画面と API が動く。API のモジュールは同じファイルを順に育てるので直列に並び、ブリッジ・定期ジョブ・画面はそれと並列に流れる。見込みの行数は追加と削除の和で、作り直す生成物とロックファイルは数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated/**' ':(exclude)apps/web/src/routes/route-operations.generated.ts' ':(exclude)package-lock.json'`）。DPoP の部品・形の正本・全体の設計の文書・API の登録と照合の 2 単位・ブリッジの 2 単位・画面の 2 単位は目安の 400 行を超えるが、どれも 1 つの構成要素の中で単独では動かない部分に切れるので、これ以上は分けない。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 今の振る舞いの退行テスト | Task 1 | 399:9 | 80 | 1 | 無し | 1 |  |
| 全体の設計の文書へ移す | Task 2 | 無し | 520 | 1 | 無し | 2 |  |
| 形の正本 | Task 3 | 無し | 480 | 1 | 無し | 3 |  |
| 文の伏せ字 | Task 4 | 399:7 | 180 | 2 | 今の振る舞いの退行テスト（同じ redact.test.ts に、退行テストの後ろへ文の伏せ字のテストを足す） | 5 |  |
| DPoP の部品 | Task 5 | 399:6 | 520 | 1 | 無し | 4 |  |
| 範囲が空の委任 | Task 6 | 399:5 | 200 | 2 | 今の振る舞いの退行テスト（同じ authorize.test.ts を触り、範囲が空でない委任の今の判定を退行テストで縛った後に判定を足す）、形の正本（判定が operations/local.ts の LOCAL_READ_OPERATIONS を読み、同じ生成物を作り直す） | 6 |  |
| マシンの登録と外す | Task 7 | 399:1・399:5 | 520 | 3 | 形の正本（db-local の行の形と手元の会話の操作の行を使う）、範囲が空の委任（I30 の判定が、認証が主体に写す委任の印を読む） | 10 |  |
| 会話の読み出し | Task 8 | 399:4・399:5 | 330 | 4 | マシンの登録と外す（同じ index.ts と local.test.ts を触り、I30 の判定と行の読み書きを使う） | 14 |  |
| ブリッジの照合 | Task 9 | 399:1・399:6 | 450 | 5 | DPoP の部品（要求の照合に verifyDpopRequest を使う）、会話の読み出し（同じ index.ts と local.test.ts を触り、ハートビートの間隔が画面で読んだ時刻の行を読む） | 16 |  |
| 会話の項目の受け取り | Task 10 | 399:2・399:7 | 300 | 6 | 文の伏せ字（受け取りで redactText をもう一度掛ける）、ブリッジの照合（同じ bridge-routes.ts を触り、照合の書き込みの後に項目を書く） | 17 |  |
| 定期ジョブ | Task 11 | 無し | 260 | 2 | 形の正本（表 local の索引 purge-pending と行のキーを使う） | 7 |  |
| ブリッジの登録 | Task 12 | 399:1 | 600 | 2 | 形の正本（bridgeToken とハートビートの要求と応答の形を使う）、DPoP の部品（proof を createDpopProof で作り、同じ package-lock.json を触る） | 8 |  |
| ブリッジの送り出し | Task 13 | 399:2・399:7・399:8 | 600 | 3 | 文の伏せ字（送る前に redactText を掛ける）、ブリッジの登録（要求を sendSigned で送り、同じ main.ts を触る） | 11 |  |
| スタック | Task 14 | 無し | 350 | 3 | 形の正本（表 local の定義と受け口 bridge の経路の生成物を読む）、定期ジョブ（定期ジョブの関数の起点を束ねる）、ブリッジの登録（build:web の前段で apps/bridge の束ねのスクリプトを呼ぶ） | 12 |  |
| 画面の R17 | Task 15 | 399:3・399:4・399:9 | 650 | 2 | 形の正本（ルートごとの操作の生成物が手元の会話の操作の行を読む） | 9 |  |
| 画面の R2 と R14 | Task 16 | 399:1・399:5 | 600 | 3 | 画面の R17（同じ compose.ts・ja.json・en.json・local-machines.spec.ts を触り、R2 の行から R17 を開く） | 13 |  |
| NDF の版と契約 | Task 17 | 399:8 | 60 | 4 | ブリッジの送り出し（偽の ndf をリリースの出力に合わせて直し、ブリッジが呼ぶコマンドを契約の照合に足す） | 15 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 今の振る舞いの退行テスト、全体の設計の文書へ移す、形の正本、DPoP の部品 | 今の振る舞いの退行テスト: 全体の設計の文書へ移す、形の正本、DPoP の部品、定期ジョブ、ブリッジの登録、スタック、画面の R17、画面の R2 と R14<br>全体の設計の文書へ移す: 今の振る舞いの退行テスト、形の正本、文の伏せ字、DPoP の部品、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約<br>形の正本: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、DPoP の部品<br>DPoP の部品: 今の振る舞いの退行テスト、全体の設計の文書へ移す、形の正本、文の伏せ字、範囲が空の委任、マシンの登録と外す、会話の読み出し、定期ジョブ、画面の R17、画面の R2 と R14 | 無し |
| 2 | 文の伏せ字、範囲が空の委任、定期ジョブ、ブリッジの登録、画面の R17 | 文の伏せ字: 全体の設計の文書へ移す、形の正本、DPoP の部品、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、定期ジョブ、ブリッジの登録、スタック、画面の R17、画面の R2 と R14<br>範囲が空の委任: 全体の設計の文書へ移す、文の伏せ字、DPoP の部品、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約<br>定期ジョブ: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、DPoP の部品、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、ブリッジの登録、ブリッジの送り出し、画面の R17、画面の R2 と R14、NDF の版と契約<br>ブリッジの登録: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、画面の R17、画面の R2 と R14<br>画面の R17: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、DPoP の部品、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、NDF の版と契約 | 今の振る舞いの退行テスト → 文の伏せ字: 同じ redact.test.ts に、退行テストの後ろへ文の伏せ字のテストを足す<br>今の振る舞いの退行テスト → 範囲が空の委任: 同じ authorize.test.ts を触り、範囲が空でない委任の今の判定を退行テストで縛った後に判定を足す<br>形の正本 → 範囲が空の委任: 判定が operations/local.ts の LOCAL_READ_OPERATIONS を読み、同じ生成物を作り直す<br>形の正本 → 定期ジョブ: 表 local の索引 purge-pending と行のキーを使う<br>形の正本 → ブリッジの登録: bridgeToken とハートビートの要求と応答の形を使う<br>DPoP の部品 → ブリッジの登録: proof を createDpopProof で作り、同じ package-lock.json を触る<br>形の正本 → 画面の R17: ルートごとの操作の生成物が手元の会話の操作の行を読む |
| 3 | マシンの登録と外す、ブリッジの送り出し、スタック、画面の R2 と R14 | マシンの登録と外す: 全体の設計の文書へ移す、文の伏せ字、DPoP の部品、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約<br>ブリッジの送り出し: 全体の設計の文書へ移す、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、スタック、画面の R17、画面の R2 と R14<br>スタック: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、ブリッジの送り出し、画面の R17、画面の R2 と R14、NDF の版と契約<br>画面の R2 と R14: 今の振る舞いの退行テスト、全体の設計の文書へ移す、文の伏せ字、DPoP の部品、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、NDF の版と契約 | 形の正本 → マシンの登録と外す: db-local の行の形と手元の会話の操作の行を使う<br>範囲が空の委任 → マシンの登録と外す: I30 の判定が、認証が主体に写す委任の印を読む<br>文の伏せ字 → ブリッジの送り出し: 送る前に redactText を掛ける<br>ブリッジの登録 → ブリッジの送り出し: 要求を sendSigned で送り、同じ main.ts を触る<br>形の正本 → スタック: 表 local の定義と受け口 bridge の経路の生成物を読む<br>定期ジョブ → スタック: 定期ジョブの関数の起点を束ねる<br>ブリッジの登録 → スタック: build:web の前段で apps/bridge の束ねのスクリプトを呼ぶ<br>画面の R17 → 画面の R2 と R14: 同じ compose.ts・ja.json・en.json・local-machines.spec.ts を触り、R2 の行から R17 を開く |
| 4 | 会話の読み出し、NDF の版と契約 | 会話の読み出し: 全体の設計の文書へ移す、文の伏せ字、DPoP の部品、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約<br>NDF の版と契約: 全体の設計の文書へ移す、範囲が空の委任、マシンの登録と外す、会話の読み出し、ブリッジの照合、会話の項目の受け取り、定期ジョブ、スタック、画面の R17、画面の R2 と R14 | マシンの登録と外す → 会話の読み出し: 同じ index.ts と local.test.ts を触り、I30 の判定と行の読み書きを使う<br>ブリッジの送り出し → NDF の版と契約: 偽の ndf をリリースの出力に合わせて直し、ブリッジが呼ぶコマンドを契約の照合に足す |
| 5 | ブリッジの照合 | ブリッジの照合: 全体の設計の文書へ移す、文の伏せ字、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約 | DPoP の部品 → ブリッジの照合: 要求の照合に verifyDpopRequest を使う<br>会話の読み出し → ブリッジの照合: 同じ index.ts と local.test.ts を触り、ハートビートの間隔が画面で読んだ時刻の行を読む |
| 6 | 会話の項目の受け取り | 会話の項目の受け取り: 全体の設計の文書へ移す、定期ジョブ、ブリッジの登録、ブリッジの送り出し、スタック、画面の R17、画面の R2 と R14、NDF の版と契約 | 文の伏せ字 → 会話の項目の受け取り: 受け取りで redactText をもう一度掛ける<br>ブリッジの照合 → 会話の項目の受け取り: 同じ bridge-routes.ts を触り、照合の書き込みの後に項目を書く |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のファイルで大きいのは `packages/contracts/src/operation.ts`（865 行）・`apps/web/src/screens/me.tsx`（662 行）・`apps/web/src/screens/conversation.tsx`（591 行）・`apps/web/src/screens/organizers.tsx`（586 行）・`infra/lib/app-stack.ts`（452 行）である。`operation.ts` は型に値を 1 つ足すだけ、`app-stack.ts` は private のメソッドを 2 つ足す形にする。同じ既存のファイルを触るタスクは最大で 17 のうち 2 つ（`compose.ts`・`ja.json`・`en.json`・`api-fn.ts`・`authorize.test.ts`・`redact.test.ts`）で、集中していない。覆うテストは `conversation.tsx` に 3 ファイル、`organizers.tsx` に 10 ファイル、`me.tsx` に 2 ファイル（`me-screen.test.tsx` は 16 件）、`app-stack.ts` に 6 ファイル（`app-stack.test.ts` は 31 件）ある。`conversation.tsx` から会話の流れを切り出すのは設計の変更（R17 と共に使う）なので、準備の別の Pull Request にせず、Task 15 の最初の手順で今のテストを通したまま行う |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `apps/api/src/modules/local/` の `machines.ts`・`reads.ts`・`bridge-routes.ts` の行の読み書きと状態の導き方、`apps/web/src/screens/` の `local-session.tsx`・`organizers.tsx`・`me.tsx` の手元のマシンの読み出し | API のモジュールの 4 単位が同じ `rows.ts`・`index.ts`・`local.test.ts` を順に育て、画面の 2 単位が同じ `local_machines.list` の読み出しと写しを使う。単位ごとに足した読み書きの組み立てと、テストの偽の表の準備の重複を、単位をまたいで揃える候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 実装の始まりが #4（利用者とチーム）の実装に依る | 開発計画の順のまま、#4 が `develop` へ入った後に始める。#4 の実装の形がこの課題の詳細設計の前提と違えば、詳細設計を合わせてから単位を流す（設計書の「影響と危険」） |
| `ndf relay log` と `--role` が入った NDF のリリースが出るまで、Task 17 を始められない | Task 17 を独立した最後の単位にし、ほかの単位は偽の `ndf` で進めてマージする。リリースが遅れても、Task 17 の単位だけが残る |
| 秘密の形を足すと、今の見本・文書・生成物が漏れの検査と生成物の検査に当たる | Task 4 の単位で `npm run check` と漏れの検査を通してから単位の PR を出す。当たった見本は作り物の値に直す |
| 全体の設計の文書へ移すとき、同じ時期の別の作業が同じ表を直す | 既存の行を書き換えず、表の末尾に行を足す（remote.md の決定 213） |
| 形の正本に操作を足すと、画面のダミーの API と生成物の検査が新しい操作を求める | Task 3 の単位で `npm run check` と `npm run e2e` を通し、足りないダミーは `npm run generate` の生成物で満たす |

## 切り戻し手順

- 単位ごとに、単位の PR のマージのコミットを revert すれば戻せる。API の単位は、後の単位が同じファイルを育てるので、後の単位から順に revert する
- 表 `local` は新しい表で、既存のデータの移行は無い。スタックの単位を revert して反映すると表が消えるので、検証環境で会話を残したいときは revert の前に持ち主へ確かめる

## 完了の定義

- [ ] 受け入れ条件（399:1〜9）をすべて満たし、条件ごとに確かめ方と結果が対応している
- [ ] `npm run check` と `npm run e2e` が通り、`npm run generate:check` が生成物の差を出さない
- [ ] CI の `ndf-contract` が、上げた NDF の版でブリッジの使い方を照合して通る
- [ ] 検証環境で、持ち主が手元のマシンを登録し、発言が 5 秒以内に出ること・後から開くとそれまでの会話が出ること・別の利用者から見えないこと・ブリッジを止めてもオーガナイザーが動き続けることを見る（要求仕様の「リリース後の確認の計画」）
- [ ] macOS・WSL2・EC2 の Linux の 3 種類のマシンで、登録から読み出しまでを手で通して記録する（設計書の「非機能の実現方式」のシステム環境の行）
