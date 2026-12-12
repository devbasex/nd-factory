# 漏れの検査: 当たりを commit の時点の手元で止める仕組みの実装計画（#474）

受け入れ条件のハッシュ値: #474=4a7114e3b9ba

## 関連リンク

- 要求仕様: [requirements.md](./requirements.md)
- 設計書: [design.md](./design.md)。ファイルと関数の粒度は詳細設計書 [design-detail.md](./design-detail.md)
- モード: standard（公開インタフェースに当たる `git commit` の結果が変わり、触るファイルが 8 件あるため、設計書も実装計画も省けない）

## 修正対象

詳細設計書の「モジュールマップ」から引き写した。関数の仕様は詳細設計書の各セクションにある。

| ファイル | 変える中身 |
| --- | --- |
| `.githooks/pre-commit` | 新設。フックの起点。`chain_target`・`is_self`・`main` |
| `tools/checks/staged-leak-scan.sh` | 新設。手元の検査の本体。`list_targets`・`check_tools`・`gitleaks_hint`・`python_hint`・`pinned_version`・`warn_version`・`export_targets`・`export_rule`・`run_scans`・`cleanup`・`main` |
| `tools/checks/src/hooks-path.ts` | 新設。フックの設定のスクリプト。`runGit`・`readHooksState`・`decideHooksAction`・`applyHooksAction`・`mainHooksPath` |
| `package.json` | `scripts.prepare` に `node tools/checks/src/hooks-path.ts` を足す |
| `tools/test/hooks-path.test.ts` | 新設。フックの設定のスクリプトの単体テスト |
| `tools/test/leak-scan-staged.integration.test.ts` | 新設。一時のリポジトリで `git commit` を打つ結合のテスト |
| `docs/specifications/leak-check.md` | 手元の検査の構成要素と振る舞いを足す |
| `docs/operations/ci-checks.md` | 手元の検査に要る道具と、commit が止まったときの扱いを足す |

## タスク分解

分け方と順番の理由: 最初に「当たりがあれば commit が止まり、無ければ通る」という場面を、起点から本体まで通しで動かす（Task 1）。この場面が受け入れ条件の中心で、ほかのタスクはこの経路の上に積むためである。機能追加なので、今の振る舞いを縛る退行テストは既存の漏れの検査の結合のテストをそのまま使い、Task 1 の中で変えずに通ることを確かめる（受け入れ条件 12）。続く Task 2 は本体の止める条件を、Task 3 は起点のつなぎを足す。どちらも Task 1 の起点と本体を前提にする。Task 4 のフックの設定は、起点が無いと設定しても何も動かないので後に置く。設定が入った clone 先では、手元に gitleaks の無い AI の commit が止まるので（設計書の「影響と危険」）、設定を入れるのを検査の中身がそろった後にする理由もある。文書（Task 5）は振る舞いが決まった後に書く。

結合のテストのファイルは Task 1〜4 が同じものに足していくので、タスクは 1 本の直列になる。

### Task 1: ステージした内容に当たりがあれば commit を止める

- **対象ファイル:** `.githooks/pre-commit`、`tools/checks/staged-leak-scan.sh`、`tools/test/leak-scan-staged.integration.test.ts`
- **変更内容:** 起点の `main` は、本体を起動してその終了コードを返す最小の形で作る（つなぐ先は Task 3 で足す）。本体は `list_targets`・`export_targets`・`export_rule`・`run_scans`・`cleanup`・`main` を作る。結合のテストは一時のリポジトリに `git config core.hooksPath .githooks` を手で置いて `git commit` を打つ（設定のスクリプトは Task 4 で作る）
- **満たす受け入れ条件:** 1、2、7、9、12
- **進め方:** 結合のテストで、受け入れ条件 1 の当たりの commit が止まらないこと（今は落ちる）を先に書き、通す最小の実装を足し、整理する。7 と 9 も同じ順で足す。最後に既存の漏れの検査の結合のテスト（`tools/test/leak-scan*.integration.test.ts`）を変えずに打ち、通ることを確かめる

### Task 2: 道具が足りない・探し終えられないときに止め、削除だけなら通す

- **対象ファイル:** `tools/checks/staged-leak-scan.sh`、`tools/test/leak-scan-staged.integration.test.ts`
- **変更内容:** 本体に `check_tools`・`gitleaks_hint`・`python_hint`・`pinned_version`・`warn_version` を足し、`main` に、対象が空なら道具を調べずに 0 で終える分岐と、`leak-scan.sh` の 1 と 2 で止める分岐を足す
- **満たす受け入れ条件:** 5、6、8
- **進め方:** `PATH` から gitleaks を外した commit が止まらないこと（今は落ちる）を先に書き、通す最小の実装を足し、整理する。6 と 8 も同じ順で足す

### Task 3: 前から使っていた pre-commit をつないで両方の結果で止める

- **対象ファイル:** `.githooks/pre-commit`、`tools/test/leak-scan-staged.integration.test.ts`
- **変更内容:** 起点に `chain_target`・`is_self` を足し、`main` をつなぐ先と本体の両方を起動して両方の結果で止める形にする。`LEAKCHECK_IN_CHAIN` で自分を呼び続けないようにする
- **満たす受け入れ条件:** 11
- **進め方:** 設計書のテスト設計の「11（前からの pre-commit とのつなぎ）」の (1)〜(7) を、1 つずつ落ちるテストから書いて通す

### Task 4: `npm ci` でフックの設定を入れる

- **対象ファイル:** `tools/checks/src/hooks-path.ts`、`package.json`、`tools/test/hooks-path.test.ts`、`tools/test/leak-scan-staged.integration.test.ts`
- **変更内容:** フックの設定のスクリプトの 5 つの関数を作り、`package.json` の `scripts.prepare` から起動する。結合のテストに、スクリプトを打った一時のリポジトリの根と、その後に作った worktree の両方で受け入れ条件 1 と 2 が成り立つことを足す
- **満たす受け入れ条件:** 3、10、11
- **進め方:** 単体テストで `decideHooksAction` の 6 行の判定から先に書き、`readHooksState`・`applyHooksAction`・`mainHooksPath` の順に、落ちるテスト → 実装 → 整理で足す。続けて結合のテストで worktree の場合を足す。`npm ci` そのもの（clone 先の根・新しい worktree・git の無い場所）は、マージの前の手動の確認で見る。GitHub Actions の `npm ci` は、実装の Pull Request の CI で見る

### Task 5: 確定仕様と運用の手順に手元の検査を書く

- **対象ファイル:** `docs/specifications/leak-check.md`、`docs/operations/ci-checks.md`
- **変更内容:** 詳細設計書の「文書の更新」の表のとおりに足す
- **満たす受け入れ条件:** 無し（Task 1〜4 で満たした振る舞いを文書にする）
- **進め方:** 文書だけなのでテスト駆動にしない。Task 1〜4 の実装と出力の文言を見て書き、参照の検査（`npm run check` の中のリンクの検査）を通す

## レビューの単位

分け方の理由: 5 つのタスクを合わせた見込みは約 1,360 行で、1 単位の上限の 1,000 行を超える。そこで、タスクの依存の向きに沿って 1 タスクを 1 単位にした。どの単位も、終えた時点で結合のテストが通り、それまでの振る舞いを壊さない。Task 4 は見込みが約 420 行で目安の 400 行を少し超えるが、設定のスクリプトとその単体テストは片方だけでは読めないので分けない。数える行は追加と削除の和で、`issues/474/` の下の文書は数えない。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 手元の検査の経路 | Task 1 | 474:1・474:2・474:7・474:9・474:12 | 360 | 1 | 無し | 1 |  |
| 止める条件 | Task 2 | 474:5・474:6・474:8 | 280 | 2 | 手元の検査の経路（本体の main と結合のテストを Task 1 が作る） | 2 |  |
| 前からの pre-commit のつなぎ | Task 3 | 474:11 | 220 | 3 | 止める条件（同じ結合のテストのファイルに足すので、止める条件の単位の後にする） | 3 |  |
| フックの設定 | Task 4 | 474:3・474:10・474:11 | 420 | 4 | 前からの pre-commit のつなぎ（同じ結合のテストのファイルに足し、設定を入れるのは検査の中身がそろった後にする） | 4 |  |
| 文書 | Task 5 | 無し | 90 | 5 | フックの設定（すべての振る舞いと出力の文言が決まった後に書く） | 5 |  |

単位の外: #474:4（マージ前、スプリントの完了判定）

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 手元の検査の経路 | 手元の検査の経路: 無し | 無し |
| 2 | 止める条件 | 止める条件: 無し | 手元の検査の経路 → 止める条件: 本体の main と結合のテストを Task 1 が作る |
| 3 | 前からの pre-commit のつなぎ | 前からの pre-commit のつなぎ: 無し | 止める条件 → 前からの pre-commit のつなぎ: 同じ結合のテストのファイルに足すので、止める条件の単位の後にする |
| 4 | フックの設定 | フックの設定: 無し | 前からの pre-commit のつなぎ → フックの設定: 同じ結合のテストのファイルに足し、設定を入れるのは検査の中身がそろった後にする |
| 5 | 文書 | 文書: 無し | フックの設定 → 文書: すべての振る舞いと出力の文言が決まった後に書く |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のファイルは 3 つ（`package.json` 48 行、`docs/specifications/leak-check.md` 432 行、`docs/operations/ci-checks.md` 928 行）で、どれもコードの構造を持たない。同じファイルを触るタスクの割合は、結合のテストのファイルが 5 つのうち 4 つ（80%）だが、新設のファイルなので整える先の構造が無い。既存の漏れの検査の結合のテストは 5 ファイル（`tools/test/leak-scan*.integration.test.ts`）あり、受け入れ条件 4 で検査の本体を変えないので、そのまま退行テストに使える |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | 結合のテストの一時のリポジトリの準備と、`tools/test/support/leak-scan.ts`・`tools/test/support/temp-tree.ts` の重複。`staged-leak-scan.sh` の中で Task 1 と Task 2 が足した `main` の分岐 | 4 つの単位が同じ結合のテストに準備の処理を足していくので、単位をまたいだ重複が出やすい。`tools/checks/export-tree.sh` と書き出しの処理は似るが、受け入れ条件 4 で変えられないので候補にしない |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| この作業環境（Linux の aarch64）に gitleaks が無く、`install-gitleaks.sh` も aarch64 では使えない。結合のテストは gitleaks が無いと `requireBinary` で失敗する | 実装の前に、gitleaks 8.30.1（Linux の arm64 版）と隣の `gitleaks.default.toml` を作業場所の外に置いて `PATH` に足す。誰がいつ入れるかは設計書の「人へ残す判断」にあり、決まっていなければ Task 1 を始める前に止めて判断を求める |
| Task 4 をマージした後に作業場所で `npm ci` を打つと、clone 先と共有の `.git/config` に `core.hooksPath` が入り、gitleaks の無い作業場所の commit が止まる | 上の gitleaks を `PATH` に足してから Task 4 を流す。Task 4 の手動の確認は、一時の clone 先で行う |
| 同じ時期に `package.json` の `scripts` を直す別の変更と、行が衝突する | 衝突は行の追加だけなので、マージのときに両方を残す |

## 切り戻し手順

- 単位ごとに revert で戻せる。Task 4 を戻した後も、すでに `npm ci` を打った clone 先には `core.hooksPath=.githooks` が残る。`.githooks` が無くなれば git はフックを起動しないので commit は通るが、設定を消すには `git config --unset core.hooksPath` を打つ

## 完了の定義

- [ ] 受け入れ条件（1〜12）をすべて満たし、条件ごとに確かめ方と結果が対応している
- [ ] 範囲テスト（`tools/test/hooks-path.test.ts`・`tools/test/leak-scan*.integration.test.ts`）と `npm run check` が通る
- [ ] マージの前の手動の確認（clone 先の根・新しい worktree・git の無い場所での `npm ci`）の結果を記録した
- [ ] 実装の Pull Request の差分に、受け入れ条件 4 の 8 件が出ない
