# #310 の詳細設計: e2e のシャードとまとめのジョブ、漏れの検査の結合テストの分割

設計書 [issue-310-design.md](./issue-310-design.md) の構成要素を、ファイルと関数の粒度へ下ろした文書である。新設する関数は 16 で、シグネチャを変える関数は無い。関数の数が多いので、設計書とは別のファイルに書いた。この設計で責務を変える既存の関数は `pullRequestChecks` の 1 つである。決定の理由は設計書の「決定の記録」にあり、ここでは繰り返さない。各節の「満たす決定」の番号は、その「決定の記録」の番号である。

この文書で使う語（設計書の「今の姿」にもある）:

| 語 | 意味 |
| --- | --- |
| 幅 | Playwright の project。画面の幅ごとに `phone`・`tablet`・`desktop` の 3 つがある |
| 手数の目標・手数の記録 | 画面の操作で押す回数と開くページの数に、場面ごとの上限を決めたもの。その実測の記録を `timings/` に書く |
| 場面 | 手数の目標を決めた画面の操作の単位。11 場面 × 3 つの幅 = 33 組 |
| テストの組 | 幅・spec のファイル・`describe` から題までの並びで 1 つに決まるテスト。件数の突き合わせはこの単位で比べる |

パスはリポジトリのルートからのものである。コードは `develop` の `2d385b7f` を 2026-12-01 に読んだ。

## 地図

触るファイル（`*` はこの設計で新設する）:

```text
.github/workflows/
└── ci.yml
apps/web/
├── playwright.config.ts
├── e2e/support/
│   ├── executed-tests.ts                   *
│   └── executed-tests-cli.ts               *
└── test/
    └── executed-tests.test.ts              *
tools/test/
├── ci-definition.test.ts
├── leak-scan.integration.test.ts
├── leak-scan-secret.integration.test.ts    *
├── leak-scan-tree.integration.test.ts      *
├── leak-scan-binary.integration.test.ts    *
├── leak-scan-archive.integration.test.ts   *
└── support/
    └── leak-scan.ts                        *
docs/specifications/
├── screen-foundation.md
├── leak-check.md
└── leak-scan.md
```

依存の向き: この設計では、`executed-tests-cli.ts` → `executed-tests.ts` の一方向にする。`executed-tests.ts` は zod だけに依存し、Playwright の設定・手数の記録の部品（`merge-timings*.ts`）・`node:` の組み込みを読まない。漏れの検査の結合テストは、5 つのファイル → `support/leak-scan.ts` → `support/temp-tree.ts`・`support/require-binary.ts` の一方向にし、5 つのファイルは互いを読まない。`tools/` と `apps/web/` の間に import の依存は足さない（CI の定義のテストは、`ci.yml` の文字列だけでコマンドを確認する）。循環は無い。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `.github/workflows/ci.yml` | 変更 | e2e を 3 つのシャードで実行し、まとめのジョブが `e2e` を報告する | `executed-tests-cli.ts`・`merge-timings-cli.ts` | ジョブ `e2e-shard`（新設）・`e2e`（作り直し） | — |
| `apps/web/playwright.config.ts` | 変更 | CI のときだけ JSON の報告を書く | — | 設定 `reporter` | — |
| `apps/web/e2e/support/executed-tests.ts` | 新設 | 全体の一覧とシャードの報告を突き合わせる | zod | モジュール | `readReport`・`collectTests`・`reconcileExecuted`・`problemsOf`（新設） |
| `apps/web/e2e/support/executed-tests-cli.ts` | 新設 | ファイルを読み、突き合わせの結果を表示して終了コードで返す | `executed-tests.ts` | モジュール | `parse`・`loadReport`・`summaryLines`・`main`（新設） |
| `apps/web/test/executed-tests.test.ts` | 新設 | 上の 2 つの単体テスト | 上の 2 つ | テスト | — |
| `tools/test/ci-definition.test.ts` | 変更 | シャードとまとめのジョブの形を確認する | `yaml`・`bash` | テストの中の関数 | `needsOf`・`shardGroups`・`shardGroupViolations`・`e2eGateViolations`・`judgeStatus`・`concurrencyViolations`・`integrationFiles`・`integrationJobs`（新設）、`pullRequestChecks`（変更） |
| `tools/test/leak-scan.integration.test.ts` | 変更 | 規則と出力の結合テストだけを残す | `support/leak-scan.ts` | テスト | — |
| `tools/test/leak-scan-secret.integration.test.ts` | 新設 | 木と履歴の取り出しと、秘密を使う探しの結合テスト | `support/leak-scan.ts` | テスト | — |
| `tools/test/leak-scan-tree.integration.test.ts` | 新設 | 今の木の探し直しと、名前で外すファイルの結合テスト | `support/leak-scan.ts` | テスト | — |
| `tools/test/leak-scan-binary.integration.test.ts` | 新設 | 履歴のバイナリの結合テスト | `support/leak-scan.ts` | テスト | — |
| `tools/test/leak-scan-archive.integration.test.ts` | 新設 | アーカイブと圧縮ファイルの結合テスト | `support/leak-scan.ts` | テスト | — |
| `tools/test/support/leak-scan.ts` | 新設 | 2 つ以上の結合テストのファイルが使う部品 | `temp-tree.ts`・`require-binary.ts` | モジュール | ファイルは新設。中の部品は既存の結合テストから移すだけで、新設する関数も変更する関数も無い（下の「漏れの検査の結合テスト」） |
| `docs/specifications/screen-foundation.md` | 変更 | CI の分け方と成果物の名前を、実装した形に直す | — | — | — |
| `docs/specifications/leak-check.md`・`docs/specifications/leak-scan.md` | 変更 | 結合テストのファイルの名前を、5 つのファイルに直す | — | — | — |

## e2e のシャードのジョブ（`e2e-shard`）

満たす決定: 決定 1・4・5、受け入れ条件 4・9・10・12

この設計では、`ci.yml` に次の形のジョブを足す。ジョブの値は次のとおりで、ほかの値（`continue-on-error`・`permissions`・`if`）は持たない。

| 鍵 | 値 |
| --- | --- |
| `runs-on` / `timeout-minutes` | `ubuntu-24.04` / `15` |
| `strategy.fail-fast` | `false` |
| `strategy.matrix.shard` | `[1, 2, 3]`。シャードの数を書くのはここだけである |

### 処理の手順

| 順 | 手順 | 内容 |
| --- | --- | --- |
| 1〜4 | checkout・setup-node・`npm ci`・「ブラウザーを入れる」 | 従来の `e2e` の手順を、そのまま移す |
| 5 | 画面の e2e | `npm run e2e -- --shard="$SHARD_INDEX/$SHARD_TOTAL"`。環境変数は下の表の 4 つ |
| 6 | 実行した一覧と手数の記録を上げる | `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2`、`if: ${{ !cancelled() }}`。`with` の値は下の表 |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 値 |
| --- | --- | --- | --- |
| `SHARD_INDEX` | 環境変数 | 手順 5 | `${{ matrix.shard }}`。`run` に式を直接書かず、環境変数で受ける（`workflow-audit` の点検のため） |
| `SHARD_TOTAL` | 環境変数 | 手順 5 | `${{ strategy.job-total }}` |
| `ND_TIMINGS_SCOPE` | 環境変数 | 手順 5 | `partial` |
| `ND_TIMINGS_CI_RUN` | 環境変数 | 手順 5 | `${{ github.run_id }}` |
| `name` | 成果物の指定 | 手順 6 | `e2e-shard-${{ matrix.shard }}` |
| `path` | 成果物の指定 | 手順 6 | `apps/web/test-results/timings/` と `apps/web/test-results/e2e-report.json`。2 つに共通の親 `apps/web/test-results/` が成果物の根になる |
| `if-no-files-found` / `overwrite` / `retention-days` | 成果物の指定 | 手順 6 | `error` / `true` / `7` |

### 異常系の処理

| 対象 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| 手順 5 | テストの失敗 | テストか製品の不具合 | Playwright | 止める。ほかのシャードは続ける | `list` の報告。ジョブの失敗 | 手順 6 は動く。失敗したジョブだけの再実行で、成果物を上書きする |
| 手順 5 | 受け持った場面（手数の目標を決めた画面の操作の場面）の記録の欠け | 記録が書かれなかった | `merge-timings.ts`（`globalTeardown`） | 止める | `merge-timings.ts` の既存の文言「待ち時間の記録が足りない。…」（手数の記録のこと）。ジョブの失敗 | 同上 |
| 手順 6 | ファイルが 1 つも無い | e2e が始まる前に落ちた | `upload-artifact` | 止める | ジョブの失敗 | 失敗したジョブだけの再実行 |
| 手順 6 | 報告だけが無い（`timings/` はある） | Playwright が報告を書く前に落ちた | `if-no-files-found` では見つからない。まとめのジョブの件数の突き合わせが、抜けとして見つける | 止める | 抜けた組の一覧。`e2e` の失敗 | 同上 |

## e2e のまとめのジョブ（`e2e`）

満たす決定: 決定 2・3・4・5、受け入れ条件 2・3・4・5・7・12

この設計では、`ci.yml` の `e2e` を、次の値を持つジョブに作り直す。`strategy`・`continue-on-error`・`permissions` は持たない。

| 鍵 | 値 |
| --- | --- |
| `needs` | `[e2e-shard]` |
| `if` | `${{ always() }}` |
| `runs-on` / `timeout-minutes` | `ubuntu-24.04` / `10` |

### 処理の手順

どの手順にも、条件（`if`）と `continue-on-error` を付けない。1 は checkout より前に置く。

| 順 | 手順 | 内容 |
| --- | --- | --- |
| 1 | `シャードの結果を判定する` | 環境変数 `SHARD_RESULT: ${{ needs.e2e-shard.result }}`。`run` は `[[ "$SHARD_RESULT" == "success" ]]` の 1 行 |
| 2〜4 | checkout・setup-node・`npm ci` | ほかのジョブと同じ指定。ブラウザーは入れない |
| 5 | シャードの成果物を取り込む | `actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2`。`pattern: e2e-shard-*`、`path: apps/web/test-results/shards`。`name`・`merge-multiple`・`github-token`・`run-id` は渡さない |
| 6 | 全体の一覧を作る | `working-directory: apps/web`。`npx playwright test --list --reporter=json > "$RUNNER_TEMP/e2e-list.json"` |
| 7 | 実行した件数を突き合わせる | `working-directory: apps/web`。`node e2e/support/executed-tests-cli.ts --list "$RUNNER_TEMP/e2e-list.json" --report test-results/shards/*/e2e-report.json` |
| 8 | 手数の目標の記録を集める | `working-directory: apps/web`。`node e2e/support/merge-timings-cli.ts --all --ci-run "$GITHUB_RUN_ID" --dir test-results/shards/*/timings` |

- 判定の 1 行を `bash -e -c` で実行すると、終了コードは `success` で 0、`failure`・`cancelled`・`skipped`・空・未設定で 1 になる（2026-12-01 に確認した）
- 一覧を作るコマンドは、453 件を重なり無く返し、`test-results/` の中の取り込んだファイルを消さない（2026-12-01 に、作り物のファイルを `test-results/shards/` に置いて確認した）。それでも一覧は、取り込みの先と混ざらない `$RUNNER_TEMP` に書く
- `npm run e2e -- --list` を使わないのは、npm が標準出力に書く見出しの行が、JSON に混ざるためである

### 異常系の処理

| 対象 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| 手順 1 | シャードの結果が `success` でない | 失敗・取り消し・スキップ | 判定の 1 行 | 止める。後の手順は動かない | ジョブのログの手順の見出しに、環境変数 `SHARD_RESULT` の値が表示される。終了コード 1 | 失敗したジョブだけの再実行で、シャードと `e2e` を打ち直す |
| 手順 5 | 成果物が 1 つも無い | 保持の 7 日を過ぎた再実行 | 手順 5 は失敗しない。手順 7 で、報告のパスが展開されずに読めない | 止める | 読めなかったパス。終了コード 2 | 全部のジョブを再実行する |
| 手順 5 | 成果物の一部が無い | 同上 | 手順 7 が、抜けとして見つける | 止める | 抜けた組の一覧。終了コード 1 | 同上 |
| 手順 6 | 一覧を作れない | spec の読み込みの誤り・題の重なり | Playwright | 止める | Playwright の誤りの表示。終了コード 1 | コードを直す |
| 手順 7 | 失敗の内容は、下の「件数の突き合わせのコマンド」の表にある | — | — | 止める | — | — |
| 手順 8 | `merge-timings-cli.ts` が例外で止まる（33 組の欠けなど）。終了コードは 0 でない。コードは変えない | — | — | 止める | — | — |

## 件数の突き合わせ（`executed-tests.ts`）

満たす決定: 決定 3、受け入れ条件 5・6

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `readReport` | `apps/web/e2e/support/executed-tests.ts` | 新設 | `(report: unknown) => ReportedTest[]` | Playwright の JSON の報告の形を確認し、テストの組の並びに変える（export する） |
| `collectTests` | 同上 | 新設 | `(suite: ReportSuite, describes: readonly string[]) => ReportedTest[]` | 1 つの suite の下のテストを、`describe` の入れ子をたどって集める（export しない） |
| `reconcileExecuted` | 同上 | 新設 | `(listed: readonly ReportedTest[], shards: readonly ShardReport[]) => Reconciliation` | 全体の一覧とシャードの報告を組の単位で比べ、抜け・重複・一覧に無い組と、件数・秒・内訳を返す（export する） |
| `problemsOf` | 同上 | 新設 | `(result: Reconciliation) => string[]` | 突き合わせの結果から、失敗にする問題の文を並べる。空なら一致（export する） |

- `readReport`
  - 事前条件: `report` は `JSON.parse` の値。一覧（`--list`）と、シャードの報告の両方に使う
  - 事後条件: 返る並びの順は、報告の順である。報告の最上位の suite の題（ファイルの名前）は、題の並びに入れない
- `reconcileExecuted`
  - 事後条件: 実行したと数えるのは、`ran` が真のテストだけである。同じ組を 2 回以上実行していれば、同じシャードの中でも重複に数える

副作用を持つ関数は無い。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 中身 |
| --- | --- | --- | --- |
| `ReportedTest` | 型（export する） | `executed-tests.ts` | `{ key: string; label: string; ran: boolean; ms: number; status: "expected" \| "unexpected" \| "flaky" \| "skipped" }` |
| `key` | 値 | 同上 | `JSON.stringify([projectName, file, ...describe の題, テストの題])`。区切りの文字が題に含まれても、組が混ざらない |
| `label` | 値 | 同上 | 同じ要素を ` / ` でつないだ、表示のための文字列 |
| `ran` / `ms` | 値 | 同上 | `results` が 1 件以上か / `results` の `duration` の合計（ミリ秒） |
| `ShardReport` | 型（export する） | 同上 | `{ name: string; tests: readonly ReportedTest[] }`。`name` は報告のファイルのパス |
| `Reconciliation` | 型（export する） | 同上 | `{ total; missing; duplicated; unknown; shards; statuses }`。`total` は一覧の件数、`missing`・`duplicated`・`unknown` は `label` の並び、`shards` はシャードごとの `{ name; count; ms }`、`statuses` は `status` ごとの件数。`statuses` は、シャードの報告のテスト 1 件ごとに、その `status` の値（成功・スキップなど）を数えた件数 |
| `REPORT` | 定数（zod の形） | 同上 | `suites[]`（`title`・`specs[]`・`suites?[]`）、`specs[]`（`title`・`file`・`tests[]`）、`tests[]`（`projectName`・`status`・`results[]`）、`results[]`（`duration`）だけを求め、ほかの鍵は読まない |
| `ReportSuite` | 型（export しない） | 同上 | `REPORT` から `z.infer` で作る、1 つの suite の形 |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `readReport` | 報告の形が違う | Playwright のバージョンを上げて形が変わった・途中で切れた | zod の `parse` の例外 | 呼び出し元へ返す（`ZodError` をそのまま投げる） | コマンドが表示する。終了コード 2 | `REPORT` を新しい形に直す |
| `reconcileExecuted` | 抜け・重複・一覧に無い組 | シャードの割り当て・指定の誤り | 組ごとの回数の比較 | 呼び出し元へ返す（例外にしない） | `problemsOf` の文 | — |

### 処理の手順

`problemsOf` が返す文は、次の条件ごとに 1 件である。複数の条件が同時に当たれば、すべて返す。

| 条件 | 返す文 |
| --- | --- |
| `total` が 0 | `全体の一覧が 0 件` |
| `missing` が 1 件以上 | `実行されなかったテスト <件数> 件:` に続けて、全部の `label` |
| `duplicated` が 1 件以上 | `重複したテスト <件数> 件:` に続けて、全部の `label` |
| `unknown` が 1 件以上 | `全体の一覧に無いテスト <件数> 件:` に続けて、全部の `label` |

- 組ごとの回数は `Map` で 1 回だけ数える。計算量は、一覧とシャードの件数の合計に比例する
- 一覧の中で同じ組が 2 回以上現れたときも、`duplicated` に入れる（`key` の作り方の誤りで別の組が混ざっても、一致にしないため）

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `readReport` | zod（`apps/web` の devDependencies にある 4.6.7） | `apps/web/package.json` を読んだ | 使う。形の確認を手で書かない |
| `readReport` | `@playwright/test/reporter` の型 `JSONReport` | `node_modules/playwright/types/testReporter.d.ts` を読んだ | 使わない。型だけで、実行時に形の違いを見つけられない |
| `collectTests` | Playwright の `suite.allTests()` | 同上 | 使えない。レポーターの中のオブジェクトの操作で、書き出した JSON には無い |
| `reconcileExecuted` | `merge-timings.ts` の `mergeTimings` | コードを読んだ | 使えない。比べるのは場面と幅の組で、重複を見ない |
| `problemsOf` | `merge-timings.ts` の `problems` の組み立て | コードを読んだ | 使えない。関数の中の局所の処理で、条件も違う |

### 単体テストの観点

`apps/web/test/executed-tests.test.ts`（`// @vitest-environment node`）に置く。報告は、テストの中で組む作り物の値を使う。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `readReport`・`collectTests` | 幅 3 つ × 題で 3 組になる。`describe` の入れ子の題が順に並ぶ | `suites` の鍵が無い suite。結果が 1 件のスキップは `ran` が真、結果が 0 件は偽 | `results` が無い・`projectName` が無い・`suites` が無い報告で例外 |
| `reconcileExecuted` | 3 つのシャードで過不足が無ければ、3 つの並びが空。シャードごとの件数と秒、内訳が合う | 再試行で結果が 2 件のテストを 1 件と数える | 1 件抜いて別の 1 件を重ねる（合計は同じ）と、両方に出る。幅だけが違う組、`describe` だけが違う組を、別の組とみなす。一覧の中の重なり |
| `problemsOf` | 一致で空 | 全体が 0 件で、シャードも 0 件のとき | 4 つの条件をそれぞれ 1 つだけ満たす結果。4 つを同時に満たす結果 |

## 件数の突き合わせのコマンド（`executed-tests-cli.ts`）

満たす決定: 決定 3、受け入れ条件 5・6

引数・出力・終了コードの約束は、設計書の「入出力のコントラクト」の「件数の突き合わせのコマンド」にある。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `parse` | `apps/web/e2e/support/executed-tests-cli.ts` | 新設 | `(argv: readonly string[]) => Args \| string` | 引数を読む。誤りなら、その文を返す（export しない） |
| `loadReport` | 同上 | 新設 | `(file: string) => Promise<ReportedTest[]>` | 1 つの報告のファイルを読み、`readReport` に渡す（export しない） |
| `summaryLines` | 同上 | 新設 | `(result: Reconciliation) => string[]` | 全体の件数・内訳・シャードごとの件数と秒を、表示する行にする（export しない） |
| `main` | 同上 | 新設 | `(argv: readonly string[]) => Promise<number>` | 読み込みから表示までを順に行い、終了コードを返す（export する） |

- `parse`
  - 事後条件: `Args` は `{ list: string; reports: string[] }`。`--report` の後ろは、次の `--` で始まる引数までをすべて報告のパスとして読む（`merge-timings-cli.ts` の `--dir` と同じ読み方）
- `loadReport`
  - 副作用: ファイルを読む
- `main`
  - 副作用: 標準出力と標準エラーに書く。`process.exitCode` を置くのは、直接起動したときの最後の 1 か所だけである（`merge-timings-cli.ts` と同じ形）

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `main` | `parse` が文を返した | 標準エラーにその文と使い方。終了コード 2 |
| `main` | 一覧か報告を読めない・JSON でない・形が違う | 標準エラーにファイルの名前と原因。終了コード 2。突き合わせは行わない |
| `main` | 読めて、`problemsOf` が空でない | 標準出力に `summaryLines`、標準エラーに `problemsOf` の文。終了コード 1 |
| `main` | 読めて、`problemsOf` が空 | 標準出力に `summaryLines`。終了コード 0 |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `parse` | `--list` か `--report` が無い・値が無い・2 回目の `--list`・知らない引数 | 手順の書き誤り | `parse` | 呼び出し元へ返す | 誤りと使い方。2 | `ci.yml` を直す |
| `loadReport` | 読めない・JSON でない・形が違う | 成果物の欠け・途中で切れた報告 | `readFile`・`JSON.parse`・`readReport` | 呼び出し元へ返す（ファイルの名前を足し、元の例外を `cause` に入れて投げる） | ファイルの名前と原因。2 | シャードを再実行する |
| `main` | 抜け・重複・一覧に無い組・全体が 0 件 | シャードの割り当て・指定の誤り | `problemsOf` | 止める | 問題の文。1 | コードか手順を直す |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `summaryLines` | `全体 453 件（成功 442・スキップ 11・失敗 0・再試行で成功 0）`、続けてシャードごとに `<報告のパス>: 151 件、200.1 秒` | 標準出力 | テストの失敗の文言と、添付の中身（報告から読まない） |
| `main` | `problemsOf` の文、引数と読み込みの誤り | 標準エラー | 同上 |

内訳の見出しと `status` の対応は、成功 = `expected`、スキップ = `skipped`、失敗 = `unexpected`、再試行で成功 = `flaky` である。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `parse` | `merge-timings-cli.ts` の `parse` | コードを読んだ | 使えない。引数の名前と必須の条件が違う。読み方の形だけをそろえる |
| `loadReport` | `merge-timings.ts` の `readJson` | コードを読んだ | 使えない。ファイルが無いときに `null` を返すが、ここでは終了コード 2 にする |
| `summaryLines` | Playwright の `list` の報告のまとめの行 | 実行の記録を読んだ | 使えない。シャードをまたいだ合計が無い |
| `main` | `merge-timings-cli.ts` の `main` | コードを読んだ | 形（引数を受けて終了コードを返す）をそろえる。共通の部品にはしない（重なるのは、誤りを表示して 2 を返す 3 行だけである） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `parse` | `--list a --report b c` を読む | `--report` を 2 回渡すと、両方のパスを読む | `--list` が無い・2 回ある・値が無い、`--report` が無い・値が無い、知らない引数。`main` の終了コード 2 で確認する |
| `loadReport` | 一時のディレクトリの報告を読む | — | 無いファイル（展開されない `*` のパス）・JSON でない・形が違う。`main` の終了コード 2 と、ファイルの名前が出ることで確認する |
| `summaryLines` | 全体・内訳・シャードごとの行が標準出力に出る | 0 件のシャード | — |
| `main` | 一致で 0 | — | 抜け・重複・一覧に無い組・全体が 0 件で、それぞれ 1 |

## 手数の記録の集め方（`merge-timings-cli.ts`）

満たす決定: 決定 4・5、受け入れ条件 7

この設計では、コードもテストも変えない。まとめのジョブの手順 8 が、今のコマンドを呼ぶだけである。各シャードの記録の `run.json`（実行ごとの印のファイル）の `ciRun`（`ND_TIMINGS_CI_RUN`）と、`--ci-run` の値は、どちらも実行の番号（`github.run_id`）になる。失敗したジョブだけを再実行しても実行の番号は変わらない。そのため、前の試行が上げた記録も、同じ実行の記録として受け取る。

## Playwright の設定（`playwright.config.ts`）

満たす決定: 決定 3、受け入れ条件 5

この設計では、`reporter` の CI の分の並びに `["json", { outputFile: "test-results/e2e-report.json" }] as const` を 1 つ足す。相対のパスは、設定のファイルのあるディレクトリ（`apps/web`）から解かれる（`node_modules/playwright/lib/runner/index.js` の `resolveOutputFile`。2026-12-01 に読んだ）。手元（`CI` が無い）の報告の並びは変えない。ほかの設定（`retries: 0`・`fullyParallel` の指定なし・ワーカーの数）も変えない。

まとめのジョブの手順 6 は `--reporter=json` を渡すので、設定の `reporter` は使われず、標準出力に一覧が出る。

## 漏れの検査の結合テスト（`tools/test/leak-scan*.integration.test.ts`）

満たす決定: 決定 6、受け入れ条件 6・8

この設計では、`leak-scan.integration.test.ts` の `describe` を、次の 5 つのファイルに移す。テストの中身・題・件数は変えない。`describe` を 2 つのファイルに分けない。

| ファイル | 移す `describe`（題の頭） | 件数 | 秒 |
| --- | --- | --- | --- |
| `leak-scan.integration.test.ts` | nd-factory の規則、既定の規則、履歴の探し、gitleaks の生の出力、読めずに飛ばした対象、除外の拒み、生の出力を伏せた知らせ、サービスの token、絞った許可 | 40 | 18.0 |
| `leak-scan-secret.integration.test.ts` | 木の取り出し、履歴の取り出し、秘密を使う探し、取り出した木と履歴の探し | 70 | 44.3 |
| `leak-scan-tree.integration.test.ts` | 今の木の探し直し、道具の版の確かめ、名前で外すファイル | 36 | 48.8 |
| `leak-scan-binary.integration.test.ts` | 履歴のバイナリと読み終えたことの確かめ（1 つの `describe` の題） | 29 | 49.7 |
| `leak-scan-archive.integration.test.ts` | アーカイブと圧縮ファイル | 21 | 38.1 |
| 合計 | 18 個の `describe` | 196 | 198.9 |

秒は、2026-12-01 に手元で 4 コアに絞り（`taskset -c 0-3`）、gitleaks 8.30.1 で分ける前のファイルを実行した値である。4 コアでの Vitest の既定のワーカーは 3 つ（コアの数から 1 を引いた値）なので、重い順に 49.7・48.8・44.3 秒の 3 つのファイルを先に動かす。最初に空いた 44.3 秒のワーカーが 38.1 秒のファイルを引き受けるので、全体は約 82 秒（44.3 + 38.1）になる。同時に動かした遅れは、これに足す。設計書の見積もりの約 110 秒に収まる。いちばん長い 1 件は 4.7 秒で、1 件の上限（`TIMEOUT` の 60 秒）に余裕がある。

この設計では、新設する関数も、シグネチャ・責務・失敗の扱いを変える関数も無い。部品は、使うファイルの数で置く場所を決めて移す。

| 置く場所 | 部品 |
| --- | --- |
| `support/leak-scan.ts`（export する） | `ROOT`・`SCRIPT`・`ND_CONFIG`・`DEFAULT_CONFIG`・`TIMEOUT`・`tempDir`・`makeTree`・`pick`・`fake`・`digits`・`lower`・`hex`・`alnum`・`fakeAccount`・`fakeWord`・`fakeToken`・`gitResult`・`git`・`initRepo`・`commitAll`・`makeRepo`・`overlayConfig`・`scan`・`shownText`・`rulesByFile`・`which`・`fakePath`・`wrappedGitleaksPath`・`skipLine`・`SKIP_MESSAGE`・`UNSEARCHED_MESSAGE`・`HISTORY_MESSAGE`・`listOutput`・`forkRepo`・`countLine`・`secretScan`・`nul`・`elf`・`tokenLine`・`writeBytes`・`treeOf`・`addedAndRemoved`・`step`・`gitScan`・`hits`・`places`・`extendConfig`・`defaultWith` と、型 `ScanResult`・`RunResult` |
| `support/leak-scan.ts`（export しない） | `ALLOWED_MARKS`・`GIT_IDENTITY`・`SECRET_SCRIPT`・`defaultConfigBeside`、型 `Finding`、gitleaks が PATH にあるかを確認する `beforeAll` |
| `leak-scan.integration.test.ts` | `REPORT_KEYS`・`reportKeys`・`ENDPOINTS`・`leakTree`・`ND_RULES_BY_FILE`・`fakeGitleaksPath`・`gitleaksCountLine`・`HIDDEN_NOTE`・`NAMES_NOTE`・`fakeGitleaksReportPath`・`scanLines`・`base64url`・`serviceToken` |
| `leak-scan-secret.integration.test.ts` | `EXPORT_SCRIPT`・`exportTree`・`blobOf`・`fileEntries`・`mktree`・`commitCraftedTree`・`missingBlob`・`commitFlatTree`・`storeBlob`・`binaryWith`・`EMPTY_SECRET_LINE`・`mergeRepo`・`exportedTree`・`exportedHistory` |
| `leak-scan-binary.integration.test.ts` | `genericSecret` |
| `leak-scan-archive.integration.test.ts` | `python`・`MAKE_ARCHIVES`・`archives` |

- `support/leak-scan.ts` の `ROOT` は、ディレクトリが 1 つ深くなる分だけ `..` を足す
- `spawnSync("gitleaks", …)` は、`support/leak-scan.ts` に文字どおり残す。knip が実行ファイルの使用を拾い、`knip.jsonc` の `ignoreBinaries` と突き合わせるためである（`support/require-binary.ts` の注）
- どのファイルからも import しない部品は export しない。export すると、`npm run knip` が落ちる

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 5 つのテストのファイル（別のワーカー） | 一時のディレクトリ | `mkdtempSync` が、重ならない名前を作る。テストの中の git のリポジトリも、すべて一時のディレクトリに作る | ファイルごとに独立している。落ちたファイルだけを打ち直せる |
| 同上 | 作業場所の `tools/checks/` と `.gitleaks.toml` | 読むだけで、書かない | — |
| 同上 | `process.env` と、今のディレクトリ | どのテストも書き換えない（子のプロセスに、組み立てた値を渡す） | — |
| `support/leak-scan.ts` の最上位の `useTempTree`（`support/temp-tree.ts` の関数）の呼び出しと `beforeAll` | 一時の木を消す後片付けの登録（ファイルごとに 1 回） | Vitest の既定（`isolate: true`）が、ファイルごとに部品を読み直すので、5 つのどのファイルにも登録される | `--no-isolate` では部品が 1 回しか読まれず、2 つ目以降のファイルで後片付けが登録されず、一時の木が残る。作り物の 2 つのファイルで、既定では通り、`--no-isolate` では落ちることを確認した（2026-12-01）。`vitest.integration.config.ts` に `isolate: false` を足さない |

### 単体テストの観点

新しいテストは足さない。移した後に、次を確認する。

- `npm run test:integration -- leak-scan` の件数が、5 つのファイルの合計で 196 件である
- 移す前と後の、ファイルの名前を除いたテストの題の並び（並べ替えた集合）が等しい（`--reporter=json` の `fullName` を比べる）
- ファイルごとの件数が、上の表と等しい

## CI の定義のテスト（`ci-definition.test.ts`）

満たす決定: 決定 8、受け入れ条件 2・3・4・5・7・9・10・11・12

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `needsOf` | `tools/test/ci-definition.test.ts` | 新設 | `(job: Job \| null \| undefined) => string[]` | `needs` の 2 つの書き方（文字列・配列）を、ジョブの鍵の並びにそろえる |
| `shardGroups` | 同上 | 新設 | `(doc: Workflow) => ShardGroup[]` | 1 つのまとめのジョブにつながる matrix のジョブを、まとめのジョブと組にして返す |
| `shardGroupViolations` | 同上 | 新設 | `(workflow: LoadedWorkflow) => string[]` | どの組も、失敗・取り消し・スキップを成功にしない形かを確認し、外れた所を `jobs.<鍵>#<印>` で返す |
| `e2eGateViolations` | 同上 | 新設 | `(ci: LoadedWorkflow) => string[]` | `ci.yml` の `e2e` の組に固有の形（シャードの総数を `strategy.job-total` から読むこと・件数の突き合わせ・手数の記録を `--all` で集めて 33 組を確認すること）を確認し、外れた所を返す |
| `judgeStatus` | 同上 | 新設 | `(run: string, result: string) => number \| null` | 判定の手順の `run` を、シャードの結果の値を渡して実行し、終了コードを返す |
| `concurrencyViolations` | 同上 | 新設 | `(workflow: LoadedWorkflow) => string[]` | 新しい push で古い実行を取り消す形かを確認し、外れた所を `concurrency#<印>` で返す |
| `integrationFiles` | 同上 | 新設 | `(root: string) => string[]` | `tools/test/` の下の `*.integration.test.ts` を、ルートからの相対のパスで並べる |
| `integrationJobs` | 同上 | 新設 | `(workflows: LoadedWorkflow[], files: string[]) => Record<string, string[]>` | 結合テストのファイルごとに、実行するジョブを、ワークフローのファイルのパスと `jobs` の鍵をつないだ `<ワークフローのパス>#jobs.<鍵>` の並びで返す（返す辞書の鍵は、結合テストのファイルのパス） |
| `pullRequestChecks` | 同上 | 変更 | `(workflows: LoadedWorkflow[]) => string[]`（変えない） | これまでは、`NOT_REQUIRED_JOBS` の鍵だけを除いていた。この設計では、`shardGroups` が返す matrix のジョブも除く |

- `judgeStatus`
  - 事前条件: `bash` が PATH にある（CI と開発の環境にある。既存の結合テストも使う）
  - 副作用: `bash -e -c <run>` を、`PATH` と `SHARD_RESULT` だけを持つ環境で 1 回起動する
- `integrationFiles`
  - 副作用: ディレクトリを読む

`checkNames` は変えない。`shardGroups` に入らない matrix のジョブは、これまでどおり名前に「 (行列の値つき)」が付き、必須のチェックの集合と食い違う。

### 処理の手順

`shardGroups` は、同じワークフローの matrix のジョブごとに、そのジョブを `needs` に挙げている matrix でないジョブの数を数える。

| `needs` に挙げているジョブの数 | 結果 |
| --- | --- |
| 1 | `{ shard: <matrix のジョブの鍵>, gate: <`needs` に挙げているジョブの鍵> }` を返す |
| 0 か 2 以上 | 返さない。必須のチェックの集合が食い違い、テストが落ちる |

`shardGroupViolations` は、組ごとに次の印を返す。

| 印 | 当たる条件 |
| --- | --- |
| `jobs.<gate>#needs` | まとめのジョブの `needs` が、その matrix のジョブ 1 つだけでない |
| `jobs.<gate>#if` | `if` が `${{ always() }}` と等しくない |
| `jobs.<gate>#judge` | 最初の手順の名前が `シャードの結果を判定する` でない、`run` を持たない、`env` の `SHARD_RESULT` が `${{ needs.<shard>.result }}` と等しくない、同じ名前の手順が 2 つ以上ある |
| `jobs.<gate>#conditions` | ジョブが `continue-on-error` を持つ、どれかの手順が `if` か `continue-on-error` を持つ |
| `jobs.<shard>#fail-fast` | `strategy.fail-fast` が `false` でない |
| `jobs.<shard>#continue-on-error` | ジョブか、どれかの手順が `continue-on-error` を持つ |

`e2eGateViolations` は次の印を返す。`e2e` をまとめのジョブとする組が無ければ、`jobs.e2e#needs` だけを返す。

| 印 | 当たる条件 |
| --- | --- |
| `jobs.<shard>#total` | `SHARD_TOTAL` が `${{ strategy.job-total }}` でない、`SHARD_INDEX` が `${{ matrix.shard }}` でない、`run` に `--shard="$SHARD_INDEX/$SHARD_TOTAL"` が無い |
| `jobs.e2e#executed` | `run` に、`executed-tests-cli.ts --list ` を含み、同じ行に `--report ` も含む行が無い |
| `jobs.e2e#timings` | `run` に `merge-timings-cli.ts --all --ci-run ` を含む行が無い |

`concurrencyViolations` は次の印を返す。

| 印 | 当たる条件 |
| --- | --- |
| `concurrency#group` | グループが `ci-${{ github.ref }}` と等しくない |
| `concurrency#cancel` | `cancel-in-progress` が `true` でない |

`integrationJobs` は、Pull Request で起動するワークフローの `run` の行のうち、`npm run test:integration` で始まるものだけを読む。`--` の後ろの語のどれかがファイルのパスの一部に含まれれば、そのファイルを実行すると数える。語が無ければ、すべてのファイルを実行すると数える。これは Vitest のファイルの絞りと同じ決め方である。ほかの書き方（`npx vitest` など）は数えず、実行されないものとして扱うので、そのファイルがあればテストが落ちる。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 中身 |
| --- | --- | --- | --- |
| `ShardGroup` | 型 | `ci-definition.test.ts` | `{ shard: string; gate: string }` |
| `SHARD_JUDGE_STEP` | 定数 | 同上 | `シャードの結果を判定する` |
| `Job.strategy` | 型の項目 | 同上 | `"fail-fast"?: unknown` を足す |
| `Workflow.concurrency` | 型の項目 | 同上 | `concurrency?: unknown` を足す |
| `NOT_REQUIRED_JOBS` | 定数 | 同上 | 変えない（`leak-check-push` だけ） |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `judgeStatus` | `bash` を起動できない | PATH に無い | `spawnSync` の `status` が `null` | 呼び出し元へ返す | 期待する終了コードと食い違い、テストが落ちる | 後始末は要らない |
| `integrationFiles` | ディレクトリを読めない | パスの誤り | `readdirSync` の例外 | 呼び出し元へ返す | テストが落ちる | 同上 |
| `shardGroupViolations`・`e2eGateViolations` | ジョブが無い・鍵の形が違う | `ci.yml` の書き誤り | 比較が等しくならない | 呼び出し元へ返す（例外にせず、印を返す） | 印の並び | 同上 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `needsOf` | `callerViolations` の中の `needs` の判定 | `needs` で検索した | 使えない。1 つの名前を含むかだけを見る。書き換えず、そのまま残す |
| `shardGroups` | `checkNames` の matrix の判定 | `matrix` で検索した | 判定の式（`strategy?.matrix !== undefined`）だけをそろえる |
| `shardGroupViolations`・`e2eGateViolations` | `leakJobViolations`・`runsOf`・`ciWith` | コードを読んだ | `runsOf` と `ciWith` を使い、`<場所>#<印>` の形をそろえる |
| `judgeStatus` | `workflow-audit.integration.test.ts` の `audit` | `spawnSync("bash"` で検索した | 使えない。木を作って zizmor を実行する結合テストの関数である |
| `concurrencyViolations` | 無し | `concurrency` で `tools/test/` を検索した | 確認する既存のテストが無い |
| `integrationFiles`・`integrationJobs` | `loadWorkflows`・`triggersPullRequest`・`runsOf` | コードを読んだ | 使う |

### 単体テストの観点

「異常」の列は、`ciWith` で今の `ci.yml` を 1 か所だけ壊し、書いた印だけが返ることを見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `needsOf` | 文字列・配列 | `needs` が無い・ジョブが `null` | — |
| `shardGroups` | 今の `ci.yml` で `e2e-shard` と `e2e` の 1 組 | matrix のジョブが無いワークフローで空 | `needs` に挙げているジョブが 0・2 つの matrix のジョブを返さない |
| `shardGroupViolations` | 今の `ci.yml` で空。`shard` の並びを 2 つ・4 つに変えても空 | 組の無いワークフローで空 | `if` を消す・`!cancelled()` にする（`#if`）。判定を 2 番目の手順にする・`SHARD_RESULT` を別の値にする（`#judge`）。取り込みの手順に `if` を付ける・突き合わせに `continue-on-error` を付ける（`#conditions`）。`fail-fast` を消す・`true` にする（`#fail-fast`）。シャードに `continue-on-error` を付ける（`#continue-on-error`）。`needs` にほかのジョブを足す（`#needs`） |
| `e2eGateViolations` | 今の `ci.yml` で空。`shard` の並びを 2 つ・4 つに変えても空 | — | 総数を `3` と書く（`#total`）。突き合わせの手順を外す（`#executed`）。集める手順を外す・`--all` を外す（`#timings`）。`needs` を外す（`#needs`） |
| `judgeStatus` | `ci.yml` から読んだ `run` で、`success` が 0 | 空の値が 0 以外 | `failure`・`cancelled`・`skipped` の 3 つを、別々のテストで 0 以外と確認する。判定を `[[ "$SHARD_RESULT" != "failure" ]]` に変えた作り物では `skipped` が 0 になり、違いが見える |
| `concurrencyViolations` | 今の `ci.yml` で空 | — | `cancel-in-progress` を消す（`#cancel`）。グループに `github.run_id` を足す（`#group`）。`concurrency` を消す（両方） |
| `integrationFiles` | 一時の木に置いた結合テストのファイルを並べる。実在のファイルの数には依存させない（実装の最初の段階では `leak-scan` と `workflow-audit` の 2 つだけなので） | 一時の木で、下の階層のファイルも並べる | 無いディレクトリで例外 |
| `integrationJobs` | 一時の木と、`ci.yml` の写しで、結合テストのファイルがそれぞれちょうど 1 つのジョブで実行される。実在の木では、そのときにあるファイルがすべて 1 つのジョブで実行される（個数は固定しない）。分割後の 6 ファイル（`leak-scan` の 5 つと `workflow-audit` の 1 つ）を数える確認は、[実装計画](./issue-310-plan.md)の Task 10（実装の最後の段階）で行う | 語の無い `npm run test:integration` は、すべてのファイルを実行すると数える | `ci.yml` が `leak-scan` で絞るので、名前に `leak-scan` を含まないファイルを足すと、実行するジョブが 0 件になる。`leak-scan` を 2 つのジョブで実行すると 2 件 |
| `pullRequestChecks` | 今の定義で、必須のチェック 7 つと等しい。`shard` の並びを 2 つ・4 つに変えても等しい | — | matrix のジョブを `needs` から外すと、「 (行列の値つき)」の付いた名前が加わる。既存の、`leak-check-push` と `extra` のテストは変えずに通る |

既存の権限・資格情報の語・`leakJobViolations` のテストは、条件も期待も変えない。
