# 本文の検査: 同じ対象を指す 2 つのアイテムを、照合の値が違っても 400 duplicate_item で拒否できるようにする実装計画（#111）

受け入れ条件のハッシュ値: #111=7e9026892c53

## 関連リンク

- 要求仕様: [issue-111-requirements.md](./issue-111-requirements.md)（元の Issue は [#111](https://github.com/devbasex/nd-factory/issues/111)）。受け入れ条件は `111:<番号>` で指す
- 設計書: [issue-111-design.md](./issue-111-design.md)（詳細設計は「どこを変えるか」に畳んである）
- モード: `standard`（工程の入力）。スプリントの課題が 3 つ（#111・#113・#151）なので、実装計画を省ける条件（課題 1）に当たらず、実装計画を書く

## 修正対象

設計書の「どこを変えるか」の表から引き写す。行ごとの中身は設計書の表が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operation.ts` | 型 `OperationInput` に省ける `sameTarget`、型 `OperationDef` に必須の `sameTarget` を足す。`resolveSameTarget` を新設し、`defineOperation` から呼んで違反 9 通りを例外にする |
| `packages/contracts/src/request-body.ts` | `targetOf` が `sameTarget` に従って比べる値を返す（設計書の「比べる値」の表の 4 つの場合）。`bodyFaultOf` は呼び方を変えず、先頭のコメントを直す |
| `packages/contracts/src/operations/marks.ts` | 型 `OperationShape` の `Pick` に `"sameTarget"` を足す |
| `packages/contracts/src/operations/` の `decisions.ts`・`delegations.ts`・`execution.ts`・`machines.ts`・`notices.ts`・`organizers.ts`・`projects.ts`・`sprints.ts`・`teams.ts`・`usage.ts`・`users.ts` | 形の決まった書く操作 33 件に `sameTarget` を書く（作成の 9 件は `"item"`） |
| `packages/contracts/scripts/artifacts.ts` | `buildOpenApi` が各操作に `x-same-target` を出す |
| `packages/contracts/generated/openapi.json` | `npm run generate` で作り直す（手で直さない） |
| `packages/contracts/test/` の `operation.test.ts`・`operations.test.ts`・`artifacts.test.ts`・`generate.test.ts`・`client.test.ts`・`operations-roundtrip.test.ts`・`fixtures/operations.ts`・`fixtures/screen-operations.ts` | 決まりの既定と違反、操作ごとの値、生成物、画面のダミーの API の拒否を縛るテスト。テストの操作の定義に `sameTarget` を足す |
| `packages/core/test/` の `http.test.ts`・`dispatch.test.ts`・`fixtures/operations.ts`・`fixtures/dispatch.ts` | HTTP と MCP の入口の拒否と、通るべき組を縛るテスト。テストの操作の定義に `sameTarget` を足す |
| `apps/web/test/` の `form.test.ts`・`write.test.ts`・`offline/drafts.ts`・`offline/api-transport.test.ts`・`offline/item-build.test.ts`・`offline/send-support.ts`・`offline/send.test.ts`・`offline/transport.test.ts` | テストの操作の定義に `sameTarget` を足す（振る舞いのテストは足さない） |
| `docs/design/api.md`・`docs/design/detail.md`・`docs/specifications/contracts-and-core.md` | 「同じ対象」の記述を操作の定義の決まりにそろえる |
| `docs/glossary/glossary.json`・`docs/glossary.md` | 用語「同じ対象の決まり」を足し、`ndf records glossary render` で文書を作り直す |

## タスク分解

分け方と順番の理由: 不具合なので本来は再現のテストを最初に置く。ただし、比べ方を直すには、先に操作の定義が同じ対象の決まりを持っている必要がある。決まりの項目は必須にするため、その変更だけで、操作の表の 11 ファイルと、テストの操作の定義を持つ 13 ファイルを書き換える。そこで、振る舞いを変えない「決まりを操作の定義に持たせる」を Task 1 に置き、単独で通る単位にする。再現のテスト（今は落ちる）は、比べ方を直す単位の最初のタスク（Task 2）に置く。生成物と文書は、比べ方が確定した後に、その値を写すので最後に置く。

### Task 1: 操作の定義に同じ対象の決まりを持たせる

- **対象ファイル:** `packages/contracts/src/operation.ts`、`packages/contracts/src/operations/marks.ts`、`packages/contracts/src/operations/` の 11 ファイル、`packages/contracts/test/operation.test.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/test/operations-roundtrip.test.ts`、`packages/contracts/test/fixtures/operations.ts`、`packages/contracts/test/fixtures/screen-operations.ts`、`packages/core/test/fixtures/operations.ts`、`packages/core/test/fixtures/dispatch.ts`、`apps/web/test/` の 8 ファイル
- **変更内容:** `resolveSameTarget` を新設し、`defineOperation` から呼ぶ。操作の表の 33 件に値を書き、テストの操作の定義にも足す。本文の検査（`targetOf`）はまだ変えないので、要求への応答は変わらない
- **満たす受け入れ条件:** 111:1
- **進め方:** 先に `operation.test.ts` に既定と違反 9 通り、`operations.test.ts` に全操作が決まりを持つことと 33 件の値の表を書いて落とす → 型と `resolveSameTarget` を足し、操作の表とテストの操作の定義に値を書いて通す → 整理

### Task 2: 再現のテストを置く

- **対象ファイル:** `packages/core/test/http.test.ts`、`packages/core/test/dispatch.test.ts`、`packages/contracts/test/client.test.ts`
- **変更内容:** 本物の `logins.delete` の操作の定義に、呼ばれた回数を数えるハンドラーを組む。`idp` と `subject` が同じで `bound_auth_time` と冪等キーが違う 2 アイテムを、HTTP・MCP の `arguments.items`・画面のダミーの API の 3 つの入口へ送り、400 `duplicate_item` でハンドラーが呼ばれないことを確かめる
- **満たす受け入れ条件:** 無し（Task 3 で通り、111:2〜4 を満たす）
- **進め方:** テストを書き、今のコードで落ちることを確かめる。このタスクだけではコミットを単位の PR へ出さず、Task 3 と同じ単位で通してから出す

### Task 3: 本文の検査が同じ対象の決まりで比べる

- **対象ファイル:** `packages/contracts/src/request-body.ts`、`packages/core/test/http.test.ts`、`packages/core/test/dispatch.test.ts`
- **変更内容:** `targetOf` を設計書の「比べる値」の表の 4 つの場合に分ける。`projects.update` で同じ ID を指し更新の値か版だけが違う 2 アイテムの拒否、`subject` だけが違う 2 アイテムと並びの項目を持たない 2 アイテムが通ること、中身が全部同じ 2 アイテムと冪等キーだけが違う 2 アイテムの拒否、検査の順のテストを足す
- **満たす受け入れ条件:** 111:2・111:3・111:4・111:5・111:6・111:7・111:8
- **進め方:** 先に 5〜8 のテストを足して落ちるものを確かめる → `targetOf` を直して Task 2 と合わせて通す → 整理

### Task 4: OpenAPI に同じ対象の決まりを出す

- **対象ファイル:** `packages/contracts/scripts/artifacts.ts`、`packages/contracts/generated/openapi.json`、`packages/contracts/test/artifacts.test.ts`、`packages/contracts/test/generate.test.ts`
- **変更内容:** `buildOpenApi` が各操作に `x-same-target` を出す。生成物は `npm run generate` で作り直す
- **満たす受け入れ条件:** 111:9
- **進め方:** 先に各操作の `x-same-target` が `sameTarget` と同じであることを縛るテストを落とす → 生成のスクリプトを直し、生成物を作り直して通す → `npm run generate:check` が差を出さないことを確かめる

### Task 5: 設計と確定仕様の「同じ対象」の記述をそろえる

- **対象ファイル:** `docs/design/api.md`、`docs/design/detail.md`、`docs/specifications/contracts-and-core.md`、`docs/glossary/glossary.json`、`docs/glossary.md`
- **変更内容:** 設計書の「どこを変えるか」の文書の 4 行どおりに書く。`docs/glossary.md` は `ndf records glossary render` で作り直す
- **満たす受け入れ条件:** 111:9
- **進め方:** テスト駆動を適用しない（文書だけ）。設計書の「入出力のコントラクト」と読み合わせ、`ndf records glossary render --check` で用語集の文書の食い違いを確かめる

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にすると、見込みが約 600 行になり目安の 400 行を超える。そこで依存の向きで 2 つに分ける。先の単位は、決まりの項目を足して操作の表とテストの操作の定義へ値を書くだけで、応答を変えない。後の単位は、その値を使って比べ方を変え、生成物と文書へ写す。どちらも単独でテストが通る。行数は追加と削除の和で、作り直す生成物の `packages/contracts/generated/openapi.json` と `docs/glossary.md` は数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)packages/contracts/generated/**' ':(exclude)docs/glossary.md'`）。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 同じ対象の決まりを操作の定義に持たせる | Task 1 | 111:1 | 310 | 1 | 無し | 1 |  |
| 本文の検査を同じ対象の決まりで比べる | Task 2・3・4・5 | 111:2・111:3・111:4・111:5・111:6・111:7・111:8・111:9 | 285 | 2 | 同じ対象の決まりを操作の定義に持たせる（比べ方と生成物が、操作の定義の sameTarget の値を読む） | 2 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 同じ対象の決まりを操作の定義に持たせる | 同じ対象の決まりを操作の定義に持たせる: 無し | 無し |
| 2 | 本文の検査を同じ対象の決まりで比べる | 本文の検査を同じ対象の決まりで比べる: 無し | 同じ対象の決まりを操作の定義に持たせる → 本文の検査を同じ対象の決まりで比べる: 比べ方と生成物が、操作の定義の sameTarget の値を読む |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触るコードの中心の `packages/contracts/src/operation.ts` は 794 行あるが、足すのは関数 1 つと項目 1 つで、既存の構造の上に置ける。テストの操作の定義が 13 ファイルに散っていて、必須の項目を足すと全部を書き換えることになる。ただし、定義を組む共通の関数へまとめると、このスプリントの範囲を超えて apps/web のテストまで組み直すことになるため、ここでは整えない |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `packages/contracts/src/operation.ts` の `defineOperation` の検査と、テストの操作の定義（`packages/contracts/test/fixtures/`・`packages/core/test/fixtures/`・`apps/web/test/`） | #113 も同じ `defineOperation` に印の検査（`syncOutbound`）を足し、同じテストの操作の定義を書き換える。2 つの課題の検査の並べ方と、テストの操作の定義の重複を、単位をまたいで揃える候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 必須の項目を足すと、テストの操作の定義のどれかを直し忘れ、モジュールの読み込みで落ちる | Task 1 の単位で `npm run check` を通してから単位の PR を出す。設計書の表に無いテストの操作の定義が見つかれば、Task 1 の変更内容に理由と一緒に足す |
| これまで通っていた「同じ対象で、ほかの値だけが違う」アイテムの組が 400 になる（公開インタフェースの互換なし） | 要求仕様の「影響」に書いたとおり、古い振る舞いを残す手段は持たない。Task 5 で API の設計に決まりの考え方を書き、`x-same-target` で読めるようにする |

## 完了の定義

- [ ] 受け入れ条件（111:1〜9）をすべて満たし、条件ごとに確かめ方と結果が対応している
- [ ] `npm run check` が通り、`npm run generate:check` が生成物の差を出さない
