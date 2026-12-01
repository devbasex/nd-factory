# 310: CI の画面の e2e を 3 つに分けて並列に実行し、漏れの検査の結合テストをファイルに分ける

省いた文書: スプリント実行計画（課題のまとまりが 1 つだけなので作らない）

受け入れ条件のハッシュ値: #310=066ebf6e1374

## 関連リンク

- 要求仕様: [issue-310-requirements.md](./issue-310-requirements.md)（元の Issue は [#310](https://github.com/devbasex/nd-factory/issues/310)）。受け入れ条件は番号で指す
- 設計書: [issue-310-design.md](./issue-310-design.md)。詳細設計書は [issue-310-design-detail.md](./issue-310-design-detail.md)
- モード: `standard`（工程の入力）。変更の種類は機能追加で、開発の基盤を変える。製品の振る舞いは変えない

## 修正対象

詳細設計書の「地図」から写す。ファイルごとの関数と数値は詳細設計書が正である。

| ファイル | 変える中身 |
| --- | --- |
| `.github/workflows/ci.yml` | e2e を 3 つのシャードのジョブ `e2e-shard`（新設）で実行し、`e2e` をまとめのジョブに作り直す |
| `apps/web/playwright.config.ts` | CI のときだけ、JSON の報告を `test-results/e2e-report.json` に書く |
| `apps/web/e2e/support/executed-tests.ts`（新設） | 全体の一覧とシャードの報告を突き合わせる。`readReport`・`collectTests`・`reconcileExecuted`・`problemsOf` |
| `apps/web/e2e/support/executed-tests-cli.ts`（新設） | ファイルを読み、突き合わせの結果を表示して終了コードで返す。`parse`・`loadReport`・`summaryLines`・`main` |
| `apps/web/test/executed-tests.test.ts`（新設） | 上の 2 つの単体テスト |
| `tools/test/ci-definition.test.ts` | シャードのジョブとまとめのジョブの形、判定の手順の実際の結果、結合テストのファイルがちょうど 1 つのジョブで実行されることを確認する。`pullRequestChecks` は、まとめのジョブの `needs` に入る matrix のジョブを除くように直す |
| `tools/test/leak-scan.integration.test.ts` | 規則と出力の結合テスト（40 件）だけを残す |
| `tools/test/leak-scan-secret.integration.test.ts`（新設） | 木と履歴の取り出しと、秘密を使う探し（70 件） |
| `tools/test/leak-scan-tree.integration.test.ts`（新設） | 今の木の探し直し、道具の版の確かめ、名前で外すファイル（36 件） |
| `tools/test/leak-scan-binary.integration.test.ts`（新設） | 履歴のバイナリと読み終えたことの確かめ（29 件） |
| `tools/test/leak-scan-archive.integration.test.ts`（新設） | アーカイブと圧縮ファイル（21 件） |
| `tools/test/support/leak-scan.ts`（新設） | 2 つ以上のファイルが使う部品。移すだけで、新設も変更も無い |
| `docs/specifications/screen-foundation.md` | CI の分け方と成果物の名前を、実装した形に直す |
| `docs/specifications/leak-check.md`・`docs/specifications/leak-scan.md` | 結合テストのファイルの名前を、5 つのファイルに直す |

詳細設計書の地図に無いファイルは足さない。

## タスク分解

機能単位で分ける。e2e の側（Task 2〜4）と、漏れの検査の側（Task 1・5〜10）は、触るファイルが重ならず、別々に進められる。

### Task 1: 結合テストのファイルが、それぞれ 1 つのジョブで実行されることを縛る

- **対象ファイル:** `tools/test/ci-definition.test.ts`（`integrationFiles`・`integrationJobs` を新設）
- **変更内容:** `tools/test/` の `*.integration.test.ts` を列挙し、`ci.yml` の手順がそれぞれ、ちょうど 1 つのジョブで実行することを確認する。今の `leak-scan.integration.test.ts` と `workflow-audit` の結合テストで通る。分けた後に、名前が `leak-scan` を含まないファイルを足すと、どのジョブでも実行されず、このテストが落ちる
- **満たす受け入れ条件:** 5・8
- **進め方:** 分ける前の振る舞いを縛る退行テストを最初に置く（分ける前の形で通ることを確かめる）。次に、名前が `leak-scan` を含まない結合テストの作り物のファイルを足して落ちることを確かめる。整理は `tdd-cycle` のステップで行う

### Task 2: 全体の一覧とシャードの報告を突き合わせる部品とコマンドを作る

- **対象ファイル:** `apps/web/e2e/support/executed-tests.ts`・`apps/web/e2e/support/executed-tests-cli.ts`・`apps/web/test/executed-tests.test.ts`（すべて新設）
- **変更内容:** 詳細設計書の「件数の突き合わせ」と「件数の突き合わせのコマンド」のとおり、テストの組（幅・spec のファイル・`describe` から題までの並び）で、抜け・重複・一覧に無い組・全体が 0 件を見つける。終了コードは 0（一致）・1（抜けなど）・2（引数の誤りと形の違い）。`executed-tests.ts` は zod だけに依存し、`node:` の組み込みを読まない
- **満たす受け入れ条件:** 5・6
- **進め方:** 失敗するテストから書く。1 件抜いて別の 1 件を重ねた（合計は同じ）場合、幅だけが違う組、スキップしたテスト、全体が 0 件、JSON の形の違いを、それぞれ 1 つずつのテストにする。そのうえで最小の実装を書く

### Task 3: CI のときだけ Playwright の JSON の報告を書く

- **対象ファイル:** `apps/web/playwright.config.ts`
- **変更内容:** CI のときの `reporter` の並びに `["json", { outputFile: "test-results/e2e-report.json" }]` を 1 つ足す。手元の報告の並びと、ほかの設定（`retries`・`fullyParallel`・ワーカーの数）は変えない
- **満たす受け入れ条件:** 5
- **進め方:** 設定の値を読む既存のテストがあればそこで縛る。無ければ、`CI=true` で `--list` を実行して、報告のファイルが書かれることを手で確かめる（テスト駆動を適用しない理由は、設定 1 行で、振る舞いを実際の実行で確かめるため）

### Task 4: e2e を 3 つのシャードに分け、まとめのジョブが必須のチェック `e2e` を報告する

- **対象ファイル:** `.github/workflows/ci.yml`、`tools/test/ci-definition.test.ts`、`docs/specifications/screen-foundation.md`
- **変更内容:** 詳細設計書の「e2e のシャードのジョブ」「e2e のまとめのジョブ」「CI の定義のテスト」のとおりにする。シャードは `fail-fast: false`・総数を `strategy.job-total` から読む・成果物 `e2e-shard-<番号>` を上げる。まとめのジョブは `if: ${{ always() }}`、最初の手順で結果を判定し、成果物の取り込み・全体の一覧・件数の突き合わせ・33 組の確認をこの順に行う。CI の定義のテストは、判定の手順の `run` を 5 つの値で実際に実行し、`success` だけが終了コード 0 になることを確かめる。`concurrency` の確認も足す。確定仕様の成果物の名前を `timings-<番号>` から `e2e-shard-<番号>` に直す
- **満たす受け入れ条件:** 1・2・3・4・6・7・9・10・11・12
- **進め方:** 失敗するテストから書く。まとめのジョブの `if` を消す・`!cancelled()` にする、判定を 2 番目の手順にする、手順に条件か `continue-on-error` を付ける、matrix のジョブを `needs` から外す、総数を数で書く、の壊し方でそれぞれ落ちることを確かめてから、`ci.yml` を直す。条件 1 は実装の後の測定で見る（下の「単位の外」）

### Task 5: 結合テストの共通の部品を `support/leak-scan.ts` へ移す

- **対象ファイル:** `tools/test/support/leak-scan.ts`（新設）、`tools/test/leak-scan.integration.test.ts`
- **変更内容:** 詳細設計書の「置く場所」の表の `support/leak-scan.ts` の行にある部品を移し、元のファイルが読む形にする。`ROOT` は 1 段深くなる分だけ `..` を足す。`spawnSync("gitleaks", …)` は文字どおり残す。ほかのファイルが読まない部品は書き出さない。テストの題と件数は変えない
- **満たす受け入れ条件:** 8
- **進め方:** 移す前に、題の並びと件数（196 件）を記録しておく（退行の確認用）。移した後に `npm run test:integration -- leak-scan` で 196 件が通り、題の並びが等しいことを確かめる。あわせて `npm run knip` が通ることを見る

### Task 6: 木と履歴の取り出しの結合テストを `leak-scan-secret` へ移す

- **対象ファイル:** `tools/test/leak-scan-secret.integration.test.ts`（新設）、`tools/test/leak-scan.integration.test.ts`
- **変更内容:** `describe` の「木の取り出し」と「履歴の取り出し」、およびそれだけが使う部品（`EXPORT_SCRIPT`・`exportTree`・`blobOf` など）を移す。1 つの `describe` を 2 つのファイルに分けない
- **満たす受け入れ条件:** 6・8
- **進め方:** Task 5 と同じ。移した後に、2 つのファイルの件数の合計が、移す前と等しいことを確かめる

### Task 7: 秘密を使う探しの結合テストを `leak-scan-secret` へ足す

- **対象ファイル:** `tools/test/leak-scan-secret.integration.test.ts`、`tools/test/leak-scan.integration.test.ts`
- **変更内容:** `describe` の「秘密を使う探し」と「取り出した木と履歴の探し」、およびそれだけが使う部品（`SECRET_SCRIPT` は support に移ってあるので、`EMPTY_SECRET_LINE`・`mergeRepo`・`exportedTree`・`exportedHistory` など）を足す。この Task の後、`leak-scan-secret.integration.test.ts` の件数は 70 件になる
- **満たす受け入れ条件:** 6・8
- **進め方:** Task 5 と同じ

### Task 8: 今の木の探し直しと名前で外すファイルの結合テストを `leak-scan-tree` へ移す

- **対象ファイル:** `tools/test/leak-scan-tree.integration.test.ts`（新設）、`tools/test/leak-scan.integration.test.ts`
- **変更内容:** `describe` の「今の木の探し直し」「道具の版の確かめ」「名前で外すファイル」を移す。36 件
- **満たす受け入れ条件:** 6・8
- **進め方:** Task 5 と同じ

### Task 9: 履歴のバイナリの結合テストを `leak-scan-binary` へ移す

- **対象ファイル:** `tools/test/leak-scan-binary.integration.test.ts`（新設）、`tools/test/leak-scan.integration.test.ts`
- **変更内容:** `describe` の「履歴のバイナリと読み終えたことの確かめ」と、それだけが使う `genericSecret` を移す。29 件
- **満たす受け入れ条件:** 6・8
- **進め方:** Task 5 と同じ

### Task 10: アーカイブと圧縮ファイルの結合テストを `leak-scan-archive` へ移し、確定仕様のファイルの名前を直す

- **対象ファイル:** `tools/test/leak-scan-archive.integration.test.ts`（新設）、`tools/test/leak-scan.integration.test.ts`、`docs/specifications/leak-check.md`、`docs/specifications/leak-scan.md`
- **変更内容:** `describe` の「アーカイブと圧縮ファイル」と、それだけが使う `python`・`MAKE_ARCHIVES`・`archives` を移す。21 件。移し終えた後の元のファイルは 40 件になり、5 つのファイルの合計が 196 件になる。確定仕様 2 つの、分ける前のファイル 1 つを名指す記述を、5 つのファイルの記述に直す
- **満たす受け入れ条件:** 6・8
- **進め方:** Task 5 と同じ。最後に 5 つのファイルの件数の合計が 196 件で、ファイルごとの件数が詳細設計書の表と等しいことを確かめる。あわせて、`tools/test/` の結合テストが `leak-scan` の 5 つと `workflow-audit` の 1 つの計 6 ファイルで、それぞれちょうど 1 つのジョブで実行されることを確かめる（Task 1 のテストは実在のファイルの数を固定しないので、この確認はここで行う）

## レビューの単位

（`ndf plan units render` が単位のファイルから作る）

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| e2e の件数の突き合わせ | Task 2・3 | 310:5・310:6 | 455 | 1 | 無し | 1 |  |
| e2e のシャードとまとめのジョブ | Task 4 | 310:1・310:2・310:3・310:4・310:6・310:7・310:9・310:10・310:11・310:12 | 380 | 2 | e2e の件数の突き合わせ（まとめのジョブが、件数の突き合わせのコマンドと JSON の報告を使う） | 3 |  |
| 結合テストの共通の部品の分離 | Task 1・5 | 310:5・310:8 | 760 | 1 | 無し | 2 |  |
| 取り出しの結合テストの分割 | Task 6 | 310:6・310:8 | 880 | 2 | 結合テストの共通の部品の分離（新しいファイルが support/leak-scan.ts の部品を読む） | 4 |  |
| 秘密を使う探しの結合テストの分割 | Task 7 | 310:6・310:8 | 750 | 3 | 取り出しの結合テストの分割（同じ leak-scan-secret.integration.test.ts に足す。元のファイルの同じ範囲を削る） | 5 |  |
| 木の探し直しの結合テストの分割 | Task 8 | 310:6・310:8 | 680 | 4 | 秘密を使う探しの結合テストの分割（元の leak-scan.integration.test.ts を続けて削るので、差分が重ならないようにする） | 6 |  |
| 履歴のバイナリの結合テストの分割 | Task 9 | 310:6・310:8 | 620 | 5 | 木の探し直しの結合テストの分割（元の leak-scan.integration.test.ts を続けて削るので、差分が重ならないようにする） | 7 |  |
| アーカイブの結合テストの分割と確定仕様 | Task 10 | 310:6・310:8 | 480 | 6 | 履歴のバイナリの結合テストの分割（元の leak-scan.integration.test.ts を続けて削る。確定仕様は、5 つのファイルがそろってから直す） | 8 |  |

## 並列と直列

（同じく `render` が作る）

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | e2e の件数の突き合わせ、結合テストの共通の部品の分離 | e2e の件数の突き合わせ: 結合テストの共通の部品の分離、取り出しの結合テストの分割、秘密を使う探しの結合テストの分割、木の探し直しの結合テストの分割、履歴のバイナリの結合テストの分割、アーカイブの結合テストの分割と確定仕様<br>結合テストの共通の部品の分離: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | 無し |
| 2 | e2e のシャードとまとめのジョブ、取り出しの結合テストの分割 | e2e のシャードとまとめのジョブ: 結合テストの共通の部品の分離、取り出しの結合テストの分割、秘密を使う探しの結合テストの分割、木の探し直しの結合テストの分割、履歴のバイナリの結合テストの分割、アーカイブの結合テストの分割と確定仕様<br>取り出しの結合テストの分割: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | e2e の件数の突き合わせ → e2e のシャードとまとめのジョブ: まとめのジョブが、件数の突き合わせのコマンドと JSON の報告を使う<br>結合テストの共通の部品の分離 → 取り出しの結合テストの分割: 新しいファイルが support/leak-scan.ts の部品を読む |
| 3 | 秘密を使う探しの結合テストの分割 | 秘密を使う探しの結合テストの分割: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | 取り出しの結合テストの分割 → 秘密を使う探しの結合テストの分割: 同じ leak-scan-secret.integration.test.ts に足す。元のファイルの同じ範囲を削る |
| 4 | 木の探し直しの結合テストの分割 | 木の探し直しの結合テストの分割: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | 秘密を使う探しの結合テストの分割 → 木の探し直しの結合テストの分割: 元の leak-scan.integration.test.ts を続けて削るので、差分が重ならないようにする |
| 5 | 履歴のバイナリの結合テストの分割 | 履歴のバイナリの結合テストの分割: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | 木の探し直しの結合テストの分割 → 履歴のバイナリの結合テストの分割: 元の leak-scan.integration.test.ts を続けて削るので、差分が重ならないようにする |
| 6 | アーカイブの結合テストの分割と確定仕様 | アーカイブの結合テストの分割と確定仕様: e2e の件数の突き合わせ、e2e のシャードとまとめのジョブ | 履歴のバイナリの結合テストの分割 → アーカイブの結合テストの分割と確定仕様: 元の leak-scan.integration.test.ts を続けて削る。確定仕様は、5 つのファイルがそろってから直す |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 2,549 行の `leak-scan.integration.test.ts` を分けること自体がこの課題の中身で、Task 5〜10 に入っている。`ci-definition.test.ts`（897 行）は、2 つのタスクが別々の関数を触る |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | しない | 候補にする重複は無い。分けた 5 つのファイルの共通の部品は、Task 5 で 1 か所にまとめてある |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| [#316](https://github.com/devbasex/nd-factory/issues/316)（budget.spec の不安定なテスト）が直らないと、再実行が続き、受け入れ条件 1 の中央値が 300 秒を超える | この課題では直さない。条件 1 の 10 回を測る前に、#316 が直っていることを確認する |
| Task 6〜10 が、同じ元のファイルを順に削るので、直列になる | 単位の `after` で順を決めてある。1 つの単位は 1,000 行以内で、どの単位も単独でテストが通る |
| Vitest の `--no-isolate` では、共通の部品の後片付けが 2 つ目のファイルで登録されない | `vitest.integration.config.ts` に `isolate: false` を足さない（詳細設計書の「並行と排他」） |
| `tools/checks/leak-scan.sh` の注が、分ける前のファイルを名指す | 同じ名前のファイルが残るので、注は直さない。秘密を受けて動くコードは触らない |

## 切り戻し手順

- 単位ごとの Pull Request を revert する。e2e の側は、Task 4 を戻せば `e2e` が元の 1 ジョブに戻る（Task 2・3 は残ってよい）。漏れの検査の側は、元のファイルへ戻すだけで、検査の範囲は変わらない
- データ移行は無い。必須のチェックの名前とルールセットは変えないので、戻しても取り込みは止まらない

## 完了の定義

- [ ] 受け入れ条件 1〜12 をすべて満たし、条件ごとに検証手段と結果が対応している（条件 1 は、`develop` に入った後の 10 回の測定をこの課題のコメントに残す）
- [ ] `npm run check` と `npm run test:integration -- leak-scan` が通り、CI の必須の検査が通る
- [ ] 実装の Pull Request の実行で、突き合わせの表示が全体 453 件（成功 442・スキップ 11）、結合テストが 5 ファイルの合計 196 件である
