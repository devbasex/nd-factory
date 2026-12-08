# 冪等キー: 確定しなかった借りを、借りの期限の後に直したアイテムで取り直せるようにする実装計画（#113）

受け入れ条件のハッシュ値: #113=1fe7ce7a7997

## 関連リンク

- 要求仕様: [issue-113-requirements.md](./issue-113-requirements.md)（元の Issue は [#113](https://github.com/devbasex/nd-factory/issues/113)）。受け入れ条件は `113:<番号>` で指す。番号は要求仕様書のチェック欄を上から数えた順で、取り消し線を引いた旧い条件 6 も 1 件に数える。そのため、置き換えた後の条件 6（同時の 2 つの送り直し）は `113:7`、文書の条件 7 は `113:8` になる
- 設計書: [issue-113-design.md](./issue-113-design.md)、詳細設計書: [issue-113-design-detail.md](./issue-113-design-detail.md)
- モード: `standard`（工程の入力）。スプリントの課題が 3 つ（#111・#113・#151）なので、実装計画を省ける条件（課題 1）に当たらず、実装計画を書く

## 修正対象

詳細設計書の「モジュールマップ」と、構成要素ごとの関数の仕様から引き写す。行ごとの中身は詳細設計書が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operation.ts` | 型 `OperationInput`・`OperationDef` に `syncOutbound` を足す（`secretInput` の次）。`defineOperation` が既定の偽を入れ、読む操作が真を持つ定義を例外にする |
| `packages/contracts/src/operations/marks.ts` | 型 `ExtraMarks` の `Pick` に `syncOutbound` を足し、定数 `SYNC_OUTBOUND` を新設する |
| `packages/contracts/src/operations/users.ts` | `logins.delete` に `syncOutbound` を付ける |
| `packages/contracts/src/operations/notices.ts` | `notification_targets.test` に `syncOutbound` を付ける（形の未定のまま） |
| `packages/core/src/idempotency.ts` | `claimIdempotency` の判定の順を「済みか → 借りの期限の前か → 中身が同じか」に変え、型 `IdempotencyClaimInput` に必須の `retakeOnChange` を足す |
| `packages/core/src/dispatch/dispatch.ts` | `prepare` が `retakeOnChange: !op.syncOutbound` を渡す。`checkRequesterOf` が、`syncOutbound` を持たない操作から呼ばれたら照合を打たずに要求全体を 503 にする |
| `packages/core/src/dispatch/types.ts` | `HandlerContext.checkRequester` のコメントに、呼べる操作の条件を書く |
| `packages/contracts/test/operation.test.ts`・`packages/core/test/idempotency.test.ts`・`packages/core/test/dispatch.test.ts`・`packages/core/test/fixtures/operations.ts` | 詳細設計書の「単体テストの観点」のテストと、テストの操作の定義への `syncOutbound` の追加 |
| `docs/design/api.md`・`docs/design/detail.md`・`docs/design/data.md`・`docs/specifications/contracts-and-core.md` | 取り直せる条件と取り直せない場合を、コードのコメントと同じ言葉で書く |
| `docs/glossary/glossary.json`・`docs/glossary.md` | 用語を足し、`ndf records glossary render` で文書を作り直す |

## タスク分解

分け方と順番の理由: 機能追加なので、最初に今の照合の振る舞いのうち変えない部分（借りの期限の前の中身の違い・期限の後の同じ中身・済みの行）を退行テストで縛る。次に、取り直してよいかを決める材料（操作の定義の `syncOutbound`）と、その印を持たない操作が外へ働きかけるのを止める検査を足す。この 2 つは照合の順を変えずに足せるので、照合の順の変更より先に置く。照合の順を先に変えると、`logins.delete` のような外へ働きかける操作まで期限の後に取り直す状態が途中で生まれるためである。文書は、コードのコメントと同じ言葉で書くので最後に置く。

### Task 1: 照合の今の振る舞いを退行テストで縛る

- **対象ファイル:** `packages/core/test/idempotency.test.ts`
- **変更内容:** 借りの期限の 1 ミリ秒前の中身の違う送り直しは `reused` で行を書き換えない、期限の後の中身が同じ送り直しは取り直す、済みの行は借りの期限を過ぎても中身が違えば 24 時間 `reused`、の 3 つを縛る
- **満たす受け入れ条件:** 113:2・113:3・113:5
- **進め方:** 今のコードで通ることを確かめる（退行テストのため落ちない）。Task 4 の変更の後も通り続けることで退行が無いことを示す

### Task 2: 外へ働きかける操作の印を操作の定義に足す

- **対象ファイル:** `packages/contracts/src/operation.ts`、`packages/contracts/src/operations/marks.ts`、`packages/contracts/src/operations/users.ts`、`packages/contracts/src/operations/notices.ts`、`packages/contracts/test/operation.test.ts`、`packages/core/test/fixtures/operations.ts`
- **変更内容:** `syncOutbound` を足し、`logins.delete` と `notification_targets.test` に付ける。読む操作が真を持つ定義は `OperationDefinitionError` にする
- **満たす受け入れ条件:** 無し（Task 4 で 113:4 を満たす材料）
- **進め方:** 先に省くと偽になること、書く操作と形の未定の操作は真を持てること、読む操作が真を持つと例外になることのテストを落とす → 項目と検査を足して通す → 整理

### Task 3: 要求元の照合を、外へ働きかける操作に限る

- **対象ファイル:** `packages/core/src/dispatch/dispatch.ts::checkRequesterOf`、`packages/core/src/dispatch/types.ts`、`packages/core/test/dispatch.test.ts`
- **変更内容:** `checkRequesterOf` の先頭で `c.op.syncOutbound` を見て、偽なら `state.halted` へ 503 `unavailable` を控えてから投げ、照合を打たない。error のログに操作の名前だけを出す
- **満たす受け入れ条件:** 無し（設計書の決定 2 を縛る）
- **進め方:** 先に、印を持たない操作のハンドラーが呼ぶと要求全体が 503 で照合のトランザクションを打たないこと、ハンドラーが例外を握っても 503 になることのテストを落とす → 検査を足して通す → 整理

### Task 4: 借りの期限の後に、中身の違う送り直しで取り直す

- **対象ファイル:** `packages/core/src/idempotency.ts`、`packages/core/src/dispatch/dispatch.ts::prepare`、`packages/core/test/idempotency.test.ts`、`packages/core/test/dispatch.test.ts`
- **変更内容:** `claimIdempotency` の判定を詳細設計書の「分岐の条件と結果」の表の順に並べ替え、`IdempotencyClaimInput` に必須の `retakeOnChange` を足す。`prepare` は `!op.syncOutbound` を渡す
- **満たす受け入れ条件:** 113:1・113:4・113:7
- **進め方:** 先に詳細設計書の「単体テストの観点」の `claimIdempotency` と `dispatch` 経由の行（期限の後の取り直し、`retakeOnChange` が偽の `reused`、同時の 2 つの送り直し、本物の `logins.delete` で外への呼び出しが 2 回目に起きないこと）を落とす → 分岐を並べ替えて通す → Task 1 の退行テストが通り続けることを確かめる → 整理

### Task 5: 取り直せる条件を文書とコメントにそろえる

- **対象ファイル:** `docs/design/api.md`、`docs/design/detail.md`、`docs/design/data.md`、`docs/specifications/contracts-and-core.md`、`docs/glossary/glossary.json`、`docs/glossary.md`
- **変更内容:** 取り直せる条件（確定していない・借りの期限の後・外へ働きかけない操作）と取り直せない場合を、`claimIdempotency` と `releaseTaken` のコメントと同じ言葉で書く。`docs/glossary.md` は `ndf records glossary render` で作り直す
- **満たす受け入れ条件:** 113:8
- **進め方:** テスト駆動を適用しない（文書だけ）。設計書のテスト設計の 7 の行と読み合わせ、`ndf records glossary render --check` で用語集の文書の食い違いを確かめる

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 500 行になり目安の 400 行を超える。そこで依存の向きで 2 つに分ける。先の単位は、退行テスト・印・要求元の照合の検査で、照合の結果を変えない。後の単位は、印を読んで照合の順を変え、文書へ写す。どちらも単独でテストが通る。行数は追加と削除の和で、作り直す `docs/glossary.md` は数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)docs/glossary.md'`）。

#111 の 2 つの単位の後に置く。#111 も `packages/contracts/src/operation.ts` の `defineOperation`・`marks.ts`・`users.ts`・`notices.ts`・テストの操作の定義・`packages/core/test/dispatch.test.ts`・同じ設計の文書を触り、テストの操作の定義には #111 が必須にする `sameTarget` が要るためである。

単位の外: #113:6（マージ前、設計承認ゲート）

`113:6` は取り消し線を引いた旧い条件で、2026-12-07 に `113:7` へ置き換えた（PR #362 のレビューの指摘）。どの単位も実装しない。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 照合の退行テストと外へ働きかける操作の印 | Task 1・2・3 | 113:2・113:3・113:5 | 220 | 3 | 同じ対象の決まりを操作の定義に持たせる（#111。同じ operation.ts の defineOperation・marks.ts・users.ts・notices.ts・テストの操作の定義を触り、テストの操作の定義に #111 が必須にする sameTarget が要る）、本文の検査を同じ対象の決まりで比べる（#111。同じ packages/core/test/dispatch.test.ts を触る） | 3 |  |
| 借りの期限の後の取り直し | Task 4・5 | 113:1・113:4・113:7・113:8 | 290 | 4 | 照合の退行テストと外へ働きかける操作の印（取り直してよいかを操作の定義の syncOutbound から決め、退行テストで変えない振る舞いを縛ってから照合の順を変える）、本文の検査を同じ対象の決まりで比べる（#111。同じ dispatch.test.ts と、api.md・detail.md・contracts-and-core.md・用語集を触る） | 4 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 3 | 照合の退行テストと外へ働きかける操作の印 | 照合の退行テストと外へ働きかける操作の印: 無し | 同じ対象の決まりを操作の定義に持たせる（#111） → 照合の退行テストと外へ働きかける操作の印: 同じ operation.ts の defineOperation・marks.ts・users.ts・notices.ts・テストの操作の定義を触り、テストの操作の定義に #111 が必須にする sameTarget が要る<br>本文の検査を同じ対象の決まりで比べる（#111） → 照合の退行テストと外へ働きかける操作の印: 同じ packages/core/test/dispatch.test.ts を触る |
| 4 | 借りの期限の後の取り直し | 借りの期限の後の取り直し: 無し | 照合の退行テストと外へ働きかける操作の印 → 借りの期限の後の取り直し: 取り直してよいかを操作の定義の syncOutbound から決め、退行テストで変えない振る舞いを縛ってから照合の順を変える<br>本文の検査を同じ対象の決まりで比べる（#111） → 借りの期限の後の取り直し: 同じ dispatch.test.ts と、api.md・detail.md・contracts-and-core.md・用語集を触る |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | `packages/core/src/idempotency.ts` は 150 行で、変えるのは `claimIdempotency` の中の分岐の並びだけ。`packages/core/src/dispatch/dispatch.ts`（682 行）は 2 か所に数行を足すだけで、5 タスクのうち同じファイルを触るのは 2 つ。テストは `idempotency.test.ts`（289 行）と `dispatch.test.ts`（1082 行）が既にあり、足す先の構造を先に直す必要が無い |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `packages/contracts/src/operation.ts` の `defineOperation` の印の検査と、`packages/core/test/dispatch.test.ts` の本物の操作の定義を組む準備 | #111 の `sameTarget` の検査とこの課題の `syncOutbound` の検査が同じ関数に並ぶ。#111・#113・#151 の 3 つが `dispatch.test.ts` に本物の操作の定義と偽のハンドラーを組むテストを足すので、準備の重複を単位をまたいで揃える候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 照合の順を変えると、外へ働きかける操作まで期限の後に取り直し、外への働きかけが 2 回起きる | Task 2・3 の単位を先にマージし、`retakeOnChange` を必須の項目にして呼び手の入れ忘れを型で落とす。Task 4 で本物の `logins.delete` の外への呼び出しが 2 回目に起きないことを縛る |
| 同時の 2 つの送り直しが両方とも取り直す | 置き換えの条件（読んだ `version` と行の世代）を今のまま使い、Task 4 のテストで 1 つだけが `fresh` になることを縛る |

## 完了の定義

- [ ] 受け入れ条件（113:1〜5・113:7・113:8）をすべて満たし、条件ごとに確かめ方と結果が対応している
- [ ] `npm run check` が通る
