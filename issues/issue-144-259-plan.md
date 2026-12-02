# 144・259: 主リポジトリを外す要求の拒みと、GitHub App を結ぶ流れ・プロジェクトを閉じる条件を、契約・設計書・画面へ反映する

受け入れ条件のハッシュ値: #144=92203ec472e8
受け入れ条件のハッシュ値: #259=b67505b1a49a

## 関連リンク

- 要求仕様: [issue-144-requirements.md](./issue-144-requirements.md)（正は [#144](https://github.com/devbasex/nd-factory/issues/144)）、[issue-259-requirements.md](./issue-259-requirements.md)（正は [#259](https://github.com/devbasex/nd-factory/issues/259)）。受け入れ条件は `<課題>:<番号>` で指す
- 設計書: [issue-144-design.md](./issue-144-design.md)（詳細設計は「どこを変えるか」に畳んである）、[issue-259-design.md](./issue-259-design.md)（詳細設計は [issue-259-design-detail.md](./issue-259-design-detail.md)）
- モード: `standard`（工程の入力）。課題が 2 つなので、実装計画を書く（省ける条件は課題 1 のとき）

## 修正対象

#144 は設計書の「どこを変えるか」の表、#259 は詳細設計書の「地図」と「設計の結果」の触るファイルから引き写す。行ごとの中身は、それぞれの文書の表が正である。API のサーバー側は #5 と #285 が実装するので、この計画では触らない。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/operations/projects.ts` | #144: `repositories.remove` の理由に `primary_repository`（409）を足す。#259: 3 つの GitHub 導入の操作の入力と結果、`projects.close` の理由 4 件と `unfinished_sprints` の注記 |
| `packages/contracts/src/settings.ts` | #259: 設定のファイルに `github_app`（`slug`・`client_id`）を足す |
| `packages/contracts/test/operations.test.ts`・`settings.test.ts` | 理由の一覧・見本・`human_only`・設定の形を縛る行を足す |
| `packages/contracts/generated/` | `npm run generate` で作り直す（手で直さない）。`reasons.json`・`openapi.json`・`operations.schema.json`・`routes.json`・`mcp-tools.json`・`input-fields.md`・`dummy/repositories.remove.json` |
| `docs/design/api.md`・`data.md`・`overview.md`・`screens.md`・`platform.md` | #144: 主を外す要求の 409 と判定の順、削除の条件、I1 の行、R8 の行。#259: 3 操作と `projects.close` の拒む条件、取引の行、画面の流れ、設定の項目 |
| `docs/operations/idp-and-apps.md`・`settings.md` | #259: GitHub App に登録する戻り先の URL と、設定のファイルの `github_app` の書き方 |
| `apps/web/src/github/return.ts`・`install-flow.ts` | #259: 新設。戻り先の値の検査と、導入を始める・戻る・結ぶ流れ |
| `apps/web/src/routes/route-table.ts`・`app/App.tsx` | #259: `/github/return` を戻り先に足し、処理を呼ぶ |
| `apps/web/src/screens/project-new.tsx`・`project-settings.tsx`・`dummy/dummy-client.ts` | #259: R10 の導入の部品、R8 の閉じる確認と 409 の表示、ダミーの応答 |
| `apps/web/src/i18n/ja.json`・`en.json` | #144 の理由 `primary_repository`、#259 の理由のコードと次にすることの文言 |
| `apps/web/test/`・`apps/web/e2e/settings.spec.ts` | 上の画面の振る舞いを縛るテスト |

## タスク分解

機能単位で分ける。契約・画面のタスクは `tdd-cycle` で進め、文書だけのタスクは設計書と読み合わせて確かめる。

### Task 1: 主リポジトリを外す要求の拒みを契約へ足す（#144）

- **対象ファイル:** `packages/contracts/src/operations/projects.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/dummy/repositories.remove.json`
- **変更内容:** `repositories.remove` の理由に `primary_repository`（409）を足し、見本の失敗のアイテムに主の形を足す。生成物は `npm run generate` で作り直す。入力と成功の結果の形は変えない
- **満たす受け入れ条件:** 144:3・144:9
- **進め方:** 先に一覧と見本の一致を縛るテストを足して落とす → 理由を足して通す → 整理。入力と成功の結果の形が変わらないことを `npm run generate:check` で確かめる

### Task 2: 主リポジトリを外す要求の拒みを設計書へ書く（#144）

- **対象ファイル:** `docs/design/api.md`、`docs/design/data.md`、`docs/design/overview.md`、`docs/design/screens.md`
- **変更内容:** 操作の表と判定の順（形 → 見えるか → 役割 → 主か）、サブと主が並ぶ要求の例、削除の条件（`primary = 偽`・`ALL_OLD`）と確定の時にも成り立つこと、I1 の「破れたときの扱い」とテスト設計の行、R8 の行を直す
- **満たす受け入れ条件:** 144:1・144:2・144:4・144:5・144:6・144:7・144:8・144:10
- **進め方:** テスト駆動を適用しない（文書だけ）。設計書の決定 1・2・4 と読み合わせ、`ndf records glossary render --check` で用語集の文書の食い違いを確かめる

### Task 3: 主を外せない理由の文言と、画面のテストを足す（#144）

- **対象ファイル:** `apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/project-settings.test.tsx`
- **変更内容:** 理由 `primary_repository` の文言を日本語と英語に足す。主の行に「外す」を出さないことを縛る既存のテストを確かめ、無ければ足す
- **満たす受け入れ条件:** 144:8
- **進め方:** 先に主の行のテストと文言の欠けを縛るテストを落とす → 文言を足して通す → 整理

### Task 4: 設定のファイルの `github_app` を足す（#259）

- **対象ファイル:** `packages/contracts/src/settings.ts`、`packages/contracts/test/settings.test.ts`
- **変更内容:** `githubAppSchema`（`slug`・`client_id`。任意の項目）を `settingsSchema` に足す。形の正規表現は `PREFIX_SHAPE` の隣に 1 か所だけ置く
- **満たす受け入れ条件:** 259:4
- **進め方:** 先に正常・省略・大文字や空の slug・知らない項目を縛るテストを落とす → 通す最小実装 → 整理

### Task 5: GitHub 導入の 3 操作と `projects.close` の理由を契約へ足す（#259）

- **対象ファイル:** `packages/contracts/src/operations/projects.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/routes.json`、`packages/contracts/generated/mcp-tools.json`、`packages/contracts/generated/input-fields.md`
- **変更内容:** `github_installations.authorize`・`verify` を `human(...)` で宣言し、`link` の入力と結果を設計書の形にする。`state`・`code` は秘密の入力にする。`projects.close` の理由に 409 を 4 件足し、`unfinished_sprints` の注記を直す。3 操作とも `human_only` を立てる。生成物は `npm run generate` で作り直す
- **満たす受け入れ条件:** 259:1・259:2・259:3・259:5・259:13
- **進め方:** 先に入力と結果の形・理由の一覧・ほかのチームを表すコードが無いこと・`human_only` を縛るテストを落とす → 通す → 整理

### Task 6: GitHub App の流れと閉じる条件を設計書と手順書へ書く（#259）

- **対象ファイル:** `docs/design/api.md`、`docs/design/data.md`、`docs/design/screens.md`、`docs/design/platform.md`、`docs/operations/idp-and-apps.md`、`docs/operations/settings.md`
- **変更内容:** 3 操作の入力と結果・理由のコード、`projects.close` の拒む条件、取引の行と `running_sprints`、R10・R8 の動き（`docs/design/screens.md` の、GitHub App を入れた後の戻りを R10 で受けると書いた箇条の直しを含む）、token の扱いと得方、設定のファイルの `github_app`、GitHub App に登録する戻り先の URL を書く
- **満たす受け入れ条件:** 259:1・259:2・259:3・259:4・259:5・259:6・259:14・259:16・259:17・259:19
- **進め方:** テスト駆動を適用しない（文書だけ）。設計書の決定 1〜7 と読み合わせ、契約（Task 5）と食い違わないことを確かめる

### Task 7: 戻り先の処理を画面へ足す（#259）

- **対象ファイル:** `apps/web/src/github/return.ts`、`apps/web/src/github/install-flow.ts`、`apps/web/src/routes/route-table.ts`、`apps/web/test/route-table.test.ts`、`apps/web/test/github-return.test.ts`、`apps/web/src/app/App.tsx`
- **変更内容:** `isGithubInstallUrl`・`rememberInstall`・`readGithubReturn`・`startInstall`・`finishReturn` を新設し、`matchReturn` に `/github/return` を足し、`App.tsx` から戻り先の処理を呼ぶ。`code`・`state` は履歴から消し、端末の保存先へ書かない
- **満たす受け入れ条件:** 259:8・259:14・259:18
- **進め方:** 先に詳細設計書の「単体テストの観点」の表を `github-return.test.ts` と `route-table.test.ts` に写して落とす → 通す最小実装 → 整理

### Task 8: R10 の導入の部品と R8 の閉じる確認を作る（#259）

- **対象ファイル:** `apps/web/src/screens/project-new.tsx`、`apps/web/src/screens/project-settings.tsx`、`apps/web/src/dummy/dummy-client.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/project-settings.test.tsx`、`apps/web/test/screens.test.tsx`、`apps/web/e2e/settings.spec.ts`
- **変更内容:** R10 に「GitHub App を入れる」と、戻った後に許すリポジトリを選んで `link` を呼ぶ部品を足す（持ち主だけ。`github_app_not_configured` のときは案内）。R8 の「閉じる」は動いているスプリントがあれば押せなくし、4 つの 409 の理由と次にすることを出して R8 に残す。ダミーのクライアントと日本語・英語の文言を足す
- **満たす受け入れ条件:** 259:7・259:9・259:10・259:11・259:12・259:15
- **進め方:** 先に画面のテスト（移り先・失敗時に一覧を変えない・409 で R8 に残る・メンバーに出さない・両言語の文言）を落とす → 通す最小実装 → 整理。`npm run check` と既存の e2e の spec が通ることを確かめる

## レビューの単位

（`ndf plan units render` が単位のファイルから表を作る。手で書かない）

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 主リポジトリを外す要求の拒み | Task 1・2・3 | 144:1・144:2・144:3・144:4・144:5・144:6・144:7・144:8・144:9・144:10 | 220 | 1 | 無し | 1 |  |
| GitHub App の契約と設定 | Task 4・5 | 259:1・259:2・259:3・259:4・259:5・259:13 | 250 | 2 | 主リポジトリを外す要求の拒み（同じ projects.ts・operations.test.ts・generated を触り、生成物が衝突するため #144 を先に入れる） | 2 |  |
| GitHub App の設計書と手順書 | Task 6 | 259:1・259:2・259:3・259:4・259:5・259:6・259:14・259:16・259:17・259:19 | 200 | 3 | GitHub App の契約と設定（文書の形が契約と食い違わないことを確かめながら書く）、主リポジトリを外す要求の拒み（同じ api.md・data.md・screens.md を触る） | 3 |  |
| GitHub App の戻り先の処理 | Task 7 | 259:8・259:14・259:18 | 250 | 3 | GitHub App の契約と設定（戻り先の処理が契約の 3 操作の型を使う） | 4 |  |
| R10 の導入と R8 の閉じる確認 | Task 8 | 259:7・259:9・259:10・259:11・259:12・259:15 | 300 | 4 | GitHub App の戻り先の処理（画面の部品が戻り先の処理の関数を呼ぶ）、主リポジトリを外す要求の拒み（同じ i18n と project-settings.test.tsx を触る） | 5 |  |

## 並列と直列

（同じく `render` が作る）

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 主リポジトリを外す要求の拒み | 主リポジトリを外す要求の拒み: 無し | 無し |
| 2 | GitHub App の契約と設定 | GitHub App の契約と設定: 無し | 主リポジトリを外す要求の拒み → GitHub App の契約と設定: 同じ projects.ts・operations.test.ts・generated を触り、生成物が衝突するため #144 を先に入れる |
| 3 | GitHub App の設計書と手順書、GitHub App の戻り先の処理 | GitHub App の設計書と手順書: GitHub App の戻り先の処理、R10 の導入と R8 の閉じる確認<br>GitHub App の戻り先の処理: GitHub App の設計書と手順書 | GitHub App の契約と設定 → GitHub App の設計書と手順書: 文書の形が契約と食い違わないことを確かめながら書く<br>主リポジトリを外す要求の拒み → GitHub App の設計書と手順書: 同じ api.md・data.md・screens.md を触る<br>GitHub App の契約と設定 → GitHub App の戻り先の処理: 戻り先の処理が契約の 3 操作の型を使う |
| 4 | R10 の導入と R8 の閉じる確認 | R10 の導入と R8 の閉じる確認: GitHub App の設計書と手順書 | GitHub App の戻り先の処理 → R10 の導入と R8 の閉じる確認: 画面の部品が戻り先の処理の関数を呼ぶ<br>主リポジトリを外す要求の拒み → R10 の導入と R8 の閉じる確認: 同じ i18n と project-settings.test.tsx を触る |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触るコードは契約の宣言の追加と画面の部品の追加が中心で、既存の構造を先に直す必要がある箇所が無い。`packages/contracts/src/operations/projects.ts` に #144 と #259 の変更が重なるが、操作ごとの宣言で、単位を分けて順に入れれば衝突しない |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `apps/web/src/i18n/ja.json`・`en.json` と `packages/contracts/src/operations/projects.ts` | 3 つの単位が同じファイルへ理由や文言を足すので、並びや命名のばらつきが出たら単位をまたいで揃える候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| #144 と #259 が `projects.ts`・`operations.test.ts`・`generated/`・`docs/design/api.md` などの同じファイルを触り、生成物が衝突する | #144 の単位を先にマージし、#259 の単位は依存で後に流す。生成物は各単位の最後に `npm run generate` で作り直す |
| 戻り先の処理が秘密（`code`・`state`）を履歴や保存先に残す | Task 7 のテストで、履歴・`localStorage`・IndexedDB・Cache Storage を見て縛る |
| API のサーバー側が未実装で、契約と文書だけが先に入る | #5・#285 が実装する範囲を、設計書の「未確認のまま残ること」に残したまま、この計画では契約・文書・画面だけを完了にする |

## 完了の定義

- [ ] 受け入れ条件（144:1〜10・259:1〜19）をすべて満たし、条件ごとに検証手段と結果が対応している
- [ ] `npm run check` が通り、`npm run e2e` の R8・R10 に関わる既存の spec が通る
