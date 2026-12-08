# ログインの連携の解除（unlink）: 結果を知るための送り直しに、連携を解除せず冪等キーの行だけで答える実装計画（#158）

受け入れ条件のハッシュ値: #158=7834c5a041a8

## 関連リンク

- 要求仕様: [issue-158-requirements.md](./issue-158-requirements.md)（元の Issue は [#158](https://github.com/devbasex/nd-factory/issues/158)）。受け入れ条件は `158:<番号>` で指す
- 設計書: [issue-158-design.md](./issue-158-design.md)、詳細設計書: [issue-158-design-detail.md](./issue-158-design-detail.md)
- モード: `standard`（工程の入力）。スプリントの課題が 4 つ（#106・#107・#108・#158）なので、実装計画を省ける条件（課題 1）に当たらず、実装計画を書く

## 修正対象

詳細設計書の「モジュールマップ」から写す。関数ごとの仕様は詳細設計書が正である。生成物（`packages/contracts/generated/`）は `npm run generate` で作り直す。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operation.ts` | `defineOperation` と型 `OperationInput`・`OperationDef` が、結果の照会を表す項目の名前を持つ |
| `packages/contracts/src/operations/marks.ts` | 型 `OperationShape` が、表の行の形からその名前を渡せるようにする |
| `packages/contracts/src/operations/users.ts` | `logins.delete` に項目 `result_only`・理由のコード `result_unknown`・項目の名前を足す |
| `packages/core/src/idempotency.ts` | `readIdempotency` を新設する（リースを取得せずに冪等キーの行を読む） |
| `packages/core/src/dispatch/dispatch.ts` | `lookUpResult` を新設し、`prepare` を変える |
| `packages/core/test/fixtures/dispatch.ts` | テスト用の `logins.delete` に項目と項目の名前を足す |
| `packages/contracts/test/operation.test.ts`・`packages/contracts/test/user-operations.test.ts` | 定義の検査と、アイテムの形・理由のコードを確かめる |
| `packages/core/test/idempotency.test.ts`・`packages/core/test/dispatch.test.ts` | 詳細設計書の「単体テストの観点」 |
| `docs/design/api.md`・`docs/design/screens.md`・`docs/design/detail.md`・`docs/design/data.md` | 設計書の「構成要素」と「入出力のコントラクト」のとおり |
| `docs/glossary.md`・`docs/glossary/glossary.json`・`docs/glossary/identity.md` | 「結果の照会」の語 |
| `issues/issue-4-requirements.md` | 設計書の「影響と危険」の #4 の行 |

## タスク分解

分け方と順番の理由: 変更の種類は不具合なので、再現のテストを最初に置く。今は API が結果を知るための送り直しと新しい連携の解除を見分けられない。そのため Task 1 の再現のテストは、`result_only: true` を付けた解除のアイテムが形の検査を通ること（今は知らない項目なので落ちる）にする。Task 2 の読むだけの関数は `idempotency.ts` だけを触り、Task 1 と独立している。Task 3 は Task 1 の項目と Task 2 の関数を使って照会に答えるので、両方の後に置く。Task 4 の文書は、Task 1〜3 で決まる項目・理由のコード・答えの表を書くので最後にする。

### Task 1: 解除のアイテムに結果の照会の項目を足し、フィンガープリントから除く名前を定義に持たせる

- **対象ファイル:** `packages/contracts/src/operation.ts`（`defineOperation`・`OperationInput`・`OperationDef`）、`packages/contracts/src/operations/marks.ts`（`OperationShape`）、`packages/contracts/src/operations/users.ts`、`packages/contracts/test/operation.test.ts`、`packages/contracts/test/user-operations.test.ts`
- **変更内容:** 詳細設計書の「解除のアイテムの形と、操作の定義」のとおり。`result_only` は `true` だけを受け、`false` は 400 にする。理由のコード `result_unknown` を足す。`npm run generate` で生成物を作り直す
- **満たす受け入れ条件:** 158:1・158:8
- **進め方:** 再現のテスト（`result_only: true` のアイテムが形を通る・生成した形に項目がある。今は落ちる）→ 通す最小の実装 → 整理。項目の名前を持たない操作の定義が今のまま通ることも確かめる

### Task 2: リースを取得せずに冪等キーの行を読む関数を足す

- **対象ファイル:** `packages/core/src/idempotency.ts`（`readIdempotency`）、`packages/core/test/idempotency.test.ts`
- **変更内容:** 詳細設計書の「冪等キーの行を読むだけの関数」のとおり。期限・フィンガープリント・状態の順に読み、行を書かない。フィンガープリントは結果の照会の項目を除いて比べる
- **満たす受け入れ条件:** 158:10
- **進め方:** 失敗するテスト（行が無いとき、リースの期限の前、リースの期限が切れた後、保持期限を過ぎた後、保存済みの結果があるとき、フィンガープリントが違うときの、それぞれの戻り値。どの場合も書き込みが 0 件）→ 通す最小の実装 → 整理

### Task 3: 結果の照会のアイテムに、ハンドラーを呼ばずに答える

- **対象ファイル:** `packages/core/src/dispatch/dispatch.ts`（`lookUpResult`・`prepare`）、`packages/core/test/fixtures/dispatch.ts`、`packages/core/test/dispatch.test.ts`
- **変更内容:** 詳細設計書の「`dispatch` の冪等キーの処理」のとおり。照会はリースを取得せず、保存済みの結果を返すか、409 `in_progress`・409 `result_unknown` を返す。要求の要約の行は今のとおり書く。`result_only` の無い要求は今の手順で実行する
- **満たす受け入れ条件:** 158:2・158:3・158:6・158:7・158:9・158:10・158:11
- **進め方:** 失敗するテスト（設計書の「テスト設計」の条件 2・3・6・7・9・10・11 の行。時計を注入して保持期限の前と後を見る）→ 通す最小の実装 → 整理。保存済みの失敗の見本には、#106 が足す理由のコード `login_delete_in_progress` を使う

### Task 4: 全体の設計の文書と用語集と #4 の要求仕様書を直す

- **対象ファイル:** `docs/design/api.md`、`docs/design/screens.md`、`docs/design/detail.md`、`docs/design/data.md`、`docs/glossary/glossary.json`、`docs/glossary/identity.md`、`docs/glossary.md`、`issues/issue-4-requirements.md`
- **変更内容:** 設計書の「構成要素」「入出力のコントラクト」と、詳細設計書の「画面の解除の手順と、API の文書」のとおり。API の文書のエラーの表に `result_unknown` を足し、画面の文書の解除の手順から 23 時間と 1 分の判定をやめて、`result_unknown` を受けたときの案内を書く。#4 の要求仕様書には、ダミーの送り手の再送の照合を直すこと（`resultOnlyField` をフィンガープリントから除く）を足す。`docs/glossary.md` は `glossary.json` から作り直す
- **満たす受け入れ条件:** 158:4・158:5
- **進め方:** 文書の変更なのでテスト駆動にしない。項目・理由のコード・保持期限の前後の表が Task 1〜3 のコードと一致することを、差分を読んで確かめる

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 650 行になり目安の 400 行を超える。そこで依存の向きで 2 つに分ける。先の単位は形と読むだけの関数で、照会の振る舞いを変えない。後の単位は、それを使って照会に答える `dispatch` と文書である。どちらも単独でテストが通る。行数は追加と削除の和で、作り直す `packages/contracts/generated/` と `docs/glossary.md` は数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated' ':(exclude)docs/glossary.md'`）。

#106 とは `logins.delete` の定義・`idempotency.ts`・`dispatch.ts` の `prepare`・全体の設計の文書が重なる。そのため、先の単位は #106 の予約の行とリースの長さの単位の後、後の単位は #106 の最後の単位の後に流す。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #158 結果の照会の形と読むだけの関数 | Task 1・2 | 158:1・158:8・158:10 | 250 | 2 | #106 予約の行とリースの長さ（#106。同じ logins.delete の定義（operations/users.ts）と user-operations.test.ts・idempotency.test.ts を触る） | 4 |  |
| #158 照会への答えと全体の設計の文書 | Task 3・4 | 158:2・158:3・158:4・158:5・158:6・158:7・158:9・158:10・158:11 | 400 | 3 | #158 結果の照会の形と読むだけの関数（照会の項目と readIdempotency を使って答える）、#106 実行の ID と全体の設計の文書（#106。同じ dispatch.ts の prepare と dispatch.test.ts・全体の設計の文書・用語集・#4 の要求仕様書を触り、保存済みの失敗の見本に #106 の理由のコードを使う） | 5 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 2 | #158 結果の照会の形と読むだけの関数 | #158 結果の照会の形と読むだけの関数: #106 解除の予約の照合（#106）、#106 実行の ID と全体の設計の文書（#106） | #106 予約の行とリースの長さ（#106） → #158 結果の照会の形と読むだけの関数: 同じ logins.delete の定義（operations/users.ts）と user-operations.test.ts・idempotency.test.ts を触る |
| 3 | #158 照会への答えと全体の設計の文書 | #158 照会への答えと全体の設計の文書: 無し | #158 結果の照会の形と読むだけの関数 → #158 照会への答えと全体の設計の文書: 照会の項目と readIdempotency を使って答える<br>#106 実行の ID と全体の設計の文書（#106） → #158 照会への答えと全体の設計の文書: 同じ dispatch.ts の prepare と dispatch.test.ts・全体の設計の文書・用語集・#4 の要求仕様書を触り、保存済みの失敗の見本に #106 の理由のコードを使う |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のコードのうち最も大きい `operation.ts` は 794 行で、触るのは `defineOperation` と 2 つの型だけである。4 タスクのうち同じファイルを触る組は無い。`dispatch.ts`（682 行）は Task 3 だけが触り、`dispatch.test.ts`（1,082 行）のテストが今の `prepare` の振る舞いを縛っている |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `packages/core/src/dispatch/dispatch.ts` の `prepare` | #106・#107・#158 の単位がどれも `prepare` に分岐を足す。結果の照会の分岐と、#107 の保存済みの成功の前の照合は、どちらも保存済みの結果を返す直前の分岐で、並びを単位をまたいで見る |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 照会の項目がフィンガープリントに入り、送り直しが 422 になる | Task 2 と Task 3 のテストで、`result_only` の有無だけが違う照会が 1 回目の結果を返し、連携を解除する対象の違う照会が 422 になることを確かめる |
| ダミーの送り手（`packages/contracts/src/client.ts`）が照会に API と違う答え（422）を返す | #158 では画面のコードが `result_only` を送らないので変えない。Task 4 で #4 の要求仕様書へ直す条件を足す（詳細設計書の「画面の解除の手順と、API の文書」） |

## 完了の定義

- [ ] 受け入れ条件 158:1〜158:11 をすべて満たし、条件ごとに確かめ方と結果が対応している。単体テストは `npx vitest run packages/contracts/test/operation.test.ts packages/contracts/test/user-operations.test.ts packages/core/test/idempotency.test.ts packages/core/test/dispatch.test.ts`、条件 4・5 は文書の差分を読んで判定する
- [ ] `npm run check` が通る（生成物の差を含む）
