# 4: 利用者とチーム: サインインし、チームを作って人を招けるようにする

受け入れ条件のハッシュ値: #4=d6e87e495588

## 関連リンク

- 要求仕様: [issue-4-requirements.md](./issue-4-requirements.md)（正は [#4](https://github.com/devbasex/nd-factory/issues/4) の本文）。受け入れ条件は番号で指す
- 設計書: [issue-4-design.md](./issue-4-design.md)。詳細設計書: [issue-4-design-detail.md](./issue-4-design-detail.md)（新設する関数が 2 つ以上あるため別ファイル）
- モード: `standard`（工程の入力）

## 修正対象

詳細設計書の「地図」から、層ごとにまとめて写す。行ごとの関数と中身は詳細設計書が正である。

| 層 | ファイル | 変える中身 |
| --- | --- | --- |
| 契約 | `packages/contracts/src/operations/users.ts`・`operations/teams.ts`・`rows/users.ts`・`rows/teams.ts`・`web-config.ts` | 18 操作の入出力と理由のコード、メールの正規形 `emailLabel`、ログインの組・招待・利用者の行の列、サインインに出す IdP の一覧 `idps`。生成物は `npm run generate` で作り直す。`users-api.ts` は切り替えの単位で削除する |
| 認証の部品と振り分け | `packages/core/src/auth/authenticate.ts`・`verify-login-link.ts`・`packages/core/src/dispatch/types.ts`・`dispatch.ts` | Cognito の管理ポートの型と結ぶ主体の 2 項目、つなぐログインの照合 `verifyLoginToLink`、外へ働きかける直前のリクエスト元の照合に書き込みを足せる形 |
| 利用者の処理 | `apps/api/src/modules/users/` | 利用者の 7 操作、認証の読み手、Cognito の管理の包み、6 つの書き込みの組み立て（外しの借りと、借りだけの外しを含む） |
| チームの処理 | `apps/api/src/modules/teams/` | チーム・席・招待の 11 操作と、持ち主・招待の状態・メールの照合の判定 |
| API の起点 | `apps/api/src/entries/api-fn.ts` | 18 のハンドラーと本物の読み手をつなぐ。`users-handler.ts`・`user-store.ts` は切り替えの単位で削除する |
| 反映の検査 | `infra/lib/deploy-guard.ts`・`pipeline-stack.ts`・`settings-file.ts`・`naming.ts`・`infra/setup/nd-setup.ts`、`packages/contracts/src/settings.ts`・`exit-codes.ts`・`packages/contracts/data/exit-codes.json` と生成物 | 既にある `db-users` を作り直す反映の前の検査を、反映のパイプラインと `nd-setup deploy` の両方に入れる。書き込みを止める設定の値 |
| スタックの切り替え | `infra/lib/app-stack.ts`・`naming.ts` | 4 つの表・`api-fn`・18 の経路・Cognito の管理の権限・保護の印。`users-api` の関数と `PUT /v1/users` の経路を外す |
| 画面 | `apps/web/src/app/`・`offline/`・`screens/`・`auth.ts`・`i18n/` | `sessions.create` の後に控えを置くサインイン、サインアウトと外しの途中のフラグ、ログインをつなぐ流れ、招待のリンク、R9・R14 の API 接続。`users-client.ts` は切り替えの単位で削除する |

触るファイルの完全な一覧は設計書の「設計の結果」にある。

## タスク分解

変更の種類は機能追加なので、Task 1 の始めに、今の契約の単体テストが通ることを確かめて今の振る舞いを縛る。分けは依存の向き（契約 → 認証の部品 → API の処理 → 配線 → 切り替え → 画面）で、どの単位も単独でテストが通る。

骨組みの経路・関数・契約・画面の呼び手を消す変更と、スタックを `api-fn` の 18 の経路へ切り替える変更は、Task 8 と Task 11 にまとめ、同じレビューの単位（切り替え）で 1 回の反映にする。`develop` へのマージだけで検証環境へ反映されるため、それより前の単位は、骨組みの `PUT /v1/users`・`users-api`・`users-api.ts` の契約・画面の `fetchSelf` を残したまま、足すだけにする。前の単位で消すと、ビルドが壊れるか、検証環境に古い画面と新しい API の食い違いが反映されてサインインできなくなる。

### Task 1: 18 操作の入出力・理由のコード・行の定義を契約に足す

- **対象ファイル:** `packages/contracts/src/operations/users.ts`、`operations/teams.ts`、`rows/users.ts`、`rows/teams.ts`、`web-config.ts`、`packages/contracts/test/` の 3 ファイル
- **変更内容:** 詳細設計書の「操作の定義と行の定義」のとおり。`emailLabel`、ログインの組の `account_label`・`email_verified`、利用者の行の `unlink_lease`、招待の `email`、7 つの理由のコード、`idps` を足し、`npm run generate` で生成物を作り直す。`users-api.ts` はまだ消さない（画面の `users-client.ts` と API の `users-handler.ts` が読んでいるため。Task 11 で消す）
- **満たす受け入れ条件:** 23・25・26
- **進め方:** 失敗するテスト（時刻帯の無い日時を拒む・33 字の呼び名を拒む）→ 通す最小実装 → 整理

### Task 2: Cognito の管理ポートの型と、つなぐログインの照合と、リクエスト元の照合に足す書き込みを入れる

- **対象ファイル:** `packages/core/src/auth/authenticate.ts`、`verify-login-link.ts`、`packages/core/src/dispatch/types.ts`、`dispatch.ts`、`packages/core/src/idempotency.ts`、`packages/core/test/` の 3 ファイル
- **変更内容:** `CognitoAdmin` の型と `CognitoLogin` の 2 項目、`loginOf` の変更、`verifyLoginToLink`。書き込みを足して打つリクエスト元の照合 `HandlerContext.checkRequesterWith` を足す（詳細設計書の地図の `checkRequesterWithOf`）。既存の `HandlerContext.checkRequester` は真偽値のまま変えないので、今の呼び出しは移さない。`idempotency.ts` の `API_FUNCTION_TIMEOUT_MS`（`api-fn` のタイムアウト。招待の確定の上限が使う）と `isoAfter`（外しの借りの期限を、冪等キーの借りと同じ末尾 `Z` の日時で書くために使う）を export する
- **満たす受け入れ条件:** 4・11・12
- **進め方:** 失敗するテスト（メール無しは `account_unidentifiable`・大文字のメールが小文字で返る・足した書き込みの条件が外れると `extra_conflict`・`checkRequesterWith` が `requester_mismatch` か `extra_conflict` を返したとき、偽物の外部呼び出しが 0 回・既存の `checkRequester` は照合に外れると `false` を返す）→ 通す最小実装 → 整理

### Task 3: 認証の読み手・Cognito の管理・書き込みの組み立て・サインインの 2 操作を作る

- **対象ファイル:** `apps/api/src/modules/users/` の `readers.ts`・`cognito-admin.ts`・`writes.ts`・`sessions.ts`、`apps/api/package.json`、`apps/api/test/modules/users.test.ts`
- **変更内容:** 詳細設計書「利用者のモジュール」の `createAuthReaders`・`createCognitoAdmin`・`buildFirstSignin`・`buildRelink`・`buildLink`・`sessionsCreateHandler`・`sessionsDeleteHandler`。Cognito の SDK を足す
- **満たす受け入れ条件:** 1・3・4・5・6・7
- **進め方:** 失敗するテスト（初回の 4 行・冪等キーの送り直しで行が増えない）→ 通す最小実装 → 整理

### Task 4: 利用者の設定と、ログインをつなぐ・外す操作を作る

- **対象ファイル:** `apps/api/src/modules/users/` の `writes.ts`・`profile.ts`・`link.ts`・`unlink.ts`・`index.ts`、`apps/api/test/modules/users.test.ts`
- **変更内容:** `buildUnlinkLease`・`buildUnlink`・`buildLeaseRelease`・`usersGetHandler`・`usersUpdateHandler`・`loginLinksCreateHandler`・`loginsCreateHandler`・`loginsDeleteHandler`・`createUserHandlers`
- **満たす受け入れ条件:** 9・10・13・14・15・16・17・18・22・24
- **進め方:** 失敗するテスト（外しの借りの行が生成した行の契約を通り、`expires_at` を数値にすると落ちる・並んだ 2 つの外しで 1 つ残り、外せなかった側は Cognito を呼ばず、残したログインの token で認証が通る・対象の照合に外れると Cognito を呼ばない・Cognito の失敗は 503 で行が変わらない・1 つ目の外しが Cognito の利用者を消した後に止まり、借りの期限の後に 2 つ目の外しを送ると、1 つ目を復旧して 409 `last_login` になり、2 つ目の Cognito の利用者を消さない・1 つ目の外しの `AdminDeleteUser` が応答しないまま止まり、Cognito に利用者が残っていても、借りに削除を送った印があれば 2 つ目の Cognito の利用者を消さない・借りを置き換えられた後の 1 つ目の外しは `AdminDeleteUser` を呼ばない・1 つ目の利用者が消えた後に同じ IdP のアカウントで入り直して付け替えが済んでいれば、復旧は付け替えたログインを消さずに借りだけを外す・復旧の書き込みが `requester_mismatch` なら読み直さずに 409 `state_mismatch`、`extra_conflict` が続けば `DISPATCH_REBUILD_LIMIT` 回で 503）→ 通す最小実装 → 整理

### Task 5: チーム・席・招待の 11 操作を作る

- **対象ファイル:** `apps/api/src/modules/teams/` の 6 ファイル、`apps/api/test/modules/teams.test.ts`
- **変更内容:** 詳細設計書「チームのモジュール」の 4 つの判定と 11 のハンドラーと席の読み手
- **満たす受け入れ条件:** 27〜35（番号ごとに 27・28・29・30・31・32・33・34・35）
- **進め方:** 失敗するテスト（2 人が互いを外しても 1 人残り、先に外された側は認可で止まる・招待のリンクだけでは席が作れない・利用者プールの今のメールが違えば受けられない・サインインから 5 分を過ぎた token は招待を読む前に `reauth_required` で席を作らない・期限の直前に始めて処理の途中で期限をまたぐ受諾は席を作らず 409 `invitation_expiring` を返す・一覧で `pending` の招待は、期限を過ぎるまで受ける側でも `invitation_expired` にならない・最初の認可の後に持ち主の席を失った人の招待の作成と取り下げは確定しない・席を外した直後の席の読み手が古い席を返さない）→ 通す最小実装 → 整理

### Task 6: API の起点へ 18 の処理をつなぐ

- **対象ファイル:** `apps/api/src/entries/api-fn.ts`、`apps/api/test/api-fn.test.ts`
- **変更内容:** `defaultApiDeps` が 18 のハンドラーと本物の読み手をつなぎ、`USERS_TABLE_FROZEN` を読む。`tableNamesOf` は配線した 4 用途（`users`・`teams`・`audit`・`idempotency`）の環境変数だけを要求し、ほかの用途の表へのアクセスは `wiredOnlyDb` が AWS へ送らずに拒む（詳細設計書の「API の起点の配線」）。骨組みの関数（`users-handler.ts`・`user-store.ts`）はまだ消さない（スタックがまだ `users-api` を使うため。Task 11 で消す）
- **満たす受け入れ条件:** 36・37・38・49
- **進め方:** 失敗するテスト（ハンドラーの鍵が操作の表の 18 操作と一致する・委任の token が 11 操作を拒まれる・`USERS_TABLE_FROZEN=1` で初回のサインインが 503・`apiEnvNames` が挙げる 4 用途の表と Cognito の値だけの環境で `sessions.create` の初回が成功する・配線していない用途の表へのアクセスは 503）→ 通す最小実装 → 整理

### Task 7: 既にある db-users を作り直す反映の前の検査を、両方の反映の経路に入れる

- **対象ファイル:** `infra/lib/deploy-guard.ts`、`pipeline-stack.ts`、`settings-file.ts`、`naming.ts`、`infra/setup/nd-setup.ts`、`infra/test/` の 5 ファイル、`packages/contracts/src/settings.ts`、`packages/contracts/src/exit-codes.ts`、`packages/contracts/data/exit-codes.json`、`packages/contracts/test/settings.test.ts`・`exit-codes.test.ts`、生成物（`packages/contracts/schema/settings.schema.json`・`infra/settings.example.json`・`docs/operations/setup.md` の終了コードの表）
- **変更内容:** 詳細設計書「アプリのスタックと反映の検査」の `protectedUsersTableOf`・`usersTableRecreated`・`checkUsersTableEmpty`・`guardUsersTable`・`runUsersTableGuard`。反映のパイプライン（`deployBuildSpec` と `main`）と、自分で設置する人の `nd-setup deploy`（`runDeploy`）が同じ `guardUsersTable` を打つ。どちらの経路も、アプリのスタックの反映を、既存の検査 → 変更セットを作るだけの `cdk deploy` → その変更セットの削除・置き換えの判定と検査 → 同じ変更セットの実行、の順に変える（置き換えの判定を CloudFormation に任せるため）。変更セットの作成でもアセットを公開するので、パイプラインの既存の `runDeployGuard` と `EXPECTED_DIGEST` の照合は、今までどおり変更セットを作る前に打つ。設定の値 `usersTableFrozen` は、設定のスキーマの正本（`packages/contracts/src/settings.ts` の `parseSettings`）に足し、`settings-file.ts` は読んだ値を渡すだけにする。`nd-setup deploy` の新しい終了コード `USERS_TABLE_GUARD` は、終了コードの正本（`packages/contracts/data/exit-codes.json`）と `exit-codes.ts` の名前の一覧に足す。どちらも `npm run generate` で生成物を作り直してコミットする（MVV Value 13）。保護の印の定数、反映のロールの読み取りの権限を足す。スタックの表と関数はまだ変えない（反映済みのテンプレートに印の付いた表が無いので、検査は通る）
- **満たす受け入れ条件:** 45
- **進め方:** 失敗するテスト（変更セットで `Replacement` が `True` か `Conditional` の表は、`ImportSourceSpecification` や属性の型の変更でも、書き込みを止めて空と確かめるまで止まる・変更の形を読めない変更セットも止まる・検査が投げると変更セットを実行しない・論理 ID と物理名を両方変えると止まる・表を消すと止まる・保護する表を特定できないと止まる・2 ページ目にだけ行があっても止まる・書き込みを止めていない作り直しは止まる・止める反映から関数のタイムアウトが過ぎていない作り直しは止まる・作り直しの反映で書き込みを再開する差分は止まる・検査の後に古くなった変更セットは実行しない・印だけを外す反映は止まり、印を外す反映と表を置き換える反映を別々に打っても置き換えまで進まない・反映済みのテンプレートに印が無くても `db-users` の物理名の表があれば止まる・新設（`REVIEW_IN_PROGRESS` で変更がすべて `Add`）は反映済みのテンプレートを読まずに通り、既存のスタックのテンプレートを読めなければ止まる・`runDeployGuard` か要約値の照合に外れると変更セットを作らない・`nd-setup deploy` の検査が拒否した場合、準備済みの変更セットを実行せず `EXIT.USERS_TABLE_GUARD` を返す）→ 通す最小実装 → 整理

### Task 8: 画面のサインインを sessions.create の後に控えを置く形にする

- **対象ファイル:** `apps/web/src/app/session-client.ts`、`boot.ts`、`App.tsx`、`compose.ts`、`auth.ts`、`offline/login-store.ts`、`screens/signin.tsx`、`users-client.ts`（削除）、`i18n/` の 2 ファイル、`apps/web/test/` の 4 ファイル
- **変更内容:** `createSession`、`boot` の順の変更、控えの形の版、IdP の選択肢の表示。骨組みの `fetchSelf` と `users-client.ts` を消す
- **満たす受け入れ条件:** 39・43・44
- **進め方:** 失敗するテスト（`sessions.create` の後にだけ控えが置かれる・古い控えは読まずに消す）→ 通す最小実装 → 整理

### Task 9: サインアウトと今のログインの外しを、途中のフラグで再開できる形にする

- **対象ファイル:** `apps/web/src/app/signout.ts`、`offline/signout-flag.ts`、`offline/unlink-outcome.ts`、`i18n/` の 2 ファイル、`apps/web/test/` の 3 ファイル
- **変更内容:** `unlinkOutcomeOf`・`resumeActionOf`・`readFlag`・`updateFlag`・`runSignout`・`runUnlinkCurrent`。フラグは `localStorage` に置く
- **満たす受け入れ条件:** 19・20・21
- **進め方:** 失敗するテスト（詳細設計書の「処理の手順」の表の行ごと・5. で IndexedDB を消した直後の再起動）→ 通す最小実装 → 整理

### Task 10: ログインをつなぐ流れと、招待のリンクと、自分の設定・チームの画面を API につなぐ

- **対象ファイル:** `apps/web/src/app/link-flow.ts`、`app/invitation-link.ts`、`app/boot.ts`、`screens/me.tsx`、`screens/team.tsx`、`i18n/` の 2 ファイル、`apps/web/test/` の 5 ファイル、`e2e/` の招待の一巡のテスト
- **変更内容:** `startLink`・`handleLinkReturn`・`confirmLink`、R14 と R9 のダミーのデータを API の応答に置き換える。招待を相手へ届ける経路は次のとおりにする
  - 持ち主: R9 で `invitations.create` が成功した直後の告知に、`invitationLinkOf` で組んだ招待のリンク（`/t/<チーム>?invitation=<招待>`）と「リンクをコピー」を出す。招待の一覧の `pending` の行にも「リンクをコピー」を出す。持ち主はこのリンクを、メールやチャットで相手へ送る（nd-factory はメールを送らない）
  - 招待された人: サインインしていない状態でリンクを開くと、`boot` が経路を `signinRedirect` の `state` に入れてサインインへ送り、`sessions.create` の後に `safeReturnPath` を通した同じ招待の「招待を受ける」を開く。受ける操作が 409 `reauth_required`（サインインから 5 分を過ぎた）を返したら、同じ招待の経路を `state` に入れて、`prompt=login` を付けた IdP のサインインし直しへ送る
  - 確認: e2e で、持ち主が R9 から招待を作ってリンクをコピーし、サインインしていない別の利用者がそのリンクを開き、サインインを挟んで同じ招待へ戻り、受けた後に `teams.list` にそのチームが載るまでを、通常の画面の操作だけで一巡する
- **満たす受け入れ条件:** 9・26・40・41
- **進め方:** 失敗するテスト（メンバーには変更の操作が出ない・最後の 1 つのログインは外せない・Google でサインインした利用者が、R14 から別の Google のアカウントをつなぐ流れ（`startLink("google")` → 戻り → 確定）を終えられ、一覧にログインが 2 つ載る（同じ IdP を理由に止めない。設計書の決定 7）・招待のリンクからサインインを挟んで同じ招待へ戻る・`reauth_required` を受けるとサインインし直しを挟んで同じ招待へ戻る）→ 通す最小実装 → 整理

### Task 11: スタックを api-fn の 18 の経路へ切り替え、骨組みの経路・関数・契約を削除する

- **対象ファイル:** `infra/lib/app-stack.ts`、`naming.ts`、`infra/test/` の 3 ファイル、`packages/contracts/src/users-api.ts`（削除）、`packages/contracts/test/users-api.test.ts`（削除）、`apps/api/src/users-handler.ts`（削除）、`apps/api/src/user-store.ts`（削除）、`apps/api/test/users-handler.test.ts`（削除）、`apps/api/test/user-store.test.ts`（削除）
- **変更内容:** `AppStack` に 4 つの表・`api-fn`・18 の経路・Cognito の管理の権限・保護の印・`usersTableFrozen` の受け渡しを足す。Cognito は承認済みの[基盤の文書](../docs/design/platform.md)の Cognito の行に合わせる。アプリのクライアントの戻り先（`callbackUrls`）は、ルート URL・`/me/logins/return`（ログインをつなぐ流れの戻り先）・`/signed-out`（サインアウトの確認の戻り先）の 3 つにし、サインアウトの戻り先（`logoutUrls`）は `/signed-out` だけにする。今のスタックは旧 hosted UI のままなので、利用者プールのドメインを managed login（`ManagedLoginVersion` が 2）にし、アプリのクライアントに managed login のブランディング（`AWS::Cognito::ManagedLoginBranding`）を結ぶ。`prompt=login` などは managed login でだけ効く。Google の IdP の属性の対応づけに `email_verified` を足す（Cognito は対応づけていない検証の状態を未検証として扱い、招待の受諾が通らないため）。そのうえで、`users-api` の関数・`PUT /v1/users` の経路・HTTP API の JWT オーソライザーを外す。古い `accounts` の表の定義は残す。骨組みの契約・ハンドラー・保存の部品とそのテストを消す
- **満たす受け入れ条件:** 8・42・43・46・50
- **進め方:** 失敗するテスト（合成した `api-fn` の環境変数の名前が `apiEnvNames` とちょうど一致する。Task 6 のテストが、その名前だけで `sessions.create` の初回が成功することを確かめている・合成の差分に古い表を消す行が無い・経路が 18 で `PUT /v1/users` が無い・`db-users` と `api-fn` に保護の印がある・`api-fn` のタイムアウトが `IDEMPOTENCY_LEASE_MS` より短い・アプリのクライアントの戻り先が、ルート URL・`/me/logins/return`・`/signed-out` の 3 つで、サインアウトの戻り先が `/signed-out` の 1 つ・利用者プールのドメインの `ManagedLoginVersion` が 2・同じスタックのアプリのクライアントを参照する managed login のブランディングが 1 件・Google の IdP の属性の対応づけに `email` と `email_verified` がある）→ 通す最小実装 → 整理。反映の後に検証環境で、招待先と同じ検証済みの Google のアカウントでサインインした利用者が、招待を受けて席を作れることを確かめる

## レビューの単位

骨組みを消す変更とスタックの切り替えと画面のサインインの切り替えは、「切り替え」の 1 単位（Task 8・Task 11）にまとめる。この単位の前の単位は、どれも骨組みの経路と呼び手を残したまま足すだけで、単独でビルドとテストが通り、検証環境へ反映しても今のサインインは変わらない。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 契約 | Task 1 | 4:23・4:25・4:26 | 400 | 1 | 無し | 1 |  |
| 反映の検査 | Task 7 | 4:45 | 450 | 1 | 無し | 2 |  |
| 認証の部品 | Task 2 | 4:4・4:11・4:12 | 400 | 2 | 契約（認証の部品が、契約のログインの組の列と理由のコードを使う） | 3 |  |
| 利用者のサインインの処理 | Task 3 | 4:1・4:3・4:4・4:5・4:6・4:7 | 750 | 3 | 認証の部品（サインインの処理が、契約の入出力と Cognito の管理ポートの型を使う） | 4 |  |
| チームの処理 | Task 5 | 4:27・4:28・4:29・4:30・4:31・4:32・4:33・4:34・4:35 | 900 | 3 | 認証の部品（招待の照合が Cognito の管理ポートの型を使う。チーム・席・招待の入出力と行の定義は契約から読む） | 5 |  |
| 利用者の設定とログインの処理 | Task 4 | 4:9・4:10・4:13・4:14・4:15・4:16・4:17・4:18・4:22・4:24 | 700 | 4 | 利用者のサインインの処理（書き込みの組み立てと Cognito の管理を共有し、同じテストのファイルへ足す） | 6 |  |
| API の配線 | Task 6 | 4:36・4:37・4:38・4:49 | 300 | 5 | 利用者の設定とログインの処理（利用者の 7 操作のハンドラーを表へ渡す）、チームの処理（チームの 11 操作のハンドラーを表へ渡す） | 7 |  |
| 切り替え | Task 8・11 | 4:8・4:39・4:42・4:43・4:44・4:46・4:50 | 950 | 6 | API の配線（切り替えた経路が呼ぶ 18 の処理が api-fn にそろっている）、反映の検査（保護の印の定数と書き込みを止める設定の値を使い、切り替えの反映を検査が見張る） | 8 |  |
| 画面のサインアウトと外し | Task 9 | 4:19・4:20・4:21 | 700 | 7 | 切り替え（サインアウトが、サインインの控えと同じ多言語の文言のファイルを使う） | 9 |  |
| 画面のつなぐ流れと設定・チーム | Task 10 | 4:9・4:26・4:40・4:41 | 850 | 8 | 画面のサインアウトと外し（自分の設定の画面が今のログインの外しを呼び、同じ文言のファイルへ足す） | 10 |  |

単位の外: #4:2（リリース後、リリース後テスト）
単位の外: #4:47（マージ前、設計）
単位の外: #4:48（マージ前、コードレビュー）
単位の外: #4:51（マージ前、検査のフェーズ）
単位の外: #4:52（リリース後、リリース後テスト）
単位の外: #4:53（リリース後、リリース後テスト）
単位の外: #4:54（リリース後、リリース後テスト）
単位の外: #4:55（リリース後、リリース後テスト）

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 契約、反映の検査 | 契約: 反映の検査<br>反映の検査: 契約、認証の部品、利用者のサインインの処理、チームの処理、利用者の設定とログインの処理、API の配線 | 無し |
| 2 | 認証の部品 | 認証の部品: 反映の検査 | 契約 → 認証の部品: 認証の部品が、契約のログインの組の列と理由のコードを使う |
| 3 | 利用者のサインインの処理、チームの処理 | 利用者のサインインの処理: 反映の検査、チームの処理<br>チームの処理: 反映の検査、利用者のサインインの処理、利用者の設定とログインの処理 | 認証の部品 → 利用者のサインインの処理: サインインの処理が、契約の入出力と Cognito の管理ポートの型を使う<br>認証の部品 → チームの処理: 招待の照合が Cognito の管理ポートの型を使う。チーム・席・招待の入出力と行の定義は契約から読む |
| 4 | 利用者の設定とログインの処理 | 利用者の設定とログインの処理: 反映の検査、チームの処理 | 利用者のサインインの処理 → 利用者の設定とログインの処理: 書き込みの組み立てと Cognito の管理を共有し、同じテストのファイルへ足す |
| 5 | API の配線 | API の配線: 反映の検査 | 利用者の設定とログインの処理 → API の配線: 利用者の 7 操作のハンドラーを表へ渡す<br>チームの処理 → API の配線: チームの 11 操作のハンドラーを表へ渡す |
| 6 | 切り替え | 切り替え: 無し | API の配線 → 切り替え: 切り替えた経路が呼ぶ 18 の処理が api-fn にそろっている<br>反映の検査 → 切り替え: 保護の印の定数と書き込みを止める設定の値を使い、切り替えの反映を検査が見張る |
| 7 | 画面のサインアウトと外し | 画面のサインアウトと外し: 無し | 切り替え → 画面のサインアウトと外し: サインアウトが、サインインの控えと同じ多言語の文言のファイルを使う |
| 8 | 画面のつなぐ流れと設定・チーム | 画面のつなぐ流れと設定・チーム: 無し | 画面のサインアウトと外し → 画面のつなぐ流れと設定・チーム: 自分の設定の画面が今のログインの外しを呼び、同じ文言のファイルへ足す |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のファイルのうち大きいのは `me.tsx`（662 行）・`team.tsx`（525 行）・`authenticate.ts`（437 行）だが、足す中身は新設のファイルへ置き、既存のファイルは呼び出しの置き換えだけで済む |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | 利用者のモジュールとチームのモジュールの書き込みの組み立て（`writes.ts` と `seats.ts`・`invitations.ts`）の同じ形の条件付き書き込み | 2 つのモジュールが同じ条件付き書き込みの部品を使う形になるため、重複が出たときに 1 つへ寄せる候補にする |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| 見込みの行数が外れ、1 つの単位が 1,000 行を超える | 切り替え（950 行）・チームの処理（900 行）・画面のつなぐ流れと設定・チーム（850 行）が大きい。切り替えは、骨組みを消す変更と経路の切り替えを 1 回の反映にするために分けられないので、超えると分かった時点で、Task 8 のうち配線に依らない部品（`createSession`）だけを API の配線の単位へ移す。ほかの単位は、実装の中で超えると分かった時点で、承認の前に単位を分け直す |
| GitHub の仲介の IdP が決まるまで、GitHub でのサインインを求める条件 2 を確かめられない（設計書の決定 7、[#86](https://github.com/devbasex/nd-factory/issues/86)） | この計画は Google の部分と、IdP を設定の値で足せる形までを実装する。GitHub の部分は下の「単位の外」に置く |
| 既にある `db-users` を作り直す反映が、実際の利用者の行を失う | Task 7 の反映の前の検査（条件 45）が、反映のパイプラインと `nd-setup deploy` の両方で、書き込みを止めた表を強い整合で全ページ走査し、1 行でもあれば止める。Pull Request の本文に「利用者の行は次のサインインで作り直す」と書く（条件 46） |
| 先行の単位を取り込んだ検証環境で、骨組みのサインインが壊れる | 切り替えより前の単位は骨組みの経路・関数・契約・画面の呼び手を消さない。消すのは切り替えの単位だけで、スタックの切り替えと画面の切り替えと同じ反映に入れる |

## 切り戻し手順

- 古い表の定義と `users-api` の名前は残すため、スタックの変更は、この変更の Pull Request を戻して再び反映すれば戻る。`db-users` に書かれた行は戻さず、古い表を消すのは [#15](https://github.com/devbasex/nd-factory/issues/15) で行う
- 切り戻しの反映も、反映のパイプラインか `nd-setup deploy` の `deploy` を通す。どちらも Task 7 の検査（`guardUsersTable`）を打つため、切り戻しで `db-users` が消えるか置き換わる差分は、`db-users` に利用者の行があれば止まる。止まったときは、`db-users` の表の定義（同じ論理 ID・同じ名前・残す設定）を残し、`api-fn` と経路と画面だけを戻す差分で切り戻す
- 切り替えの単位より前の単位は、骨組みの経路を変えないため、どれも単独で Pull Request を戻せば戻る

## 完了の定義

- [ ] 受け入れ条件（番号）をすべて満たし、条件ごとに検証手段と結果が対応している
- [ ] `npm run check` と `npm run e2e` が通る
