---
covers:
  - ".github/workflows/ci.yml"
  - ".github/workflows/docs-pages.yml"
  - ".github/zizmor.yml"
  - ".github/renovate.json"
  - ".dependency-cruiser.cjs"
  - ".node-version"
  - "eslint.config.js"
  - "knip.jsonc"
  - "package.json"
  - "tsconfig.base.json"
  - "vitest.config.ts"
  - "vitest.integration.config.ts"
  - "tools/package.json"
  - "tools/tsconfig.json"
  - "tools/ref-check/**"
  - "tools/docs-pages/**"
  - "tools/checks/src/staged-covers.ts"
  - "tools/checks/src/e2e-scope.ts"
  - "tools/checks/src/assembled-docs.ts"
  - "tools/checks/src/ci-schedule.ts"
---
# CI と手元の検査

このリポジトリの変更が、決まりを守っているかを機械で確かめる。多くのコードを AI が並列に書くので、レビューで人が毎回見なくてよいことを、検査に移している。検査のほかに、この文書の一式を HTML にして公開する流れも受け持つ。

## モジュールの構成

| 検査 | 場所 | 見つけるもの |
| --- | --- | --- |
| `check` | `eslint.config.js`・`tsconfig.base.json`・`vitest.config.ts` ほか | 書き方・型・古い生成物・テスト・依存の向き・使っていないコード・この文書の一式とファイルのずれ |
| `synth` | `.github/workflows/ci.yml` | 資格情報なしで合成できること |
| `e2e` | 同上 | フロントの操作と、大きな会話を開く速さと、スマートフォンの画面の崩れ。14 に分けて動かし、まとめのジョブが判定する |
| `e2e-screens` | 同上・`apps/web/playwright.screens.config.ts` | 主なページのスマートフォンでの見た目の、前のスクリーンショットからの変化 |
| `ref-check` | `tools/ref-check/` | 公開してはいけない、別の仕組みの名前 |
| `workflow-audit` | `.github/zizmor.yml` | ワークフローの危ない書き方 |

`.github/workflows/docs-pages.yml` と `tools/docs-pages/` は検査でなく、[文書の公開](#文書の公開) に使う。`.github/renovate.json` は検査でなく、[道具とイメージの版](#道具とイメージの版) を最新に保つのに使う。

必須の検査には、ほかに [漏れの検査](leak-check.md) の `leak-check` がある。NDF が変わって壊れたことは [NDF の契約の照合](ndf-contract.md) が見つける。

手元では `npm run check` が、書き方・型・生成物・単体テストを確かめる。検査のコマンドは `package.json` にある。型の検査は、前回の結果を各パッケージの `tsconfig.tsbuildinfo`（git に入れない）に残し、次の回は変わったファイルとその影響の先だけを調べる（`tsconfig.base.json` の `incremental`）。前回の誤りも残るので、判定は全部を調べたときと変わらない。

`synth` と `e2e` は、履歴を浅く切ったクローンで組み立てる。履歴から決める [バージョン](repository.md#バージョン) は、配るものと違う値になりうるが、ここで作ったものは配らない。

## 流れ

Pull Request を出すと、必須の検査が並列に動く。全部が通るまでマージできない。`e2e` は、分けたジョブの結果と、動いたテストの組を突き合わせてから通す。

全体の `ci` が動くのは、Pull Request と `develop` の定期と手動の実行である。`develop` と `main` への push（マージ）では全体の `ci` を流さず、漏れの検査 `leak-check-push` だけを push ごとに流す（[develop の定期の全体の実行](#develop-の定期の全体の実行)・[main を develop へ戻す Pull Request と main への push](#main-を-develop-へ戻す-pull-request-と-main-への-push)）。

### e2e に関わらない Pull Request

変えたファイルがすべて e2e の読まない置き場にある Pull Request では、分けた e2e とまとめのジョブ `e2e` を飛ばす。e2e の読まない置き場は、`tools/checks/src/e2e-scope.ts` の `OUTSIDE_E2E` の表と `.md` のファイルである。e2e が読むのは、`apps/web` とそれが import する `packages/*`・e2e がパスで読む `apps/api/src` と `apps/nd-runtime/src`・ロックファイルと根の設定・`ci.yml` で、これらは表に入れない。表に無い置き場は、e2e が読むか決められないので打つ側に倒す。

- 小さいジョブ `e2e-scope` が、基点と先端の分岐点からの差を `tools/checks/src/e2e-scope.ts` で読み、打つか（`e2e=true`・`e2e=false`）を出す。差が 0 件のときと、`develop` の定期と手動の実行では、いつも打つ
- 飛ばしたジョブは GitHub も NDF も成功と数えるので、必須のチェック `e2e` は通る
- `e2e-scope` が落ちて出力が空のときは、分けた e2e が飛ばされ、まとめのジョブが動いて失敗にする。`e2e-scope` は必須のチェックにしない（落ちたことは `e2e` に出る）
- `e2e-screens` は 1 ジョブで短いので、e2e に関わらない変更でも動かす。`e2e-scope` を待ち、`e2e-scope` が飛ばされた回（全体の回が成功したコミットの定期の回と、[main を develop へ戻す Pull Request](#main-を-develop-へ戻す-pull-request-と-main-への-push)）でだけ飛ぶ。`e2e-scope` が落ちても動く

### main を develop へ戻す Pull Request と main への push

リリースの後、`main` を `develop` へ戻す Pull Request（`ndf run --release` が作る）では、e2e の 3 つのジョブ（`e2e-shard`・`e2e`・`e2e-screens`）を動かさない。`check`・`synth`・`ref-check`・`workflow-audit`・`leak-check` などのほかの短い検査は動かす。`main` への push では全体の `ci` を起動せず、`leak-check-push` だけを push ごとに流す。

- 戻す Pull Request かは、宛て先が `develop`、元の枝が `main`、元のリポジトリがこのリポジトリ自身、の 3 つがそろうことで決める。`e2e-scope` の `if` がこの 3 つで飛び、`e2e-shard` と `e2e` と `e2e-screens` は `e2e-scope` が飛ばされたことで飛ぶ。飛ばしたジョブは GitHub も NDF も成功と数えるので、必須のチェックは通る
- フォークの `main` という名前の枝からの Pull Request は、元のリポジトリが違うので外さず、ほかの Pull Request と同じく [e2e に関わらない Pull Request](#e2e-に関わらない-pull-request) の決まりで打つかを決める
- `main` への push の `ci` の結果を読むものは無い。反映のパイプラインは CodePipeline の Source が push を直に受けて起動し、GitHub Actions の結果を読まない。`ndf run --release` は、版上げの Pull Request とその後の戻す Pull Request の必須のチェックを待ち、`main` への push で待つのは `.ndf/project.json` の `release.cd` とデプロイの行の結果の読み方だけで、どちらも持たない（`cd` は null、デプロイの行に `result` が無い）。`ndf supervisor` が読む定期の回と落ちたチェックは既定のブランチ `develop` のものである
- 外れると、CI の定義のテスト（`tools/test/ci-definition.test.ts` の `simulateRun`）が落ちる。ジョブの `if` を評価して、戻す Pull Request・フォークの `main` からの Pull Request・ほかの `develop` 宛ての Pull Request・リリースの Pull Request で、どのジョブが動くかを確かめる

### develop の定期の全体の実行

`develop` の全体の `ci` は、`schedule` で 1 日 3 回（UTC の 0・5・10 時台。GitHub の定期の起動が混む毎時 0 分は避ける）と、`workflow_dispatch`（手動）で流す。既定のブランチが `develop` なので、定期の回は `develop` の先頭のコミットで動く。

- 最初のジョブ `schedule-scope` は定期の回だけで動き、先頭のコミットで定期か手動の全体の回が既に成功していれば `full=false` を出す（`tools/checks/src/ci-schedule.ts scope`）。ほかのジョブは `schedule-scope` を待ち、`full=false` のときだけ飛ぶので、マージの無かった間の定期の回は最初のジョブだけで終わる。Pull Request・push・手動では `schedule-scope` が飛ばされて出力が空になり、ほかのジョブは動く。`schedule-scope` が落ちたときも出力が空になり、流す側に倒れる
- `schedule-scope` を先祖に持つジョブ（`e2e-shard` のように間に別のジョブを挟むものも）の `if` には `!cancelled()` か `always()` を付ける。状態の関数が無いと GitHub が暗黙の `success()` を掛けて先祖まで見るので、`schedule-scope` が飛ばされた回でいつも飛ぶ。外れると CI の定義のテストが落ちる
- 定期の回でジョブが 1 つでも落ちたら、`schedule-notify` が Issue で知らせる（`tools/checks/src/ci-schedule.ts notify`）。落ちたジョブ・実行の URL・前に成功した全体の回からのコミットの範囲を書く。同じ題の開いた Issue があれば、コメントを足す。`issues: write` はこのジョブにだけ与える
- 題は、NDF の `ndf supervisor` が既定のブランチの定期実行で落ちたチェックに使う題（`デフォルトブランチ develop の必須でないチェックが落ちている`）と同じにする。`ndf supervisor` は同じ題の Issue を使い回し、`## 落ちたチェック` の章を今の失敗に置き換えるので、同じ失敗で Issue が 2 件にならない。使い回すのは、持ち主・メンバー・共同作業者か GitHub Actions が作った Issue だけにする（外の人が同じ題で作った Issue に書かない）
- 定期の回の失敗は、NDF がマージを止めない失敗として扱う（定期実行で動いたチェックは、マージを止める落ちたチェックに数えない）

### develop の定期の実行の並び

`develop` の定期・手動の `ci` は、枝ごとに 1 つの `concurrency` のグループ（`ci-<ref>`）に入れ、`cancel-in-progress` は Pull Request でだけ真にする。動いている実行は取り消さず、まだ始まっていない古い実行だけを、同じグループの新しい実行が取り消す（GitHub の `concurrency` の決まり）。並びに残るのは、動いている 1 本と最も新しい 1 本である。取り消された実行は結論が `cancelled` でジョブを動かさないので、失敗に見えない。`leak-check-push` は `leak-check-push.yml` の枝ごとのグループで同じく並ぶ。

### develop の失敗を起こしたマージを探す

定期の回は前の回からのマージをまとめて確かめるので、落ちた回が受け持つのは、前に成功した全体の回のコミット `<前>` から、落ちた回のコミット `<落ちた>` までのマージのすべてである。知らせの Issue に、その範囲が書かれる。

1. `gh run list --workflow ci --branch develop --event schedule --limit 20 --json databaseId,headSha,status,conclusion`（手動の回は `--event workflow_dispatch`）で、`<落ちた>` と `<前>` を読む。`cancelled` の実行は除く。`<前>` も落ちていたら、通った実行まで遡る
2. `git log --first-parent --oneline <前>..<落ちた>` でマージを並べる。1 件なら、それが起こした
3. 2 件以上なら、どれも Pull Request では通っているので、マージの重なりで落ちている。`git bisect start --first-parent <落ちた> <前>` と `git bisect run <落ちた検査のコマンド>`（`npm run check`、または `npm run e2e -w apps/web -- <spec>`）で絞る

### 分けた e2e のまとめ

```mermaid
flowchart LR
  S["e2e-shard（14）"] -->|実行した一覧と手数の記録| E["e2e（まとめ）"]
  E --> A["全部が成功か"] --> B["全体の一覧と、動いた組が同じか"] --> C["手数の目標の記録がそろうか"]
```

- まとめのジョブは、分けたジョブの結果によらず必ず動かし、成否の判定をソースの取得より前に置く。取り消した実行も、すぐに失敗で終わる
- 比べるのは件数でなく、幅・ファイル・題の組である。1 件の抜けと 1 件の重複が同時に起きると、件数は合う
- [表示の速さの e2e](#決めたことと理由) は別の設定で流すので、この比較に入らない。分けたジョブから手順が抜けたり、手順に条件が付いたりすると、CI の定義のテストが落ちる
- 失敗したジョブだけを再実行すると、前に通ったジョブの成果物と合わせて判定する。成果物は 7 日で消えるので、過ぎたら全部を再実行する
- 成果物はだれでも取れる。一覧と時間だけを上げ、ページの写しと操作の記録は上げない。例外は [スクリーンショットの比べ](#スクリーンショットの比べ) の差の画像で、作り物の値だけのページなので上げる

### スマートフォンの枠と崩れの検査

e2e は、幅を変えるだけの 3 つの枠（`phone` 360 px・`tablet`・`desktop`）に加えて、スマートフォンの機種の枠 `mobile` を持つ（`apps/web/playwright.config.ts`）。`mobile` は Playwright の機種の設定 `Pixel 7`（幅 412 px）で、モバイルの表示（`isMobile`）・タッチ（`hasTouch`）・端末の倍率を真似る。`mobile` が打つのは崩れの検査（`apps/web/e2e/mobile-layout.spec.ts`）だけで、ほかの spec は 3 つの幅で打つ。

崩れの検査は、フロントの主なページ（セッション一覧・過去のセッション・承認待ち・承認の詳細・設定・プロジェクトの設定・会話と進捗の帯・実行の詳細）を、機種の幅と 360 px の幅、ライトとダーク、上端と本文の途中で開き、次を一律に調べる（`apps/web/e2e/support/measure.ts` の `layoutFaults` と `smallTargets`）。

| 崩れ | 見つけ方 |
| --- | --- |
| 文字の省略 | 省略記号（`text-overflow: ellipsis`）か行数の切り詰めで文字が切れた要素。省略を許す要素は `ELLIPSIS_ALLOWED` に名指しする |
| はみ出し | 画面の幅の外へ出た要素と、横に送れるページ。横に送れる枠と切り取る枠の中は除く |
| 重なり | 押せる要素どうしの重なり。上や下に留めた要素と、その下を流れる本文の重なりは、透けで見る |
| タッチの大きさ | 押せる要素が 44 px より小さい |
| 透け | 上や下に留めた要素（`fixed`・`sticky`）の背景が不透明でなく、その下に流れる本文が見える |

一律の検査は、Chromium の機種の枠では出ない崩れを見逃す。会話のページの進捗の帯の文の切れと透け・入力欄の案内文の切れ・下端の行の高さのずれ・発言の間の空きはそうした崩れなので、同じ spec にページごとの検査を置き、360 px と 390 px の幅で、測った値（読める字数・帯と見出しの間・案内文の幅・行の高さ・1 画面に見える発言の数など）を見る。持ち主が一律の検査をすり抜けた崩れを見つけたら、直す Pull Request に、直す前のフロントで落ちるページごとの検査を同じ spec へ足す。手数の目標の場面は `mobile` で打たないので、記録をまとめるときに `mobile` の組を求めない（枠の `metadata.budgetScenes`）。

### スクリーンショットの比べ

`e2e-screens` は、フロントの主なページをスマートフォンの機種の枠で、ライトとダークの両方で撮り、`apps/web/e2e/mobile-screens.spec.ts-snapshots/` の前のスクリーンショットと比べる（`toHaveScreenshot`）。差が出たら落ち、前と今のスクリーンショットと差の画像を成果物 `e2e-screens-diff` に 7 日残す。

`e2e-screens` は `e2e` の shard と並列に動く。CI での所要は、イメージの取得と `npm ci` を含めて 1〜1.5 分（2026-12 の実測で 59〜82 秒）で、`e2e` の shard（1 つ 5〜12 分）より短いので、必須のチェックがそろうまでの時間を延ばさない。

コミットごとに変わる表示（設定のページのサービスのバージョンとコミットの番号）は、場所を残したまま見えなくして撮る（spec の `VARYING`）。そうした表示をフロントに足したら、`VARYING` に足す。

文字の描き方は OS とフォントで変わるので、スクリーンショットの比べは、`ci.yml` の `e2e-screens` の `container` にある Playwright のイメージ（要約値で固定）の中でだけ打つ。`npm run e2e` には入らない。イメージの版は `apps/web/package.json` の `@playwright/test` と同じにし、ずれると CI の定義のテストが落ちる。Renovate が、イメージと `@playwright/test` を 1 つの Pull Request で上げる（[道具とイメージの版](#道具とイメージの版)）。イメージの中の利用者は checkout した置き場の持ち主と違い、git が履歴を読むのを断る（組み立てはバージョンを git の履歴から決める）ので、打つ前に置き場を `safe.directory` に登録する。

フロントの見た目を意図して変えたときと、`@playwright/test` の版が上がったとき（Renovate の Pull Request で `e2e-screens` が落ちたときを含む）と、`develop` を取り込んでフロントが変わったときは、スクリーンショットを撮り直して同じ Pull Request に入れる。

1. Linux（x64）の手元で、`npm ci` を済ませた作業ディレクトリの根から、同じイメージで打つ。`<イメージ>` には `ci.yml` の `e2e-screens` の `container.image` をそのまま入れる。git の worktree で打つときは、`git rev-parse --git-common-dir` の置き場も同じパスで `-v` に足す

   ```sh
   docker run --rm --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp \
     -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
     -v "$PWD":"$PWD" -w "$PWD" <イメージ> \
     npm run e2e:screens -w apps/web -- --update-snapshots
   ```

2. 同じコマンドを `--update-snapshots` なしでもう一度打ち、通ることを確かめる
3. 変わったスクリーンショットを開いて、意図した変化だけかを見てからコミットする

arm64 の手元では、CI と同じ x64 で撮るよう、`docker run` に `--platform linux/amd64` を足して x64 を真似て打つ。このとき手元の `node_modules` は使えないので、作業ディレクトリの写しを docker の volume に置き、イメージの中で `npm ci` から打つ。

macOS のように、手元の `node_modules` が Linux 向けでないときは、Pull Request の `e2e-screens` の成果物 `e2e-screens-diff` から `*-actual.png` を取り、`-actual` を除いた名前でスクリーンショットの置き場へ置く（`<ページ>-<light|dark>-mobile-linux.png`）。

### 文書の公開

`develop` へのマージのたびに、`docs/nd-factory/` の Markdown を、目次と図つきの HTML にして GitHub Pages へ出す。ブラウザーだけで、目次と図を見ながら読めるようにするためである。Pull Request では動かず、マージを止めない。

```mermaid
flowchart LR
  D["docs/nd-factory/ の断片と Markdown"] --> A["docs-build: まとめの文書をその場で組み立てる"]
  A --> B["docs-build: HTML にし、図を SVG に描く"]
  B -->|成果物| P["docs-deploy: GitHub Pages へ出す"]
```

[まとめの文書](repository.md#まとめの文書と断片) は版上げの Pull Request だけが入れるので、`develop` では断片より古い。公開の前に、`ndf records docs build` と `ndf records glossary render` で断片と用語集のもとのデータから組み立て、最新の姿を出す。組み立てた文書はコミットしない。

HTML は NDF の `ndf records docs html` が作り、mermaid の図は `tools/docs-pages/` の lockfile が固定する mermaid-cli が描く。Markdown でないファイル（モックの HTML など）へのリンクは、GitHub の同じコミットのファイルを指す。初めの 1 度だけ要る設定と、公開のやめ方は [運用の手順](../../operations/ci-checks.md#文書を公開する-github-pages-の設定) にある。

### 道具とイメージの版

CI と開発の道具とイメージは、常に最新を使う。セッションのコンテナが使うものは [セッションのイメージ](session-images.md) が受け持つ。npm のライブラリ（`package-lock.json`）は、下の Playwright のほかは扱わない。

固定の値は残し、Renovate（`.github/renovate.json`）が新しい版を見つけたら、既定のブランチ（`develop`）へ値を上げる Pull Request を出す。必須の検査がすべて通れば、Renovate が自分でマージする。人は値を書き換えない。

| 対象 | 固定の値の場所 | 何に合わせた最新か |
| --- | --- | --- |
| GitHub Actions | `.github/workflows/` の `uses:` のコミットと注の版 | 配布の最新の版 |
| ランナーの OS | `.github/workflows/` の `runs-on:` | GitHub が出す最新の Ubuntu |
| PostgreSQL のイメージ | `ci.yml` の 2 か所の要約値 | 本番の Aurora（`infra/lib/progress-db.ts`）と同じメジャー版の、最新の要約値。メジャー版が違うと、検査が本番と違う DB を照らす |
| Playwright のイメージ | `ci.yml` の `e2e-screens` の版と要約値 | `@playwright/test` と同じ版。版が合わないと動かないので、`@playwright/test`・`playwright-core`・モックのビューアーの `playwright-core` と 1 つの Pull Request で上げる |
| zizmor | `ci.yml` の `ZIZMOR_VERSION` | PyPI の最新の版。pip が索引の要約値で確かめる |
| gitleaks | `tools/checks/install-gitleaks.sh` の `GITLEAKS_VERSION` | 配布の最新の版。配布の資産は、同じリリースのチェックサムのファイルで確かめる |
| Node.js | `.node-version` | Lambda の実行環境（`Runtime.NODEJS_*`）と同じメジャー版の、最新の版。メジャー版が違うと、検査が本番と違う Node.js を照らす |
| 契約を照らす NDF | `ndf-pin.json` の `ndf_ref`・`ndf_tag` | 最新の配布のタグ（`ndf--v*`）が指すコミット |
| HTML を作る NDF | `docs-pages.yml` の `ref:` と注のタグ | 同上 |

公開の前にまとめの文書を組み立てる NDF は、別に固定せず `ndf-pin.json` の `ndf_ref` を使う。

Renovate が上げない固定（例外）は次だけにする。

| 例外 | 理由 | 何に合わせた最新か |
| --- | --- | --- |
| モックのビューアーの `node:24-alpine` | 手元でだけ組み、検査に使わない。組むたびに最新を取る | Lambda の実行環境と同じメジャー版の、組んだ時の最新 |
| 呼び出しのワークフローの見本の、再利用のワークフローのコミットと `PINNED_CODE_SHA`・起動の見本の `CODE_SHA` | 秘密を渡す相手のコードを、照らしたコミットに縛る（[漏れの検査](leak-check.md)） | 最新にしない。見本を直すときに人が決める |
| 非公開の検査（`leak-check-secret.yml`）が使う gitleaks | 呼び出しのワークフローの固定の SHA の `install-gitleaks.sh` を使う。秘密を受けて動くコードなので、人が読んで確かめてから固定の SHA を上げる（[運用の手順](../../operations/ci-checks.md#見本の写し直しと固定の-sha-の更新)） | 固定の SHA を上げた時の `install-gitleaks.sh` の版 |
| 呼び出しのワークフローの見本の `actions/create-github-app-token` | 人が検査用の非公開リポジトリへ写す見本で、ここを上げても写しは変わらない | 写した先で上げる |

```mermaid
flowchart LR
  R["Renovate が新しい版を見つける"] --> P["値を上げる Pull Request"]
  P --> C{"必須の検査"}
  C -->|すべて通る| M["Renovate がマージする"]
  C -->|落ちる| K["Pull Request を開いたまま残す（依存の一覧の課題にも出る）"]
```

- 新しい版で検査が落ちても、落ちるのはその Pull Request だけで、ほかの Pull Request は前の版で検査するので止まらない。落ちた Pull Request は開いたまま残り、Renovate の依存の一覧の課題（Dependency Dashboard）にも並ぶ。直すときは、その Pull Request の枝にコミットを足す（スクリーンショットの撮り直し・照合の食い違いの直しなど）
- 版の固定を足すと、`tools/test/version-pins.test.ts` が、Renovate の設定のどれにも読まれない固定を並べて落ちる。足した固定は `.github/renovate.json` の `customManagers` に足すか、上の例外の表とテストの `PIN_EXCEPTIONS` に理由を添えて足す。Node.js と PostgreSQL のメジャー版が、合わせる相手とずれても同じテストが落ちる
- Renovate を動かすのに要る、リポジトリの設定は [運用の手順](../../operations/ci-checks.md#道具とイメージの版を最新に保つ-renovate-の設定) にある

## 設計の決まりを縛る検査

決まりは文書だけでは守られない。設計で決めたことのうち機械で見分けられるものは、検査かテストにする。

| 決まり | 縛るもの |
| --- | --- |
| [依存の向き](../design.md#依存の向き)・React はフロントだけ・フロントから API へ送る場所 | 依存の検査 |
| [横断の部品](core.md#横断の部品の保存先の基準) を通さない直の利用・プランの値の直の読み取り | ESLint の場所ごとの規則と、依存の検査 |
| [フロントの間隔ごとの読み直し](web-data.md#間隔ごとの読み直し) は共通の部品だけが持つ（フロントのファイルで `setInterval` を使わない） | ESLint の場所ごとの規則 |
| [書いた後に読み直す対象](web-data.md#書いた後の読み直し) を、呼べる書く操作のすべてについて決める | 型の検査と、操作の表と照らすテスト |
| 形の正本と、そこから作る文書・型・見本の一致 | 生成物の検査 |
| 止まらない資源・広い権限・消せる設定を足さない | [スタックのテスト](app-stack.md) |
| 必須の検査の名前・まとめのジョブの形・ワークフローの権限・どの CI にも載らない結合テスト | CI の定義のテスト |
| NDF の版の大小を比べない | 参照の検査 |
| 使わない語を、文書・2 つのモードのモック・フロントのコードに書かない | [使わない語の検査](repository.md#使わない語の検査) |
| 詳細設計書の `covers:` に、受け持たないもの（テスト・README・文書など）を書かない | `tools/test/nd-factory-docs.test.ts` と、commit の前の検査 `tools/checks/src/staged-covers.ts`（`.githooks/pre-commit` が起動する）。受け持たないものの判定は `staged-covers.ts` の 1 か所に置く。断片に分けた詳細設計書は先頭の断片を読む |
| 索引の表は名前とリンクだけにし、パスの順に並べる。どの文書もモックも索引に載せる | `tools/test/nd-factory-docs.test.ts`。断片を読む |
| [まとめの文書](repository.md#まとめの文書と断片)（断片から組み立てる文書と用語集の文書）を、ふだんの Pull Request が直に変えない。新しい語を `glossary.json` へ足さない | `check` の `tools/checks/src/assembled-docs.ts` |
| nd-factory の UI を「画面」と書かず、[フロント](../glossary.md) と書く | `tools/test/screen-word.test.ts`。残してよい所は `docs/nd-factory/screen-word.json` |

自前のやり直しや、入口ごとの独自の認可は構文で見分けられない。外への呼び出しと認可を 1 つの部品に通すことと、その部品のテストで守る。

## 言語と書き方の決まり

| 項目 | 決まり | 縛るもの |
| --- | --- | --- |
| 言語 | TypeScript だけで書く。漏れの検査の道具だけが Python とシェルである。フロントの外は、Node が型を消して直に動かす。変換の手順を持たない | `tsconfig.base.json` |
| 構文 | 型を消すだけで JavaScript に戻る構文だけを使う。enum・namespace・引数のプロパティを使わない。閉じた語は zod の列挙で持つ | `erasableSyntaxOnly` |
| 型 | `strict` と `noUncheckedIndexedAccess` を外さない | `tsconfig.base.json` |
| import | 型だけなら `import type`。相対の import は `.ts`・`.tsx` まで書く | 型の検査と ESLint |
| 使わない名前 | 引数と変数は `_` で始める | ESLint |
| フロント | 部品は React の関数の部品として TSX で書く。フロントの外は React と TSX を使わない | 依存の検査と ESLint |
| テスト | 振る舞いを足すときは、先に落ちるテストを書く | レビュー |
| NDF の版 | 数字で大小を比べない | 参照の検査 |

### 定数とデータの保存先の基準

| 種類 | 置く所 |
| --- | --- |
| 変わりうる値と表（プラン・やり直しの回数・秘密の形・終了コード） | `packages/contracts/data/` の JSON |
| 閉じた語の集まり | contracts の zod の列挙 |
| 外の仕様の値（AWS の上限など） | 出所を添えた定数 |
| 環境ごとに違う値 | リポジトリの外の設定のファイル |
| 秘密 | Secrets Manager。値は人か API が入れる |
| フロントの文言 | 言語ごとの翻訳のファイル |

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 分けた e2e の 1 つが取り消された・飛ばされた | まとめのジョブが失敗にする。GitHub は、飛ばしたジョブを成功と数える |
| e2e を打つかを決められない（`e2e-scope` が落ちた・git が差を読めない） | 分けた e2e が飛ばされ、まとめのジョブが失敗にする |
| `develop` へ続けてマージした | 全体の `ci` は流さず、次の定期の回がまとめて確かめる。`leak-check-push` は、まだ始まっていない古い実行を新しい実行が取り消し、動いている実行は最後まで動かす。定期の回が落ちたときは [develop の失敗を起こしたマージを探す](#develop-の失敗を起こしたマージを探す) で絞る |
| 定期の回で全体の回が成功したかを読めない（`schedule-scope` が落ちた） | 出力が空になり、ほかのジョブは動く。`schedule-scope` の失敗も `schedule-notify` が知らせる |
| 定期の回の失敗を知らせられない（`schedule-notify` が落ちた） | その実行が失敗のまま残る。`ndf supervisor` が既定のブランチの落ちたチェックとして同じ題で起票する |
| ランナーに元からある、使わない apt の置き場が応答しない | 分けた e2e は、ブラウザーを入れる前に Microsoft の置き場を外す。Ubuntu の置き場の失敗は、そのまま失敗にする |
| 照合の語の秘密が空 | 失敗にする。何も探さずに通ったことに気づけない |
| 動いたテストが全体の一覧と違う・一覧が 0 件 | まとめのジョブが失敗にし、抜けた組・重なった組を並べる |
| 新しい置き場を足した | 依存の検査と詳細設計書の照合が、決まりの無い場所として示す |
| 新しい版で検査が落ちる | Renovate はマージせず、その Pull Request を開いたまま残す。ほかの Pull Request は前の版で検査する |
| 版の固定を足したが、Renovate も例外の表も受け持たない | `tools/test/version-pins.test.ts` が落ち、固定の場所と行を並べる |
| 文書を HTML にできない・図を 1 枚でも描けない | `docs-build` が失敗し、公開しない。Pages には前に公開した HTML が残る |
| 「画面」を書いた行が、`screen-word.json` に無いファイルにある・上限の行数より増えた | 単体テストが落ち、ファイルと今の行数・上限を並べる。UI を指すなら「フロント」か「ページ」に直す。物の画面やほかの製品の画面なら、一覧に理由を添えて足す |
| ステージした詳細設計書の `covers:` にテスト・README・文書のパスがある | commit を止め、消す行（ファイル・行の番号・行の文）と「この行を消す」を出す。単体テストも同じ文で落ちる。`node` が `PATH` に無いときも、検査できないので commit を止める |
| ふだんの Pull Request がまとめの文書を直に変えた・`glossary.json` へ新しい語を足した | `check` が落ち、変えたものごとに、代わりに書く場所を出す。まとめの文書には、分岐点の中身へ戻すコマンドも出す。`glossary.json` へ足した語は、今ある語の直しを消さないように、手で消す |
| 索引の表に進み具合を書いた・順が違う・文書の行が無い | 単体テストが落ち、断片の名前と直し方を並べる |
| ファイルの受け持ちが無い・重なる、`covers` や一式の中のリンクの先が無い | 単体テストが落ち、当たったパスを並べる。受け持ちの決まりは [文書の入口](../README.md#機能の一覧) にある |

## 決めたことと理由

- **CI に AWS の資格情報を渡さない**。公開のリポジトリで、だれでも Pull Request を出せる。渡さなければ、ワークフローを書き換えられても AWS へ届かない。足すと、CI の定義のテストが落ちる
- **`id-token: write` は、Pages へ公開するジョブだけに許す**。`actions/deploy-pages` が、公開の元のワークフローを示すために求める。このジョブは `actions/deploy-pages` だけを動かし、外の道具を入れて動かす `docs-build` には渡さない。ほかのジョブに足すか、このジョブに手順を足すと、CI の定義のテストが落ちる
- **HTML を作る NDF のコミットは、`ndf-pin.json` と別に `docs-pages.yml` で固定する**。[契約の照合の固定の点](ndf-contract.md#固定の点とマシンで動く版) は照らす相手を決める値で、文書を作る道具の都合で動かさない。どちらも Renovate が配布の最新のタグへ上げるが、照合が食い違って固定の点の Pull Request が落ちても、文書を作る NDF は上がる
- **公開の前にまとめの文書を組み立てる NDF は、HTML を作る NDF でなく `ndf-pin.json` の固定の点を使う**。`check` は、同じ固定の点の NDF で断片と用語集が組み立てられることを確かめている。同じ NDF で組み立てれば、公開する文書は検査を通った姿と同じになる
- **道具とイメージの版は、使うたびに最新を解かず、固定の値を Renovate が上げる**。使うたびに最新を解くと、新しい版で検査が落ちたとき、関係の無い Pull Request がすべて止まる。固定の値を Pull Request で上げれば、落ちるのはその Pull Request だけで、落ちたことも残る。例外は、検査に使わず手元でだけ組むモックのビューアーである
- **自動で上げる仕組みに、Dependabot でなく Renovate を使う**。Dependabot は、ワークフローの中のイメージ・スクリプトの中の版の変数・`ndf-pin.json` のような形を上げられない。Dependabot の Pull Request はリポジトリの秘密を受けないので、`ref-check` が照合の語を受けられずに落ちる。Renovate は公開のリポジトリで無料で使え、正規表現で任意の場所の版と要約値を上げる
- **Renovate のマージは、GitHub の自動のマージでなく、Renovate が検査の結果を見て行う**（`platformAutomerge: false`）。GitHub の自動のマージは、ブランチの必須の検査の設定が無いと、検査を待たずにマージする
- **gitleaks と zizmor の要約値を、このリポジトリに書かない**。Renovate は版と一緒に任意の要約値を上げられない。gitleaks は配布元のチェックサムのファイルで、zizmor は PyPI の索引の要約値で確かめる。どちらも配る側が出した値で、取得の途中の改ざんと壊れは見つかる。同じ版の資産が配布元で差し替えられたことは見つからない。gitleaks の既定の設定のファイルは、配布元が要約値を出さないので、同じ版のタグから取るだけにする
- **mermaid-cli をルートの依存に入れない**。ブラウザーを伴う重い依存で、使うのは文書の公開だけである。`tools/docs-pages/` に lockfile ごと分け、手元と検査の `npm ci` に含めない
- **外の Action をコミットの値で固定し、Renovate が新しい版のコミットへ上げる**。タグは後から別の中身に付け替えられ、乗っ取られると CI の権限で動く。コミットの値を自動で上げれば、最新と両立する
- **`check` が使う PostgreSQL のイメージは、Docker Hub でなく `public.ecr.aws` から、要約値を固定して取る**。要約値は Renovate が上げる（[道具とイメージの版](#道具とイメージの版)）。GitHub のランナーは IP アドレスを多くの利用者と共有するので、Docker Hub はログインしない取得を断ることがある。断られると、変更に問題が無くても `check` が落ちる。`public.ecr.aws` は同じ要約値のイメージを配り、CI に Docker Hub の認証情報を足さずに済む。取得元を Docker Hub に戻すか、イメージを使う 2 か所の要約値がずれると、CI の定義のテストが落ちる
- **依存の向きを検査にする**。[設計書の依存の向き](../design.md#依存の向き) は、1 回の便利な import で崩れる。崩れた後に直すより、入る前に止めるほうが安い
- **使っていないコードを落とす**。AI は、前の案の関数を残しやすい。残ったものを次の AI が手本にする。モックの確認のスクリプトのように手で打つものは、import で辿れないので、`knip.jsonc` に入口として書く。モックごとのディレクトリの直下の `.mjs` をまとめて入口にするので、モックを足しても設定は直さない。代わりに、直下に残った使わないスクリプトは見つからない。nd ランタイムの `src/run/areas/` も、[置いたファイルを名前で集める](machines.md#決めたことと理由) ので、同じくまとめて入口にする。除外にはしない。除外にすると、その中の使っていないコードも見えなくなる。フロントがまだ読まない土台も、フロントが読むまでの間だけ入口に書き、読んだら外す
- **文書とコードの対応を検査にする**。受け持つ文書の無いファイルは、変えても直す文書が決まらず、文書が古くなる。2 本が受け持つと、同じことを 2 か所に書く。対応は機械で決まるので、単体テストで落とす。書いた中身が合っているかは検査できず、レビューで見る。`covers:` に受け持たないもの（テストなど）を書く誤りは、commit の前の検査でも止める。CI で初めて落ちると直しの往復が増えるためである。この検査はフックから `npm ci` の前の作業場所でも動くので、依存（yaml）を読まずに `covers:` を読み、同じ値になることを単体テストで確かめる
- **型の検査を厳しくする**。実行してから分かる誤りを、書いた時点で見つける
- **CI の定義と e2e の範囲と定期の回のテスト（`ci-definition.test.ts`・`e2e-scope.test.ts`・`ci-schedule.test.ts`）と、文言の決まりのテスト（`apps/nd-runtime/test/wording.test.ts`・`apps/web/test/i18n.test.ts`）も、`kind: lint` の検査（`ci-rules`・`wording-rules`）に入れる**。どれも、手元で打たずに CI で初めて落ちたことのあるテストで、1 秒ほどで終わる
- **文書と文言の検査（`nd-factory-docs.test.ts`・`screen-word.test.ts`）と `npm run knip` を、`.ndf/project.json` の `kind: lint` の検査に入れる**。`ndf run` の検査の工程は `kind: lint` だけを手元で打つ。入れないと CI の `check` で初めて落ち、待ちと直しの往復が増える（`check` の失敗の多くは文書の検査だった）。どちらも数秒で終わる
- **単体と結合のテストを分ける**。外の道具を起動する遅いテストを混ぜると、手元で流さなくなる
- **[エディターのファイルの操作](session-editor-files.md) の通しの結合テスト（`apps/nd-runtime/test/` の `*.integration.test.ts`）は、どの CI にも載せない**。nd ランタイムの配布物を束ね、本物のコンテナを起こして確かめるので Docker が要る。単体の実行からは外し、`npm run test:integration` で手で打つ。CI の定義のテストが CI に載ることを求めるのは、`tools/test/` の結合テストだけである
- **テストの一時ファイルは、1 回の実行ごとに 1 つの置き場へ集め、途中で止められた実行の残りを次の実行が消す**。SIGKILL で止まると後始末が動かないので、終わりに消すだけでは溜まり続ける。置き場の名前に持ち主の PID と起動の時刻を入れ、持ち主が動いていない置き場だけを消すので、並行するほかの実行の物は消さない。vitest と e2e の共通の準備（`tools/test/support/temp-root.ts`）が行い、メモリの上（`/dev/shm`）の置き場も同じに扱う
- **`infra/` のテストの一時ファイルは、さらにテストのファイルごとに 1 つの置き場へ集めて消す**。CDK は、出力先を渡さない合成の結果を OS の一時ディレクトリに残す。大きいので、実行の終わりまで待たない。テストごとの後片付けは書き忘れるので、共通の準備（`infra/test/temp-dir.setup.ts`）が消す。合成のたびに約 22 MB を使うアセットの写しは、その中身を見るテストだけが作る
- **`develop` への push では全体の `ci` を流さず、1 日 3 回の定期と手動で流す**。測った 1 日では、`develop`・`main` への push の `ci` が 84 回・ジョブの時間の約 30% を占め、組織の同時に動けるジョブの上限（20）で Pull Request の `ci` を待たせていた。費用は掛からないが、待ちがマージを遅らせる。引き換えに、Pull Request どうしの組み合わせで壊れたことに気づくのが、最長で次の定期の回まで遅れる。リリースの Pull Request（`develop` から `main`）では全体の `ci` が流れるので、`main` へ入る前には必ず見つかる。漏れの検査は遅らせないよう、`leak-check-push` を `leak-check-push.yml` へ分けて push ごとに流す。先頭のコミットで全体の回が既に成功していれば、定期の回は最初のジョブだけで終える。採らなかった案: 定期の回をワークフローごと分ける案は、同じジョブを 2 か所に書くことになり、必須のチェックの名前の照合も 2 つのワークフローに割れる。失敗の知らせを NDF の `ndf supervisor` だけに任せる案は、`ndf supervisor` が動いていない間の失敗に気づけない。題を同じにして、どちらが先に起票しても 1 件にする
- **動いている実行を取り消すのは Pull Request だけにし、develop の定期・手動の実行は、まだ始まっていない古い実行だけを取り消す**。動いている定期・手動の実行を取り消すと、分けた e2e が取り消されてまとめのジョブが失敗にし、問題が無くてもデフォルトブランチの検査が落ちたと見える。一方、実行をコミットごとに全部流すと、1 本で約 21 ジョブの `ci` が組織の同時に動けるジョブの上限（20）に溜まり、Pull Request と版上げの `ci` が長く待つ。最も新しいコミットの検査はいつも動くので、落ちたことは見逃さない。どのマージが起こしたかは [develop の失敗を起こしたマージを探す](#develop-の失敗を起こしたマージを探す) で絞る。Pull Request は最新のコミットの結果だけが要るので、動いている古い実行も取り消す。採らなかった案: develop の push で、Pull Request で通した検査を省く案は、マージの重なりで壊れたことを見逃す。形が外れると、CI の定義のテストが落ちる
- **`main` を `develop` へ戻す Pull Request と `main` への push では、e2e を流さない**。`main` 宛ての Pull Request は最新の `main` に対して全体の `ci` が通らないとマージできない（`strict`）。戻す Pull Request が運ぶのはそこで確かめ済みの中身なので、もう一度流しても新しく分かることが無い。それでも同じコミットで `ci` が 2 回流れ、どちらかの e2e が揺れて落ちるか順番待ちになると、必須のチェック `e2e` が通らず、戻す Pull Request をマージできずに版上げが止まっていた。短い検査は、揺れが少なく戻す間の `develop` の進みとの組み合わせを安く確かめるので残す。引き換えに、戻す間に `develop` が進んで組み合わせで e2e が壊れたときは、`develop` の 1 日 3 回の定期の回で見つかる。ほかの Pull Request どうしの組み合わせと同じ扱いである。元のリポジトリを条件に入れるのは、フォークの `main` という名前の枝からの Pull Request で e2e を飛ばさないためである。採らなかった案: 戻す Pull Request の e2e を必須のチェックから外す案は、必須のチェックの集合が Pull Request ごとに変わり、NDF の宣言と照合できない。`main` への push だけ止めて戻す Pull Request では流す案は、PR の側の揺れで版上げが止まることが残る
- **e2e に関わらない変更だけの Pull Request では分けた e2e を動かさない**。e2e が読まないファイルだけなら、打っても結果は変わらず、同時に動けるジョブを 14 ふさぐだけである。e2e の外は `OUTSIDE_E2E` の表に挙げた置き場と `.md` だけにし、表に無い置き場のファイルが 1 つでもあれば打つ（決められない置き場は打つ側に倒す）。`apps/nd-runtime` は e2e が `src/main.ts` をパスで読むので、`src` などテストの外は e2e の外にしない。文書から作る生成物（ルートごとの操作の一覧など）は `apps/web/` の下にあるので、文書の表を変えれば e2e は動く。決められないときは、打たなくてよいかが分からないまま `e2e` を通さないよう失敗にする。採らなかった案: まとめのジョブを動かして判定の手順だけで通す形は、後の手順に条件が要り、「まとめのジョブの手順に条件を付けない」を崩す。変えたファイルで絞る外の Action（paths-filter など）は、git の差を読むだけで足りるので、依存を増やさないよう使わない
- **必須の検査がそろうまでを 5 分に保つ**。待ちが長いと、次の作業を始めてしまい、直しに戻る手間が増える
- **e2e を 14 に分ける**。少ないと、テストとスマートフォンの機種の枠が増えるたびに 1 つが時間切れ（15 分）に近づき、遅いランナーで取り消される。分けたジョブは件数でそろうが、所要はそろわない。遅い desktop の spec（同じテストが phone の 1.4 倍ほどかかる）が集まった 1 つが長くなるので、数を足しても最も遅いジョブは段々にしか縮まない。実行の記録からの見積もりでは、14 で最も遅いジョブが 7 分ほどになり、時間切れの半分ほどに収まる。16 では縮まない。1 つが時間切れの 3 分の 2 ほどを超えたら、数を足す。採らなかった案: 所要の記録で分ける作り（Playwright の `PWTEST_SHARD_WEIGHTS`）は公開の設定でない。1 つのジョブのワーカーを増やすと、手数の目標の待ち時間の測り方に負荷が混ざる。時間切れを延ばすと、遅くなったことに気づけない。表示の速さの e2e は 3 件なので、受け持たないジョブが出るが、Playwright は分ける前の件数で 0 件を判じるので落ちない。`check` は `e2e` より短いので分けない
- **スマートフォンの機種の枠は、崩れの検査だけを打つ**。持ち主がスマートフォンで見つけた崩れ（見出しの名前の省略など）は、幅を変えるだけの `phone` の枠の e2e をすべて通っていた。機種の枠で全部の spec を打つと、e2e の件数が 3 分の 1 増える。崩れはページごとの一律の検査で見つかるので、機種の枠ではそれだけを打つ。機種の幅（412 px）だけでは名前の省略が出ないので、同じ枠で 360 px の幅も見る
- **スクリーンショットの比べは、要約値で固定した Playwright のイメージの中だけで打つ**。手元の Debian と Playwright のイメージ（Ubuntu）では、同じページのスクリーンショットが 2〜3% の画素で違った。ランナーにブラウザーを入れる `e2e` で比べると、ランナーのイメージが変わるたびに差が出る。差の許しを広げると、帯の透けのような小さい崩れを見逃す。`e2e` 全体はイメージの中で打たない。表示の速さの e2e の測り方とブラウザーの入れ方が変わる
- **表示の速さの上限を見る e2e は、ほかの e2e の後に 1 件ずつ流す**。並べると、ほかのテストの負荷が測った時間に混ざる。設定を `playwright.speed.config.ts` に分け、分けたジョブが受け持つ。Playwright の project の依存で順を付けると、分けたジョブごとに依存の側を全件打つので、使わない
- **フロントの側の長い処理（ロングタスク）の上限は、経過時間でなく CPU を使った時間で見る**。経過時間は CPU の順番を待つ間も伸びるので、同じ機械でほかの実行が動くと、フロントが重くなっていなくても落ちる。測り方で負荷の影響を除くので、上限を緩めず、落ちたテストの自動の再試行もしない
- **漏れの検査の結合テストは、ジョブでなくファイルを分ける**。1 台の中で並列に動き、まとめのジョブが要らない。`isolate: false` は足さない。後片付けの登録が 2 つ目のファイルから効かず、一時の木が残る
- **「画面」の語は、使わない語にせず、ファイルごとの行数の上限で縛る**。「画面」は UI の全体・その中の 1 ページ・端末の物の画面のどれも指し、読む人が取り違える。UI の全体は「フロント」、1 ページは「ページ」と書く（言い換え方は [用語集のフロント](../glossary.md)）。ただし、物の画面・ほかの製品の画面・オーナーの言葉の引用・前の版が書く印（[フロントから送った文の印](machine-inputs.md#フロントから会話へ文を送る)）には残す。語を一律に禁じるとこれらが落ちるので、残すファイルを理由（`reasons` の名前）と行数の上限とともに `docs/nd-factory/screen-word.json` に並べ、増えた分だけを落とす。減った分は落とさないので、直すたびに上限を下げなくてよい
- **書き方の決まりをこの文書に置く**。AI への指示のファイルに細則を書くと、人が読む文書と 2 か所になる
- **`@types/node` の版を、動かす Node.js の版に合わせる**。型だけが新しいと、無い機能を使うコードが通る

必須の検査の設定は [運用の手順](../../operations/ci-checks.md) にある。
