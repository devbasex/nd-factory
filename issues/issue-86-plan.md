# 86: GitHub のサインイン: GitHub と利用者プールの間に OIDC の仲介を置き、GitHub でサインインしてログインをつなげるようにする

受け入れ条件のハッシュ値: #86=2d3dc552aa74

## 関連リンク

- 要求仕様: [issue-86-requirements.md](./issue-86-requirements.md)（元の課題は [#86](https://github.com/devbasex/nd-factory/issues/86)）。受け入れ条件は番号で指す
- 設計書: [issue-86-design.md](./issue-86-design.md)。詳細設計書は [issue-86-design-detail.md](./issue-86-design-detail.md)（新設する関数 26・シグネチャを変える関数 1）
- モード: `standard`（工程の入力）。公開インタフェース（新しい HTTP の端点）に触れ、触るファイルが 4 を超えるので、実装計画を省く条件を外れる

## 修正対象

詳細設計書の「地図」と、設計書の「設計の結果」の触るファイルから写す。関数ごとの中身は詳細設計書が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/settings.ts` | `login.github`（`client_id`・`signing_keys`・`active_signing_key`）の形と、枠の名前の検証を足す |
| `packages/contracts/schema/settings.schema.json`・`infra/settings.example.json` | `npm run generate` で作り直す（生成物） |
| `packages/contracts/src/rows/users.ts` | 使った認可コードの印の行（`githubCodeRow`・`githubCodeCodec`・`githubCodeKey`・`GITHUB_CODE_KEEP_MS`）を足す |
| `packages/contracts/src/tables.ts` | `db-users` の行の種類に `github_code` を足す |
| `packages/contracts/test/fixtures/rows.ts` | 印の行の見本を 1 行足す |
| `apps/api/src/modules/github-idp/`（新設） | `config.ts`・`ports.ts`・`http.ts`・`index.ts`・`authorize.ts`・`token.ts`・`userinfo.ts`・`keys.ts`・`id-token.ts`・`github-client.ts`・`kms-signer.ts`・`code-marks.ts` |
| `apps/api/src/entries/github-idp-fn.ts`（新設） | `defaultGithubIdpDeps`・`handler` |
| `apps/api/package.json`・`package-lock.json` | `@aws-sdk/client-kms` を足す |
| `infra/lib/naming.ts` | `appResourceNames` に `githubSecret`・`githubIdpFunction` を足し、`idpResponseUrl` を新設し、`googleRedirectUri` をそれを呼ぶ形にする |
| `infra/lib/app-stack.ts` | コンストラクター・`addLogin`（シグネチャを変える）・`addGithubIdp`（新設）・`throttleRoutes`（新設） |
| `infra/setup/missing-settings.ts` | `checkGithubClientId` を新設し、`MISSING_CHECKS` に 1 行足す |
| テスト | `apps/api/test/github-idp.test.ts`（新設）・`packages/contracts/test/settings.test.ts`・`packages/contracts/test/rows.test.ts`・`infra/test/app-stack-login.test.ts`・`infra/test/naming.test.ts`・`infra/test/missing-settings.test.ts` |
| 全体の設計と運用の文書 | `docs/design/platform.md`・`docs/design/data.md`・`docs/design/detail.md`・`docs/design/api.md`・`docs/design/overview.md`・`docs/operations/idp-and-apps.md`・`docs/operations/settings.md` |

`packages/contracts/test/rows.test.ts` は設計書の「設計の結果」の表に無いが、詳細設計書の「使った認可コードの印の行」の単体テストの観点がこのファイルの見本の照合を使うので足す（Task 3）。

## タスク分解

変更の種類は機能追加なので、Task 1 で今の Google だけの合成と認証を縛るテストを先に置く。その後は、コントラクトと共有の部品（設定の形・印の行）→ 仲介の処理の土台 → 端点 → 口の中身と入口 → スタック → 設置の手順と全体の設計、の順に進める。仲介の処理の 5 つの端点は、振り分け（`index.ts`）と単体テストのファイル（`apps/api/test/github-idp.test.ts`）を共有するので、端点のタスクは 1 つずつ順に足す。

### Task 1: 今の Google だけの合成と認証を縛る退行テストを足す

- **対象ファイル:** `infra/test/app-stack-login.test.ts`
- **変更内容:** `login.github` の無い今の設定で合成すると、IdP が Google だけで、秘密の値の入れ物 `github-oauth`・KMS の鍵・仲介の関数・`/idp/github/` の経路が無いことを照合するテストを足す（設計書の「テスト設計」の 18 の行の前半）。`packages/core/test/auth.test.ts` は変えず、今のまま通ることを確かめる
- **満たす受け入れ条件:** 18・19
- **進め方:** 今の振る舞いを縛るテストなので、書いた時点で通ることを確かめる（失敗するテストから始めない）。照合する資源を一時的に足すように壊すと落ちることを一度確かめる

### Task 2: 設定の形に `login.github` を足す

- **対象ファイル:** `packages/contracts/src/settings.ts`、`packages/contracts/test/settings.test.ts`、`packages/contracts/schema/settings.schema.json`、`infra/settings.example.json`
- **変更内容:** 詳細設計書の「設定の形」のとおり。`SIGNING_KEY_SHAPE` を 1 か所に置き、枠の数・重なり・`active_signing_key` の所属を `refine` で照合する。`npm run generate` で生成物を作り直す
- **満たす受け入れ条件:** 4・18
- **進め方:** 失敗するテスト（詳細設計書の「設定の形」の単体テストの観点の行ごと）→ 通す最小実装 → 整理

### Task 3: 使った認可コードの印の行を足す

- **対象ファイル:** `packages/contracts/src/rows/users.ts`、`packages/contracts/src/tables.ts`、`packages/contracts/test/fixtures/rows.ts`、`packages/contracts/test/rows.test.ts`
- **変更内容:** 詳細設計書の「使った認可コードの印の行」のとおり。行の形と読み書きの部品は `sessionRevocationCodec` と同じ形にし、`tables.ts` の `users` の表に `github_code` を足す
- **満たす受け入れ条件:** 15
- **進め方:** 失敗するテスト（鍵が `GHCODE#<要約>` と `GHCODE`、見本の行が形を通る、`code_sha256` の形の違いを拒む）→ 通す最小実装 → 整理

### Task 4: 仲介の処理の土台（設定・口・HTTP の部品・振り分けと発見の文書）を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/config.ts`、`ports.ts`、`http.ts`、`index.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** 詳細設計書の「GitHub のサインインの仲介の処理」のうち、`readGithubIdpConfig`・`readParams`・`jsonResponse`・`redirectResponse`・`createGithubIdpHandler`・`discoveryDocument` と、`ports.ts` の型。振り分けは発見の文書の経路だけを持ち、残りの 4 つの経路は Task 5〜8 が足す。要求ごとのログは端点の名前・結果の種類・状態・時間だけを書く
- **満たす受け入れ条件:** 17
- **進め方:** 失敗するテスト（設定が `null` で 503・知らない経路で 404・端点が投げて 503・どの応答も `no-store`・ログに要求の値が出ない）→ 通す最小実装 → 整理

### Task 5: 認可の端点を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/authorize.ts`、`apps/api/src/modules/github-idp/index.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** `authorizeEndpoint`・`githubPromptOf` を作り、振り分けに `GET /idp/github/authorize` を足す。`client_id` と `redirect_uri` を `response_type` より先に照合する（詳細設計書の「処理の手順」）
- **満たす受け入れ条件:** 5・14
- **進め方:** 失敗するテスト（戻り先の違い・前方一致・末尾の `/` の違い・`client_id` の違いで 400 と `Location` 無し、`prompt` の写し方）→ 通す最小実装 → 整理

### Task 6: userInfo の端点を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/userinfo.ts`、`apps/api/src/modules/github-idp/index.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** `userinfoEndpoint`・`bearerTokenOf` を作り、振り分けに `GET /idp/github/userinfo` を足す。GitHub の口は差し替えで試す
- **満たす受け入れ条件:** 3・11
- **進め方:** 失敗するテスト（`sub` が数値の ID の 10 進、主のアドレスが未検証なら `email_verified: false`、主のアドレスが無いか 403 なら `sub` だけ、token が無いか GitHub が 401 なら 401 と `WWW-Authenticate`）→ 通す最小実装 → 整理

### Task 7: 公開鍵の端点と ID token の署名を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/keys.ts`、`apps/api/src/modules/github-idp/id-token.ts`、`apps/api/src/modules/github-idp/index.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** `publicJwkOf`・`jwksEndpoint`・`signIdToken` を作り、振り分けに `GET /idp/github/jwks` を足す。署名の口は、テストの中で作った RSA の鍵で差し替える
- **満たす受け入れ条件:** 4
- **進め方:** 失敗するテスト（枠の数だけ JWK を返し `kid` が一致する、ID token の頭の `kid` と本文の 5 つの値、公開鍵で検証できる、`exp` が `iat` + 300）→ 通す最小実装 → 整理

### Task 8: token の端点を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/token.ts`、`apps/api/src/modules/github-idp/index.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** `tokenEndpoint`・`tokenErrorOf` を作り、振り分けに `POST /idp/github/token` を足す。照合は詳細設計書の「処理の手順」の 8 つの順に行い、印の行は GitHub との交換に成功した後にだけ書く
- **満たす受け入れ条件:** 2・11・15
- **進め方:** 失敗するテスト（照合の順の表の行ごと、2 回目の交換で `invalid_grant`、GitHub が拒むか届かないときに印の口が呼ばれない、どの失敗の本文にも `id_token` が無い、`sub` が `login` を含まない）→ 通す最小実装 → 整理

### Task 9: 口の中身（GitHub の呼び出し・KMS の署名・印の書き込み）を作る

- **対象ファイル:** `apps/api/src/modules/github-idp/github-client.ts`、`apps/api/src/modules/github-idp/kms-signer.ts`、`apps/api/src/modules/github-idp/code-marks.ts`、`apps/api/test/github-idp.test.ts`
- **変更内容:** `createGithubClient`・`createKmsSigner`・`createCodeMarks`・`codeDigestOf` を作る。GitHub の応答の写しは詳細設計書の「処理の手順」の表のとおりにし、交換の 200 と `error` を成功にしない
- **満たす受け入れ条件:** 15・17
- **進め方:** 失敗するテスト（写しの表の行ごと、同じ枠の 2 回目の `publicKey` は KMS を呼ばない、失敗した読みの後は呼び直す、印の行の鍵と `expire_at`、条件の外れで `already_used`）→ 通す最小実装 → 整理

### Task 10: 仲介の関数の入口を作る

- **対象ファイル:** `apps/api/src/entries/github-idp-fn.ts`、`apps/api/package.json`、`package-lock.json`、`apps/api/test/github-idp.test.ts`
- **変更内容:** 詳細設計書の「仲介の関数の入口」のとおり。`@aws-sdk/client-kms` をほかの SDK と同じ版で足す。秘密の値の置き場を読むクライアントを作らない
- **満たす受け入れ条件:** 17
- **進め方:** 失敗するテスト（環境変数がそろえば `config` が `null` でない、欠ければ組んだ処理が 503 を返す）→ 通す最小実装 → 整理

### Task 11: アプリのスタックに GitHub の IdP と仲介を合成する

- **対象ファイル:** `infra/lib/naming.ts`、`infra/lib/app-stack.ts`、`infra/test/app-stack-login.test.ts`、`infra/test/naming.test.ts`
- **変更内容:** 詳細設計書の「アプリのスタック」のとおり。`addLogin` は `login` の設定を受け、`addGithubIdp` は枠ごとの KMS の鍵・仲介の関数・5 つの経路・IdP `github` を作り、`throttleRoutes` は既定のステージの `routeSettings` へ経路ごとのスロットルを書く
- **満たす受け入れ条件:** 4・17・18・19・22
- **進め方:** 失敗するテスト（詳細設計書の「アプリのスタック」の単体テストの観点の行ごと）→ 通す最小実装 → 整理。Task 1 のテストが通り続けることを確かめる

### Task 12: 足りない設定の一覧に GitHub の OAuth App の行を足す

- **対象ファイル:** `infra/setup/missing-settings.ts`、`infra/test/missing-settings.test.ts`
- **変更内容:** 詳細設計書の「足りない設定の一覧」のとおり。示す手順は Task 13 で書く `docs/operations/idp-and-apps.md` の GitHub の節を指す
- **満たす受け入れ条件:** 18
- **進め方:** 失敗するテスト（`login.github` があり `client_id` が無いと 1 行、戻り先の URL と秘密の入れ物の名前を含む。`login.github` が無いか `client_id` があれば 0 行）→ 通す最小実装 → 整理

### Task 13: 全体の設計と運用の文書に GitHub のサインインの仲介を書く

- **対象ファイル:** `docs/design/platform.md`、`docs/design/data.md`、`docs/design/detail.md`、`docs/design/api.md`、`docs/design/overview.md`、`docs/operations/idp-and-apps.md`、`docs/operations/settings.md`
- **変更内容:** 設計書の「テスト設計」の 1〜9 の行のとおり。仲介の受け持ち・主体・メールアドレスの出所・鍵と差し替えの手順・選び直しの条件・未確認の行の置き換え・採らなかった案・費用・未決の行の置き換えを書く。運用の文書には、GitHub の OAuth App の作り方（戻り先は利用者プールの戻り先）・client secret を入れる先・鍵の差し替えの 3 回の反映を書く
- **満たす受け入れ条件:** 1・2・3・4・5・6・7・8・9・22
- **進め方:** 文書の変更なのでテスト駆動を適用しない。条件 1〜9 の各項目が差分にあることを読んで確かめ、`npm run check` の参照の検査を通す

## レビューの単位

1 つの課題で見込みが約 2,500 行あり、上限の 1,000 行を超えるので、タスクの依存の向きで 8 つの単位に分ける。コントラクトと退行テスト → 仲介の土台 → 端点 → 口の中身 → 入口とスタック → 設置の手順と全体の設計、の順である。仲介の端点の単位は振り分け（`index.ts`）と単体テストのファイルを共有するので直列に流れる。見込みの行数は追加と削除の和で、生成物の `packages/contracts/schema/settings.schema.json`・`infra/settings.example.json` とロックファイルの `package-lock.json` は数えない（例: `git diff --shortstat <ベース>...HEAD -- . ':(exclude)package-lock.json' ':(exclude)packages/contracts/schema/settings.schema.json' ':(exclude)infra/settings.example.json'`）。

受け入れ条件 10・12・13 は、#4 の実装（サインインの画面と自分の設定の画面）を検証環境へ反映した後に手で確かめ、11 の検証環境での確かめと 16 は、この課題の反映の後に手で確かめる（設計書の「影響と危険」）。20・21 は、設計書の決定 1 で GitHub を外す案を採らないので当てない。

単位の外: #86:10（リリース後、リリース後テスト）
単位の外: #86:12（リリース後、リリース後テスト）
単位の外: #86:13（リリース後、リリース後テスト）
単位の外: #86:16（リリース後、リリース後テスト）
単位の外: #86:20（マージ前、設計承認ゲート）
単位の外: #86:21（マージ前、設計承認ゲート）

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| コントラクトと退行テスト | Task 1・2・3 | 86:4・86:15・86:18・86:19 | 220 | 1 | 無し | 1 |  |
| 仲介の処理の土台 | Task 4 | 86:17 | 340 | 1 | 無し | 2 |  |
| 認可と userInfo の端点 | Task 5・6 | 86:3・86:5・86:11・86:14 | 300 | 2 | 仲介の処理の土台（振り分けと口の型と HTTP の部品を使い、振り分けと単体テストのファイルに経路を足す） | 3 |  |
| ID token の署名 | Task 7 | 86:4 | 200 | 3 | 認可と userInfo の端点（振り分けと単体テストのファイルを同じく書き足すので、前の端点の後に足す） | 4 |  |
| token の端点 | Task 8 | 86:2・86:11・86:15 | 330 | 4 | ID token の署名（token の端点が signIdToken で ID token に署名する） | 5 |  |
| 口の中身 | Task 9 | 86:15・86:17 | 390 | 5 | token の端点（口の中身の単体テストを同じファイルに足し、写しの結果を token の端点の誤りの写しとそろえる）、コントラクトと退行テスト（印の書き込みが印の行の形と鍵を使う） | 6 |  |
| 入口とスタック | Task 10・11 | 86:4・86:17・86:18・86:19・86:22 | 370 | 6 | 口の中身（入口が口の中身を組んで処理へ渡す）、コントラクトと退行テスト（スタックが login.github の設定の形を読み、退行テストと同じテストのファイルを触る） | 7 |  |
| 設置の手順と全体の設計 | Task 12・13 | 86:1・86:2・86:3・86:4・86:5・86:6・86:7・86:8・86:9・86:18・86:22 | 375 | 7 | 入口とスタック（足りない設定の一覧が idpResponseUrl と秘密の入れ物の名前を使い、文書が合成した形を書く） | 8 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | コントラクトと退行テスト、仲介の処理の土台 | コントラクトと退行テスト: 仲介の処理の土台、認可と userInfo の端点、ID token の署名、token の端点<br>仲介の処理の土台: コントラクトと退行テスト | 無し |
| 2 | 認可と userInfo の端点 | 認可と userInfo の端点: コントラクトと退行テスト | 仲介の処理の土台 → 認可と userInfo の端点: 振り分けと口の型と HTTP の部品を使い、振り分けと単体テストのファイルに経路を足す |
| 3 | ID token の署名 | ID token の署名: コントラクトと退行テスト | 認可と userInfo の端点 → ID token の署名: 振り分けと単体テストのファイルを同じく書き足すので、前の端点の後に足す |
| 4 | token の端点 | token の端点: コントラクトと退行テスト | ID token の署名 → token の端点: token の端点が signIdToken で ID token に署名する |
| 5 | 口の中身 | 口の中身: 無し | token の端点 → 口の中身: 口の中身の単体テストを同じファイルに足し、写しの結果を token の端点の誤りの写しとそろえる<br>コントラクトと退行テスト → 口の中身: 印の書き込みが印の行の形と鍵を使う |
| 6 | 入口とスタック | 入口とスタック: 無し | 口の中身 → 入口とスタック: 入口が口の中身を組んで処理へ渡す<br>コントラクトと退行テスト → 入口とスタック: スタックが login.github の設定の形を読み、退行テストと同じテストのファイルを触る |
| 7 | 設置の手順と全体の設計 | 設置の手順と全体の設計: 無し | 入口とスタック → 設置の手順と全体の設計: 足りない設定の一覧が idpResponseUrl と秘密の入れ物の名前を使い、文書が合成した形を書く |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のコードのファイルは 6 つで合わせて 1,018 行（最大は `infra/lib/app-stack.ts` の 228 行）。13 タスクのうち同じ既存のファイルを触るのは `infra/test/app-stack-login.test.ts`（Task 1・11）の 1 組だけで、新設の `index.ts` と `github-idp.test.ts` を触るタスクは多いが、新しく作るファイルなので先に整える構造が無い。触る既存のテストのファイル 5 つは今 1,356 行あり、テストは 114 件ある |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | `apps/api/src/modules/github-idp/` の端点の 503 と誤りの応答の組み立て（`authorize.ts`・`token.ts`・`userinfo.ts`・`keys.ts`）、`apps/api/src/modules/github-idp/index.ts` の振り分けの表 | 5 つの端点を 4 つの単位で順に足すので、誤りの本文と `no-store` の付け方が単位ごとに少しずつ違う形で重なりうる。振り分けの表も 5 つの単位が 1 行ずつ足す |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| #4 の実装も `infra/lib/app-stack.ts` を触る | この課題を #4 の実装より先に入れる（設計書の決定 8）。衝突したら `develop` を取り込んでから Task 1 と Task 11 のテストを打ち直す |
| 端点の単位が `index.ts` と `github-idp.test.ts` を共有し、5 つの単位が直列に並ぶ | 単位ごとに振り分けの 1 行と `describe` 1 つだけを足し、前の単位の `describe` を書き換えない |
| 経路のキー `GET /idp/github/.well-known/openid-configuration` が `.` を含み、`addPropertyOverride` の点の区切りで書けない | `CfnStage` の `routeSettings` の値をまとめて代入し、Task 11 のテストでこの経路のスロットルを照合する（詳細設計書の `throttleRoutes`） |
| 新しい関数の束ね方で `@aws-sdk/client-kms` が入らない、または起動が重くなる | Task 10 で版をほかの SDK とそろえ、Task 11 の合成で `NodejsFunction` の束ね方を `UsersFunction` と同じにする。起動の遅れは検証環境の確かめで測る（設計書の「未確認のまま残ること」） |
| 秘密の値や作り物でない値がテストと文書に入る | テストと文書の例は作り物の値（`123456789012`・`us-west-2`・`acme`）と置き換え記号だけを使い、漏れの検査を通す |

## 切り戻し手順

- 設定のファイルから `login.github` を外して反映すると、仲介の関数・経路・IdP `github`・KMS の鍵・`github-oauth` が消え、Google だけの今の形に戻る
- KMS の鍵は削除の予定に入り、待つ期間のあいだは同じ鍵を使い直せない。戻した後にもう一度 GitHub を入れるときは、新しい枠の名前で鍵を作る
- `db-users` の `GHCODE#` の行は TTL で消えるので、消す作業は要らない
- コードは単位の PR ごとに revert できる。`addLogin` のシグネチャの変更を含む Task 11 の単位を戻すときは、Task 12 の単位も一緒に戻す

## 完了の定義

- [ ] 受け入れ条件 1〜9・11・14・15・17〜19・22 を満たし、条件ごとに検証手段と結果が対応している。単体テストは `npx vitest run apps/api/test/github-idp.test.ts packages/contracts/test/settings.test.ts packages/contracts/test/rows.test.ts infra/test/app-stack-login.test.ts infra/test/naming.test.ts infra/test/missing-settings.test.ts packages/core/test/auth.test.ts`、条件 1〜9 は全体の設計の差分を読んで判定する
- [ ] `npm run check` と `npm run e2e` が通り、漏れの検査が通る
- [ ] 受け入れ条件 10〜13・16 は、検証環境への反映の後に手で確かめる（10・12・13 は #4 の実装の反映の後）
