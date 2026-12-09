# ログインの連携の解除（unlink）: Cognito を呼ぶ前に解除の予約を取るための部品の実装計画（#106）

受け入れ条件のハッシュ値: #106=c3632680145c

## 関連リンク

- 要求仕様: [issue-106-requirements.md](./issue-106-requirements.md)（元の Issue は [#106](https://github.com/devbasex/nd-factory/issues/106)）。受け入れ条件は `106:<番号>` で指す
- 設計書: [issue-106-design.md](./issue-106-design.md)、詳細設計書: [issue-106-design-detail.md](./issue-106-design-detail.md)
- モード: `standard`（工程の入力）。スプリントの課題が 4 つ（#106・#107・#108・#158）なので、実装計画を省ける条件（課題 1）に当たらず、実装計画を書く

## 修正対象

詳細設計書の「モジュールマップ」から写す。関数ごとの仕様は詳細設計書が正である。生成物（`packages/contracts/generated/`）は `npm run generate` で作り直す。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/api-timing.ts`（新設） | 定数 `API_FUNCTION_TIMING`（関数のタイムアウトと、リースの長さの元になる 3 つの長さ） |
| `packages/contracts/package.json` | `./api-timing` を公開する |
| `packages/contracts/src/rows/users.ts` | `loginDeleteRow`・`loginDeleteKey`・`loginDeleteCodec` を新設する |
| `packages/contracts/src/tables.ts` | `db-users` の行の種類に `login_delete` を足す |
| `packages/contracts/src/operations/users.ts` | `logins.delete` の理由のコード `login_delete_in_progress` と、`users.get` のログインの `delete_pending` を足す |
| `packages/core/src/idempotency.ts` | `LOGIN_DELETE_LEASE_MS` を新設し、`IDEMPOTENCY_LEASE_MS` を `API_FUNCTION_TIMING` から導く |
| `packages/core/src/dispatch/types.ts` | `RequesterVerdict`・`CheckRequester` を新設し、`HandlerContext`・`HandlerOutput` を変える |
| `packages/core/src/dispatch/dispatch.ts` | `mergeByRow` を新設し、`checkRequesterOf`・`handle`・`prepare` を変える |
| `infra/lib/app-stack.ts` | API の関数のタイムアウトを `API_FUNCTION_TIMING` で指定する |
| `packages/contracts/test/rows.test.ts`・`packages/contracts/test/fixtures/rows.ts` | 予約の行の見本・キー・列を確かめる |
| `packages/contracts/test/user-operations.test.ts` | 理由のコードと `delete_pending` を確かめる |
| `packages/core/test/idempotency.test.ts`・`packages/core/test/dispatch.test.ts` | 詳細設計書の「単体テストの観点」 |
| `infra/test/app-stack.test.ts` | 合成した API の関数の `Timeout` を定数と比べる |
| `docs/design/data.md`・`docs/design/api.md`・`docs/design/detail.md`・`docs/design/screens.md` | 設計書の「構成要素」と「影響と危険」の表のとおり |
| `docs/glossary.md`・`docs/glossary/glossary.json`・`docs/glossary/identity.md` | 「ログインの連携の解除」と「解除の予約」の語 |
| `issues/issue-4-requirements.md` | 設計書の「影響と危険」の #4 の行 |

## タスク分解

分け方と順番の理由: 変更の種類は不具合なので、再現のテストを最初に置く。2 つのログインの連携を同時に解除する場面そのものは、`logins.delete` のハンドラー（#4 が実装する）を通さないと再現できない。そのため、#106 の範囲で最も近い再現として、`checkRequester` へ渡した予約の件が要求元の照合と同じトランザクションで条件を満たさないこと（今は件を受け取れないので落ちる）を Task 1 にする。Task 2 は Task 1 と同じ `dispatch.ts` と `types.ts` を触り、`HandlerContext` を続けて変えるので後に置く。Task 3（予約の行と理由のコード）と Task 4（リースの長さ）は `packages/contracts` と `idempotency.ts`・スタックだけを触り、Task 1・2 とファイルが重ならない。Task 1 のテストは予約の件をテストの中で組むので、Task 3 を待たない。Task 5 の文書は、Task 1〜4 で決まる名前（行・定数・理由のコード・`attemptId`）を書くので最後にする。

### Task 1: 解除の予約の件を、要求元の照合と同じトランザクションで打つ

- **対象ファイル:** `packages/core/src/dispatch/types.ts`（`RequesterVerdict`・`CheckRequester`・`HandlerContext`）、`packages/core/src/dispatch/dispatch.ts`（`checkRequesterOf`・`mergeByRow`・`compose`）、`packages/core/test/dispatch.test.ts`
- **変更内容:** 詳細設計書の「外へ働きかける直前の照合（`checkRequester`）」のとおり。`checkRequester` が予約の件を受け、要求元の 2 件と同じトランザクションで打つ。要求元の対応の行と同じ行を指す件は `mergeByRow` で 1 件にまとめる。引数を省いた呼び出しは今のまま動く
- **満たす受け入れ条件:** 106:1・106:5・106:6・106:8・106:12
- **進め方:** 再現のテスト（同じ予約の行を先に書いておくと、予約の件が条件を満たさなかった結果を返し何も書かない。今は件を渡せないので落ちる）→ 通す最小の実装 → 整理。設計書の「テスト設計」の担当が #106 の `dispatch.test.ts` の行のうち、条件 1・5・6・12 の行をこのタスクで書く。引数なしの今のテストが変わらず通ることも確かめる（条件 8 の退行のうち、#106 の範囲の分）

### Task 2: 実行の ID と、結果を確定しない戻り値を扱う

- **対象ファイル:** `packages/core/src/dispatch/types.ts`（`HandlerContext`・`HandlerOutput`）、`packages/core/src/dispatch/dispatch.ts`（`prepare`・`handle`・`settleElement`・`allOrNothingOnce`）、`packages/core/test/dispatch.test.ts`
- **変更内容:** 詳細設計書の「実行の ID と、結果を確定しない戻り値」のとおり。ハンドラーが UUID の `attemptId` を受け、組み直しの呼び直しでは同じ値、送り直しと次のアイテムでは別の値になる。`unsettled: true` は 409 `in_progress` にし、ハンドラーの書き込みも冪等キーの済みの行も書かない
- **満たす受け入れ条件:** 106:3・106:4
- **進め方:** 失敗するテスト（`unsettled` を返すと済みの行が書かれない・リースの期限の後の送り直しでハンドラーがもう一度呼ばれる・`attempt_id` が同じ延長の件は期限の前でも通る）→ 通す最小の実装 → 整理

### Task 3: 解除の予約の行・理由のコード・止まっている印を形に足す

- **対象ファイル:** `packages/contracts/src/rows/users.ts`（`loginDeleteRow`・`loginDeleteKey`・`loginDeleteCodec`）、`packages/contracts/src/tables.ts`、`packages/contracts/src/operations/users.ts`、`packages/contracts/test/rows.test.ts`、`packages/contracts/test/fixtures/rows.ts`、`packages/contracts/test/user-operations.test.ts`
- **変更内容:** 詳細設計書の「予約の行と、スキーマの正本の形」のとおり。行は `overwriteRow` で `expire_at` を持たない。`npm run generate` で生成物を作り直す
- **満たす受け入れ条件:** 106:2・106:10・106:11
- **進め方:** 失敗するテスト（見本の行のキーが `USER#<利用者>` / `LOGIN_DELETE` になる・形に `expire_at` が無い・理由のコードと `delete_pending` が定義にある）→ 通す最小の実装 → 整理

### Task 4: リースの長さを関数のタイムアウトから導き、スタックも同じ定数で指定する

- **対象ファイル:** `packages/contracts/src/api-timing.ts`（新設）、`packages/contracts/package.json`、`packages/core/src/idempotency.ts`（`LOGIN_DELETE_LEASE_MS`・`IDEMPOTENCY_LEASE_MS`）、`infra/lib/app-stack.ts`、`packages/core/test/idempotency.test.ts`、`infra/test/app-stack.test.ts`
- **変更内容:** 設計書の決定 5 と詳細設計書のモジュールマップのとおり。`LOGIN_DELETE_LEASE_MS` は 4 つの長さの和、`IDEMPOTENCY_LEASE_MS` はタイムアウトの 2 倍。合成されるタイムアウトは 10 秒のままにする
- **満たす受け入れ条件:** 106:5
- **進め方:** 失敗するテスト（定数が 4 つの和になる・合成した `Timeout` が定数と同じ）→ 通す最小の実装 → 整理。`IDEMPOTENCY_LEASE_MS` の値が変わらないことを今のテストで確かめる

### Task 5: 全体の設計の文書と用語集と #4 の要求仕様書を直す

- **対象ファイル:** `docs/design/data.md`、`docs/design/api.md`、`docs/design/detail.md`、`docs/design/screens.md`、`docs/glossary/glossary.json`、`docs/glossary/identity.md`、`docs/glossary.md`、`issues/issue-4-requirements.md`
- **変更内容:** 設計書の「構成要素」と「影響と危険」の全体の設計の文書の行と #4 の行のとおり。「場面ごとの結果」の表を全体の設計の文書へ写し、#4 の条件 15・17・18・19 を直し、テスト設計の担当が #4 の行を #4 の受け入れ条件として足す。`docs/glossary.md` は `glossary.json` から作り直す
- **満たす受け入れ条件:** 106:7・106:9
- **進め方:** 文書の変更なのでテスト駆動にしない。行・定数・理由のコードの名前が Task 1〜4 のコードと一致することと、#4 の要求仕様書の直しが設計書の「影響と危険」の #4 の行をすべて覆うことを、差分を読んで確かめる

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 1,000 行になり目安の 400 行を超える。そこで依存の向きで 3 つに分ける。先の 2 つは並列に流れる。予約の照合（`dispatch`）と、予約の行・リースの長さ（`packages/contracts` と定数）で、触るファイルが重ならない。3 つ目は、予約の照合と同じ `dispatch.ts` の関数を触る実行の ID と、全体の設計の文書である。文書は先の 2 つが決める名前を書くため、両方の後に置く。どの単位も単独でテストが通る。行数は追加と削除の和で、作り直す `packages/contracts/generated/` と `docs/glossary.md` は数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated' ':(exclude)docs/glossary.md'`）。

設計書の「テスト設計」で担当が #4 の行は、#4 の実装で確かめる。そのために、Task 5 で #4 の要求仕様書へ受け入れ条件として足す。条件 8 の退行の大半（ログインが 1 つの利用者の連携の解除が 409 になる）はその行に当たり、#106 の単位は引数なしの照合が変わらないことだけを確かめる。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #106 解除の予約の照合 | Task 1 | 106:1・106:5・106:6・106:8・106:12 | 300 | 1 | 無し | 1 |  |
| #106 予約の行とリースの長さ | Task 3・4 | 106:2・106:5・106:10・106:11 | 330 | 1 | 無し | 2 |  |
| #106 実行の ID と全体の設計の文書 | Task 2・5 | 106:3・106:4・106:7・106:9 | 380 | 2 | #106 解除の予約の照合（同じ dispatch.ts と types.ts の HandlerContext を続けて変え、dispatch.test.ts も同じファイルを触る）、#106 予約の行とリースの長さ（全体の設計の文書が、予約の行・リースの長さの定数・理由のコードの名前を書く） | 3 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | #106 解除の予約の照合、#106 予約の行とリースの長さ | #106 解除の予約の照合: #106 予約の行とリースの長さ、#158 結果の照会の形と読むだけの関数（#158）<br>#106 予約の行とリースの長さ: #106 解除の予約の照合 | 無し |
| 2 | #106 実行の ID と全体の設計の文書 | #106 実行の ID と全体の設計の文書: #158 結果の照会の形と読むだけの関数（#158） | #106 解除の予約の照合 → #106 実行の ID と全体の設計の文書: 同じ dispatch.ts と types.ts の HandlerContext を続けて変え、dispatch.test.ts も同じファイルを触る<br>#106 予約の行とリースの長さ → #106 実行の ID と全体の設計の文書: 全体の設計の文書が、予約の行・リースの長さの定数・理由のコードの名前を書く |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のコードのうち最も大きい `dispatch.ts` は 682 行で、5 タスクのうち同じファイルを触るのは Task 1・2 の 2 つ（40%）である。2 つが触る関数は分かれ（Task 1 は `checkRequesterOf` と `compose`、Task 2 は `prepare`・`handle`）、`dispatch.test.ts`（1,082 行）のテストが両方の今の振る舞いを縛っている |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `packages/core/src/dispatch/dispatch.ts` の `prepare` と `packages/core/test/dispatch.test.ts` | #106・#107・#158 の単位がどれも `prepare` に分岐を足す（#106 は `attemptId`、#107 は保存済みの成功の前の照合、#158 は結果の照会）。3 つの分岐の並びと、テストの擬似のハンドラーの組み立ての重複を、単位をまたいで見る |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| `checkRequester` のシグネチャを変えると、今の呼び出し元が壊れる | 引数を省けば今のまま動く形にし、Task 1 で引数なしの今のテストが通ることを確かめる。呼び出し元は `dispatch.ts` と `dispatch.test.ts` を検索して数える（設計書の「影響と危険」） |
| スタックのタイムアウトを定数から読む形に変えると、設置の差が出る | Task 4 のテストで合成した `Timeout` が 10 秒のままであることを確かめる。DB の用意の関数のタイムアウトは変えない |
| #158 と #107 が同じ `dispatch.ts` の `prepare` と全体の設計の文書を触る | 単位の依存で #106 の単位を先に流し、#158・#107 の単位はその後に始める（「並列と直列」） |

## 完了の定義

- [ ] 受け入れ条件 106:1〜106:12 のうち、#106 の単位が担う分をすべて満たし、条件ごとに確かめ方と結果が対応している。単体テストは `npx vitest run packages/core/test/dispatch.test.ts packages/core/test/idempotency.test.ts packages/contracts/test/rows.test.ts packages/contracts/test/user-operations.test.ts infra/test/app-stack.test.ts`、条件 7・9 は文書の差分を読んで判定する
- [ ] 設計書の「テスト設計」で担当が #4 の行が、#4 の要求仕様書の受け入れ条件に入っている
- [ ] `npm run check` が通る（生成物の差を含む）
