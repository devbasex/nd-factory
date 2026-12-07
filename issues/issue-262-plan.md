# 262: チームの画面（R9）で、最後の持ち主を外す・メンバーにする失敗の理由を利用者に読めるようにする

受け入れ条件のハッシュ値: #262=0ce93de87d51

## 関連リンク

- 要求仕様: [issue-262-requirements.md](./issue-262-requirements.md)（正は [#262](https://github.com/devbasex/nd-factory/issues/262) の本文）。受け入れ条件は番号で指す
- 設計書: [issue-262-design.md](./issue-262-design.md)（詳細設計は「どこを変えるか」に畳んである）
- モード: `standard`（工程の入力）

## 修正対象

設計書の「どこを変えるか」の表から、役割ごとにまとめて写す。行ごとの中身は設計書の表が正である。`docs/design/api.md`・`docs/design/screens.md`・用語集は、設計の工程で書き終えているので、実装では変えない（確かめるだけ）。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operations/teams.ts` | `seats.update`・`seats.delete` の `reasons` に 409 `last_owner`（`when: "always"`）を足す。2 操作で使う定数を 1 つ置く |
| `packages/contracts/generated/reasons.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/dummy/seats.update.json`、`packages/contracts/generated/dummy/seats.delete.json` | `npm run generate` が作り直す（手で直さない）。差分が出ないファイルは差分に入らない |
| `packages/contracts/test/operations.test.ts` | 2 操作に `last_owner`（409）があり、ほかの操作に無いこと、既存の 5 つの失敗が残ることを縛るテストを足す |
| `apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json` | `errors.reason.last_owner` の文を足す（理由と次にすることを 1 つの文に入れる） |
| `apps/web/test/team-screen.test.tsx` | ダミーの失敗が `last_owner` のとき、外す・メンバーにするの両方で専用の文が出るテストを足す |
| `docs/specifications/screen-foundation.md`、`docs/development-plan.md` | 「まだ無いもの」の表から R9 の行を外し、#262 の行の「触る場所」を実際の範囲に直す |

`apps/web/src/screens/team.tsx` と `apps/api/` は変えない。

## タスク分解

### Task 1: 形の正本に `last_owner` を足し、生成物を作り直す

- **対象ファイル:** `packages/contracts/src/operations/teams.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/dummy/seats.update.json`、`packages/contracts/generated/dummy/seats.delete.json`
- **変更内容:** 設計書の「どこを変えるか」の contracts の行のとおり。テストを先に足し、定義を足して `npm run generate` で生成物を作り直す。`docs/design/api.md` の記述（理由コードの名前・409・2 操作）と定義が合うことを確かめる
- **満たす受け入れ条件:** 1・2・3・5・6・7
- **進め方:** 失敗するテスト（2 操作に `last_owner` が無いので落ちる）→ 定義を足す → 生成 → 整理

### Task 2: 画面の翻訳の表に文を足し、専用の文が出ることを縛る

- **対象ファイル:** `apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/team-screen.test.tsx`
- **変更内容:** ダミーの失敗 `last_owner` で「外す」「メンバーにする」を操作すると専用の文が出るテストを先に足し、日本語と英語の文を足す。`state_mismatch` の文と成功の文が変わらないことを、既存のテストで確かめる。`docs/design/screens.md` の R9 の行が `last_owner` を指すことも確かめる
- **満たす受け入れ条件:** 4・8・9・10・11・12・13・14
- **進め方:** 失敗するテスト（今は汎用の文になる）→ 文を足す → 整理。Task 1 の生成物（ダミーの失敗の見本）を読むので、Task 1 の後に行う

### Task 3: 確定仕様と開発計画を今の姿に合わせる

- **対象ファイル:** `docs/specifications/screen-foundation.md`、`docs/development-plan.md`
- **変更内容:** 「まだ無いもの」の表から R9 の行を外し、開発計画の #262 の行の「触る場所」を contracts・web・api.md・screens.md に直す。差分に `apps/api/` が無いこと、用語集の検査（`ndf records glossary render --check`）と `npm run check` が通ることを確かめる
- **満たす受け入れ条件:** 15・16・17・18
- **進め方:** 文書だけの変更なのでテスト駆動を適用しない。表の行と実際の差分を読み合わせる

## レビューの単位

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 最後の持ち主の失敗の理由を画面に出す | Task 1・2・3 | 262:1・262:2・262:3・262:4・262:5・262:6・262:7・262:8・262:9・262:10・262:11・262:12・262:13・262:14・262:15・262:16・262:17・262:18 | 180 | 1 | 無し | 1 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 最後の持ち主の失敗の理由を画面に出す | 最後の持ち主の失敗の理由を画面に出す: 無し | 無し |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存ファイルは `teams.ts`・翻訳の表・テスト 2 つで、足すのは行だけである。`apps/web/test/team-screen.test.tsx`（399 行）へ足すタスクは 1 つだけ |
| 実装の中 | 各タスクで行う | テスト駆動の手順（`tdd-cycle`）の、テストが通った後に構造を整えるステップ |
| スプリントの終わり（単位をまたぐ重複を整理する作業。`cross-refactoring`） | しない | 足すのは値と文で、単位をまたぐ重複が無い。[#255](https://github.com/devbasex/nd-factory/issues/255)・[#259](https://github.com/devbasex/nd-factory/issues/259) も同じ翻訳の表へ行を足すが、重複ではなく行の追加である |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| #255・#259 が同じ翻訳の表と `screen-foundation.md` の表へ行を足し、マージで衝突する | 足す行は別々なので、衝突したら両方の行を残して統合する |
| 生成物を作り直さず `npm run generate:check` が落ちる | Task 1 で `npm run generate` を打ち、生成物を同じコミットに入れる |
| `ja.json` と `en.json` のキーが食い違い、既存のテストが落ちる | Task 2 で両方に同じキーを同時に足す |

## 完了の定義

- [ ] 受け入れ条件 1〜18 をすべて満たし、条件ごとに検証手段と結果が対応している
- [ ] `npm run check` が通り、`apps/api/` の差分が空である
