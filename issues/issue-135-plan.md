# 135: ランナーが渡す環境変数・残す引継ぎ文書・承認資料の読み手役の行を、照合の検査と設計書へ反映する

## 関連リンク

- 要求仕様: [issue-135-requirements.md](./issue-135-requirements.md)（正は [#135](https://github.com/devbasex/nd-factory/issues/135) の本文）。受け入れ条件は番号で指す
- 設計書: [issue-135-design.md](./issue-135-design.md)（詳細設計は「どこを変えるか」に畳んである）
- モード: `standard`（工程の入力）

## 修正対象

設計書の「どこを変えるか」の表から、ファイルごとにまとめて写す。関数ごとの入力・返り・異常系は設計書の表が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/data/ndf-contract-use.json` | `claudeEnv`（7 つの名前）を足す。`env` と `envSetBy` は変えない |
| `packages/contracts/src/ndf-contract-use-schema.ts` | `ndfContractUseData` と型 `NdfContractUse` に `claudeEnv` を足す |
| `packages/contracts/src/ndf-contract-use.ts` | `buildContractUse` が `claudeEnv` をそのまま返す |
| `packages/contracts/test/ndf-contract-use.test.ts` | 書き出しが `claudeEnv` を持つことと、無いデータが `DataFileError` になることを足す |
| `tools/checks/src/ndf-contract-check.ts` | `checkClaudeEnv`（新設）、`checkEnv` からの呼び出し、`isContractUse` の形の確認 |
| `tools/test/ndf-contract-check.test.ts` | 作り物の使い方に `claudeEnv` を足し、通る場合と 3 つの食い違いを足す |
| `tools/test/ndf-contract-sync.test.ts` | 手で書くデータの作り物に空の `claudeEnv` を足す |
| `docs/specifications/ndf-contract-use.md` | 使い方のデータ・書き出しの形・照合の表に `claudeEnv` を足す |
| `docs/design/execution.md` | 「ランナーの責務」「NDF との契約」「推論の資格情報」「契約の照合の定期の検査」「ホステッド」「レーンの状態」「使える量の判定」「通知」「設定の値」「承認資料」「外部の調査」「決定の記録」（決定 113〜116）「未確認のまま残ること」 |
| `docs/design/api.md` | ランナーの 3 つのルートの応答の `usage_wait`、事象の `next_segment`・`unpushed_work`、保存の最初の失敗を知らせる事象 |
| `docs/design/data.md` | 「状態用 S3 バケット」の表に `handoff.tar.gz` と `next-segment.json` |
| `docs/design/screens.md` | 「承認の詳細」に読み手役の確認の行。「スプリントの詳細」と「承認待ちの一覧」に、失われる変更の知らせと保存の失敗の知らせ |

固定の点のテストのデータ（`tools/test/fixtures/ndf-contract-8d22be7/env.json`）は変えない。

## タスク分解

変更の種類は機能追加なので、Task 1 の始めに、今の照合の検査の振る舞いを縛る既存のテストが通ることを確かめる。

### Task 1: 使い方のデータと書き出しに claude の組を足す

- **対象ファイル:** `packages/contracts/data/ndf-contract-use.json`、`packages/contracts/src/ndf-contract-use-schema.ts`、`packages/contracts/src/ndf-contract-use.ts`、`packages/contracts/test/ndf-contract-use.test.ts`、`tools/test/ndf-contract-sync.test.ts`、`tools/test/ndf-contract-check.test.ts`
- **変更内容:** `claudeEnv` をデータ・スキーマ・型・書き出しに足す。データが必須の項目になるため、`ndf-contract-sync.test.ts` の手で書くデータの作り物と、`ndf-contract-check.test.ts` の型 `NdfContractUse` の作り物も同じタスクで直す
- **満たす受け入れ条件:** 4
- **進め方:** 直す前に 3 つのテストのファイルが通ることを確かめる。`ndf-contract-use.test.ts` に失敗するテスト → 通す最小実装 → 整理。最後に `npm run typecheck` と `npm run generate:check` を通す

### Task 2: 照合の検査が claude の組の作り手を比べる

- **対象ファイル:** `tools/checks/src/ndf-contract-check.ts`、`tools/test/ndf-contract-check.test.ts`
- **変更内容:** `checkClaudeEnv` を新設し、`checkEnv` から続けて呼ぶ。`isContractUse` は `claudeEnv` がオブジェクトでない書き出しを偽にする。claude の組は `env` 列と照合しない
- **満たす受け入れ条件:** 2・4
- **進め方:** 固定の点のデータで通る場合と、`set_by` の違い・行の消失・`null` の名前の行の追加の 3 つの食い違いのテストを先に置く → 通す最小実装 → 整理

### Task 3: 確定仕様を、直した照合の検査に合わせる

- **対象ファイル:** `docs/specifications/ndf-contract-use.md`
- **変更内容:** 使い方のデータの 2 つの表と書き出しの形の表に `claudeEnv` を足し、照合の表の 3 の行に claude の組の照合を足す
- **満たす受け入れ条件:** 4
- **進め方:** テスト駆動は適用しない（文書）。Task 1・2 のコードと読み合わせる

### Task 4: 実行の設計に、claude へ渡す環境変数の 2 つの表と照合の扱いを書く

- **対象ファイル:** `docs/design/execution.md`
- **変更内容:** 「ランナーの責務」の「NDF を起動する」の行、「NDF との契約」の「渡す環境変数」の行と表、「推論の資格情報」、「契約の照合の定期の検査」の (3) を、設計書の「claude へ渡す環境変数」と「契約の照合の検査の (3)」に合わせる
- **満たす受け入れ条件:** 1・2・3・4
- **進め方:** テスト駆動は適用しない（文書）。表の名前ごとに、作り手を固定の点の `env.json` のテストのデータと見比べ、`claudeEnv` の値とそろうことを確かめる

### Task 5: 引継ぎ文書を残して戻す決まりを、実行の設計とデータの設計に書く

- **対象ファイル:** `docs/design/execution.md`、`docs/design/data.md`、`docs/design/api.md`
- **変更内容:** `api.md` に設計書の「どこを変えるか」の `usage_wait`・`next_segment`・`unpushed_work` と保存の最初の失敗を知らせる事象を足し、実行の設計に、上限の待ちにする場合、照合の後に費用の事象を送る順、ランナーがこの応答を受けるまで次の区間を起動しないことと送り直しの上限、手元のマシンの上限の待ち、失われる変更の知らせと、再開で残るものと失われるものを書く。「ランナーの責務」の 2 つの表に引継ぎ文書の行を足す。「ホステッド」に、固める対象と時点・次の区間の起動の内容（進行テーブルの ID を含む）・戻す順・保存と復元の失敗の扱い・claude が書けるファイルの守り・答えのファイルの扱いを書く。「レーンの状態」「使える量の判定」「通知」「設定の値」を直し、`data.md` の「状態用 S3 バケット」の表に 2 行を足し、設計書の「保存先の守り」の条件のうち無いものを足す
- **満たす受け入れ条件:** 5・6・7・8
- **進め方:** テスト駆動は適用しない（文書）。設計書の「データ構造」「処理の流れ」と読み合わせる

### Task 6: 承認資料に読み手役の確認の行を足す

- **対象ファイル:** `docs/design/execution.md`、`docs/design/screens.md`
- **変更内容:** 「承認資料」の表に行を足し、材料の形のコードの表と読み方の表を書く。「材料の URL の受け入れ条件」の 2 つの行に読み手役の確認の文を含むことを足す。`screens.md` の「承認の詳細」に行と 2 つのコードの文を足し、「スプリントの詳細」に失われる変更の知らせと保存の失敗の知らせを足し、「承認待ちの一覧」に節「作業場所の確認」を足す。通知の 2 つの種類（`unpushed_work_left`・`handoff_save_retrying`）と開く画面は、実行の設計の「通知」に書く。`noticeKind` のコードは #6 が直す
- **満たす受け入れ条件:** 9・10・11・12
- **進め方:** テスト駆動は適用しない（文書）。設計書の「承認資料の行」と読み合わせる

### Task 7: 決定 113〜116 と、出典・未確認の行を書き写す

- **対象ファイル:** `docs/design/execution.md`
- **変更内容:** 設計書の決定 1〜4 を決定 113〜116 として「決定の記録」に足す。出典は「外部の調査」に行を足して実行の設計の番号へ置き換え、「未確認のまま残ること」に設計書の表の行を足す
- **満たす受け入れ条件:** 3・4
- **進め方:** テスト駆動は適用しない（文書）。決定と出典の番号が重ならないことを確かめる

## レビューの単位

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 照合の検査の claude の組 | Task 1・2・3 | 135:2・135:4 | 205 | 2 | 自動で通った承認ゲートの設計の反映（#134。設計書が 2 つの課題の実装を 1 本ずつ順に進めると定めるため） | 2 |  |
| 環境変数・引継ぎ文書・承認資料の設計の反映 | Task 4・5・6・7 | 135:1・135:2・135:3・135:4・135:5・135:6・135:7・135:8・135:9・135:10・135:11・135:12 | 290 | 3 | 照合の検査の claude の組（実行の設計の照合の (3) が、この単位で足す claudeEnv を指すため）、自動で通った承認ゲートの設計の反映（#134。実行・API・データ・画面の設計書の同じ節と表を直し、決定の番号が #134 の後に続くため） | 3 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 2 | 照合の検査の claude の組 | 照合の検査の claude の組: 無し | 自動で通った承認ゲートの設計の反映（#134） → 照合の検査の claude の組: 設計書が 2 つの課題の実装を 1 本ずつ順に進めると定めるため |
| 3 | 環境変数・引継ぎ文書・承認資料の設計の反映 | 環境変数・引継ぎ文書・承認資料の設計の反映: 無し | 照合の検査の claude の組 → 環境変数・引継ぎ文書・承認資料の設計の反映: 実行の設計の照合の (3) が、この単位で足す claudeEnv を指すため<br>自動で通った承認ゲートの設計の反映（#134） → 環境変数・引継ぎ文書・承認資料の設計の反映: 実行・API・データ・画面の設計書の同じ節と表を直し、決定の番号が #134 の後に続くため |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | `tools/checks/src/ndf-contract-check.ts` は 658 行で、触るのは 7 タスク中 1 タスク。同じファイルのテスト `tools/test/ndf-contract-check.test.ts` に `it`・`test` の行が 118 ある。`docs/design/execution.md`（1206 行）は 4 タスクが触るが、直すのは決まった節である |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | しない | コードを触る単位は 1 つだけで、単位をまたぐ重複が無い |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| ホステッドで push していない変更が失われることを受け入れるか（設計書の「ホステッドで push していない変更が失われること」）が、承認で決まる | どちらかが選ばれるまで、設計の Pull Request をマージせず、実装を始めない。受け入れない場合は、設計書とこの計画を直す |
| claude が固めるファイルに秘密を書く場合の扱い（設計書の「設計承認ゲートで決めること」の案 A・B）が、承認で決まる | どちらかが選ばれ、要求の条件を直すまで、設計の Pull Request をマージせず、実装を始めない。この計画のタスクの分け方は案 A（検査しない）の形である。案 B が選ばれた場合は、設計書と、この計画の Task 5 と単位のファイルを直す |
| [#134](https://github.com/devbasex/nd-factory/issues/134) も `execution.md`・`api.md`・`data.md`・`screens.md` を直す | 設計書の「影響と危険」のとおり 2 つの課題の実装は 1 本ずつ進める。この課題の単位は #134 の単位をマージした後に始める |
| `claudeEnv` を必須にすると、型と作り物のデータを持つテストが同時に落ちる | データ・スキーマ・作り物の直しを Task 1 にまとめる |

## 完了の定義

- [ ] 受け入れ条件 1〜12 をすべて満たし、条件ごとに当たる節かテストを Pull Request に示す
- [ ] `npx vitest run packages/contracts/test/ndf-contract-use.test.ts tools/test/ndf-contract-check.test.ts tools/test/ndf-contract-sync.test.ts` が通る
- [ ] `npm run check` と `npm run ndf-contract` が通り、CI の必須の検査が通る
