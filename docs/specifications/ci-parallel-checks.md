# CI の並列の実行（画面の e2e のシャードとまとめのジョブ、漏れの検査の結合テストの分割）

## 概要

Pull Request の CI（`.github/workflows/ci.yml`）は、7 つの必須のチェックを互いに待たずに並列で実行する。そのうち 2 つは、中でさらに並列に分けて実行する。

- 必須のチェック `e2e`: 画面の e2e を 3 つのジョブ（`e2e-shard`）に分けて実行し、その後に動くまとめのジョブ `e2e` が結果を報告する。まとめのジョブは、3 つの結果がすべて成功で、実行したテストに抜けと重複が無く、手数の目標の 33 組の記録がそろったときだけ成功する
- 必須のチェック `leak-check`: 漏れの検査の結合テストを 5 つのファイルに分け、1 つのジョブの中で Vitest のワーカーが並列に実行する

必須のチェックの名前（`.ndf/project.json` の `ci.required_checks`）とルールセットは、分ける前と同じである。CI の定義のテスト（`tools/test/ci-definition.test.ts`）が、シャードのジョブとまとめのジョブの形を `ci.yml` から読んで確認する。

## 用語

語の意味は [用語集](../glossary.md) に従う。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| シャード | 画面の e2e を Playwright の `--shard=<番号>/<総数>` で分けた 1 つ分の実行。CI では matrix のジョブ `e2e-shard` の 1 つに当たる |
| まとめのジョブ | matrix のジョブを `needs` に挙げる、matrix でないジョブ。matrix のジョブの結果を判定し、必須のチェックを報告する。`ci.yml` では `e2e` |
| 幅 | Playwright の project。画面の幅ごとに `phone`・`tablet`・`desktop` の 3 つがある |
| テストの組 | 幅・spec のファイル・`describe` から題までの並びで 1 つに決まるテスト。行番号は使わない。件数の突き合わせはこの単位で比べる |
| 手数の目標・33 組 | 画面の操作で押す回数と開くページの数に、場面ごとに決めた上限。11 場面 × 3 つの幅 = 33 組の記録が、e2e の実行のたびにそろう必要がある（[画面の基盤の仕様](./screen-foundation.md) の「手数の目標の場面と待ち時間の記録」） |

## 構成要素と責務

| 要素 | 置き場 | 責務 |
| --- | --- | --- |
| シャードのジョブ `e2e-shard` | `.github/workflows/ci.yml` | 担当の範囲の e2e を実行し、実行した一覧（Playwright の JSON の報告）と手数の記録を成果物に上げる。1 つが落ちても、ほかは最後まで実行する |
| まとめのジョブ `e2e` | `.github/workflows/ci.yml` | 必須のチェック `e2e` を報告する。シャードの結果の判定、件数の突き合わせ、33 組の確認をこの順に行う |
| 件数の突き合わせ | `apps/web/e2e/support/executed-tests.ts` | 全体の一覧と、シャードの報告の合計を組の単位で比べ、抜け・重複・一覧に無い組を返す。zod だけに依存し、ファイルを読まず、終了コードも持たない |
| 件数の突き合わせのコマンド | `apps/web/e2e/support/executed-tests-cli.ts` | 一覧と報告のファイルを読み、突き合わせの結果を表示して終了コードで返す |
| 手数の記録の集め方 | `apps/web/e2e/support/merge-timings-cli.ts` | 同じ CI の実行のすべてのシャードの記録と 33 組がそろうかを確認する（画面の基盤の仕様にある既存のコマンド） |
| Playwright の設定 | `apps/web/playwright.config.ts` | CI のときだけ、JSON の報告を `test-results/e2e-report.json` に書く |
| 漏れの検査の結合テスト | `tools/test/leak-scan*.integration.test.ts`（5 ファイル）と `tools/test/support/leak-scan.ts` | gitleaks を実物で打つ結合テスト。ファイルごとの中身は [漏れの検査の 1 回の探しの仕様](./leak-scan.md) の「構成要素と責務」にある |
| CI の定義のテスト | `tools/test/ci-definition.test.ts` | シャードのジョブとまとめのジョブの形、判定の手順の実際の終了コード、`concurrency`、結合テストのファイルがちょうど 1 つのジョブで実行されることを確認する |

依存の向きは `executed-tests-cli.ts` → `executed-tests.ts` の一方向である。`executed-tests.ts` は Playwright の設定・手数の記録の部品・`node:` の組み込みを読まない。CI の定義のテストは `ci.yml` の文字列だけでコマンドを確認し、`apps/web/` を import しない。

## 背景

必須のチェックがそろうまでの時間（最初のジョブの開始から最後の完了まで）を 5 分以内に保つため、いちばん遅い 2 つのジョブを中で並列にした。主な判断は次のとおりである。

| 判断 | 理由 |
| --- | --- |
| e2e を Playwright の `--shard` で 3 つに分ける | 今の spec の構成では、3 つのシャードがそれぞれ 1 つの幅にちょうど分かれ、所要が釣り合う。2 つでは偏り、4 つ以上では縮む時間に比べて runner を多く使う。ワーカーの数は 2 のままにし、1 台の負荷を上げない |
| まとめのジョブを `if: ${{ always() }}` にし、判定を checkout より前に置く | GitHub はスキップしたジョブを必須のチェックの成功に数える。`!cancelled()` では取り消された実行でまとめのジョブがスキップになり、成功に見える。判定を最初の手順にすれば、取り消された実行でもソースの取得を動かさずに失敗で終わる |
| 判定を外部の Action ではなく 1 行のシェルにする | 中身は結果が `success` かを見るだけである。CI の定義のテストが、その 1 行を実際に実行して結果を確認できる |
| 件数を合計ではなくテストの組で突き合わせる | 1 件の抜けと 1 件の重複が同時に起きると、合計は一致するため |
| 成果物の名前と手数の記録の実行の値に、試行の番号を入れない | 失敗したシャードだけを再実行したときに、前の試行で通ったシャードの成果物と合わせて判定できるようにするため |
| 漏れの検査の結合テストは、ジョブを分けずにファイルを分ける | 1 ファイルではほぼ 1 コアしか使っていなかった。ファイルを分ければ、1 つのジョブの 4 コアで並列に動く。ジョブを分けると、まとめのジョブと件数の突き合わせがもう 1 組要る |
| `check` は分けない | `check` は `e2e` より短く、分けても必須のチェックがそろうまでの時間は縮まない |

## 仕様

### 常に成り立つ条件

- Pull Request で起動するジョブが報告するチェックの名前の集合は、`.ndf/project.json` の必須のチェックの集合と等しい。まとめのジョブにつながる matrix のジョブ（`e2e-shard`）と、`leak-check-push` は数えない
- シャードの失敗・取り消し・スキップのどれでも、必須のチェック `e2e` は失敗になる
- まとめのジョブのどの手順にも、条件（`if`）と `continue-on-error` が無い。どれかの手順が失敗すれば、後の手順は動かず、`e2e` は失敗になる
- シャードの数を書くのは `strategy.matrix.shard` の並びの 1 か所だけである。総数は `strategy.job-total` から読む
- `tools/test/` の `*.integration.test.ts` は、どれも `ci.yml` のちょうど 1 つのジョブで実行される

### シャードのジョブ（`e2e-shard`）

| 鍵 | 値 |
| --- | --- |
| `runs-on` / `timeout-minutes` | `ubuntu-24.04` / `15` |
| `strategy.fail-fast` | `false` |
| `strategy.matrix.shard` | `[1, 2, 3]` |

ジョブも手順も `continue-on-error` を持たない。手順は次の順である。

| 順 | 手順 | 内容 |
| --- | --- | --- |
| 1〜4 | checkout・setup-node・`npm ci`・ブラウザーを入れる | ほかのジョブと同じ指定 |
| 5 | 画面の e2e | `npm run e2e -w apps/web -- --shard="$SHARD_INDEX/$SHARD_TOTAL"`。環境変数は下の表の 4 つ |
| 6 | 実行した一覧と手数の記録を上げる | `actions/upload-artifact`（commit SHA で固定）。`if: ${{ !cancelled() }}` なので、テストが落ちても上げる |

| 環境変数（手順 5） | 値 |
| --- | --- |
| `SHARD_INDEX` | `${{ matrix.shard }}` |
| `SHARD_TOTAL` | `${{ strategy.job-total }}` |
| `ND_TIMINGS_SCOPE` | `partial` |
| `ND_TIMINGS_CI_RUN` | `${{ github.run_id }}` |

式は `run` に直接書かず、環境変数で受ける（`workflow-audit` の点検のため）。手順 5 は、ルートの `npm run e2e` ではなくワークスペース `apps/web` を直に指す。ルートの `e2e` は内側でもう一度 `npm run` を呼ぶので、`--shard` が Playwright へ届かず全件を実行するためである。

### まとめのジョブ（`e2e`）

| 鍵 | 値 |
| --- | --- |
| `needs` | `[e2e-shard]` |
| `if` | `${{ always() }}` |
| `runs-on` / `timeout-minutes` | `ubuntu-24.04` / `10` |

`strategy`・`continue-on-error`・`permissions` は持たない。手順は次の順である。

```mermaid
sequenceDiagram
    participant S as e2e-shard（3 つ）
    participant G as 成果物
    participant E as e2e（まとめ）
    S->>S: 担当の範囲の e2e を実行
    S->>G: timings/ と e2e-report.json を上げる
    Note over E: 3 つがすべて終わると、結果によらず起動
    E->>E: ① シャードの結果を判定
    E->>G: ② 成果物を取り込む
    E->>E: ③ 全体の一覧を作る
    E->>E: ④ 一覧と、実行した件数を突き合わせる
    E->>E: ⑤ 33 組とシャードの記録がそろうかを確認する
```

| 順 | 手順 | 内容 |
| --- | --- | --- |
| ① | `シャードの結果を判定する` | 環境変数 `SHARD_RESULT: ${{ needs.e2e-shard.result }}`。`run` は `[[ "$SHARD_RESULT" == "success" ]]` の 1 行。checkout より前に置く |
| — | checkout・setup-node・`npm ci` | ほかのジョブと同じ指定。ブラウザーは入れない |
| ② | シャードの成果物を取り込む | `actions/download-artifact`（commit SHA で固定）。`pattern: e2e-shard-*`、`path: apps/web/test-results/shards` |
| ③ | 全体の一覧を作る | `apps/web` で `npx playwright test --list --reporter=json > "$RUNNER_TEMP/e2e-list.json"` |
| ④ | 実行した件数を突き合わせる | `apps/web` で `node e2e/support/executed-tests-cli.ts --list "$RUNNER_TEMP/e2e-list.json" --report test-results/shards/*/e2e-report.json` |
| ⑤ | 手数の目標の記録を集める | `apps/web` で `node e2e/support/merge-timings-cli.ts --all --ci-run "$GITHUB_RUN_ID" --dir test-results/shards/*/timings` |

- ①の終了コードは、`success` のときだけ 0 で、`failure`・`cancelled`・`skipped`・空の値では 1 である。取り消された実行では、①で失敗して終わり、同じ Pull Request の次の実行を長く待たせない
- ③の一覧は、取り込んだ成果物と混ざらないよう `$RUNNER_TEMP` に書く。`npm run e2e -- --list` を使わないのは、npm が標準出力に書く見出しの行が JSON に混ざるためである
- ⑤の `--ci-run` とシャードの `ND_TIMINGS_CI_RUN` は、どちらも実行の番号（`github.run_id`）である。失敗したジョブだけを再実行しても実行の番号は変わらないので、前の試行が上げた記録も同じ実行の記録として受け取る

### 件数の突き合わせ（`executed-tests.ts`）

| 関数 | シグネチャ | 責務 |
| --- | --- | --- |
| `readReport` | `(report: unknown) => ReportedTest[]` | Playwright の JSON の報告の形を zod で確認し、テストの組の並びに変える。全体の一覧とシャードの報告の両方に使う。最上位の suite の題（ファイルの名前）は題の並びに入れない |
| `reconcileExecuted` | `(listed: readonly ReportedTest[], shards: readonly ShardReport[]) => Reconciliation` | 全体の一覧とシャードの報告を組の単位で比べ、抜け・重複・一覧に無い組と、件数・秒・`status` ごとの件数を返す |
| `problemsOf` | `(result: Reconciliation) => string[]` | 失敗にする問題の文を並べる。空なら一致 |

- 組の鍵は `JSON.stringify([幅, spec のファイル, ...describe の題, テストの題])` である。区切りの文字が題に含まれても組が混ざらない
- 実行したと数えるのは、報告に結果（`results`）が 1 件以上あるテストである。スキップしたテストも結果を 1 件持つので数える。再試行で結果が 2 件あっても 1 件と数える
- 同じ組を 2 回以上実行していれば、同じシャードの中でも重複に数える。全体の一覧の中で同じ組が 2 回以上現れたときも重複に入れる

`problemsOf` は次の条件ごとに 1 件の文を返し、複数が当たればすべて返す。

| 条件 | 返す文 |
| --- | --- |
| 全体の一覧が 0 件 | `全体の一覧が 0 件` |
| 抜けがある | `実行されなかったテスト <件数> 件:` に続けて、全部の組 |
| 重複がある | `重複したテスト <件数> 件:` に続けて、全部の組 |
| 一覧に無い組がある | `全体の一覧に無いテスト <件数> 件:` に続けて、全部の組 |

### 件数の突き合わせのコマンド（`executed-tests-cli.ts`）

`node e2e/support/executed-tests-cli.ts --list <全体の一覧の JSON> --report <シャードの報告の JSON>…`

| 項目 | 内容 |
| --- | --- |
| 引数 | `--list` は 1 つだけ必須。`--report` は 1 つ以上必須で、後ろの次の `--` で始まる引数までをすべて報告のパスとして読む |
| 標準出力 | `全体の件数: <件数>`、`内訳: <status> <件数>・…`、シャードごとに `<報告のパス>: <件数> 件・<秒> 秒` |
| 標準エラー | `problemsOf` の文、引数の誤りと使い方、読めなかったファイルの名前と原因 |
| 終了コード | 0: 一致。1: 抜け・重複・一覧に無いテスト・全体が 0 件。2: 引数の誤り・ファイルを読めない・JSON でない・形が違う（このときは突き合わせを行わない） |

### Playwright の設定

`reporter` は、CI（環境変数 `CI` がある）のときだけ `html` と `["json", { outputFile: "test-results/e2e-report.json" }]` を足す。相対のパスは `apps/web` から解かれる。`list` と手数の記録のレポーターは、手元でも CI でも使う。`retries`・`fullyParallel`・ワーカーの数は、シャードに分けることで変えない。

### CI の定義のテストが確認する形

| 関数 | 確認すること |
| --- | --- |
| `shardGroups` | 同じワークフローで、matrix のジョブを `needs` に挙げる matrix でないジョブがちょうど 1 つなら、その 2 つを組にする。0 か 2 以上なら組にせず、matrix のジョブは名前に「 (行列の値つき)」が付いて必須のチェックの集合と食い違う |
| `shardGroupViolations` | 組ごとに、外れた所を印で返す。`jobs.<まとめ>#needs`（`needs` がその matrix のジョブ 1 つだけでない）、`#if`（`${{ always() }}` でない）、`#judge`（最初の手順が判定でない・`SHARD_RESULT` の値が違う・判定の手順が 2 つ以上ある）、`#conditions`（ジョブか手順に条件か `continue-on-error` がある）、`jobs.<シャード>#fail-fast`（`false` でない）、`#continue-on-error`（ジョブか手順が持つ） |
| `e2eGateViolations` | `e2e` の組に固有の形。`jobs.e2e-shard#total`（総数を `strategy.job-total` から読まない・`npm run e2e -w apps/web -- --shard=` で始まらない）、`jobs.e2e#executed`（件数の突き合わせが無い）、`jobs.e2e#timings`（`merge-timings-cli.ts --all --ci-run` が無い）。組が無ければ `jobs.e2e#needs` |
| `judgeStatus` | 判定の手順の `run` を `bash -e -c` で、`PATH` と `SHARD_RESULT` だけを持つ環境で実際に実行し、終了コードを返す |
| `concurrencyViolations` | `concurrency` のグループが `ci-${{ github.ref }}` で、`cancel-in-progress` が `true` であること |
| `integrationFiles`・`integrationJobs` | `tools/test/` 直下の `*.integration.test.ts` を並べ、ファイルごとに実行するジョブを返す。`npm run test:integration` で始まる行だけを読み、後ろの語のどれかがファイルの相対パスの一部に含まれれば実行すると数える（Vitest のファイルの絞りと同じ）。語が無ければすべてのファイルを実行すると数える |

### 漏れの検査の結合テストの並列

`leak-check` の手順は `npm run test:integration -- leak-scan` の 1 行で、名前に `leak-scan` を含む 5 つのファイルを実行する。Vitest の既定のワーカーが、ファイルを単位に並列に実行する。5 つのファイルは互いを読まず、2 つ以上のファイルが使う部品だけを `tools/test/support/leak-scan.ts` に置く。

## データ・設定

### 成果物 `e2e-shard-<シャードの番号>`

| 項目 | 内容 |
| --- | --- |
| 中身 | `timings/`（手数の記録）と `e2e-report.json`（Playwright の JSON の報告）。共通の親の `apps/web/test-results/` が成果物の根になる |
| 上げる条件 | 取り消されていなければ、テストが落ちても上げる。ファイルが 1 つも無ければ失敗にする（`if-no-files-found: error`） |
| 名前の重なり | 同じ名前は上書きする（`overwrite: true`）。保持は 7 日 |
| 取り込み先 | `apps/web/test-results/shards/e2e-shard-<番号>/` |

成果物は公開のリポジトリの実行の画面からだれでも取得できる。中身は作り物の値で動く e2e の一覧・所要・失敗の文言だけで、トレースとスクリーンショットは上げない。

## エラー処理

| 起きること | 見つける場所 | 結果 | 直し方 |
| --- | --- | --- | --- |
| シャードのテストが落ちた | Playwright | そのシャードが失敗し、ほかのシャードは最後まで動く。成果物は上がる。まとめのジョブは①で失敗する | 失敗したジョブだけを再実行する。成果物は同じ名前で上書きされる |
| シャードの受け持った場面の手数の記録が欠けた | `merge-timings.ts`（`globalTeardown`） | そのシャードが失敗する | 同上 |
| 報告だけが無い（`timings/` はある） | ④ | 抜けた組の一覧を出して終了コード 1 | 同上 |
| 成果物が 1 つも無い（保持の 7 日を過ぎた再実行） | ④ | 報告のパスが展開されず読めない。終了コード 2 | 全部のジョブを再実行する |
| 成果物の一部が無い | ④ | 抜けた組の一覧。終了コード 1 | 同上 |
| 全体の一覧を作れない（spec の読み込みの誤り・題の重なり） | ③ | Playwright の誤りの表示 | コードを直す |
| 報告の形が違う（Playwright のバージョンを上げた・途中で切れた） | `readReport` の zod | ファイルの名前と原因を出して終了コード 2 | `executed-tests.ts` の形の定義を新しい形に直す |
| 33 組かシャードの記録が欠けた | ⑤ | `merge-timings-cli.ts` が 0 でない終了コードで終える | 欠けた場面のテストを直す |

## セキュリティ

- `permissions` は最上位の `contents: read` だけで、シャードのジョブとまとめのジョブは `permissions` を持たない。成果物の受け渡しは同じ実行の中に限るので、権限を足さない
- 足した Actions（`actions/upload-artifact`・`actions/download-artifact`）は commit SHA で固定する。`workflow-audit` の点検の対象である
- AWS の資格情報は持たない

## 運用

- 失敗したシャードだけを再実行すると、前の試行で通ったシャードの成果物と合わせてまとめのジョブが判定する。7 日を過ぎてから再実行するときは、全部のジョブを再実行する
- 1 つの Pull Request の CI は、同時に 9 台の runner を使う
- シャードごとの件数と秒は、④の標準出力に出る。spec を足して幅ごとの釣り合いが崩れたかは、そこで読む
- `tools/test/` に結合テストを足すときは、名前に `leak-scan` か `workflow-audit` を含めるか、`ci.yml` の手順を足す。どのジョブでも実行されないファイルがあると、CI の定義のテストが落ちる
- `vitest.integration.config.ts` に `isolate: false` を足さない。`support/leak-scan.ts` の後片付けの登録が 2 つ目以降のファイルで行われず、一時の木が残る
- 手元で 1 つの spec や 1 つの幅だけを打つときは `ND_TIMINGS_SCOPE=partial` を付ける（[画面の基盤の仕様](./screen-foundation.md) の「手数の目標の場面と待ち時間の記録」）

## テスト観点

| 観点 | どこで確認するか |
| --- | --- |
| Pull Request のチェックの名前の集合が、`.ndf/project.json` の必須のチェックと等しい。シャードの数を 2 つ・4 つに変えても等しい | CI の定義のテスト |
| 判定の手順が、`failure`・`cancelled`・`skipped`・空の値でそれぞれ失敗し、`success` だけで成功する。「`failure` でなければ成功」に変えた判定は `skipped` を通すので違いが見える | CI の定義のテスト（`judgeStatus`） |
| まとめのジョブの `if` を消す・`!cancelled()` にする、判定を 2 番目の手順にする、手順に条件か `continue-on-error` を付ける、matrix のジョブを `needs` から外すと、それぞれの印で落ちる | CI の定義のテスト |
| シャードのジョブが `fail-fast: false` を持ち、総数を数で書くと落ちる | CI の定義のテスト |
| まとめのジョブの手順が、判定・取り込み・全体の一覧・件数の突き合わせ・33 組の確認の順に並び、`--all` を外すと落ちる | CI の定義のテスト |
| `concurrency` が新しい push で古い実行を取り消し、グループが `github.ref` で分かれる | CI の定義のテスト |
| 結合テストのファイルが、それぞれちょうど 1 つのジョブで実行される。名前が `leak-scan` を含まないファイルを足すと落ちる | CI の定義のテスト |
| 突き合わせが、抜け・重複・一覧に無いテスト・全体が 0 件をそれぞれ失敗にする。1 件抜いて別の 1 件を重ねた（合計は同じ）場合も失敗にする。幅だけ・`describe` だけが違う組を別の組とみなす。スキップしたテストを実行したと数える | `apps/web/test/executed-tests.test.ts` |
| コマンドが、引数の誤り・読めないファイル・JSON でない・形が違うで終了コード 2 を返す | `apps/web/test/executed-tests.test.ts` |
| 今の権限・資格情報の語の確認、`leak-check` の手順の確認（`leakJobViolations`）、`workflow-audit` の SHA の固定の点検が、条件をゆるめずに通る | CI の定義のテスト・`workflow-audit` |

## 関連リンク

- [画面の基盤の仕様](./screen-foundation.md)（e2e の計測と手数の目標の記録）
- [漏れの検査の仕様](./leak-check.md)・[漏れの検査の 1 回の探しの仕様](./leak-scan.md)
- [CI の検査の運用](../operations/ci-checks.md)
- 課題: CI の必須のチェックがそろうまでを 5 分以内にする（ https://github.com/devbasex/nd-factory/issues/310 ）
