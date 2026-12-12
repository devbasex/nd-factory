# 手元のオーガナイザー: 自分のマシンを登録し、そのマシンで動くオーガナイザーの会話を画面で 5 秒以内に読めるようにする実装計画（#399）

受け入れ条件のハッシュ値: #399=8d54f4f300f0

## 関連リンク

- 要求仕様: [issue-399-requirements.md](requirements.md)（元の Issue は [#399](https://github.com/devbasex/nd-factory/issues/399)）。受け入れ条件は `399:<番号>` で指す
- 設計書: [design.md](design.md)。詳細設計書の入口は [design-detail.md](design-detail.md) で、[スキーマの正本と DPoP の部品](design-detail-shared.md)・[サーバー](design-detail-server.md)・[nd ランタイム](design-detail-nd-runtime.md)・[フロントエンド](design-detail-frontend.md) に分かれる
- モード: `standard`（工程の入力）。種類が機能追加で、公開インタフェースが変わり（要求仕様の「影響」の表）、触るファイルが 4 を超えるので、実装計画を省ける条件に当たらず、実装計画を書く

## 修正対象

詳細設計書の入口の「[モジュールマップ](design-detail.md#モジュールマップ)」の表と、4 つのファイルの関数の仕様から引き写す。関数ごとのシグネチャと責務は詳細設計書の表が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/tables.ts` | 表 `local` とスパースインデックス `purge-pending` を足し、`teams` からマシンの行を外す |
| `packages/contracts/src/tokens.ts`・`packages/core/src/auth/tokens.ts` | 登録の token を `ndfm_<利用者>.<マシン>.<秘密>` にする（読む側は注記だけ） |
| `packages/contracts/src/rows/local.ts`（新設） | `db-local` の行（マシン・接続・手元の会話（サブエージェントの `#SUB#` を含む）・末尾・チャンク・削除待ちのフラグ・最終閲覧時刻・セッションの状態・マシンの数・利用者の削除待ち）の形とキーの関数 |
| `packages/contracts/src/local-session-status.ts`（新設）・`packages/contracts/src/settings.ts` | セッションの状態の形 `LocalSessionStatus` と `parseLocalSessionStatus`。設置の設定の `local`（量の上限と最小の版）と `localValues`・`LOCAL_LIMIT_DEFAULTS` |
| `packages/contracts/src/rows/teams.ts` | マシンの行の形とキーを外す |
| `packages/contracts/src/rows/users.ts`・`packages/contracts/src/operations/delegations.ts` | 委任の行と発行の入力欄にフラグ `scope_local_machines` を足し、範囲の並びの `.min(1)` をフラグのあるときだけ外す |
| `packages/contracts/src/operations/local.ts`（新設） | `local_sessions.list`（置き場・status・サブエージェント）・`local_messages.list`（`direction`・`agent_id`）・`machine_downloads.list` と `LOCAL_READ_OPERATIONS`（`machines.list` を含む 3 つ） |
| `packages/contracts/src/operations/machines.ts` | `machines.*` を自分のマシンに対する操作にする（`create`・`delete` は `human_only`、`list` は委任からも読める）。チームの ID を外し、`create` の入力と結果を決める |
| `packages/contracts/src/operations/machine-endpoint.ts` | エンドポイント `machine` のルートを 2 つにし（ハートビート・`local_messages`）、要求と応答とメタデータ（`statuses`・`gap_reason`・`paused`・`places`・サブエージェントの項目）と WebSocket の通知 `wake` と 426・429 の本文 `machineProblem` と版のヘッダの形を持つ |
| `packages/contracts/src/operations/index.ts`・`packages/contracts/src/operation.ts` | 操作の表に行を足す（エンドポイントの型は今のまま） |
| `packages/contracts/data/ndf-contract-use.json` | nd ランタイムが頼る NDF の契約（役割のフラグとセッションファイル）を足す |
| `packages/contracts/data/nd-relay-container-setup.sh`（新設） | 開発コンテナの中で 1 回だけ打つ設置の手順（コンテナの ID・`/nd-relay/<コンテナの ID>/`・`container.json`・`~/.claude/projects` のリンク・NDF の環境変数）。R14 のダイアログと運用の文書が同じ中身を出す |
| `packages/contracts/generated/` の `openapi.json`・`operations.schema.json`・`mcp-tools.json`・`reasons.json`・`routes.json`・`input-fields.md`・`dummy/` の手元のマシン・手元の会話・委任の分 | `npm run generate` で作り直す（手で直さない） |
| `packages/core/src/auth/dpop.ts`（新設）・`packages/core/package.json` | `createDpopProof`（署名器を受ける）・`verifyDpopRequest`・`bodyDigest`。依存に jose を足す |
| `packages/core/src/auth/authenticate.ts`・`packages/core/src/authorize.ts` | 委任の主体の範囲にフラグを写す。`requestReject` が範囲の空の委任を `LOCAL_READ_OPERATIONS` の外で拒む |
| `packages/core/src/audit.ts`・`packages/core/src/db.ts` | 入口の型に `machine` があることを確認し（無ければ足す）、表の用途に `local` を足す |
| `apps/api/src/modules/machines/`（新設）の `index.ts`・`registry.ts`・`machine-auth.ts`・`heartbeats.ts`・`socket.ts`・`rows.ts`・`version.ts`・`limits.ts` | 手元のマシンのモジュール（4 操作・エンドポイント `machine` と `$connect` の版と照合と要求の数の上限・ハートビート（一時停止・置き場・status）・接続の行・マシンの数の上限） |
| `apps/api/src/modules/local/`（新設）の `index.ts`・`visibility.ts`・`reads.ts`・`accept.ts`・`wake.ts`・`rows.ts`・`quota.ts` | 手元の会話のモジュール（2 操作・I30 の判定・最終閲覧時刻・チャンクと status の受け取り・保存の量の上限・`wake` の送信・行の読み書き）。本文の中身を読まない |
| `apps/api/src/entries/api-fn.ts` | `/v1/machine/` の経路を `createMachineHandler` へ渡し、ハンドラーの表と認可の読み手をつなぐ |
| `apps/api/src/entries/machine-socket-fn.ts`（新設） | WebSocket API の `$connect`・`$default` の起点 |
| `apps/api/src/entries/scheduled-fn.ts`（新設） | 定期ジョブの起点と、登録を解除したマシンの会話の行と、消した利用者のマシンと会話の削除処理 |
| `apps/api/package.json` | API Gateway の管理 API のクライアントが無ければ足す |
| `apps/nd-runtime/`（新設）の `src/main.ts`・`src/install.ts`・`src/state.ts`・`src/keystore.ts`・`src/keys.ts`・`src/register.ts`・`src/run.ts`・`src/client.ts`・`src/socket.ts`・`src/sessions.ts`・`src/tail.ts`・`src/collect.ts`・`src/status.ts`・`src/logs.ts`・`helpers/se-helper.swift`・`scripts/bundle.ts` | nd ランタイムの最小構成（`init`・`register`・`install`・`uninstall`・`run`・`status`・`pause`・`resume`）と、収集コンテナの中で動く `collect`・`docker exec` での開発コンテナの会話ログの読み出しと後片付けと、`nd-runtime.mjs` へのバンドル |
| `apps/web/src/transcript/`（新設）の `types.ts`・`read-chunk.ts`・`line-store.ts`・`classify.ts`・`fold.ts`・`subagent.ts`・`engine.ts`・`transcript.worker.ts`・`use-transcript.ts` | 会話ログの形式を読むただ 1 か所（写しの表・単位へのまとめ・サブエージェントの結び付け・Web Worker） |
| `apps/web/scripts/build-route-operations.ts`・`apps/web/src/routes/route-table.ts`・`apps/web/src/routes/route-operations.generated.ts`・`apps/web/src/routes/router.tsx` | ルート R17 を足し、ルートの本数を 17 にする。R14 と R2 の操作を足し、R11 から `machines.*` を外す |
| `apps/web/src/screens/conversation.tsx` | 会話の流れを `ConversationFlow` として入力欄から切り離す |
| `apps/web/src/screens/local/`（新設）・`apps/web/src/screens/shared/foreground-polling.ts`（新設） | R17（`LocalSession`・見出し・置き場所）・描き方（`UnitView`・`ToolCallCard`・`SubagentCard`・畳み方・画像・問いのカード）・R2 の 3 段（`LocalMachinesSection`・`groupSessions`・`machineNotices`）・status の見せ方・`useForegroundPolling` |
| `apps/web/src/ui/document-body.tsx`・`apps/web/src/ui/external-link-dialog.tsx`（新設）・`apps/web/src/ui/ui.css`・`apps/web/src/offline/cache-store.ts`・`apps/web/scripts/build-sw.ts` | リンクの決まり `app-or-https-confirm` と確認のダイアログ・描き方の CSS・写しの大きさの上限・Worker の事前の保存 |
| `apps/web/src/screens/me.tsx`・`apps/web/src/screens/organizers.tsx`・`apps/web/src/screens/execution.tsx` | R14 の `LocalMachinesSettings` と `RegisterMachineDialog`。R2 に `LocalMachinesSection` を置く。R11 のダミーの手元のマシンの一覧を外す |
| `apps/web/src/app/compose.ts`・`apps/web/src/offline/snapshot-kinds.ts`・`apps/web/src/i18n/ja.json`・`apps/web/src/i18n/en.json` | 配線・写しの種類 2 つ・文言 |
| `infra/lib/api-routes.ts`・`infra/lib/naming.ts`・`infra/lib/service-table.ts`・`infra/lib/app-stack.ts` | エンドポイント `machine` の経路を JWT の認可なしで作る、配布物の名前 `ndRuntimeDownloadName`、表の任意の暗号化のキー、表 `local` と KMS のキー（`addLocalKey`）・WebSocket API（`addMachineSocket`）・定期ジョブ（`addLocalPurgeSchedule`）・配布物（`addNdRuntimeDownload`） |
| `package.json` | `build:web` の前に nd ランタイムをバンドルする |
| `ndf-pin.json` | `ndf relay run --role organizer`・`--no-relay`・セッションファイル（`config_dir`・`relay`）・statusline の status のファイルが入った NDF の版へ上げる |
| `docs/design/` の `overview.md`・`api.md`・`data.md`・`screens.md`・`detail.md`・`remote.md` | remote.md の API の操作・データ・画面・不変条件を全体の文書へ移す（remote.md の決定 213） |
| `docs/operations/nd-runtime-setup.md`（設計の承認の時点の版がこの PR にある） | nd ランタイムの `init`・`register`・`install`・`uninstall` の手順と、OS ごとの対処（systemd の linger・Secure Enclave を使えないとき・TPM の権限）と、収集コンテナの起こし方と開発コンテナの定義に足す数行の例と、`status`・`pause`・`resume`・更新の手順と、#131 の前に利用者の削除待ちの行を書く手順。実装に合わせて直す |
| テスト | `packages/contracts/test/local-operations.test.ts`（新設）、`packages/core/test/` の `dpop.test.ts`（新設）・`authorize.test.ts`、`apps/api/test/modules/machines.test.ts`（新設）・`apps/api/test/modules/machine-socket.test.ts`（新設）・`apps/api/test/modules/local.test.ts`（新設）・`apps/api/test/scheduled-fn.test.ts`（新設）、`apps/nd-runtime/test/`（新設）、`apps/web/test/transcript/`（新設）・`apps/web/test/fixtures/transcript/`（新設）・`apps/web/test/local-session.test.tsx`（新設）・`apps/web/test/local-render.test.tsx`（新設）・`apps/web/test/local-machines.test.ts`（新設）・`apps/web/test/local-machines.test.tsx`（新設）・`apps/web/test/session-status.test.ts`（新設）・`apps/web/test/route-table.test.ts`・`apps/web/test/me-screen.test.tsx`（新設）、`apps/web/e2e/routes.spec.ts`・`apps/web/e2e/local-machines.spec.ts`（新設）・`apps/web/e2e/local-session-large.spec.ts`（新設）・`apps/web/e2e/local-session-xss.spec.ts`（新設）・`apps/web/e2e/local-status.spec.ts`（新設）、`packages/contracts/test/local-session-status.test.ts`（新設）、`infra/test/` の `api-routes.test.ts`・`app-stack.test.ts`・`scheduled.test.ts`（新設） |

`apps/web/test/me-screen.test.tsx` と `apps/nd-runtime/test/` の個々のファイル名（`install.test.ts`・`state.test.ts`・`keystore.test.ts`・`register.test.ts`・`client.test.ts`・`run.test.ts`・`socket.test.ts`・`sessions.test.ts`・`tail.test.ts`・偽の共有ディレクトリと会話ログを作る `fixtures/sessions.ts`）は、詳細設計書の表に無いものを含む。前者は R14 の単体テストの置き場所（今無ければ新設）で、後者は [nd ランタイムの詳細設計](design-detail-nd-runtime.md#単体テストの観点) の「`apps/nd-runtime/test/` に置く」を具体的なファイルに割ったものである（`status.test.ts`・`logs.test.ts`・`collect.test.ts`・`container-setup.test.ts` も同じ）。

## タスク分解

分け方と順番の理由: 種類が機能追加なので、最初に今の振る舞いを縛るリグレッションテストを置く（Task 1）。この課題が今の判定を変えるのは、委任の範囲の判定（範囲が空の委任を拒む）の 1 か所なので、その今の振る舞いを縛る。全体の設計の文書へ移す作業（Task 2）は、remote.md の決定 213 が「実装の最初の作業」としているので早く置く。コードは依存の向きで並べる。まずスキーマの正本と横断の部品（Task 3〜5）を作り、それを使う API のモジュール（Task 6〜10）・nd ランタイム（Task 11〜13 と、開発コンテナの会話を集める Task 19）・フロントエンドの会話ログのパーサー（Task 14）・スタック（Task 15）・画面（Task 16〜17）を、受け入れ条件を 1 つずつ満たす機能の単位で足す。API のモジュールは「人が自分に登録する → 持ち主が読む → nd ランタイムが照合され、見る人が来たら起こされる → nd ランタイムが送ったチャンクを受け取る」の順にし、各タスクの終わりで、フェイクのテーブルの上で場面が 1 つ通るようにする。NDF の版を上げるタスク（Task 18）は、ai-plugins のレーンで作る NDF のリリースを待つので最後に置く。変更要求 5 で足したタスクは、番号を末尾に足して依存の向きに置く: 描き方と守り（Task 21）はパーサー（Task 14）の後で R17（Task 16）の前、status の見せ方（Task 22）は R17 と R2（Task 16・17）の後、エンドポイント machine の版と要求の数の上限（Task 23）はマシンの照合（Task 8）の後でチャンクの受け取り（Task 9）と並べ、nd ランタイムの状態の確認と一時停止（Task 20）は同じファイルを触る開発コンテナの収集（Task 19）の後に、サブエージェントの会話の送り出し（Task 24）は一時停止（Task 20）の後に置く。それより前のタスクは、偽の共有ディレクトリとテスト用の会話ログで進められる（下の「ai-plugins のレーン」）。

### Task 1: 今の委任の判定をリグレッションテストで縛る

- **対象ファイル:** `packages/core/test/authorize.test.ts`
- **変更内容:** 範囲の並びが 1 件以上ある委任の、今の `requestReject` の判定（範囲の内と外・委任の種類の足りない操作・人だけの操作）をテストに書く
- **満たす受け入れ条件:** 399:9
- **進め方:** 今のコードで通るテストを書き、通ることを確認する（リグレッションテストなので落とす手順は無い）

### Task 2: remote.md の API・データ・画面・不変条件を全体の設計の文書へ移す

- **対象ファイル:** `docs/design/overview.md`、`docs/design/api.md`、`docs/design/data.md`、`docs/design/screens.md`、`docs/design/detail.md`、`docs/design/remote.md`
- **変更内容:** remote.md の「全体の文書へのまとめ直し」の表のとおりに移し、移した節を remote.md ではリンクに置き換える。api.md の決定 49（委任の範囲の種類）と screens.md の決定 21（ルートの数を 17 本にする）を直す。移す先の表に、ほかの作業の行が入っていても書き換えず、末尾に行を足す
- **満たす受け入れ条件:** 無し（設計の文書の整理。受け入れ条件の振る舞いは変えない）
- **進め方:** テスト駆動を適用しない（文書だけ）。移した後に、remote.md の「移した後も残る節」の並びと、全体の文書の表の末尾の行を読み合わせ、`npm run check` の参照の検査を通す

### Task 3: 手元のマシンと手元の会話の操作・エンドポイント machine のルートとメタデータ・db-local の行の形・登録の token の形・セッションの状態の形・量の上限と最小の版の設定をスキーマの正本に足す

- **対象ファイル:** `packages/contracts/src/operation.ts`、`packages/contracts/src/tables.ts`、`packages/contracts/src/tokens.ts`、`packages/contracts/src/rows/local.ts`、`packages/contracts/src/rows/teams.ts`、`packages/contracts/src/operations/local.ts`、`packages/contracts/src/operations/machines.ts`、`packages/contracts/src/operations/machine-endpoint.ts`、`packages/contracts/src/operations/index.ts`、`packages/contracts/data/nd-relay-container-setup.sh`、`packages/contracts/test/local-operations.test.ts`、`packages/core/src/db.ts`、`packages/core/src/audit.ts`、`packages/core/src/auth/tokens.ts`、`packages/contracts/generated/` の作り直す分、`packages/contracts/src/settings.ts`、`packages/contracts/src/local-session-status.ts`（新設）、`packages/contracts/test/local-session-status.test.ts`（新設）、`packages/contracts/data/nd-relay-container-setup.sh`（新設）
- **変更内容:** [スキーマの正本](design-detail-shared.md#スキーマの正本) のとおりに足す。マシンの行を `teams` から外して `db-local` に移す（今はダミーデータでしか使っておらず、移行は無い）。`core` の `db.ts` と `audit.ts` は、表の用途の並びと入口の型が `contracts` と別に持っているので、同じ変更で `local` を足し、入口 `machine` があることを確認する。生成物は `npm run generate` で作り直す 変更要求 5 の分として、`LocalSessionStatus` と `parseLocalSessionStatus`、`chunkRequest` の `statuses` と空の `chunks`、`chunkItem` の `gap_reason`（`missing`・`paused`）、`chunkEnvelope` のサブエージェントの 3 項目（`agent_id`・`parent_file_id`・`tool_use_id`）と `AGENT_ID_PATTERN` とキーの関数の `#SUB#`、ハートビートの `paused`・`places`・`statuses`・`sessions[].container_name`、`collectResponse` の `statuses` とコンテナの名前、`machineProblem`（426・429）・`RUNTIME_VERSION_HEADER`・`ND_RUNTIME_MIN_VERSION`・`STATUS_BATCH_MAX`、`local_sessions.list` の置き場・status・サブエージェントの範囲、`local_messages.list` の `direction` と `agent_id`、行の形の `statusRow`・`machineCountRow`・`userPurgeMarkRow` とマシンの行の列（一時停止・置き場・保存の量・版）、設置の設定の `local` と `localValues`・`LOCAL_LIMIT_DEFAULTS` を足す（[スキーマの正本](design-detail-shared.md#スキーマの正本)・[セッションの状態の形](design-detail-shared.md#セッションの状態の形localsessionstatus)）。`nd-relay-container-setup.sh` は `accounts/` と `container.json` の `name` を持つ
- **満たす受け入れ条件:** 無し（後のタスクが使う形。399:1〜8・399:11〜13 の土台）
- **進め方:** 先に `local-operations.test.ts` に、足した行の経路・見本の形・`machines.create`・`delete` が `human_only` で `list` が違うこと・`machines.*` の入力にチームの ID が無いこと・`chunkRequest` の各チャンクの本文と `gap` の片方だけ・256 KB の境・16 個と 1 MB の境・同じ手元の会話のチャンクが 2 つで落ちること・`container_id` の形と `host`・`conductor` の役割が通ること・`offset` が 0 で `prev_tail_sha256` が空・コンテナの ID だけが違う手元の会話のキーが違うこと・エンドポイント `machine` の応答が `request_interval_seconds` を持つこと・`machineToken` が利用者とマシンの ID を持つことと、キーの関数の失敗するテストを書く → 形を足して通す → `npm run generate` で生成物を作り直し、`npm run generate:check` が差を出さないことを確認する → 整理 [スキーマの正本と DPoP の部品の単体テストの観点](design-detail-shared.md#単体テストの観点) の足した行（`parseLocalSessionStatus`・`machineProblem`・`heartbeatRequest`・`chunkRequest`（status とサブエージェント））も先に書く

### Task 4: DPoP の proof を署名器で作り、要求を判定テーブルの順に照合する

- **対象ファイル:** `packages/core/package.json`、`packages/core/src/auth/dpop.ts`、`packages/core/test/dpop.test.ts`、`package-lock.json`
- **変更内容:** jose を依存に足し、`createDpopProof`（署名を引数の署名器に任せ、64 バイトの署名を受ける）・`verifyDpopRequest`・`bodyDigest` を足す。照合は machine.md の「要求の検証の判定」の行を上から順に当て、書く値は結果として返す。応答の署名の行は当てない（#7。[DPoP の部品](design-detail-shared.md#dpop-の部品)）。`jti` の上限は 450（remote.md の決定 201）
- **満たす受け入れ条件:** 399:6
- **進め方:** 先に、WebCrypto のキーの署名器で作った proof が通ること、空の本文（`$connect`）の proof が通ること、署名器が 64 バイトでない値を返すと投げること、拒む行を 1 つずつ起こしたときの行の番号・理由・通知・止めるかと、`jti` の 449 個と 450 個の境の失敗するテストを書く → 実装して通す → 整理。`packages/core` の画面が使うモジュールは `node:` の組み込みを読まない決まり（AGENTS.md）なので、`bodyDigest` は WebCrypto を使う

### Task 5: 範囲が空の委任を LOCAL_READ_OPERATIONS の外で拒む

- **対象ファイル:** `packages/contracts/src/rows/users.ts`、`packages/contracts/src/operations/delegations.ts`、`packages/core/src/auth/authenticate.ts`、`packages/core/src/authorize.ts`、`packages/core/test/authorize.test.ts`、`packages/contracts/generated/` の委任の分
- **変更内容:** 委任の行と発行の入力欄にフラグを足し、範囲の並びの `.min(1)` をフラグのあるときだけ外す。認証が主体にフラグを写す。`requestReject` が、範囲の並びが空の委任を `LOCAL_READ_OPERATIONS`（`machines.list`・`local_sessions.list`・`local_messages.list`）の外で 403 `scope_insufficient` にする（設計書の決定 6）
- **満たす受け入れ条件:** 399:5
- **進め方:** 先に、範囲が空でフラグの立つ委任が 3 つの読み出しを呼べることと、操作の表のほかの全操作を表から機械で並べて呼ぶとどれも 403 か 404 になることの失敗するテストを書く → 判定を足して通す → Task 1 のリグレッションテストが通り続けることを確認する → 整理

### Task 6: 人がマシンを自分に登録し、一覧を読み、登録解除し、配布物を受け取る

- **対象ファイル:** `apps/api/src/modules/machines/index.ts`、`apps/api/src/modules/machines/registry.ts`、`apps/api/src/modules/machines/rows.ts`、`apps/api/src/modules/local/visibility.ts`、`apps/api/src/entries/api-fn.ts`、`apps/api/test/modules/machines.test.ts`、`apps/api/test/modules/local.test.ts`、`apps/api/src/modules/machines/limits.ts`
- **変更内容:** `createMachineHandlers`・`machinesCreateHandler`・`machinesListHandler`・`machinesDeleteHandler`・`machineDownloadsListHandler`・`readMachine`・`buildRegister`・`buildRetire` と、I30 の判定 `localReadAllowed` を足し、`defaultApiDeps` にハンドラーの表をつなぐ。マシンの行は持ち主のパーティション（`USER#<持ち主>`）に置き、チームの席も役割も見ない（remote.md の決定 218）。登録を解除するときは、削除待ちのフラグを作り接続の行を消すことを同じトランザクションで行う。WebSocket の接続を切る要求（`DeleteConnection`）は Task 8 が足す 変更要求 5 の分として、`machineView`・`localLimitsOf` と、`buildRegister`・`buildRetire` のマシンの数の行、`machinesCreateHandler` の 409 `machine_limit_reached` を足す（設計書の決定 28）
- **満たす受け入れ条件:** 399:1、399:5
- **進め方:** 先に、人の登録で持ち主のパーティションに登録待ちの行ができ token が `machineToken` に合うこと・チームの席の無い人でも呼べること・冪等のキーの 2 回目は token が `null`・委任からの `create` と `delete` が 403・`list` は本人とフラグの立つ委任で持ち主のマシンだけが出て、フラグの無い委任とオーガナイザー専用の委任とほかの人では空か 404・状態の 600 秒の境・登録を解除した後にフラグが立ち接続の行が消え 2 回目は 404・配布物の値が無ければ空の一覧・`localReadAllowed` の 4 つの主体、のテストを `apps/api/test/fake-store.ts` のフェイクのテーブルの上で書いて落とす → 実装して通す → 整理 10 台目と 11 台目・並んだ 2 つの登録・登録解除の後の登録・`machineView` の `quota_state` と `runtime_outdated` のテストを足す

### Task 7: 持ち主が手元の会話とチャンクを読み、読んだ時刻を書く

- **対象ファイル:** `apps/api/src/modules/local/index.ts`、`apps/api/src/modules/local/reads.ts`、`apps/api/src/modules/local/rows.ts`、`apps/api/src/entries/api-fn.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `createLocalHandlers`・`localTargetOf`・`localSessionsListHandler`・`localMessagesListHandler`・`touchReadMark`（起こす通知を除く）・`requestIntervalOf`・`readSession` を足し、ハンドラーの表と認可の読み手（`projectOfTarget`）をつなぐ。本文は base64 で返す 変更要求 5 の分として、`readSessions`・`readSubagentSessions`・`readStatuses` と、`localSessionsListHandler` の置き場・セッションの状態・`machine_id` の絞り込み・本体を指定したときのサブエージェントの会話、`local_messages.list` の `direction: "older"` と `agent_id` と欠落範囲の `gap_reason` を足す（設計書の決定 17・20・21・24。[手元の会話のモジュール](design-detail-server.md#手元の会話のモジュール)）
- **満たす受け入れ条件:** 399:4、399:5、399:11、399:12
- **進め方:** 先に、連番の順に出て本文が保存したバイト列と同じこと（UTF-8 の文字の途中で切れたチャンクを含む）・50 チャンクちょうどで `next_cursor` が入ること・本文の合計 4 MB で切ること・同じチームのほかの人とフラグの無い委任とオーガナイザー専用の委任と登録を解除したマシンは空か 404・本人のログイン（委任でない）の読み出しだけが最終閲覧時刻を書き 10 秒以内の 2 回目は書かないこと・書き込みの障害で応答が変わらないこと・`requestIntervalOf` が 30 秒の境で 2 と 60 に分かれ行が無いか読み取りの障害なら 60、のテストをフェイクのテーブルで書いて落とす → 実装して通す → 整理 チャンクがあっても会話の行だけが返り問い合わせが会話の数 + 1 回であること・ラッパーの ID `a`・`a-b`・`a.b` が混ざらないこと・サブエージェントの会話がその本体の分だけ返ること・状態の TTL・`removed` の置き場・`older` で末尾のページが古い順に返ることのテストを足す

### Task 8: エンドポイント machine と WebSocket の $connect を照合し、ハートビートを受け、見る人が来たら wake で起こす

- **対象ファイル:** `apps/api/src/modules/machines/machine-auth.ts`、`apps/api/src/modules/machines/heartbeats.ts`、`apps/api/src/modules/machines/socket.ts`、`apps/api/src/modules/machines/index.ts`、`apps/api/src/modules/machines/rows.ts`、`apps/api/src/modules/machines/registry.ts`、`apps/api/src/modules/local/rows.ts`、`apps/api/src/modules/local/index.ts`、`apps/api/src/modules/local/reads.ts`、`apps/api/src/modules/local/wake.ts`、`apps/api/src/entries/api-fn.ts`、`apps/api/src/entries/machine-socket-fn.ts`、`apps/api/package.json`、`package-lock.json`、`apps/api/test/modules/machines.test.ts`、`apps/api/test/modules/machine-socket.test.ts`、`apps/api/test/modules/local.test.ts`
- **変更内容:** `authenticateMachine`・`suspendMachine`・`heartbeatsCreate`・`socketConnect`・`commitMachineRequest`・`createMachineHandler`・`createSocketHandler` と、手元の会話のモジュールの `createLocalMachineRoutes`・`buildSessionWrites`・`wakeMachines` を足す。ハートビートの手元の会話の行の書き込みは、`commitMachineRequest` の `also` に渡し、マシンの行の照合の書き込みと 1 回のトランザクションで書く。`buildSessionWrites` は手元の会話の行の TTL を延ばさず、TTL を過ぎた行と無い行だけを、会話ログの ID ごとの位置を空にして作り直す（設計書の決定 12 の「末尾の 4 KB の保存期間」）。`touchReadMark` が、前の時刻が 30 秒より古いか無いときに `wakeMachines` を呼ぶようにする。`machinesDeleteHandler` に接続を切る要求を足す。どのルートの 2xx の応答にも `request_interval_seconds` を入れる（設計書の決定 11）。`createApiHandler` が `/v1/machine/` の経路を `deps.machine` へ渡す。呼び出しを操作の記録に入口「手元のマシン」で残す。API Gateway の管理 API のクライアントが依存に無ければ足す 変更要求 5 の分として、ハートビートの `paused`・`places`（`mergePlaces`。一時停止の間と収集コンテナを使えなかった回は前の値を保つ）・`statuses`（`buildStatusWrites`）を足す（設計書の決定 21・24・26）。版と要求の数の上限は Task 23 で足す
- **満たす受け入れ条件:** 399:1、399:3、399:6、399:11、399:13
- **進め方:** 先に、最初のハートビートで登録待ちから `online` へ移り手元の会話の行とキーの保存先が残り、応答に `owner_name` と `socket_url` が入ること・フィンガープリントが違えば 401・token が無い・偽・`jti` の重なり・古い nonce が 401 で何も書かないこと・ローテーション済みの token で「止めた」になり以後 401 `machine_suspended` になり持ち主の操作の記録に残ること・応答の間隔が 30 秒の境で 2 と 60 になること・照合の後、書き込みの前に `machines.delete` を挟むと 401 `machine_deleted` で手元の会話の行を書かないこと・ハートビートが手元の会話の行の TTL を延ばさず、TTL を過ぎた行を会話ログの ID ごとの位置を空にして作り直すこと・`$connect` が正しい proof で接続の行を作り token と nonce を変えず、登録を解除したマシンと偽の token では接続の行を作らないこと・本人の読み出しで持ち主のすべてのマシンの接続へ `wake` が 1 回ずつ送られ、10 秒以内と 30 秒以内の読み出しでは送らず、410 の接続の行が消えること、の失敗するテストを書く → 実装して通す → 整理 一時停止のハートビートがマシンの行の `paused` だけを書くこと・`mergePlaces` の境界（`running`・`stopped`・`removed`）のテストを足す

### Task 9: nd ランタイムがまとめて送ったチャンクを、中身を読まずにチャンクごとにオフセットと直前の 4 KB の要約値で照合して保存する

- **対象ファイル:** `apps/api/src/modules/local/accept.ts`、`apps/api/src/modules/local/index.ts`、`apps/api/src/modules/local/rows.ts`、`apps/api/test/modules/local.test.ts`、`apps/api/src/modules/local/quota.ts`
- **変更内容:** `messagesCreate`・`judgeOffset`・`buildAccept` を足す。1 本の要求のチャンクの並び（最大 16 個・本文の合計 1 MB・同じ手元の会話は 1 つまで）を受け、チャンクごとに結果を返す（設計書の決定 14）。役割は `organizer` と `conductor` のどちらも受け、キーにコンテナの ID を入れる（決定 13）。チャンクごとに開始オフセットと `prev_tail_sha256` を照合し、本文つきのチャンクの行と、手元の会話の行の次のオフセット・最後のチャンク・連番の前進と、末尾の行の末尾の 4 KB の上書きを 1 回の条件付き書き込みで行う（設計書の決定 10・12）。末尾の 4 KB は手元の会話の行と TTL を分けるため、会話ログの ID ごとの末尾の行に持ち、TTL を残る最も古いバイトを受けてから 30 日にする。手元の会話の行の TTL は、最後にチャンクを受けてから 30 日にする。応答の手元の入力は空の配列にする。`messagesCreate` は自分では書かず、書き込みを返す。エンドポイント `machine` の処理が、その書き込みを `commitMachineRequest` の `also` に渡し、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる。手元の会話の行が無ければ、最初のチャンクの書き込みで行を作る。最後に受けてから 30 日を過ぎた会話ログの ID を、チャンクを受ける書き込みで行から落とし、その ID の末尾の行も消す 変更要求 5 の分として、`judgeStorage`・`addStoredBytes`・`storedBytesIn30Days` と、`messagesCreate` の 429 `storage_limit` とマシンの行の保存の量の列、チャンクの経路の `statuses`、欠落範囲の `gap_reason`、サブエージェントの会話の行（`#SUB#`。最初のチャンクで作る）を足す（設計書の決定 20・21・26・28）
- **満たす受け入れ条件:** 399:2、399:7、399:10、399:12
- **進め方:** 先に、ホストと 2 つのコンテナの 4 本の会話のチャンクをまとめた要求で 4 つとも `stored` になること・1 つのチャンクの位置が合わなくても、そのチャンクだけが `offset_gap` でほかは保存されること・トランザクションの項目が 100 個を超える手前で残りが `deferred` になること・同じ手元の会話のチャンクが 2 つの要求が 400 になること・`conductor` のチャンクが保存されること・秘密の形の文字列・ツールの結果・思考・UTF-8 の文字の途中で切れたバイト列を含むチャンクが同じバイト列のまま保存されること・インデックスに本文から作った値が無いこと・同じチャンクの 2 回目が `duplicate`・前で違うチャンクと後のチャンクの結果が `offset_gap` と `expected_offset`・`prev_tail_sha256` の違いの結果が `log_changed`・4 KB より短いチャンクが続いても末尾の 4 KB が元のファイルと同じになること・「欠落範囲」のマーカーで本文の無い行ができ位置が進み、その後は末尾の 4 KB がそろうまで照合しないこと・33 個目の ID で最も古い ID が落ちること・最後に受けてから 30 日を過ぎた ID が次のチャンクで落ち、その続きを照合せずに受けた後、末尾の 4 KB がそろってから照合すること・末尾の行が TTL を過ぎても手元の会話の行が残り、ほかの会話ログの ID の最後のチャンクの送り直しが `duplicate` になること・手元の会話の行が無いときの最初のチャンクで行ができて `stored` になること・照合の後に `machines.delete` を挟むとチャンクの行も手元の会話の行も書かれず 401 になること・長さか SHA-256 の違いで 400・途中の障害で 503 になり送り直しで重ならないこと、の失敗するテストを書く → 実装して通す → 操作の記録とログに本文が無いことを確認する → 整理 量の境界・429 で何も書かれずハートビートは通ること・`duplicate` と欠落範囲で量が増えないこと・状態 16 個とチャンク 16 個の要求・サブエージェントの会話の行のテストを足す

### Task 10: 登録を解除したマシンと、消した利用者のマシンの会話を定期ジョブで消す

- **対象ファイル:** `apps/api/src/entries/scheduled-fn.ts`、`apps/api/test/scheduled-fn.test.ts`
- **変更内容:** `createScheduledHandler`・`purgeRetiredMachines`・`purgeMachine` を足す。パーティション `MACHINE#<マシン>` の行（手元の会話・チャンク）を消し、マシンの行（`USER#<持ち主>`）は消さない 変更要求 5 の分として、`purgeDeletedUsers`・`purgeUser` を足し、#131（退会と削除）が書く利用者の削除待ちの行を受け取る入口にする（設計書の決定 29）。#131 の前に運用の人が削除待ちの行を書く手順は、同じ運用の文書を触る Task 20 で足す
- **満たす受け入れ条件:** 無し（非機能の運用・保守性の行）
- **進め方:** 先に、手元の会話とチャンクの行が消えてフラグが消えマシンの行が残ること・0 件と 25 件ちょうど・途中の障害でフラグが残り次の呼び出しで残りが消えること・24 時間を超えた件数が error に出ること・仕事が投げても関数が正常に終わること、の失敗するテストを書く → 実装して通す → 整理 `purgeUser` で 2 台のマシンと会話とマシンの行と削除待ちの行が消えること・途中の失敗で削除待ちの行が残り次の回が続きを消すことのテストを足す

### Task 11: nd ランタイムを利用者の OS ユーザーの常駐サービスとして入れ、外すコマンドを作る

- **対象ファイル:** `apps/nd-runtime/package.json`、`apps/nd-runtime/tsconfig.json`、`apps/nd-runtime/src/main.ts`、`apps/nd-runtime/src/install.ts`、`apps/nd-runtime/src/state.ts`、`apps/nd-runtime/scripts/bundle.ts`、`apps/nd-runtime/test/install.test.ts`、`apps/nd-runtime/test/state.test.ts`、`docs/operations/nd-runtime-setup.md`、`package-lock.json`
- **変更内容:** ワークスペース `apps/nd-runtime` を足し、`main`（root で動いていれば止める・`install`・`uninstall`・`--version` の振り分けと終了コード）・`installPlan`・`installCommand`・`uninstallCommand`・`stateDir`・`readState`・`writeState`・`acquireLock`・`bundle` を足す。`package.json` と `tsconfig.json` は詳細設計書の表に無いが、新しいワークスペースを作るのに要る。運用の文書に、`init`・`register`・`install`・`uninstall` の手順と、OS ごとの対処を書く 変更要求 5 の分として、`install --config-dir`（`extra_config_dirs`）、配布物の写しの置き換えと起こし直し、`outdated.json` を消すこと、`RestartPreventExitStatus=3 4` を足す（設計書の決定 23・30）
- **満たす受け入れ条件:** 399:1、399:8（管理者の権限なしに入れられ、利用者の OS ユーザーの権限で会話ログを読む形）
- **進め方:** 先に、`installPlan` が Linux と macOS で、0700 の状態ディレクトリと共有ディレクトリ・`nd-runtime.mjs` の写し・systemd の `--user` のサービスか LaunchAgent の設定・起こすコマンドを並べ、`sudo` を含まず、完了済みのステップを飛ばすこと・`stateDir` が `XDG_STATE_HOME` と macOS の置き場所を返すこと・root で終了コード 2・0600 の書き込み・古いロックの取り直し・2 つのプロセスが同じ古いロックを判定してから回収する順序で、ロックを持つのが 1 つだけになること、の失敗するテストを書く → 実装して通す → `bundle` で `dist/nd-runtime.mjs` ができ、`node dist/nd-runtime.mjs --version` が動くことを確認する → 整理。実際の OS への適用は完了の定義の手動の確認で見る `installPlan` の置き換えのステップと `--config-dir` のテストを足す

### Task 12: 端末キーを OS の鍵の保管庫に作り、登録して最初のハートビートを送る

- **対象ファイル:** `apps/nd-runtime/src/main.ts`、`apps/nd-runtime/src/keystore.ts`、`apps/nd-runtime/src/keys.ts`、`apps/nd-runtime/src/register.ts`、`apps/nd-runtime/src/client.ts`、`apps/nd-runtime/helpers/se-helper.swift`、`apps/nd-runtime/scripts/bundle.ts`、`apps/nd-runtime/test/keystore.test.ts`、`apps/nd-runtime/test/register.test.ts`、`apps/nd-runtime/test/client.test.ts`
- **変更内容:** `detectKeyStore`・`buildHelper`・`createDeviceKey`・`loadSigner`・`derToRaw`・`initCommand`・`registerCommand`・`readSecretLine`・`sendSigned` と Swift のヘルパーを足し、`main` に `init`（`--new-key`・`--force` を受ける）・`register` を足す。`tpm` の署名器は、署名入力の SHA-256 を nd ランタイムが求めてから `openssl pkeyutl` に渡す。`sendSigned` は応答ごとに最後に受けたマシンの状態を `state.json` に書き、`init --new-key` は machine.md の決定 163 の「キーを作り直す」の条件で作り直すかを決める。`bundle` が Swift のソースを文字列として入れる 変更要求 5 の分として、どの要求にもヘッダ `ND-Runtime-Version` を載せ、426 で `outdated.json` を書いて終了コード 4 で終わることを `sendSigned` に足す（設計書の決定 30）
- **満たす受け入れ条件:** 399:1、399:6、399:8
- **進め方:** 先に、`detectKeyStore` が OS と道具の有無で `secure_enclave`・`tpm`・`file` を選ぶこと（WSL2 は `file`）・`file` の署名器で作った proof を `verifyDpopRequest` が通すこと・キーのファイルが 0600・`derToRaw` の 31 と 33 バイトの境・偽のヘルパーの失敗で `file` に替わり理由を出すこと・`tpm` の署名器が偽の `openssl` に署名入力の SHA-256 の 32 バイトと `-pkeyopt digest:sha256` を渡し、その署名の proof を `verifyDpopRequest` が通すこと・`--new-key` を付けない 2 回目の `init` が終了コード 1 になること・最後に受けた状態が `deleted` か `suspended` のとき（登録の token が無いときを含む）だけ `--new-key` が作り直すこと・登録待ちと `online` の `--new-key` が終了コード 1 でキーを消さないこと・`--new-key --force` が表示したマシンの ID を打ち込んだときだけ作り直して記録を残し、違う ID と空の入力ではキーを消さないこと・形の違う token が 2・401 が 1・接続先と `owner_name` を表示し「続けない」で「送らない」を書くこと・応答の nonce と token と `request_interval_seconds` と `socket_url` を状態へ書き、2 秒より短い値と読めない値を 2 秒とし、つながらない間と 5xx で状態を進めないこと・`machine_suspended` で終了コード 3、のテストを偽の実行ファイルと偽の HTTP のサーバーで書いて落とす → 実装して通す → 整理 426 のテストを足す

### Task 13: nd ランタイムがホストのオーガナイザーとレーンの会話ログを読み、変化があったときだけ、複数の会話のチャンクをまとめて 1 本ずつ送り、wake で起きる

- **対象ファイル:** `apps/nd-runtime/src/main.ts`、`apps/nd-runtime/src/run.ts`、`apps/nd-runtime/src/socket.ts`、`apps/nd-runtime/src/sessions.ts`、`apps/nd-runtime/src/tail.ts`、`apps/nd-runtime/src/client.ts`、`apps/nd-runtime/test/run.test.ts`、`apps/nd-runtime/test/socket.test.ts`、`apps/nd-runtime/test/sessions.test.ts`、`apps/nd-runtime/test/tail.test.ts`、`apps/nd-runtime/test/fixtures/sessions.ts`
- **変更内容:** `runCommand`・`nextSend`・`pickBatch`・`connectWake`・`listSessions`・`checkTranscriptPath`・`readChunk`・`tailDigest`・`watchFiles` を足し、`main` に `run` を足す。役割は `organizer` と `conductor` のどちらも送り、ホストの分のコンテナの ID は `host` にする。開発コンテナの分（Task 19）を足せるよう、`runCommand` は送っていないバイト列を手元の会話ごとに持つ。偽の共有ディレクトリは remote.md の「共有ディレクトリ」のセッションファイルの形で書く 変更要求 5 の分として、`hostProjectsRoot`・`readStatusFile`・`continuesFrom` と、会話ログの ID を実パスから作ること・`config_dir` の置き場の確認・`relay: false` のセッションを開かないこと・status を変わったときだけ `statuses` に載せること・429 の待ち（`request_limit`・`storage_limit`。送信済みのオフセットを進めない）を足す（設計書の決定 21・23・26・28・30）。一時停止は Task 20、サブエージェントの会話は Task 24 で足す
- **満たす受け入れ条件:** 399:2、399:3、399:7、399:8、399:10、399:12、399:13
- **進め方:** 先に、役割が `organizer` と `conductor` のセッションファイルが指す会話ログを読み送ったバイト列が会話ログと同じで、メタデータのコンテナの ID が `host` であること・`pickBatch` が 4 本の会話に増えたバイト列から 4 つのチャンクを 1 本の要求に選び、16 個と 1 MB で止め、`deferred` のチャンクを先にすること・送っていないバイト列がある間はハートビートを 70 秒まで後に回すこと・範囲の外と `..` とシンボリックリンクと `.jsonl` でないパスを開かないこと・改行の無い末尾を送らず 256 KB を超える 1 行をバイトで切ること・`prev_tail_sha256` が元のファイルの直前の 4 KB と合うこと・ファイルが消えたか短くなったら「欠落範囲」のマーカーを送り世代を進めた ID で 0 から送ること・`log_changed` で世代を進め `offset_gap` で応答の位置から読み直すこと・セッションファイルが無いとき `no_organizer` を送ること・`nextSend` が、新しいセッションファイルを見つけたら前のハートビートから 60 秒たっていなくても次の要求をハートビートにすること・`nextSend` が要求の間を常に 2 秒以上空け、60 秒の回にたまった分のうち 1 本に載らなかった分を 2 秒ずつ続けて送り、`wake` の後に送り、WebSocket が切れている間は 15 秒を上限にし、`$connect` も同じ列に並べること・`connectWake` が `wake` で起こし切れたらつなぎ直すこと・nd ランタイムが共有ディレクトリと会話ログに書かないこと、のテストを一時のディレクトリと偽の HTTP と WebSocket のサーバーで書いて落とす → 実装して通す → 整理 [nd ランタイムの詳細設計](design-detail-nd-runtime.md#単体テストの観点) の足した行（`hostProjectsRoot`・`readStatusFile`・`continuesFrom`・`runCommand`（アカウントの切り替え）・`runCommand`（版と上限）・`nextSend` の 429）を先に書く

### Task 14: フロントエンドの会話ログのパーサーで、チャンクを行にし、1 行を写しの表で分け、表示単位にまとめる

- **対象ファイル:** `apps/web/src/transcript/types.ts`、`apps/web/src/transcript/read-chunk.ts`、`apps/web/src/transcript/line-store.ts`、`apps/web/src/transcript/classify.ts`、`apps/web/src/transcript/fold.ts`、`apps/web/src/transcript/subagent.ts`、`apps/web/test/transcript/read-chunk.test.ts`、`apps/web/test/transcript/line-store.test.ts`、`apps/web/test/transcript/classify.test.ts`、`apps/web/test/transcript/fold.test.ts`、`apps/web/test/transcript/subagent.test.ts`、`apps/web/test/fixtures/transcript/claude-code-2.1.jsonl`
- **変更内容:** `appendChunk`・`toDisplayUnits`・`lastHumanUtterance` を足す。会話ログの形式を読むのはここだけにする（設計書の決定 4） 変更要求 5 の分として、`createLineStore`（`append`・`prepend`・`trim`）・`classifyLine`・`foldEntries`・`findSubagent` と、欠落範囲の理由（`missing`・`paused`）を足す。会話ログの形式を読むのはここだけにする（設計書の決定 4・15・20。[会話ログのパーサー](design-detail-frontend.md#会話ログのパーサー)）
- **満たす受け入れ条件:** 399:7
- **進め方:** 先に、1 行が 3 つのチャンクに分かれ UTF-8 の文字の途中で切れてもつないだ行が元と同じこと・会話ログの ID の違うチャンクを別々につなぐこと・人の発言・AI の応答・ツールの呼び出しと結果・思考の見本がそれぞれの単位になり文が元の値と同じこと・秘密の形の文字列がそのまま出ること・知らない `type` と壊れた JSON が `raw` で元の行のまま出ること・最後の人の発言を返すこと、のテストを作り物の値で書いて落とす → 実装して通す → 整理 実際の会話ログの行の形を写し値を作り物に置き換えた見本（写しの表の各行・同じ `message.id` の 3 行・`compact_boundary`・`isMeta`・`isSidechain`・知らない `type`・壊れた JSON）を固定データに置き、ページの頭の切れ端が前のページでつながること・写しの表とまとめ方の表のとおりになること・知らない形が元の行のまま出ること・`findSubagent` が `tool_use_id` を先に結ぶことのテストを書いて落とす

### Task 15: テーブル `local` と KMS のキー・エンドポイント machine の経路・WebSocket API・定期ジョブ・配布物をスタックに足す

- **対象ファイル:** `infra/lib/api-routes.ts`、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/lib/service-table.ts`、`infra/test/api-routes.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/scheduled.test.ts`、`package.json`
- **変更内容:** `ndRuntimeDownloadName`・`addLocalKey`・`addMachineSocket`・`addLocalPurgeSchedule`・`addNdRuntimeDownload` を足し、コンストラクターから呼ぶ。`ServiceTable` に任意の暗号化のキーを足す。エンドポイント `machine` の 2 経路を JWT の認可なしで作る。`build:web` の前に nd ランタイムをバンドルする 変更要求 5 の分として、`localValues` の値を API の関数と WebSocket の関数の環境変数 4 つに入れ、定期ジョブの関数に接続を管理する権限と `MACHINE_SOCKET_ENDPOINT` を与える（設計書の決定 28・29・30）
- **満たす受け入れ条件:** 無し（受け入れ条件の場面を検証環境で動かす土台）
- **進め方:** 先に、表 `local` の TTL とインデックスとカスタマーマネージドキーの暗号化・本文の S3 の保存先が無いこと・WebSocket API の `$connect` と `$default` と API の関数の接続を管理する権限・API の関数の環境変数・エンドポイント `machine` の経路が認可を持たないこと・rate 10 分のスケジュール・配布物の名前の SHA-256 の先頭 12 字、の失敗するテストを書く → 実装して通す → `npm run nd-setup -- diff` で合成が通ることを確認する → 整理 `local` の有無での環境変数と、バンドルした nd ランタイムの版が `ND_RUNTIME_MIN_VERSION` 以上であることのテストを足す

### Task 16: R17 で手元の会話を末尾から開き、Web Worker で解析し、2 秒ごとに読んで末尾に足す

- **対象ファイル:** `apps/web/scripts/build-route-operations.ts`、`apps/web/src/routes/route-table.ts`、`apps/web/src/routes/route-operations.generated.ts`、`apps/web/src/routes/router.tsx`、`apps/web/src/app/compose.ts`、`apps/web/src/screens/conversation.tsx`、`apps/web/src/offline/snapshot-kinds.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/route-table.test.ts`、`apps/web/test/foreground-polling.test.tsx`、`apps/web/e2e/routes.spec.ts`、`apps/web/e2e/local-machines.spec.ts`、`apps/web/src/transcript/engine.ts`、`apps/web/src/transcript/transcript.worker.ts`、`apps/web/src/transcript/use-transcript.ts`、`apps/web/src/screens/local/local-session.tsx`、`apps/web/src/screens/shared/foreground-polling.ts`、`apps/web/src/offline/cache-store.ts`、`apps/web/scripts/build-sw.ts`、`apps/web/test/transcript/engine.test.ts`、`apps/web/test/local-session.test.tsx`、`apps/web/e2e/local-session-large.spec.ts`、`apps/web/e2e/local-session-xss.spec.ts`、`knip.jsonc`
- **変更内容:** 最初の手順で、今のテストを通したまま `Conversation` から `ConversationFlow` を切り出す。その後に R17 の行（経路 `/m/:machineId/c/:containerId/sessions/:sessionId`）・`LocalSession`（見出しの「ホスト」かコンテナの ID と、レーンの会話の「レーンの会話は読むだけです」）・`useForegroundPolling`・写しの種類 2 つ・文言を足し、ルートの本数を 17 にする 変更要求 5 の分として、最初の手順で今のテストを通したまま `Conversation` から流れの入れ物 `ConversationFlow` を切り出す。その後に `LocalSessionHeader`（見出し 3 行）・`LocalSessionSlots`・`createTranscriptEngine`・Worker（サブエージェントの会話の別の流れ。同時に 3 つまで）・`useTranscript`・`createInlineTranscript`・`limited` の大きさの上限を足し、`local_messages.list` の `direction: "older"` で末尾から読む。PC とタブレットは左に R2 と同じ一覧の段を置く（設計書の決定 17・19・20・25）。R17 が `src/transcript/` を読むようになったら、Task 14 が `knip.jsonc` の `apps/web` の `project` に足した一時の除外 `!src/transcript/**!` を外し、`npm run knip` が通ることを確かめる。Task 21 から移した `apps/web/e2e/local-session-xss.spec.ts`（XSS の見本が R17 の画面で要素にも属性にもならず、外へのリンクが確認を通ってから開くこと）もここで書く。e2e は R17 の画面が無いと書けず、Task 21 は R17 より先に入るため（Task 21 の守りは `local-render.test.tsx` の単体テストで確かめる）
- **満たす受け入れ条件:** 399:3、399:4、399:9
- **依存:** Task 3・Task 14・Task 21（`UnitView` で描く）
- **進め方:** 先に、開いている間に足したチャンクが再読み込みなしで末尾に出ること・50 チャンクを超える分が続けて出ること・複数のチャンクに分かれた 1 行が 1 行で出ること・「欠落範囲」のマーカーが「この間の会話は手元に残っていません」と出ること・ハートビートが途絶えたマシンで「つながっていません」と添え書きが出ること・登録を解除した後は「見つかりません」、の e2e と、`useForegroundPolling` が `visibilityState` の `hidden` で読み出しを止め、`visible` に戻るとすぐ 1 回読んで 2 秒ごとに戻り、`blur` だけでは止まらないことの単体テスト（フェイクのタイマー）と、ルートの表が 17 本で生成物と一致することの失敗するテストを書く → 実装して通す → `npm run check` と `npm run e2e` を通す → 整理 末尾の 1 ページから出て「古い分を読む」で前に足され位置が変わらないこと・末尾に付いていないときは送らず「新しい発言 N 件」が出ること・Worker が無い環境で同じ単位が出ること・Worker が落ちると作り直すこと・30 MB の会話の表示の時間の上限（設計書のテスト設計）・つながっていない間に Worker が動くことの失敗するテストを書く
- **持ち越し（conductor の判断）:** サブエージェントの会話の中の画像を開けるようにする変更は、受け入れ条件 399:3・399:4・399:9 に要らないため、この課題から外し、[R17 の残りの作業の課題（#493）](https://github.com/devbasex/nd-factory/issues/493)へ持ち越す。端末のキャッシュの読み書きは、設計書の決定 17・19 に含まれるため、持ち越さずこのタスクで実装する。写しの種類 `local-messages`・`local-sessions` と `limited` の `maxBytes` も、このタスクで足す。status の行は Task 22、`machineNotices` は Task 17 が受け持つ

### Task 17: R14 でマシンを登録して登録解除し、R2 にマシン → 置き場 → オーガナイザーとレーンの 3 段とマシンの状態の文言を出し、R11 のダミーの一覧を外す

- **対象ファイル:** `apps/web/src/screens/me.tsx`、`apps/web/src/screens/organizers.tsx`、`apps/web/src/screens/execution.tsx`、`apps/web/src/routes/route-operations.generated.ts`、`apps/web/src/app/compose.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/me-screen.test.tsx`、`apps/web/e2e/local-machines.spec.ts`、`apps/web/src/screens/local/local-machines.tsx`、`apps/web/src/screens/local/group-sessions.ts`、`apps/web/src/screens/local/machine-notices.ts`、`apps/web/test/local-machines.test.ts`、`apps/web/test/local-machines.test.tsx`
- **変更内容:** R14 に `LocalMachinesSettings`（収集コンテナの状態と集めているコンテナの一覧を含む）と `RegisterMachineDialog`（3 ステップ。ダウンロードと `init`・`register`・`install` と `ndf relay run --role organizer` の案内と、開発コンテナを使う人向けの収集コンテナと設置の手順）と登録解除の確認を足す。R2 に `LocalMachinesSection`（マシン → コンテナ → オーガナイザーとレーン）を足す。R11 から手元のマシンの一覧（ダミー）と `machines.*` の操作を外す 変更要求 5 の分として、`LocalMachinesSection`・`MachineGroup`・`PlacementGroup`・`groupSessions`・`placementLabel`・`machineNotices` を足して `organizers.tsx` から置き、どの幅もカードで出す。R2 と R14 に `machineNotices` の文言（一時停止中・送る量の上限・nd ランタイムの更新・収集コンテナ。remote.md の文言の表のとおり）を出す。R14 の登録のダイアログに `--no-relay` と `nd-runtime status` の案内を足す（設計書の決定 24・25・26・27）
- **満たす受け入れ条件:** 399:1、399:5、399:10、399:11、399:13
- **進め方:** 先に、3 つの手順が順に出て閉じると token が消えること・配布物の値が無いと手順 (1) を出さないこと・一覧にキーの保存先が出て `file` なら理由の候補が出ること・R2 のセクションが自分のマシンだけを出し、マシンの下に「ホスト」とコンテナの段を出し、段ごとにオーガナイザーとレーンの行を出し、別のコンテナの同じ名前のラッパーを別の行で出すこと・収集コンテナが動いていないときの文言・行の名前がラッパーの名前か最後の人の発言で、行から R17 を開くこと・ほかの人にはセクションが出ないこと・R11 に手元のマシンの一覧が無いこと、のテストと e2e を書いて落とす → 実装して通す → 整理 1 つの置き場に 2 つのオーガナイザーで 2 行出ること・止まったコンテナにバッジが出ること・ホストと 2 つのコンテナの 3 段・一時停止・量の上限・版の文言が R2 と R14 に出ること・360・768・1280 px で横にはみ出さないことのテストと e2e を書いて落とす

### Task 18: NDF の版を上げ、役割とセッションファイルの契約を照合に足す

- **対象ファイル:** `ndf-pin.json`、`packages/contracts/data/ndf-contract-use.json`、`apps/nd-runtime/test/fixtures/sessions.ts`
- **変更内容:** ai-plugins のレーンで作った `ndf relay run --role organizer` とセッションファイルが入った NDF の版へ上げ、nd ランタイムの使い方（実行の場は手元）を NDF の契約の使い方に足す。インタフェースの ID は NDF が契約の一覧に載せた名前に合わせる。偽の共有ディレクトリを、リリースのセッションファイルの形（ラッパーの ID と名前の形・項目の名前・会話の切り替えとラッパーの終わりのフラグ）に合わせて直す 変更要求 5 の分として、偽の共有ディレクトリをリリースの形に合わせるときに、`config_dir`・`relay`・status のファイルの形も合わせ、照合に status のファイルと `--no-relay` の契約を足す（設計書の決定 8）
- **満たす受け入れ条件:** 399:8、399:12、399:13
- **進め方:** ai-plugins のレーンの NDF のリリースを待って始める。CI の `ndf-contract` と同じ照合を手元で通し、Task 13 のテストを直した偽の共有ディレクトリで通し直す

### Task 19: 開発コンテナの会話ログを収集コンテナへの docker exec で読み、消したコンテナのディレクトリを片付ける

- **対象ファイル:** `apps/nd-runtime/src/collect.ts`、`apps/nd-runtime/src/main.ts`、`apps/nd-runtime/src/run.ts`、`apps/nd-runtime/test/collect.test.ts`、`apps/nd-runtime/test/run.test.ts`、`apps/nd-runtime/test/container-setup.test.ts`、`docs/operations/nd-runtime-setup.md`
- **変更内容:** `collectOnce`・`ensureCollectorBundle`・`sweepOnce`・`collectCommand`・`sweepContainers` を足し、`main` に `collect`（root でも動く）を足す。`runCommand` は、チャンクの回の頭で `collectOnce` を 1 回呼んで開発コンテナの分を送っていないバイト列に足し、1 日に 1 回 `sweepOnce` を呼ぶ。収集コンテナが無い・止まっている・Docker を使えない間はホストの分だけを送り、ハートビートの `collector` に状態を入れる（設計書の決定 13）。運用の文書の収集コンテナと開発コンテナの例を、作ったコマンドに合わせて直す 変更要求 5 の分として、`containerProjectsRoots`（`accounts/<アカウント>/projects`）・`outside_volume`・`dockerContainerStates` とハートビートの `places`（名前と状態）・1 つのコンテナを読めなくてもほかを返すこと・`cursors` の並べ方を足す（設計書の決定 23・24）
- **満たす受け入れ条件:** 399:2、399:3、399:8、399:10、399:11
- **進め方:** 先に、偽の `docker` の実行器で、送る回ごとに `collect` の `exec` が 1 回だけ打たれ（コンテナが 0 個でも 3 個でも）、ファイルが無いときだけ先に `mkdir -p /opt/nd-runtime` の `exec` と `cp` が打たれること・収集コンテナが無い・止まっている・`docker` が無いときに `not_used`・`not_running`・`docker_unavailable` になりホストの分は送られること・exec が失敗した回の後に同じ位置から続くこと・一時のディレクトリの `/nd-relay` の 2 つのコンテナから、`collectCommand` がセッションファイルと増えた分を返し、メタデータの `container_id` がディレクトリの名前になること・ほかのコンテナの `projects/` やリンクを指すセッションファイルと、書かれたコンテナの ID がディレクトリと違うセッションファイルを読まないこと・`sweepContainers` が、`container.json` のコンテナが並びに無く、どのファイルも 30 日を過ぎたディレクトリだけを消し、29 日目のファイルを持つ・並びにある・`container.json` の無いディレクトリを残し、リンクの先を消さないこと・`packages/contracts/data/nd-relay-container-setup.sh` を一時のホームと `/nd-relay` で打つと、ディレクトリ・`container.json`・`~/.claude/projects` のリンクができ、2 回目の実行でコンテナの ID が変わらないこと、の失敗するテストを書く → 実装して通す → 整理。Docker Desktop と Docker Engine の実機での動きは完了の定義の確認で見る 偽の `nd-relay` の下の 2 つのコンテナ（c1 に 2 つ・c2 に 1 つのセッション）とホストが 1 つの要求に載ること・c1 を止めた形でも host と c2 が届き `places` の c1 が `stopped` になること・設置の手順を一時のホームで打つと実のディレクトリを持つアカウントの `projects` がボリュームへのリンクになることのテストを足す

### Task 20: nd ランタイムの状態を `nd-runtime status` で出し、`pause`・`resume` で送るのを止め、ログを状態ディレクトリに回して残す

- **対象ファイル:** `apps/nd-runtime/src/status.ts`、`apps/nd-runtime/src/logs.ts`、`apps/nd-runtime/src/main.ts`、`apps/nd-runtime/src/run.ts`、`apps/nd-runtime/test/status.test.ts`、`apps/nd-runtime/test/logs.test.ts`、`apps/nd-runtime/test/run.test.ts`、`docs/operations/nd-runtime-setup.md`
- **変更内容:** `statusCommand`・`pauseCommand`・`resumeCommand`・`updatePauseLog`・`writeRuntimeStatus`・`openLog`・`rotateLogs` を足し、`main` に `status`・`pause`・`resume` を足す。運用の文書に、`status`・`pause`・`resume`・更新の手順と、#131 の前に運用の人が利用者の削除待ちの行を書く手順（Task 10 の入口）を足す。一時停止の間はハートビートだけを `paused: true` で送り、再開の後に止めていた範囲を `gap_reason: "paused"` の欠落範囲として送る（設計書の決定 26・27。[状態の確認と送るのを止める操作](design-detail-nd-runtime.md#状態の確認と送るのを止める操作)）
- **足した内容（2026-12-12。前の実装 e2624348 の続き）:**
  - 送らない範囲を `state.json` に会話ログごと（コンテナの ID とファイル名の組）に残し、別のラッパーで `--resume` して 0 から送るときも、その範囲を `gap_reason: "paused"` の欠落範囲にする（設計書の決定 26 に足した行）。範囲より前と後ろの会話は送る。止めている間に `run` の前で終わったセッションの範囲も残す。`design-detail-nd-runtime.md` の `state.json` の項目・`run`（再開の後）の行・テストの観点と、運用の文書の注意をこの形に直す
  - `run.test.ts` の「変化が無ければ、60 秒ごとのハートビートのほかは送らない」は、1 秒ごとの待ちを 300 回、1 回に実時間で 15 ミリ秒以上かけて進めるので、CI で 5 秒の期限を超える（PR #500 で落ちた）。期限を延ばすだけにせず、判定の意味を保って進める時間を減らす
  - 課題 #498: `wake` を送った後、`run` が通知を受け取るまで偽の時計を進めない。同じ形のほかのテストも直す
- **満たす受け入れ条件:** 399:13
- **依存:** Task 13（`run` が状態の写しを書く）・Task 19（同じ `main.ts`・`run.ts`・運用の文書を触る）
- **進め方:** nd ランタイムの詳細設計の「状態の確認と送るのを止める操作」の単体テストの観点（読めないセッションの理由・会話の中身と token を出さないこと・7 日と 10 MB のログの回し方・一時停止の間に `docker exec` を打たないこと・再開の `paused` のマーカー・`run` の変換と並行した `pause`・`resume` で一時停止の記録が欠けないこと）を先に書いて落とす → 実装して通す → 整理

### Task 21: 表示単位を信頼しない入力として描き、ツールの出力・思考・サブエージェント・画像を畳み、外へのリンクを確認してから開く

- **対象ファイル:** `apps/web/src/screens/local/unit-view.tsx`、`apps/web/src/screens/local/tool-view.tsx`、`apps/web/src/screens/local/text-fold.ts`、`apps/web/src/screens/local/image-view.tsx`、`apps/web/src/screens/local/question-card.tsx`、`apps/web/src/ui/document-body.tsx`、`apps/web/src/ui/external-link-dialog.tsx`、`apps/web/src/ui/ui.css`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/local-render.test.tsx`
- **変更内容:** `UnitView`・`ToolCallCard`・`SubagentCard`・`toolSummary`・`ToolOutput`・`foldText`・`diffLineKind`・`looksLikeDiff`・`ImageView`・`isDrawableImage`・`ExternalLinkDialog`・`QuestionCard` を足し、`resolveLink` と `DocumentBody` に `app-or-https-confirm` を足す（設計書の決定 16・18・20・31。[描き方と守り](design-detail-frontend.md#描き方と守り)）
- **満たす受け入れ条件:** 399:7
- **依存:** Task 14
- **進め方:** 見本の単位ごとの描き方・XSS の見本（`<script>`・`onerror`・`<svg onload>`・`javascript:` と `data:` のリンクとその大文字や空白を混ぜた形・`<iframe>`）が要素にも属性にもならないこと・外へのリンクの確認・畳むしきい値の境界・画像を押すまで描かないことと SVG を描かないこと・サブエージェントのカードを開いたときだけ読むこと・`AskUserQuestion` のカードに押せる要素が無いことのテストを書いて落とす → 実装して通す → 整理

### Task 22: R17 の見出しと R2 の行に status を statusline の並びで出し、古い値と注意を見せる

- **対象ファイル:** `apps/web/src/screens/local/session-status.ts`、`apps/web/src/screens/local/session-status-view.tsx`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/session-status.test.ts`、`apps/web/e2e/local-status.spec.ts`
- **変更内容:** `statusCells`・`statusHints`・`SessionStatusBar`・`SessionStatusHint` を足し、`LocalSessionHeader` と `PlacementGroup` から使う（設計書の決定 22。[会話以外の情報の見せ方](design-detail-frontend.md#会話以外の情報の見せ方)）
- **満たす受け入れ条件:** 399:12
- **依存:** Task 3（`LocalSessionStatus`）・Task 16・Task 17。e2e の statusline から送る部分は Task 13
- **進め方:** 並びの順・80% と 95% と 5 分の境界・欠けた項目・範囲の外の値のテストと、statusline の形のファイルを偽の共有ディレクトリに置いて nd ランタイムを経て R17 の見出しまで出る e2e を書いて落とす → 実装して通す → 整理

### Task 23: エンドポイント machine と `$connect` で、nd ランタイムの版と要求の数の上限を照合の前後に見る

- **対象ファイル:** `apps/api/src/modules/machines/version.ts`、`apps/api/src/modules/machines/limits.ts`、`apps/api/src/modules/machines/machine-auth.ts`、`apps/api/src/modules/machines/socket.ts`、`apps/api/test/modules/machines.test.ts`
- **変更内容:** `checkRuntimeVersion`・`judgeRequestRate` を足し、照合の順を「経路 → 版 → 照合 → 要求の数 → 形」にする。古い版と版の無い要求は偽の token でも 426 `runtime_outdated`、要求の数の上限は 429 `request_limit` と `Retry-After` で返し、何も書かない（設計書の決定 28・30。[手元のマシンのモジュール](design-detail-server.md#手元のマシンのモジュール)）
- **満たす受け入れ条件:** 無し（非機能の互換と容量・費用の行）
- **依存:** Task 8（照合の書き込みと `$connect` を使う）
- **進め方:** 426（偽の token でも）・120 本目と 121 本目・429 で `jti` を記さず待った後に同じ nonce で通ること・`$connect` の 426 と 429 のテストを書いて落とす → 実装して通す → 整理
- **実装の記録:** このタスクの中身は、マシンの照合と起こす通知の単位の PR #472 で一緒に入った。`version.ts`・`limits.ts` を足し、`endpoint.ts`（`machine-auth.ts` の照合を呼ぶ HTTP の入口）と `socket.ts` の照合の順に版と要求の数を差し込み、テストは `apps/api/test/modules/machine-endpoint.test.ts`（426・429 と `Retry-After`・120 本目と 121 本目・待った後の同じ nonce）と `apps/api/test/modules/machine-socket.test.ts`（`$connect` の 426・429）にある。そのため、単位「エンドポイント machine の版と上限」はコードを変えず、この記録だけを足す

### Task 24: 本体の会話ログの隣のサブエージェントの会話ログを、本体に従う別の手元の会話として送る

- **対象ファイル:** `apps/nd-runtime/src/sessions.ts`、`apps/nd-runtime/src/run.ts`、`apps/nd-runtime/src/collect.ts`、`apps/nd-runtime/test/sessions.test.ts`、`apps/nd-runtime/test/run.test.ts`、`apps/nd-runtime/test/collect.test.ts`
- **変更内容:** `listSubagentLogs`・`readAgentMeta` を足し、`runCommand` と `collectCommand` がサブエージェントの会話ログ（1 本の本体に 64 本まで）を `agent_id`・`parent_file_id`・`tool_use_id` つきで送り、`pickBatch` が `agent_id` を会話の単位に含める。`relay: false` と一時停止は本体に従う（設計書の決定 20。[nd ランタイム](design-detail-nd-runtime.md#nd-ランタイム)）
- **満たす受け入れ条件:** 399:2、399:7
- **依存:** Task 20（一時停止に従い、Task 19 の収集コンテナの返す形を使う）
- **進め方:** リンクと置き場の外を読まないこと・meta.json の説明の文を返さないこと・本体と 2 つのサブエージェントが 1 つの要求に載ること・`relay: false` の本体のサブエージェントを送らないことのテストを書いて落とす → 実装して通す → 整理

## ai-plugins のレーン

NDF（devbasex/ai-plugins）に足す変更は、並列開発計画の ai-plugins のレーンで、このリポジトリの Task 1〜17・19〜24 と同時に作る（remote.md の決定 207）。このリポジトリの側は、レーンの成果を待たずに、偽の共有ディレクトリとテスト用の会話ログで進める。

| レーンで作るもの | 中身 | 並行するこのリポジトリのタスク |
| --- | --- | --- |
| `ndf relay run --role organizer` | オーガナイザーを中継のラッパーの中で、役割「オーガナイザー」として起動するオプション | Task 13（nd ランタイムがセッションファイルの役割を読む）・Task 17（R14 の手順 (3) が案内する） |
| セッションファイル | ラッパー（`ndf relay run` と conductor のラッパー）が、包んだ Claude Code の会話ログの実パス・ラッパーの ID と名前・役割・起動の時刻・NDF のバージョン・コンテナの ID（環境変数 `NDF_RELAY_CONTAINER_ID` があるときだけ）を、共有ディレクトリ（`NDF_RELAY_EXPORT_DIR` が指す場所。ホストは利用者の状態ディレクトリの下の `relay/`、開発コンテナは `/nd-relay/<コンテナの ID>`）の `sessions/` に書く。会話の切り替えと `claude --resume` で書き直し、ラッパーの終わりで消す | Task 11（共有ディレクトリを作る）・Task 13（ホストの分を読む）・Task 19（開発コンテナの分を読む） |
| 契約の一覧への登録 | 上の 2 つのインタフェースを、NDF の契約の一覧（`entrypoints`）に載せる | Task 18 の前提 |
| ラッパーで包んだ端末の使い勝手 | ラッパーの中のオーガナイザーが、包まない端末と同じように使えること（入力・表示・中断） | 無し（NDF の側だけで確認する） |
| 会話ログの続き方 | 会話の切り替えのときも、ラッパーの ID が同じまま新しい会話ログのパスをセッションファイルに書き直すこと | Task 13（世代と会話ログの ID の扱い） |
| statusline の status のファイル | NDF の statusline が、受けた JSON から `LocalSessionStatus` の項目だけを抜き出し、`sessions/<ラッパーの ID>.status.json` に上書きで書く（項目が変わったときか 60 秒ごと。4 KB まで。会話の中身・メールアドレス・フルパスを書かない）。リポジトリの名前とブランチは `workspace.current_dir` の git から取る | Task 3（形）・Task 13（読む）・Task 22（e2e） |
| ラッパーが子へ渡す値 | ラッパーが、共有ディレクトリ・ラッパーの ID・effort・relay のアカウントの表示名を、包む Claude Code（と statusline）へ環境変数で渡す | Task 13 |
| セッションファイルの `config_dir`・`relay` | ラッパーがセッションファイルに `config_dir`（子に渡す `CLAUDE_CONFIG_DIR`、無ければ `~/.claude`）と `relay` を書き、アカウントの切り替えで `transcript_path` と `config_dir` を同じラッパーの ID のまま書き直す | Task 13・Task 19 |
| `--no-relay` | `ndf relay run` と conductor のラッパーの起動の引数。セッションファイルに `"relay": false` を書く | Task 13・Task 17（登録のダイアログが案内する） |
| 開発コンテナのアカウントの `projects` | `NDF_RELAY_CONTAINER_ID` があり `<config_dir>/projects` が無いとき、`$NDF_RELAY_EXPORT_DIR/accounts/<アカウント>/projects` を作ってリンクを張ってから Claude Code を起こす | Task 19 |
| アカウントの切り替えの写し方 | 会話を別のアカウントの `projects` へ写すときは、バイト列を変えずに写す | Task 13（`continuesFrom`） |
| ラッパーの ID の決まり | ラッパーの ID は `.status` で終わらない | Task 13（`listSessions`） |

Task 18 は、このレーンの変更を含む NDF のリリースを前提にする。リリースの前にこのリポジトリの Task 1〜17・19〜24 が終わっても、Task 18 の単位だけを残してほかの単位はマージできる。

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 14,000 行になり上限の 1,000 行を超える。そこでタスクの依存の向き（スキーマの正本と横断の部品 → API・nd ランタイム・スタック・画面 → NDF の版）で分け、1 単位を 1 タスクにした。どの単位も単独でテストが通り、終えた後も今の画面と API が動く。API のモジュールは同じファイルを順に育てるので直列に並び、nd ランタイム・定期ジョブ・会話ログのパーサー・画面はそれと並列に流れる。見込みの行数は追加と削除の和で、作り直す生成物とロックファイルは数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated/**' ':(exclude)apps/web/src/routes/route-operations.generated.ts' ':(exclude)package-lock.json'`）。目安の 400 行を超える単位は、どれも 1 つの構成要素の中で単独では動かない部分に切れるので、これ以上は分けない。マシンの照合と起こす通知（約 820 行）は、`$connect` の照合が HTTP の要求と同じ照合の書き込みを使い、`wake` の送信が接続の行を読むので、分けると片方が単独で動かない。変更要求 5 で増えた分のうち、版と要求の数の上限は照合の順に差し込むだけで単独で動くので、エンドポイント machine の版と上限（Task 23）に分けた。同じく、nd ランタイムの状態の確認と一時停止（Task 20）・サブエージェントの会話の送り出し（Task 24）・描き方と守り（Task 21）・status の見せ方（Task 22）は、それぞれ単独でテストが通るので別の単位にした。最も大きい画面の R17（約 950 行）と nd ランタイムの送り出し（約 920 行）は、Worker と R17 の流れ、読む・照合する・送る列がそれぞれ互いの部品を使うので、これ以上は分けない。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 今の振る舞いのリグレッションテスト | Task 1 | 399:9 | 60 | 1 | 無し | 1 |  |
| 全体の設計の文書へ移す | Task 2 | 無し | 520 | 1 | 無し | 2 |  |
| スキーマの正本 | Task 3 | 無し | 800 | 1 | 無し | 3 |  |
| DPoP の部品 | Task 4 | 399:6 | 520 | 1 | 無し | 4 |  |
| 範囲が空の委任 | Task 5 | 399:5 | 200 | 2 | 今の振る舞いのリグレッションテスト（同じ authorize.test.ts を触り、範囲が空でない委任の今の判定をリグレッションテストで縛った後に判定を足す）、スキーマの正本（判定が operations/local.ts の LOCAL_READ_OPERATIONS を読み、同じ生成物を作り直す） | 6 |  |
| マシンの登録と登録解除 | Task 6 | 399:1・399:5 | 600 | 3 | スキーマの正本（machines.* の形と db-local のマシンの行のキーを使う）、範囲が空の委任（machines.list の I30 の判定が、認証が主体に写す委任のフラグを読む） | 10 |  |
| 会話の読み出し | Task 7 | 399:4・399:5・399:11・399:12 | 560 | 4 | マシンの登録と登録解除（同じ api-fn.ts・local.test.ts を触り、マシンの行の持ち主と localReadAllowed を読む） | 13 |  |
| マシンの照合と起こす通知 | Task 8 | 399:1・399:3・399:6・399:11・399:13 | 820 | 5 | DPoP の部品（要求と $connect の照合に verifyDpopRequest を使う）、会話の読み出し（同じ local/index.ts・local/rows.ts・local/reads.ts・api-fn.ts を触り、読み出しの後に wake を送る）、nd ランタイムの常駐サービス（同じ package-lock.json を触る） | 16 |  |
| チャンクの受け取り | Task 9 | 399:2・399:7・399:10・399:12 | 700 | 6 | マシンの照合と起こす通知（照合の結果 MachineAuthOk を受け、同じ local/index.ts と local/rows.ts を触る） | 20 |  |
| 定期ジョブ | Task 10 | 無し | 380 | 2 | スキーマの正本（テーブル `local` のインデックス purge-pending と行のキーを使う） | 7 |  |
| nd ランタイムの常駐サービス | Task 11 | 399:1・399:8 | 560 | 2 | DPoP の部品（同じ package-lock.json を触る） | 8 |  |
| 端末キーと登録 | Task 12 | 399:1・399:6・399:8 | 680 | 3 | スキーマの正本（ハートビートの要求と応答の形と登録の token の形を使う）、DPoP の部品（proof を createDpopProof と端末キーの署名器で作る）、nd ランタイムの常駐サービス（同じ main.ts・bundle.ts と状態ファイルを使う） | 11 |  |
| nd ランタイムの送り出し | Task 13 | 399:2・399:3・399:7・399:8・399:10・399:12・399:13 | 920 | 4 | 端末キーと登録（要求を sendSigned で送り、同じ main.ts と client.ts を触る） | 14 |  |
| 会話ログのパーサー | Task 14 | 399:7 | 600 | 1 | 無し | 5 |  |
| スタック | Task 15 | 無し | 520 | 7 | スキーマの正本（テーブル `local` の定義とエンドポイント machine のルートの生成物を読む）、マシンの照合と起こす通知（WebSocket API の関数の起点 machine-socket-fn をバンドルする）、定期ジョブ（定期ジョブの関数の起点をバンドルする）、nd ランタイムの常駐サービス（build:web の前段で apps/nd-runtime のバンドルのスクリプトを呼ぶ）、エンドポイント machine の版と上限（版と上限の値を API の関数と WebSocket の関数の環境変数に入れる） | 23 |  |
| 画面の R17 | Task 16 | 399:3・399:4・399:9 | 950 | 3 | スキーマの正本（ルートごとの操作の生成物が手元の会話の操作の行を読む）、会話ログのパーサー（R17 がチャンクを appendChunk と toDisplayUnits で写す）、会話の描き方と守り（R17 が表示単位を UnitView で描き、同じ ja.json・en.json を触る） | 12 |  |
| 画面の R14 と R2 | Task 17 | 399:1・399:5・399:10・399:11・399:13 | 900 | 4 | 画面の R17（同じ compose.ts・ja.json・en.json・route-operations.generated.ts・local-machines.spec.ts を触り、R2 の行から R17 を開く） | 15 |  |
| NDF の版と契約 | Task 18 | 399:8・399:12・399:13 | 100 | 5 | nd ランタイムの送り出し（偽の sessions/ をリリースの形に合わせて直し、役割とセッションファイルの契約を照合に足す） | 17 |  |
| 開発コンテナの会話の収集 | Task 19 | 399:2・399:3・399:8・399:10・399:11 | 800 | 5 | nd ランタイムの送り出し（同じ main.ts と run.ts を触り、runCommand の送っていないバイト列に開発コンテナの分を足す）、スキーマの正本（collectRequest・collectResponse の形と、開発コンテナの設置の手順のファイルを使う） | 18 |  |
| nd ランタイムの状態と一時停止 | Task 20 | 399:13 | 450 | 6 | nd ランタイムの送り出し（同じ run.ts と main.ts を触り、runCommand が状態の写しを書き一時停止を見る）、開発コンテナの会話の収集（同じ main.ts・run.ts・run.test.ts・運用の文書を触る） | 21 |  |
| 会話の描き方と守り | Task 21 | 399:7 | 700 | 2 | 会話ログのパーサー（foldEntries が作る表示単位の型を描く） | 9 |  |
| status の見せ方 | Task 22 | 399:12 | 350 | 5 | 画面の R14 と R2（PlacementGroup の行と同じ ja.json・en.json を触る）、画面の R17（LocalSessionHeader の 3 行目に置く）、nd ランタイムの送り出し（e2e が statusline のファイルから nd ランタイムを経て送る）、スキーマの正本（LocalSessionStatus の形を使う） | 19 |  |
| エンドポイント machine の版と上限 | Task 23 | 無し | 300 | 6 | マシンの照合と起こす通知（同じ machine-auth.ts と socket.ts の照合の順に版と要求の数を差し込む） | 22 |  |
| サブエージェントの会話の送り出し | Task 24 | 399:2・399:7 | 350 | 7 | nd ランタイムの状態と一時停止（同じ run.ts を触り、一時停止と送らない指定に本体と同じく従う（収集コンテナの返す形はその前の開発コンテナの会話の収集で入る）） | 24 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、スキーマの正本、DPoP の部品、会話ログのパーサー | 今の振る舞いのリグレッションテスト: 全体の設計の文書へ移す、スキーマの正本、DPoP の部品、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>全体の設計の文書へ移す: 今の振る舞いのリグレッションテスト、スキーマの正本、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限、サブエージェントの会話の送り出し<br>スキーマの正本: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、DPoP の部品、nd ランタイムの常駐サービス、会話ログのパーサー、会話の描き方と守り<br>DPoP の部品: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、スキーマの正本、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、定期ジョブ、会話ログのパーサー、画面の R17、画面の R14 と R2、会話の描き方と守り<br>会話ログのパーサー: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、スキーマの正本、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、スタック、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限、サブエージェントの会話の送り出し | 無し |
| 2 | 範囲が空の委任、定期ジョブ、nd ランタイムの常駐サービス、会話の描き方と守り | 範囲が空の委任: 全体の設計の文書へ移す、DPoP の部品、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>定期ジョブ: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限、サブエージェントの会話の送り出し<br>nd ランタイムの常駐サービス: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、スキーマの正本、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、定期ジョブ、会話ログのパーサー、画面の R17、画面の R14 と R2、会話の描き方と守り<br>会話の描き方と守り: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、スキーマの正本、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、スタック、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限、サブエージェントの会話の送り出し | 今の振る舞いのリグレッションテスト → 範囲が空の委任: 同じ authorize.test.ts を触り、範囲が空でない委任の今の判定をリグレッションテストで縛った後に判定を足す<br>スキーマの正本 → 範囲が空の委任: 判定が operations/local.ts の LOCAL_READ_OPERATIONS を読み、同じ生成物を作り直す<br>スキーマの正本 → 定期ジョブ: テーブル `local` のインデックス purge-pending と行のキーを使う<br>DPoP の部品 → nd ランタイムの常駐サービス: 同じ package-lock.json を触る<br>会話ログのパーサー → 会話の描き方と守り: foldEntries が作る表示単位の型を描く |
| 3 | マシンの登録と登録解除、端末キーと登録、画面の R17 | マシンの登録と登録解除: 全体の設計の文書へ移す、DPoP の部品、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>端末キーと登録: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、会話の描き方と守り、エンドポイント machine の版と上限<br>画面の R17: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、スタック、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限、サブエージェントの会話の送り出し | スキーマの正本 → マシンの登録と登録解除: machines.* の形と db-local のマシンの行のキーを使う<br>範囲が空の委任 → マシンの登録と登録解除: machines.list の I30 の判定が、認証が主体に写す委任のフラグを読む<br>スキーマの正本 → 端末キーと登録: ハートビートの要求と応答の形と登録の token の形を使う<br>DPoP の部品 → 端末キーと登録: proof を createDpopProof と端末キーの署名器で作る<br>nd ランタイムの常駐サービス → 端末キーと登録: 同じ main.ts・bundle.ts と状態ファイルを使う<br>スキーマの正本 → 画面の R17: ルートごとの操作の生成物が手元の会話の操作の行を読む<br>会話ログのパーサー → 画面の R17: R17 がチャンクを appendChunk と toDisplayUnits で写す<br>会話の描き方と守り → 画面の R17: R17 が表示単位を UnitView で描き、同じ ja.json・en.json を触る |
| 4 | 会話の読み出し、nd ランタイムの送り出し、画面の R14 と R2 | 会話の読み出し: 全体の設計の文書へ移す、DPoP の部品、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>nd ランタイムの送り出し: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、会話の描き方と守り、エンドポイント machine の版と上限<br>画面の R14 と R2: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、DPoP の部品、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、nd ランタイムの常駐サービス、端末キーと登録、nd ランタイムの送り出し、スタック、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限、サブエージェントの会話の送り出し | マシンの登録と登録解除 → 会話の読み出し: 同じ api-fn.ts・local.test.ts を触り、マシンの行の持ち主と localReadAllowed を読む<br>端末キーと登録 → nd ランタイムの送り出し: 要求を sendSigned で送り、同じ main.ts と client.ts を触る<br>画面の R17 → 画面の R14 と R2: 同じ compose.ts・ja.json・en.json・route-operations.generated.ts・local-machines.spec.ts を触り、R2 の行から R17 を開く |
| 5 | マシンの照合と起こす通知、NDF の版と契約、開発コンテナの会話の収集、status の見せ方 | マシンの照合と起こす通知: 全体の設計の文書へ移す、定期ジョブ、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>NDF の版と契約: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限、サブエージェントの会話の送り出し<br>開発コンテナの会話の収集: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、NDF の版と契約、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限<br>status の見せ方: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、スタック、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限、サブエージェントの会話の送り出し | DPoP の部品 → マシンの照合と起こす通知: 要求と $connect の照合に verifyDpopRequest を使う<br>会話の読み出し → マシンの照合と起こす通知: 同じ local/index.ts・local/rows.ts・local/reads.ts・api-fn.ts を触り、読み出しの後に wake を送る<br>nd ランタイムの常駐サービス → マシンの照合と起こす通知: 同じ package-lock.json を触る<br>nd ランタイムの送り出し → NDF の版と契約: 偽の sessions/ をリリースの形に合わせて直し、役割とセッションファイルの契約を照合に足す<br>nd ランタイムの送り出し → 開発コンテナの会話の収集: 同じ main.ts と run.ts を触り、runCommand の送っていないバイト列に開発コンテナの分を足す<br>スキーマの正本 → 開発コンテナの会話の収集: collectRequest・collectResponse の形と、開発コンテナの設置の手順のファイルを使う<br>画面の R14 と R2 → status の見せ方: PlacementGroup の行と同じ ja.json・en.json を触る<br>画面の R17 → status の見せ方: LocalSessionHeader の 3 行目に置く<br>nd ランタイムの送り出し → status の見せ方: e2e が statusline のファイルから nd ランタイムを経て送る<br>スキーマの正本 → status の見せ方: LocalSessionStatus の形を使う |
| 6 | チャンクの受け取り、nd ランタイムの状態と一時停止、エンドポイント machine の版と上限 | チャンクの受け取り: 全体の設計の文書へ移す、定期ジョブ、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限、サブエージェントの会話の送り出し<br>nd ランタイムの状態と一時停止: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、NDF の版と契約、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限<br>エンドポイント machine の版と上限: 全体の設計の文書へ移す、チャンクの受け取り、定期ジョブ、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し | マシンの照合と起こす通知 → チャンクの受け取り: 照合の結果 MachineAuthOk を受け、同じ local/index.ts と local/rows.ts を触る<br>nd ランタイムの送り出し → nd ランタイムの状態と一時停止: 同じ run.ts と main.ts を触り、runCommand が状態の写しを書き一時停止を見る<br>開発コンテナの会話の収集 → nd ランタイムの状態と一時停止: 同じ main.ts・run.ts・run.test.ts・運用の文書を触る<br>マシンの照合と起こす通知 → エンドポイント machine の版と上限: 同じ machine-auth.ts と socket.ts の照合の順に版と要求の数を差し込む |
| 7 | スタック、サブエージェントの会話の送り出し | スタック: 全体の設計の文書へ移す、チャンクの受け取り、端末キーと登録、nd ランタイムの送り出し、会話ログのパーサー、画面の R17、画面の R14 と R2、NDF の版と契約、開発コンテナの会話の収集、nd ランタイムの状態と一時停止、会話の描き方と守り、status の見せ方、サブエージェントの会話の送り出し<br>サブエージェントの会話の送り出し: 今の振る舞いのリグレッションテスト、全体の設計の文書へ移す、範囲が空の委任、マシンの登録と登録解除、会話の読み出し、マシンの照合と起こす通知、チャンクの受け取り、定期ジョブ、会話ログのパーサー、スタック、画面の R17、画面の R14 と R2、NDF の版と契約、会話の描き方と守り、status の見せ方、エンドポイント machine の版と上限 | スキーマの正本 → スタック: テーブル `local` の定義とエンドポイント machine のルートの生成物を読む<br>マシンの照合と起こす通知 → スタック: WebSocket API の関数の起点 machine-socket-fn をバンドルする<br>定期ジョブ → スタック: 定期ジョブの関数の起点をバンドルする<br>nd ランタイムの常駐サービス → スタック: build:web の前段で apps/nd-runtime のバンドルのスクリプトを呼ぶ<br>エンドポイント machine の版と上限 → スタック: 版と上限の値を API の関数と WebSocket の関数の環境変数に入れる<br>nd ランタイムの状態と一時停止 → サブエージェントの会話の送り出し: 同じ run.ts を触り、一時停止と送らない指定に本体と同じく従う（収集コンテナの返す形はその前の開発コンテナの会話の収集で入る） |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のファイルで大きいのは `packages/contracts/src/operation.ts`（865 行）・`apps/web/src/screens/conversation.tsx`（591 行）・`apps/web/src/screens/organizers.tsx`（586 行）・`infra/lib/app-stack.ts`（452 行）である。`operation.ts` は行の作り手を使うだけ、`app-stack.ts` は private のメソッドを 4 つ足す形にする。同じ既存のファイルを触るタスクは最大で 18 のうち 3 つ（`api-fn.ts`）で、集中していない。`conversation.tsx` から会話の流れを切り出すのは設計の変更（R17 と共に使う）なので、準備の別の Pull Request にせず、Task 16 の最初の手順で今のテストを通したまま行う。`me.tsx` の行数と覆うテストは Task 17 の最初に数える |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `apps/api/src/modules/machines/` と `apps/api/src/modules/local/` の行の読み書きと状態の導き方、`apps/nd-runtime/src/` の `run.ts`・`socket.ts`・`client.ts` の送る列、`apps/web/src/screens/` の `local-session.tsx`・`organizers.tsx`・`me.tsx` の手元のマシンの読み出し | API のモジュールの 4 単位が同じ `rows.ts`・`index.ts`・テストのファイルを順に育て、nd ランタイムの 2 単位が同じ送る列を使い、画面の 2 単位が同じ `machines.list` の読み出しと写しを使う。単位ごとに足した読み書きの組み立てと、テストのフェイクの準備の重複を、単位をまたいで揃える候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 実装の始まりが #4（利用者とチーム）の実装に依る | 開発計画の順のまま、#4 が `develop` へ入った後に始める。#4 の実装の形がこの課題の詳細設計の前提と違えば、詳細設計を合わせてから単位を流す（設計書の「影響と危険」） |
| ai-plugins のレーンの NDF のリリースが出るまで、Task 18 を始められない | Task 18 を独立した最後の単位にし、ほかの単位は偽の共有ディレクトリとテスト用の会話ログで進めてマージする。リリースが遅れても、Task 18 の単位だけが残る |
| Secure Enclave のヘルパーのビルド（`swiftc`）と TPM の `tpm2` のプロバイダが、利用者のマシンで使えない | Task 12 で保管庫ごとの処理を子プロセスに分けて偽の実行ファイルで単体テストし、使えないときは `file` に替えて理由を出す。実機での動きは完了の定義の 3 種類のマシンの確認で見て、運用の文書と設計書の「未確認のまま残ること」を更新する |
| systemd の `--user` のサービスが、ログアウトの後に止まる（linger が無い） | 運用の文書に `loginctl enable-linger` の要否と確認の方法を書き、完了の定義の確認で見る |
| 収集コンテナの中の `collect` が、開発コンテナの利用者のファイルを読めない・`/nd-relay` に各コンテナが自分のディレクトリを作れない（uid と権限の違い） | Task 19 の最初に Docker Desktop と Docker Engine で、収集コンテナを `chmod 1777 /nd-relay` で起こし、uid の違う 2 つの開発コンテナで設置の手順を打って確認する。読めなければ、運用の文書の収集コンテナの起こし方を直す |
| Node.js 24 の組み込みの `WebSocket` が接続のときにヘッダを付けられない | Task 13 の最初に確認し、付けられなければ WebSocket の部品を同梱する（[nd ランタイムの詳細設計](design-detail-nd-runtime.md#nd-ランタイム) の既存の部品の再利用） |
| Claude Code の会話ログ・サブエージェントの会話ログ・statusline の入力の形が予告なく変わる | 写しの表（Task 14）と見本の固定データと status のファイルの契約（Task 18）を、NDF の版を上げるときに確認する。知らない形は元の行のまま出す |
| #131 が利用者の削除待ちの行を書く前に、利用者を消す必要が出る | Task 10 で運用の文書に、運用の人が同じ行を書く手順を置く |
| 全体の設計の文書へ移すとき、同じ時期の別の作業が同じ表を直す | 既存の行を書き換えず、表の末尾に行を足す（remote.md の決定 213） |
| スキーマの正本に操作を足すと、画面のダミーの API と生成物の検査が新しい操作を求める | Task 3 の単位で `npm run check` と `npm run e2e` を通し、足りないダミーは `npm run generate` の生成物で満たす |

## 切り戻し手順

- 単位ごとに、単位の PR のマージのコミットを revert すれば戻せる。API の単位は、後の単位が同じファイルを育てるので、後の単位から順に revert する
- 表 `local`・KMS のキー・WebSocket API は新しい資源で、既存のデータの移行は無い。スタックの単位を revert して反映すると表と WebSocket API が消えるので、検証環境で会話を残したいときは revert の前に持ち主へ確認する。KMS のキーはスタックを消しても残る
- 利用者の PC に入れた nd ランタイムは、`uninstall` で常駐サービスを止めて設定を消し、`uninstall --purge` で状態ディレクトリ（端末キーのファイルと状態）も消す（運用の文書の手順）

## 完了の定義

- [ ] 受け入れ条件（399:1〜13）をすべて満たし、条件ごとに確認の方法と結果が対応している
- [ ] `npm run check` と `npm run e2e` が通り、`npm run generate:check` が生成物の差を出さない
- [ ] CI の `ndf-contract` が、上げた NDF の版で nd ランタイムの使い方を照合して通る
- [ ] 検証環境で、持ち主が手元のマシンを登録し、画面を開いた直後を含めて発言が 5 秒以内に出ること・ホストと開発コンテナのオーガナイザーとレーンの会話がどれも出ること・後から開くとそれまでの会話が出ること・別の利用者からマシンも会話も見えないこと・nd ランタイムを止めてもオーガナイザーが動き続けることを見る（要求仕様の「リリース後の確認の計画」）
- [ ] macOS・WSL2・EC2 の Linux の 3 種類のマシンで、管理者の権限なしに `init`・`register`・`install` から読み出しまでを手で通し、キーの保存先（`secure_enclave`・`tpm`・`file`）が R14 に出ることと、TPM を使える Linux のマシンで `tpm` の署名器が作った proof が `verifyDpopRequest` を通り、最初のハートビートが通ることと、ログアウトと再起動の後に常駐サービスが戻ることを確認して記録する（設計書の「非機能の実現方式」のシステム環境の行）
- [ ] 実際の PC でホストと 2 つの開発コンテナにオーガナイザーを動かし、R2 にホストと 2 つのコンテナが分かれて出て、R17 で読め、1 つのコンテナを止めてもほかが 5 秒以内に届き続けることを確認する（399:11）
- [ ] statusline の値が変わると R17 の見出しが置き換わり、R2 にコンテキストの使用率が出て、古い値が「<n> 分前の値」と出ることを確認する（399:12）
- [ ] `--no-relay` のセッションが画面に出ず、`pause` の間 R2 と R14 のマシンに「一時停止中」が出て、`resume` の後に続きが届くことを確認する（399:13）
- [ ] relay のアカウントだけの `projects` を持つアカウントで動くオーガナイザーの会話が読め、アカウントを替えて続けても 1 本の会話として読めることを確認する（設計書の決定 23）
- [ ] 会話が出ないときに `nd-runtime status` が読めないセッションの理由を出すことを確認する（非機能の運用・保守性）
- [ ] macOS の Docker Desktop で、収集コンテナと開発コンテナ 2 つを運用の文書のとおりに置き、コンテナの中のオーガナイザーとレーンの会話が R2 のコンテナの段に出ること・ホストで 2 本と開発コンテナで 2 本の会話に同時に書いても 4 本とも 5 秒以内に出ること・収集コンテナを止めるとホストの会話は届き続け、R2 と R14 に「コンテナの中の会話を集められません」が出ること・`docker exec` 1 回の時間と、見ている間のデーモンの CPU を測って記録する（設計書の決定 13・14）
