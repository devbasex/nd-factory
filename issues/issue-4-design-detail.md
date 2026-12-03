# #4 の詳細設計: 利用者とチームの 18 操作を、ファイルと関数の粒度へ下ろす

設計書 [issue-4-design.md](./issue-4-design.md) の構成要素を、ファイルと関数の粒度へ下ろした文書である。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。要求は [issue-4-requirements.md](./issue-4-requirements.md) にある。受け入れ条件の番号はこの要求仕様書のものである。

関数の数は、新設が 53、シグネチャか責務を変える既存の関数が 11 である。新設が 2 つ以上あるため、別ファイルにしている。

この設計は、全体の詳細設計（[認証](../docs/design/detail.md#認証)・[操作の振り分け](../docs/design/detail.md#操作の振り分け)）とデータの文書と基盤の文書が決めた形を、次の 5 点だけ変える。実装を終えた後に確定仕様へ書き直すとき、この 5 点を全体の詳細設計とデータの文書と基盤の文書の該当する箇所へ書き足す。

- 検証済みのメールアドレスの印 `emailVerified` を、`verifyLoginToLink` の戻り値と `AuthReaders.cognitoIdentity` の戻り値に足す（全体の詳細設計の認証）
- 表示の名前 `accountLabel` を、小文字へそろえた値にする（同上）
- ハンドラーが Cognito を呼ぶ直前に打つリクエスト元の照合に、同じトランザクションへ書き込みを足して打つメソッド（`HandlerContext.checkRequesterWith`）を足す。既存の `HandlerContext.checkRequester` の真偽値の戻り値は変えない（全体の詳細設計の `dispatch`。設計書の決定 10）
- `logins.delete` で、Cognito を呼ぶ前に利用者の行へ外しの借り（`unlink_lease`）を置く。`AdminDeleteUser` を送る前には、借りに削除を送った印（`delete_sent_at`）を書く（データの文書の「ログインを外す」。設計書の決定 10）
- Google の IdP の属性の対応づけに、`email` に加えて `email_verified` を足す（[基盤の文書](../docs/design/platform.md)の Cognito の行）。Cognito は、対応づけていない検証の状態を未検証として扱うため、足さないと招待の受諾（`email_verified` を必須にする）が通らない（[Cognito の属性の対応づけ](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-specifying-attribute-mapping.html)）

## 地図

パッケージ・モジュール構成（触るファイルだけ。`*` は新設）:

```text
packages/contracts/src/
  operations/users.ts  operations/teams.ts   # 18 操作の入出力・理由のコード・見本
  settings.ts                                # usersTableFrozen（書き込みを止める設定の値。parseSettings が読む）
  exit-codes.ts                              # 終了コードの名前に USERS_TABLE_GUARD を足す
packages/contracts/data/
  exit-codes.json                            # 終了コードの正本に USERS_TABLE_GUARD を足す
  rows/users.ts  rows/teams.ts               # 足す列 3 つと emailLabel（メールの正規形）
  web-config.ts                              # idps（サインインに出す IdP の一覧）
  users-api.ts                               # 削除
packages/core/src/auth/
  authenticate.ts                            # CognitoAdmin の型・AuthDeps.admin・CognitoLogin の 2 項目
  verify-login-link.ts *                     # つなぐログインの照合
apps/api/src/
  entries/api-fn.ts                          # ハンドラーの表・認証の読み手・席の読み手をつなぐ
  modules/users/ *     index.ts  readers.ts  cognito-admin.ts  writes.ts
                       sessions.ts  profile.ts  link.ts  unlink.ts
  modules/teams/ *     index.ts  seats-of.ts  teams.ts  seats.ts  invitations.ts  rules.ts
  users-handler.ts  user-store.ts            # 削除
infra/lib/
  app-stack.ts  naming.ts  pipeline-stack.ts  deploy-guard.ts
  settings-file.ts                           # 契約の parseSettings が返す usersTableFrozen を AppStack へ渡す
infra/setup/
  nd-setup.ts                                # deploy の前に同じ検査を打つ
apps/web/src/
  app/session-client.ts *  app/signout.ts *  app/link-flow.ts *  app/invitation-link.ts *
  app/boot.ts  app/compose.ts  app/App.tsx  auth.ts
  offline/login-store.ts  offline/signout-flag.ts *  offline/unlink-outcome.ts *
  screens/signin.tsx  screens/me.tsx  screens/team.tsx
  users-client.ts                            # 削除
```

依存の向き: 画面（`apps/web`）は `contracts` だけに依存し、`apps/api` と `infra` は `core` と `contracts` に依存する。`core` は `contracts` だけに依存する。`modules/teams/` は `modules/users/` を読まず、2 つのモジュールはどちらも `api-fn.ts` からだけ組み合わせる。招待の照合で使う Cognito の管理ポートは、`api-fn.ts` が `modules/users/cognito-admin.ts` で作った 1 つを両方へ渡す。Cognito の呼び出しは `core` が型だけを持ち、中身は `modules/users/cognito-admin.ts` が持つ。循環は無い。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

| パス | 種類 | 役割 | 依存する先 | モジュール | 新設・変更する関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/core/src/auth/verify-login-link.ts` | 新設 | つなぐログインの token を照合する | `authenticate.ts` の型・`tokens.ts` | `verify-login-link` | `verifyLoginToLink`（新設） |
| `packages/core/src/dispatch/types.ts`・`dispatch.ts` | 変更 | ハンドラーが外へ働きかける直前のリクエスト元の照合に、足す書き込みを渡せるようにする | `conditional-write` | `dispatch` | `checkRequesterOf`（変更）・`checkRequesterWithOf`（新設）。既存の `HandlerContext.checkRequester: () => Promise<boolean>` は型も意味も変えない。書き込みを足す照合は、別のメソッド `HandlerContext.checkRequesterWith: (extra: readonly TransactItem[]) => Promise<"ok" \| "requester_mismatch" \| "extra_conflict">` として足す。既存の真偽値の呼び出しを文字列の戻り値へ移す作業を生まないためである |
| `packages/core/src/auth/authenticate.ts` | 変更 | Cognito の管理ポートの型を足し、`CognitoLogin` に 2 項目を足す | `tokens.ts` | `authenticate` | `loginOf`（変更）。型 `CognitoAdmin`・`CognitoLogin`・`AuthReaders.cognitoIdentity` |
| `apps/api/src/modules/users/index.ts` | 新設 | 利用者の 7 操作のハンドラーを組む | `sessions.ts` ほか | `users` | `createUserHandlers`（新設） |
| `apps/api/src/modules/users/readers.ts` | 新設 | 認証が読む 3 つの読み手 | `contracts/rows/users`・`CognitoAdmin` | `users/readers` | `createAuthReaders`（新設） |
| `apps/api/src/modules/users/cognito-admin.ts` | 新設 | Cognito の SDK を 3 呼び出しのポートへ包む | `@aws-sdk/client-cognito-identity-provider` | `users/cognito-admin` | `createCognitoAdmin`（新設） |
| `apps/api/src/modules/users/writes.ts` | 新設 | 6 つの書き込みの組み立て | `core/conditional-write`・`core/idempotency`・`contracts/rows/users` | `users/writes` | `buildFirstSignin`・`buildRelink`・`buildLink`・`buildUnlinkLease`・`buildUnlink`・`buildLeaseRelease`（新設） |
| `apps/api/src/modules/users/sessions.ts` | 新設 | `sessions.create`・`sessions.delete` | `writes.ts` | `users/sessions` | `sessionsCreateHandler`・`sessionsDeleteHandler`（新設） |
| `apps/api/src/modules/users/profile.ts` | 新設 | `users.get`・`users.update` | `contracts/rows/users` | `users/profile` | `usersGetHandler`・`usersUpdateHandler`（新設） |
| `apps/api/src/modules/users/link.ts` | 新設 | `login_links.create`・`logins.create` | `core/auth`の `verifyLoginToLink`・`writes.ts` | `users/link` | `loginLinksCreateHandler`・`loginsCreateHandler`（新設） |
| `apps/api/src/modules/users/unlink.ts` | 新設 | `logins.delete` | `writes.ts`・`CognitoAdmin` | `users/unlink` | `loginsDeleteHandler`（新設） |
| `apps/api/src/modules/teams/index.ts` | 新設 | チームと席と招待の 11 操作のハンドラーを組む | 各ファイル | `teams` | `createTeamHandlers`（新設） |
| `apps/api/src/modules/teams/seats-of.ts` | 新設 | 認可が読む席の読み手 | `contracts/rows/teams` | `teams/seats-of` | `createSeatsOf`（新設） |
| `apps/api/src/modules/teams/rules.ts` | 新設 | 持ち主・招待・メールの照合の純粋な判定 | `contracts/rows` | `teams/rules` | `ownersRemainAfter`・`requesterIsOwner`・`invitationStateOf`・`emailMatches`（新設） |
| `apps/api/src/modules/teams/teams.ts` | 新設 | `teams.list`・`get`・`create`・`update` | `rules.ts` | `teams/teams` | `teamsListHandler`・`teamsGetHandler`・`teamsCreateHandler`・`teamsUpdateHandler`（新設） |
| `apps/api/src/modules/teams/seats.ts` | 新設 | `seats.list`・`update`・`delete` | `rules.ts` | `teams/seats` | `seatsListHandler`・`seatsUpdateHandler`・`seatsDeleteHandler`（新設） |
| `apps/api/src/modules/teams/invitations.ts` | 新設 | `invitations.list`・`create`・`accept`・`delete` | `rules.ts`・`core/auth` の `CognitoAdmin` の型 | `teams/invitations` | `invitationsListHandler`・`invitationsCreateHandler`・`invitationsAcceptHandler`・`invitationsDeleteHandler`（新設） |
| `apps/api/src/entries/api-fn.ts` | 変更 | 18 のハンドラーと本物の読み手を渡す。配線した 4 用途の表だけで起動する | 両モジュール | `entries/api-fn` | `defaultApiDeps`・`tableNamesOf`（変更）、`wiredOnlyDb`（新設）。「API の起点の配線」の節 |
| `infra/lib/deploy-guard.ts` | 変更 | `db-users` を作り直す反映の前の検査 | `assembly-check.ts` | `deploy-guard` | `protectedUsersTableOf`・`usersTableRecreated`・`checkUsersTableEmpty`・`guardUsersTable`・`runUsersTableGuard`（新設）、`main`（変更）。既存の `runDeployGuard` は中身も打つ時機（変更セットを作る前）も変えない |
| `infra/lib/pipeline-stack.ts` | 変更 | 反映の段の手順を、既存の検査 → 変更セットの作成 → 置き換えの検査 → 実行の順にする | `deploy-guard.ts` | `pipeline-stack` | `deployBuildSpec`（変更） |
| `infra/setup/nd-setup.ts` | 変更 | 自分で設置する人の反映にも同じ検査を打つ | `deploy-guard.ts` | `nd-setup` | `runDeploy`（変更） |
| `infra/lib/app-stack.ts` | 変更 | 表・関数・経路・権限を足す | `naming.ts` | `app-stack` | `AppStack` のコンストラクター（変更） |
| `apps/web/src/app/session-client.ts` | 新設 | `sessions.create` を送る | `contracts` | `session-client` | `createSession`（新設） |
| `apps/web/src/offline/login-store.ts` | 変更 | 控えに形の版を持たせ、古い形を消す | `crypto.ts`・`db.ts` | `login-store` | `confirmSignin`・`readSession`（変更） |
| `apps/web/src/offline/unlink-outcome.ts` | 新設 | 外しの最初の応答から次の動きと理由を決め、再開の動きをフラグから決める | なし | `unlink-outcome` | `unlinkOutcomeOf`・`resumeActionOf`（新設） |
| `apps/web/src/offline/signout-flag.ts` | 新設 | 途中のフラグの読み書き。保存先は `localStorage`（IndexedDB の外） | なし | `signout-flag` | `readFlag`・`updateFlag`（新設） |
| `apps/web/src/app/signout.ts` | 新設 | サインアウトと今のログインの外しの手順 | `signout-flag.ts`・`unlink-outcome.ts` | `signout` | `runSignout`・`runUnlinkCurrent`（新設） |
| `apps/web/src/app/link-flow.ts` | 新設 | ログインをつなぐ画面の流れ | `session-client.ts` | `link-flow` | `startLink`・`handleLinkReturn`・`confirmLink`（新設） |
| `apps/web/src/app/boot.ts` | 変更 | 起動の順を `sessions.create` の後に控えを置く形にする。招待のリンクから来た人を、サインインの後に同じ招待へ戻す | `session-client.ts`・`login-store.ts`・`invitation-link.ts` | `boot` | `boot`（変更） |
| `apps/web/src/app/invitation-link.ts` | 新設 | 招待のリンクを組み、サインインをまたいで戻る先を検査する | なし | `invitation-link` | `invitationLinkOf`・`safeReturnPath`（新設） |

画面の `signin.tsx`・`me.tsx`・`team.tsx`・`App.tsx`・`compose.ts`・`auth.ts` は、上の関数を呼ぶ配線と表示だけを変える。新設する関数も、シグネチャを変える関数も無いため、地図に名前を置かない。

## 利用者のモジュール

満たす決定: 決定 1・4・8・10、受け入れ条件 1・3〜7・9〜26

### 関数の仕様

この節の「ログインの組」は利用者と IdP のアカウントの対応を持つ行、「一意の行」は同じ IdP のアカウントを 2 人の利用者に結ばせない行、「対応の行」は Cognito の `sub` から利用者を引く行、「流れの行」はログインをつなぐ操作の進み具合を持つ行である（[データの文書](../docs/design/data.md)の行の名前）。`dispatch` は、認証・認可・冪等キー・操作の記録・書き込みの確定を行う #2 の振り分けの部品である。

型の定義: `UserModuleDeps = { cognito: CognitoAdmin; clock: Clock; config: UserModuleConfig }`。`UserModuleConfig` は、`api-fn.ts` が環境変数から 1 回組む設定である。持つ項目と、環境変数の名前・値の形は、「内部のデータと定数」の表が決める。

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createUserHandlers` | `modules/users/index.ts` | 新設 | `(deps: UserModuleDeps) => Readonly<Record<UserOperationName, Handler>>` | 7 操作のハンドラーを組み、`dispatch` が参照する操作名とハンドラーの対応表（`api-fn.ts`）へ渡す |
| `createAuthReaders` | `modules/users/readers.ts` | 新設 | `(db: Db, cognito: CognitoAdmin, idps: IdpNames) => Pick<AuthReaders, "userOfSubject" \| "sessionRevocation" \| "cognitoIdentity">` | 対応の行・取り消しの行・利用者プールの利用者を読む |
| `createCognitoAdmin` | `modules/users/cognito-admin.ts` | 新設 | `(client: CognitoIdentityProviderClient, userPoolId: string) => CognitoAdmin` | SDK の 3 つの呼び出しを 1 つのポートへ包む |
| `buildFirstSignin` | `modules/users/writes.ts` | 新設 | `(login: CognitoLogin, userId: Id<"usr">, nowIso: string) => TransactItem[]` | 初回の 4 行（利用者・ログインの組・一意の行・対応の行）を、行が無いときだけ書く条件（`putIfAbsent`）つきで組む |
| `buildRelink` | `modules/users/writes.ts` | 新設 | `(login: CognitoLogin, read: RelinkRead, nowIso: string) => TransactItem[]` | 付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい Cognito の `sub` を既存の利用者へ結び直す処理）。次の 3 つを 1 つのトランザクションで行う。(1) 前の対応の行を消す。(2) 新しい対応の行を書く。(3) 読んだ `version` を条件に、ログインの組と一意の行の `cognito_sub`・`bound_auth_time` を書き換える |
| `buildLink` | `modules/users/writes.ts` | 新設 | `(link: Stored<LoginLinkRow>, user: Stored<UserRow>, nowIso: string) => TransactItem[]` | つなぐ確定。流れの行を `used` へ、3 行を書き、利用者の `login_count` を 1 足す |
| `buildUnlinkLease` | `modules/users/writes.ts` | 新設 | `(user: Stored<UserRow>, idempotencyKey: string, target: { idp: "google" \| "github"; subject: string; cognitoSub: string; cognitoUsername: string }, clock: Clock, deleteSentAt?: string) => TransactItem` | 外しの借り。利用者の行の `unlink_lease` を `{ idempotency_key, expires_at, idp, subject, cognito_sub, cognito_username, delete_sent_at? }`（外す対象のログインを含む）にする置き換えを、`writeRow`（行の契約の検査）を通して組む。`deleteSentAt` は、`AdminDeleteUser` を送る直前に、自分の借りへ「削除を送った」印を書くときだけ渡す（印のある借りは、削除の結果が分からない状態を表す）。`expires_at` は、冪等キーの借りの期限（`lease_until`）と同じ表現にする。つまり、`packages/core/src/idempotency.ts` の `isoAfter(clock, IDEMPOTENCY_LEASE_MS)` を export して使い、末尾 `Z` の UTC の日時の文字列で書く（数値で書かない）。置き換えは、読んだ `version` を条件に組む。借りが無いか、同じ冪等キーか、期限を過ぎて復旧の判定を済ませた借りのときだけ呼ぶ（判定はハンドラーが読んだ行で行い、`version` の条件でその後の変化を外す） |
| `buildUnlink` | `modules/users/writes.ts` | 新設 | `(target: Stored<LoginRow>, user: Stored<UserRow>, binding: Stored<CognitoSubjectRow>) => TransactItem[]` | 外す確定。照合済みの 3 行（ログインの組・一意の行・対応の行）を読んだ版を条件に消し、`login_count` を 1 引いて `unlink_lease` を外す。利用者の行は、読んだ `version` と「`unlink_lease` の冪等キーが読んだ借りのまま」を条件にする。自分の外しの確定と、期限を過ぎた別の外しの確定を復旧で打つときの両方に使う。ログインの組と一意の行の削除には、読んだ版に加えて「`cognito_sub` が利用者の行の借りに記録した `cognito_sub` と同じ」を条件に入れる。付け替え（`buildRelink`）が同じ 2 行の版と `cognito_sub` を書き換えるため、付け替えと外しの確定は同じ行の条件付き書き込みで排他になり、新しい `sub` へ結び直したログインを消さない。対応の行は必須で、無い場合はこの関数を呼ぶ前に 409 `state_mismatch` で止める（復旧では、借りに記録した `cognito_sub` の対応の行が無ければ、対応の行を除く 2 行と利用者の行で組む） |
| `buildLeaseRelease` | `modules/users/writes.ts` | 新設 | `(user: Stored<UserRow>) => TransactItem` | 復旧で、借りに記録したログインが既に別の `sub` へ付け替えられていたときに使う。ログインの組と一意の行は消さず、`login_count` も変えず、利用者の行の `unlink_lease` だけを外す。条件は `buildUnlink` の利用者の行と同じ（読んだ `version` と、借りの冪等キーが読んだ借りのまま） |
| `sessionsCreateHandler` | `modules/users/sessions.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 主体が `human`（利用者の行がある人）なら自分の行を返す。`newcomer`（利用者プールには居るが、利用者の行がまだ無い人）なら、一意の行を読んで初回か付け替えを返す |
| `sessionsDeleteHandler` | `modules/users/sessions.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 取り消しの行を、無いときだけ書く。`ctx.sessionRevokedAt` があれば書かずに成功で返す |
| `usersGetHandler` | `modules/users/profile.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 利用者の行とログインの組を 1 回の読みで返す。`is_current` は主体の `cognitoSub` との一致で付ける |
| `usersUpdateHandler` | `modules/users/profile.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 呼び名・言語・時刻帯を、読んだ `version` を条件に置き換える。読んだ行の `unlink_lease` は書き換えずに残す |
| `loginLinksCreateHandler` | `modules/users/link.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | `open` の流れの行を書き、Cognito の認可の URL を返す |
| `loginsCreateHandler` | `modules/users/link.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 1 回の呼び出しの `items` に入る 2 種類のアイテムを処理する。交換のアイテム（`code` を token に交換する項目）は流れの行を `verified` へ進め、確定のアイテム（つなぐことを確定する項目）は `buildLink` の書き込み（ログインの組などの 3 行と流れの行の `used`）を返す |
| `loginsDeleteHandler` | `modules/users/unlink.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 対象の照合と `login_count` の判定を通った後に、リクエスト元の照合と同じトランザクションで外しの借りを置き、Cognito を 3 回呼んでから、`buildUnlink` の書き込みを返す |
| `loginOf` | `packages/core/src/auth/authenticate.ts` | 変更 | `(claims: CognitoClaims, deps: AuthDeps) => Promise<CheckResult<CognitoLogin>>` | `CognitoLogin` に `accountLabel`・`emailVerified` を載せる。シグネチャは変えない |

- `buildRelink` の `RelinkRead`
  - 事前条件: ハンドラーが一意の行・その利用者のログインの組・前の対応の行・利用者の行を強い整合で読み、各行を読んだ時点の版（`stored`）を持っている
  - 事後条件: `login_count` は変わらない。前の対応の行は、読んだ時点の版のままのときだけ消す
  - 副作用: 無し（書き込みは返すだけで、`dispatch` が確定する）
- `sessionsCreateHandler`
  - 事前条件: 主体は `human` か `newcomer`。`newcomer` の `login` は `authenticate` が利用者プールから得た値で、本文から採らない
  - 事後条件: `createdUserId` を、初回で利用者を作ったときだけ返す
  - 副作用: DynamoDB の強い整合の読み
- `loginsDeleteHandler`
  - 事前条件: Cognito を呼ぶ前に、次の照合をこの順にすべて通っている（期限を過ぎた別の借りがあれば、2 つの照合の間で先の外しを復旧する）。どれかに外れたら、借りを置かず Cognito も呼ばずに返す
    - 対象の照合（ハンドラーが行う）: 利用者の行・対象のログインの組の行（`USER#<利用者>` / `LOGIN#<idp>#<subject>`）・その `cognito_sub` の対応の行を強い整合で読む。ログインの組の行が無ければ 404 `not_found`。アイテムの `bound_auth_time` がログインの組の行と違えば 409 `version_mismatch`。対応の行が無いか、`user_id` が今の利用者でなければ 409 `state_mismatch`。利用者の行の `login_count` が 2 未満なら 409 `last_login`。`unlink_lease` が別の冪等キーで期限の前なら 409 `in_progress`
    - 先の外しの復旧（ハンドラーが行う）: `unlink_lease` が別の冪等キーで期限を過ぎていれば、先の外しが Cognito の利用者を消したかどうかを確かめ、消していれば先の確定を代わりに書く。借りに記録した `cognito_username` で `AdminGetUser` を呼び、結果と借りの削除を送った印（`delete_sent_at`）の有無で、次のように分ける。`AdminGetUser` に届かなければ例外を投げ、リクエスト全体の 503 `unavailable` にする
      - 記録した `cognito_sub` の利用者が返り、印が無い: 先の外しは `AdminDeleteUser` を送っておらず、これからも送らない。印の書き込みは借りを置いた後の `version` を条件にするので、この後に自分が借りを置き換えると、先の外しの印の書き込みは外れて `AdminDeleteUser` へ進めない。そのまま次の照合へ進む（自分の借りで置き換える）
      - 記録した `cognito_sub` の利用者が返り、印がある: 先の削除の結果が分からない（応答が届かなかった削除が、後から Cognito で終わることがある）。結果が分からないまま別のログインの削除へ進まない。先の外しの削除を代わりに送り直す。`ctx.checkRequester()` が真のときだけ、記録した `cognito_username` へ `AdminDeleteUser` を呼ぶ（偽なら 409 `state_mismatch`）。成功するか `UserNotFoundException` なら、次の「利用者が無い」と同じ確定へ進む。失敗か応答が無ければ、何も書かずにリクエスト全体の 503 `unavailable` にする。借りは印つきのまま残るので、次の要求も同じ送り直しから始め、結果が分かるまで別のログインを消さない
      - 利用者が無いか `sub` が違う: 先の外しは Cognito の利用者を消した後に止まっている。借りに記録した対象のログインの組・一意の行・対応の行を強い整合で読む。ログインの組と一意の行の `cognito_sub` が借りに記録した `cognito_sub` と同じなら、`buildUnlink` で先の外しの確定を組む。違うか行が無ければ、同じ IdP のアカウントで入り直した付け替え（`buildRelink`）が新しい `sub` へ結び直したログインなので、消さずに `buildLeaseRelease` で借りだけを外す。組んだ書き込みを `ctx.checkRequesterWith(...)` で書く
      - 復旧の書き込みの結果: `ok` なら、対象の照合から読み直す（復旧で `login_count` が 1 になれば 409 `last_login`）。`requester_mismatch` は読み直しても解消しないので、すぐに 409 `state_mismatch` を返す。`extra_conflict`（付け替えや別の要求が先に行を変えた）だけを、対象の照合から読み直してやり直す。やり直しは、下のリクエスト元の照合の `extra_conflict` と同じ `DISPATCH_REBUILD_LIMIT` の回数に数え、使い切ればリクエスト全体の 503 `unavailable`
    - リクエスト元の照合（`dispatch` が行う）: `ctx.checkRequesterWith([buildUnlinkLease(...)])` の戻り値を `=== "ok"` で比べ、`ok` のときだけ Cognito へ進む。`requester_mismatch` なら 409 `state_mismatch`。`extra_conflict`（借りの条件が外れた）なら、対象の照合から読み直してやり直す。やり直しは `DISPATCH_REBUILD_LIMIT` 回までで、使い切ればリクエスト全体の 503 `unavailable`
  - 事後条件: 3 つの呼び出し（`AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser`）をこの順に行い、各呼び出しが成功したときだけ次の呼び出しへ進む。`AdminGetUser` が利用者を返さない、または対応の行の `cognito_sub` と別の `sub` を返したときは、残る 2 つを呼ばずに確定の書き込みへ進む。`AdminDeleteUser` を呼ぶ前に、自分の借りへ削除を送った印を書く（`ctx.checkRequesterWith([buildUnlinkLease(..., 今の時刻)])`。条件は借りを置いた後の `version`）。`ok` のときだけ `AdminDeleteUser` を呼ぶ。`requester_mismatch` なら 409 `state_mismatch`、`extra_conflict` なら対象の照合から読み直し（同じ `DISPATCH_REBUILD_LIMIT` の回数に数える）、どちらも `AdminDeleteUser` を呼ばない。借りが期限を過ぎて別の外しに置き換えられていれば、この条件が外れるので、未送信のまま止まる（設計書の決定 10）。自分の借りに既に印があるとき（同じ冪等キーの送り直し）は印を書き直さず、`ctx.checkRequester()` が真なら `AdminDeleteUser` から続ける。`AdminDeleteUser` が失敗するか応答が無ければ、例外を投げてリクエスト全体の 503 `unavailable` にする。印は残り、結果が分かるまで別のログインの削除は始まらない（上の復旧）。3 つが終わるか省かれた後にだけ、照合済みの 3 行を渡した `buildUnlink` の書き込みを返す。利用者の行は、最後に書いた後の行（借りを置いた書き込みと印の書き込みで `version` が上がり、`unlink_lease` を持つ行）を渡す。`dispatch` が確定の外れでハンドラーを呼び直したときも、Cognito を呼ぶ前に同じ 2 つの照合をやり直す（自分の借りがあれば借りの条件は通る）
  - 副作用: DynamoDB の強い整合の読みと借りの書き込み、利用者プールの `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser`

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `sessionsCreateHandler` | 一意の行が別の利用者のもの | 同じ IdP のアカウントが別の利用者に結ばれている | `buildFirstSignin` の条件の外れ | 呼び出し元へ返す | アイテムの 409 `already_linked` | 何も書かれない。サインインし直せる |
| `sessionsCreateHandler` | 付け替えで読んだ行が変わった | 並んだ書き込み | `buildRelink` の条件の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない。送り直せる |
| `createAuthReaders` | 表か利用者プールに届かない | 障害 | 読みの例外 | 呼び出し元へ返す（`authenticate` が `unavailable` にする） | リクエスト全体の 503 `unavailable` | 再実行できる |
| `usersUpdateHandler` | 読んだ `version` が古い | 並んだ更新 | `replaceIfVersion` の条件の外れ | 呼び出し元へ返す | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| `loginsDeleteHandler` | 利用者プールの呼び出しの失敗 | 障害・権限 | `CognitoAdmin` の例外（`UserNotFoundException` を除く） | 止める（行を書かず例外を投げる） | リクエスト全体の 503 `unavailable` | 行は変わらない。同じ冪等キーで最初からやり直せる |
| `loginsDeleteHandler` | 最後のログイン | `login_count` が 1 | Cognito を呼ぶ前の利用者の行の読み | 呼び出し元へ返す（Cognito を呼ばない） | アイテムの 409 `last_login` | 何も変わらない |
| `loginsDeleteHandler` | 対象のログインの組の行が無い | 別のタブで外した | Cognito を呼ぶ前の読み | 呼び出し元へ返す（Cognito を呼ばない） | アイテムの 404 `not_found` | 何も変わらない |
| `loginsDeleteHandler` | `bound_auth_time` が違う | 画面が読んだ後に外して結び直した | Cognito を呼ぶ前の読み | 呼び出し元へ返す（Cognito を呼ばない） | アイテムの 409 `version_mismatch` | 何も変わらない。読み直して送り直す |
| `loginsDeleteHandler` | 対応の行が無い・別の利用者を指す | 結び付けが変わった | Cognito を呼ぶ前の読み | 呼び出し元へ返す（Cognito を呼ばない） | アイテムの 409 `state_mismatch` | 何も変わらない |
| `loginsDeleteHandler` | 同じ利用者の別のログインの外しが途中 | 並んだ外し | `unlink_lease` の読みか、借りの条件の外れ | 呼び出し元へ返す（Cognito を呼ばない） | アイテムの 409 `in_progress` | 何も変わらない。待って同じ冪等キーで送り直すと、先の外しの確定の後なら 409 `last_login` になりうる |
| `loginsDeleteHandler` | 期限を過ぎた別の外しの借りが残っている | 先の外しが確定の前に止まった | `unlink_lease` の読み | 先の外しを復旧する（対象の Cognito の利用者が消えていれば先の確定を書く。ただし、その後に付け替えで新しい `sub` へ結び直したログインは消さず、借りだけを外す。利用者が残り削除を送った印があれば、先の削除を送り直して結果を確かめてから確定を書く。印が無ければ借りを置き換える）。その後に読み直して続ける | 読み直した後の結果（`login_count` が 1 になれば 409 `last_login`）。リクエスト元の照合に外れれば 409 `state_mismatch`。先の削除の送り直しに失敗すれば 503 `unavailable` | 復旧の確定は 1 回だけ書かれる（利用者の行の `version` と借りの冪等キーを条件にする）。先の外しを同じ冪等キーで送り直すと、行が無いので 404 `not_found` |
| `loginsDeleteHandler` | `AdminGetUser` が利用者を返さない・別の `sub` を返す | 利用者プールの利用者が先に消えた | 呼び出しの結果 | 失敗とせず続ける（残る 2 つを呼ばずに行を消す） | 成功 | 再実行しても同じ結果 |
| `loginsDeleteHandler` | 確定のトランザクションが外れた | `users.update` などが利用者の行の `version` を上げた | `onConflict: "rebuild"` | 再試行（`dispatch` が呼び直す。Cognito を呼ぶ前の照合をやり直す） | 呼び直しの結果 | 借りは自分のものなので別の外しは割り込めない。呼び直しは `AdminGetUser` が利用者を返さず、Cognito を再び消さない |
| `loginsCreateHandler` | 流れの行の照合の外れ・期限切れ・`code` の交換の失敗 | 流れを外れた戻り | 流れの行の読みと `verifyLoginToLink` | 呼び出し元へ返す | アイテムの 409 `link_invalid`・`already_linked`・`account_unidentifiable`・`state_mismatch` | 結ばない。流れを始め直せる |
| `loginLinksCreateHandler` | 連携を有効にしていない IdP | 設定の値が無い | `config.linkIdps` の照合 | 呼び出し元へ返す | アイテムの 409 `link_invalid` | 何も書かない |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `sessionsCreateHandler` | 主体が `human` | 利用者の行を読んで返す。書き込みは無い |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行が無い | `buildFirstSignin` の 4 件を返し、`createdUserId` を付ける。利用者の ID は `newId("usr", clock)` |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が同じ | 既にある利用者として返す。書き込みは無い（冪等キーの送り直し） |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が違う | `buildRelink` の書き込みを返す |
| `loginsCreateHandler` | 流れの行が `open`・期限の前 | `verifyLoginToLink` を通し、`verified` への書き換え 1 件を返す |
| `loginsCreateHandler` | 流れの行が `verified` か `used` で、冪等キーが同じ | 行に残した結果を返す。書き込みも交換も無い |
| `loginsCreateHandler` | 確定のアイテムで流れの行が `verified` | 候補の利用者を `AdminGetUser` で確かめ、`buildLink` を返す |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `UserModuleConfig` | 型 | `modules/users/index.ts` | 上の型の定義のとおり。環境変数から `api-fn.ts` が組む |
| `CognitoAdmin` | 型（ポート） | `packages/core/src/auth/authenticate.ts` | `getUser(username)`・`globalSignOut(username)`・`deleteUser(username)` の 3 つ。`getUser` は `sub`・`identities`・`email`・`email_verified` を返し、利用者が無ければ `null` |
| 環境変数の名前 | 名前 | `infra/lib/naming.ts`（`apiEnvNames` を 1 か所だけ持つ。`app-stack.ts` と `defaultApiDeps` は文字列を直に書かず、これを読む） | 下の表のとおり |
| `LOGIN_LINK_TTL_MS` | 定数 | `packages/core/src/auth/authenticate.ts`（既存） | 600,000。流れの行の期限。この設計は値を変えない |
| `COGNITO_CALL_TIMEOUT_MS` | 定数 | `modules/users/cognito-admin.ts` | 3,000。`createCognitoAdmin` が SDK のクライアントの 1 回の要求の上限に設定する。呼び出し元が待つ上限であり、Cognito の側の処理の終わりを約束しない。そのため、`AdminDeleteUser` が上限までに応答しなかった場合は、削除の結果を分からないものとして扱う（借りの `delete_sent_at`） |
| `IDEMPOTENCY_LEASE_MS` と `api-fn` のタイムアウトの関係 | 条件 | `packages/core/src/idempotency.ts`（既存の定数）・`infra/lib/app-stack.ts` | `IDEMPOTENCY_LEASE_MS`（20,000）は `api-fn` のタイムアウト（10 秒）より長い。Cognito の 3 回の呼び出しは同じ関数の実行の中で行うため、借りを置いたリクエストは借りの期限の前に必ず終わる。`AppStack` は `api-fn` のタイムアウトに `API_FUNCTION_TIMEOUT_MS` を使い、値を写さない。スタックのテストがこの条件を確かめる |

次の環境変数は、`app-stack.ts` が設定し、`defaultApiDeps` が読む。DynamoDB の表の名前の環境変数の名前は、既存の `tableEnvOf`（`<用途の大文字>_TABLE`）のままにする。ただし、この設計のスタックが渡すのは `USERS_TABLE`・`TEAMS_TABLE`・`AUDIT_TABLE`・`IDEMPOTENCY_TABLE` の 4 つだけで、ほかの 6 用途の表はまだ無い。表の名前の組み方は「API の起点の配線」の節で決める。

| 名前 | 値の形 | 読む先 |
| --- | --- | --- |
| `COGNITO_USER_POOL_ID` | 利用者プールの ID | `createCognitoCheck`・管理ポート |
| `COGNITO_APP_CLIENT_ID` | アプリのクライアントの ID | `createCognitoCheck`・`UserModuleConfig` |
| `COGNITO_AUTHORIZE_URL` | 認可の端点の URL（https） | `UserModuleConfig` |
| `COGNITO_TOKEN_URL` | トークンの端点の URL（https） | `UserModuleConfig` |
| `WEB_ORIGIN` | 画面のオリジン（https の origin。末尾の `/` 無し） | `UserModuleConfig` |
| `IDP_NAMES` | JSON。`{"google": "<Cognito での IdP の名前>", "github": "<同左>"}` | `UserModuleConfig` |
| `ENABLED_IDPS` | 連携を有効にする IdP をコンマで区切った文字列（例 `google,github`）。1 つ以上 | `UserModuleConfig` |
| `LOGIN_PROMPT` | 認可の URL の `prompt` パラメーターの値。空なら付けない | `UserModuleConfig` |

必須の値が無いか形が違うときは、`defaultApiDeps` が、要求をすべて拒む構成（失敗側に倒す構成）で組む。拒む応答の状態コード（503 か 401）は、この設計では決めず、振り分け（`dispatch`）が既存の決まりで返す。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ IdP のアカウントでの初回の `sessions.create` が 2 つ | IdP の主体の一意の行 | `putIfAbsent`。後の方は条件が外れて `already_linked` になるか、読み直して既存の利用者として返る | 冪等キーは、検証した `sub` と `auth_time` の組ごとに区別する。送り直しは初回の結果を返す |
| 別々のログインを外す `logins.delete` が 2 つ | 利用者の行の `login_count` と、Cognito の利用者 | Cognito を呼ぶ前に、利用者の行の `version` を条件に外しの借り（`unlink_lease`）を置く。借りを置けた 1 つだけが Cognito を呼ぶ。後の方は 409 `in_progress` を受けるか、先の確定の後に読み直して 409 `last_login` になり、どちらも Cognito を呼ばない（設計書の決定 10） | 同じ冪等キーの送り直しは自分の借りを持つので、Cognito の呼び出しから続けて同じ結果になる。借りは `IDEMPOTENCY_LEASE_MS` で切れ、止まったリクエストが借りを持ち続けない。ただし、期限を過ぎた借りは上書きせず、記録した対象で先の外しを復旧してから進む。借りに削除を送った印があり結果が分からない間は、先の削除を送り直して結果が分かるまで、別の外しは Cognito の利用者を消さない |
| 期限を過ぎた外しの復旧と、同じ IdP のアカウントでの入り直し（付け替え） | ログインの組と一意の行 | 付け替え（`buildRelink`）と復旧の確定（`buildUnlink`）は、どちらも 2 行の読んだ版を条件にする。復旧の確定は、さらに `cognito_sub` が借りに記録した値と同じことを条件にする。付け替えが先なら復旧の条件が外れ、読み直すと `sub` が違うので `buildLeaseRelease` で借りだけを外す | 付け替えたログインは消えない |
| `logins.delete` と `users.update` | 利用者の行 | 同じ `version` 条件。外しの確定の方が外れたら組み直す。`users.update` は `unlink_lease` を書き換えずに残す | 同上 |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `sessionsCreateHandler` | 初回・既存・付け替えの別 | info | token・`sub`・メールアドレス・IdP の主体 |
| `loginsDeleteHandler` | Cognito の呼び出しごとの結果の種類（成功・利用者が無い・失敗の名前） | info・warn | `username`・メールアドレス |
| `createCognitoAdmin` | 呼び出しの名前と失敗の名前 | warn | 応答の本文 |

操作の記録（audit）は `dispatch` が 1 操作 1 件で書く。ハンドラーは書かない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createCognitoAdmin` | `@aws-sdk/client-cognito-identity-provider` | 設計書の外部の調査 LIB1。`grep -rn "cognito-identity-provider" apps packages` | 使う。`apps/api/package.json` へ 3.1170.0 で足す |
| `createAuthReaders` | `core/db` の `Db.get`・`readRow` | `grep -n "userOfSubject" packages apps` | 使う。読み手の型は `core` が持ち、本体は無いため作る |
| `buildFirstSignin`・`buildRelink`・`buildLink`・`buildUnlinkLease`・`buildUnlink`・`buildLeaseRelease` | `putIfAbsent`・`replaceIfVersion`・`deleteIfVersion`・`cond`、借りの期限の `IDEMPOTENCY_LEASE_MS` | `grep -n "export function" packages/core/src/conditional-write.ts`、`grep -n "IDEMPOTENCY_LEASE_MS" packages/core/src/idempotency.ts` | 使う。6 つの組み方だけを作る。借りの期限は新しい定数を作らない |
| `sessionsCreateHandler` ほか 6 つのハンドラー | `core/dispatch` の `Handler` 型 | `grep -n "export type Handler" packages/core/src/dispatch/types.ts` | 型を使う。本体は作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `buildFirstSignin` | 4 件がすべて `putIfAbsent`・同じ `login_count` 1 | 利用者の ID の接頭辞 | 一意の行の条件を外すと落ちる |
| `buildRelink` | 前の対応の行の削除・新しい対応の行・2 行の書き換えで `login_count` が変わらない | `bound_auth_time` の更新 | 前の対応の行が変わっていたら条件が外れる |
| `sessionsCreateHandler` | 初回・2 回目・付け替えの 3 つ | 冪等キーの送り直しで行が増えない | `already_linked`・`state_mismatch` |
| `loginsDeleteHandler` | 3 行が消え `login_count` が減り、借りが外れる。ログインが 2 つの利用者で、1 つ目の外しが `AdminDeleteUser` の後、確定の前に止まった状態（偽物の Cognito に 1 つ目の利用者が無く、表に借りと 3 行が残る）から、借りの期限の後に 2 つ目の外しを送ると、1 つ目の確定を復旧して 409 `last_login` を返し、2 つ目の Cognito の利用者に `AdminDeleteUser` を呼ばない。偽物の Cognito に 1 つ目の利用者が残り、借りに削除を送った印が無ければ、借りを置き換えて 2 つ目を外す。1 つ目の利用者が消えた後に、同じ IdP のアカウントで入り直して付け替え（新しい `sub`）が済んでいれば、借りの期限の後の 2 つ目の外しは、付け替えたログインの組と一意の行を消さずに借りだけを外す（偽物の表で付け替えを復旧の読みと書きの間に入れると、復旧の書き込みが `extra_conflict` で外れ、読み直して借りだけを外す） | `login_count` が 2 と 1（1 は Cognito を呼ばずに `last_login`）。借りの期限の前と後。1 つ目の外しの `AdminDeleteUser` が応答しないまま止まった状態（偽物の Cognito に 1 つ目の利用者が残り、借りに印がある）から 2 つ目の外しを送ると、2 つ目の Cognito の利用者へ `AdminDeleteUser` を呼ばない。1 つ目の削除の送り直しが成功すれば 1 つ目を確定して 409 `last_login`、失敗すれば 503 で借りが残る。借りを置き換えられた後の 1 つ目の外しは、印の書き込みが外れて `AdminDeleteUser` を呼ばない | 復旧の書き込みで `checkRequesterWith` が `requester_mismatch` を返すと、読み直さず 1 回で 409 `state_mismatch` を返す。`extra_conflict` が続くと `DISPATCH_REBUILD_LIMIT` 回で 503 になる。Cognito の失敗は 503 で行が変わらない。利用者が無ければ残る 2 つを呼ばない。ログインの組の行が無いと 404、`bound_auth_time` が違うと `version_mismatch`、対応の行が無いか別の利用者だと `state_mismatch` で、どれも Cognito を呼ばない。並んだ 2 つの外しで 1 つ残り、外せなかった側は Cognito の偽物の呼び出しが 0 回で、残したログインの token が `authenticate` を通る（DynamoDB の行数だけで確かめない） |
| `buildUnlinkLease`・`buildUnlink`・`buildLeaseRelease` | 借りの置き換えと、削除を送った印の書き込みと、3 行の削除・借りの外し。借りだけの外しは、ログインの組・一意の行・`login_count` を変えない。組んだ利用者の行が、生成した行の契約（`unlink_lease.expires_at` と `delete_sent_at` は末尾 `Z` の日時）を通り、その行だけが保存される | 期限ちょうどの借り・同じ冪等キーの借り | 別の冪等キーの期限の前の借りで条件が外れる。`expires_at` を数値で組むと、行の契約に通らず落ちる。`binding` を渡さない呼び出しは型で通らない。`buildUnlink` の削除の条件から「`cognito_sub` が借りの記録と同じ」を外すと、付け替えた後のログインを消すテストで落ちる |
| `loginsCreateHandler` | 交換で `verified`、確定で 3 行と `login_count` | `LOGIN_LINK_TTL_MS` の境 | 別のセッションからの送り直しは `link_invalid`。メール無しは `account_unidentifiable` |
| `usersGetHandler`・`usersUpdateHandler` | 一覧と更新 | 33 字の呼び名・空の時刻帯 | 古い `version` は 409 |
| `createAuthReaders` | 3 つの読み | 取り消しの行の TTL 後も行があれば返す | 表に届かないと投げる |

## チームのモジュール

満たす決定: 決定 1・2・3・5、受け入れ条件 27〜35。R9 の招待のリンクの画面側は「画面の利用者の部分」にある

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createTeamHandlers` | `modules/teams/index.ts` | 新設 | `(deps: TeamModuleDeps) => Readonly<Record<TeamOperationName, Handler>>` | 11 操作のハンドラーを組む。`TeamModuleDeps` は `{ clock: Clock; cognito: CognitoAdmin }` |
| `createSeatsOf` | `modules/teams/seats-of.ts` | 新設 | `(db: Db) => ScopeReader["seatsOf"]` | 利用者の席の候補を席の索引（`user-seats`。GSI）から読み、各候補の席の行を表の本体から強い整合で読み直して、今もある席だけを、本体の行の役割で返す |
| `ownersRemainAfter` | `modules/teams/rules.ts` | 新設 | `(seats: readonly SeatRow[], change: { kind: "role" \| "delete"; userId: Id<"usr">; role?: SeatRole }) => boolean` | 変えた後に持ち主が 1 人以上残るかを返す |
| `requesterIsOwner` | `modules/teams/rules.ts` | 新設 | `(seats: readonly Stored<SeatRow>[], userId: Id<"usr">) => Stored<SeatRow> \| null` | 読んだ席の中から要求した人の席を探し、役割が `owner` ならその席（版つき）を、そうでなければ `null` を返す |
| `invitationStateOf` | `modules/teams/rules.ts` | 新設 | `(row: InvitationRow, nowMs: number) => "pending" \| "accepted" \| "withdrawn" \| "expired"` | 招待の状態を、受けた時刻・取り下げの時刻・期限から導く。受け済みと取り下げ済みを期限より先に判定する。値の名前は公開の契約（`invitations.list` の `state`）と同じにし、変換を挟まない |
| `emailMatches` | `modules/teams/rules.ts` | 新設 | `(invitationEmail: string, current: { email?: string; emailVerified: boolean } \| null) => boolean` | 受ける時点で利用者プールから読んだ、要求したセッションのログインの属性が、検証済みで招待のメールと一致するかを返す。`current` が `null`（利用者が無い・`sub` が違う）なら偽 |
| `teamsListHandler`・`teamsGetHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | 席を持つチームだけを返す。一覧には席の無いチームを載せず、取得では 404 `not_found` を返す |
| `teamsCreateHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | チームの行と作った人の持ち主の席を 1 つのトランザクションで書く |
| `teamsUpdateHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | 持ち主だけが名前を、読んだ `version` を条件に変える |
| `seatsListHandler` | `modules/teams/seats.ts` | 新設 | `(deps) => Handler` | チームの席を返す |
| `seatsUpdateHandler`・`seatsDeleteHandler` | `modules/teams/seats.ts` | 新設 | `(deps) => Handler` | 試行ごとに要求した人が今も持ち主であることを確かめ、持ち主が 0 人にならないときだけ、席の変更と削除を、チームの行の `version`・要求した人の席の版と役割・ほかの持ち主の席の版を条件に確定する |
| `invitationsListHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 招待を、`invitationStateOf` が返す状態（`pending`・`accepted`・`withdrawn`・`expired`）つきで返す |
| `invitationsCreateHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 試行ごとに要求した人の席を強い整合で読み、`requesterIsOwner` で今も `owner` であることを確かめる。通れば、招待の行を `INVITATION_TTL_MS` の期限つきで書く書き込みと、要求した人の席が読んだ `version` のままで役割が `owner` であることの確認（`check`。`onConflict: "rebuild"`）を、1 つのトランザクションで書く |
| `invitationsAcceptHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 要求したセッションのログインを、受ける直前のサインインで利用者プールに書かれた属性で照合する。最初に要求の token のサインインの新しさを確かめ、古ければ招待を読まずに 409 `reauth_required` を返す。次に招待の行の有無と `emailMatches` を判定し、招待が無いか一致しなければ 404 `not_found` を返す。その後に状態を判定し、`pending` のときだけ席と受けた印を、照合に使ったログインの組の行の確認と同じトランザクションで書く。状態の 409 は一致した人にだけ返す |
| `invitationsDeleteHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | `pending` と `expired` の招待に取り下げの印を書く。`invitationsCreateHandler` と同じく、試行ごとに要求した人が今も `owner` であることを確かめ、その席の `version` と役割の確認（`check`）を取り下げの書き込みと同じトランザクションに入れる |

- `createSeatsOf`
  - 事前条件: `db` は `db-teams` の表の本体と席の索引（`user-seats`）を読める
  - 事後条件: 次の 2 段で読む。(1) 席の索引を結果整合で問い合わせ、候補（チームの ID）を得る。GSI は強い整合の問い合わせを受けないため、ここでは `ConsistentRead` を付けない（[Query の仕様](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html)）。(2) 候補ごとに、表の本体の席の行（`TEAM#<チーム>` / `SEAT#<利用者>`）を強い整合で読み直し、行がある候補だけを、本体の行の役割で返す。索引にまだ載っていない新しい席は返さない（見えない側に倒す）。席が無ければ空配列。既存の `ScopeReader.seatsOf` の契約（`packages/core/src/authorize.ts`）のとおりである
  - 副作用: DynamoDB の結果整合の問い合わせと、強い整合の読み
- `seatsUpdateHandler`・`seatsDeleteHandler`
  - 事前条件: 最初の認可は、主体をチームの持ち主として通している。ただし `dispatch` は呼び直しのときも最初の認可の結果を渡すため、ハンドラーは試行ごとに持ち主であることを確かめ直す
  - 事後条件: 試行ごとに、チームの行と席を強い整合で読み、`requesterIsOwner` で要求した人の席が今も `owner` であることを確かめる。席が無ければ 404 `not_found`、`member` なら 403 `role_insufficient` を返し、何も書かない。通れば、次の 4 つを 1 つのトランザクションにまとめる。(1) 席の行の更新か削除。(2) チームの行の `version` を 1 上げる更新。(3) 要求した人の席が、読んだ `version` のままで役割が `owner` であることの確認（`check`。要求した人が対象の席と同じなら (1) の条件に足して 1 件にする）。(4) ほかの持ち主の席が変わっていないことの確認（`check`）。(2)〜(4) の条件は `onConflict: "rebuild"`（条件が外れたときは、読み直して組み直す）
  - 副作用: DynamoDB の強い整合の読み
- `invitationsAcceptHandler`
  - 事前条件: 主体は `human`
  - 事後条件: 判定の順は次のとおりである
    0. 主体の `authTime`（要求の token の `auth_time`。エポックの秒）の 1,000 倍が、時計の今の時刻から `INVITATION_REAUTH_MS` を引いた時刻より前なら、409 `reauth_required` を返し、招待も利用者プールも読まない。利用者プールは、IdP が属性を返さなかったサインインでも前の値を残し、サインインし直していないセッションでも最後に保存した値を返すため、受ける直前のサインインの値だけで照合する（設計書の決定 2）
    1. 招待の行を強い整合で読む。無ければ 404 `not_found`
    2. 主体の対応の行と、その対応の行が指すログインの組の行を強い整合で読む。ログインの組の `idp` が `INVITATION_EMAIL_IDPS` に無ければ、招待が無いときと同じ 404 `not_found`。対応の行の `cognito_username` で利用者プールを読み（`AdminGetUser`）、`sub` が主体の `sub` と同じときの `email`・`email_verified` を `emailMatches` に渡す。偽なら、招待が無いときと同じ 404 `not_found`。利用者プールに届かなければ、例外を投げてリクエスト全体の 503 `unavailable` にし、席を作らない
    3. `invitationStateOf` で状態を判定する。渡す時刻は時計の今の時刻で、`invitations.list` と同じ判定にする。一覧で `pending` と出ている招待を、受ける側だけ早く期限切れにしない。受け済み・取り下げ済み・期限切れの 409 は 2 を通った後にだけ返し、招待の相手でない人には状態を知らせない。状態が `pending` なら、確定に要る残り時間を、状態とは別に確かめる。時計の今の時刻に `INVITATION_COMMIT_MARGIN_MS` を足した時刻を「確定の上限」とする。席を確定するのはこの処理の中で、関数のタイムアウトより後にはならないため、確定の上限で期限内なら、確定の時点でも期限内である。`expires_at` が確定の上限以前なら、席を作らずに 409 `invitation_expiring` を返す。画面は「この招待はまもなく期限が切れるため、受けられませんでした。持ち主に招待を作り直してもらってください」と案内する
    4. `pending` なら、次の 3 つを 1 つのトランザクションで書く。招待の行の受けた印（読んだ `version` と、`expires_at` が確定の上限より後であることを条件にする。`expires_at` は末尾 `Z` のミリ秒までの UTC の日時で、確定の上限も同じ形の文字列で渡すので、文字列の大小で比べられる）。席の追加（`putIfAbsent`）。照合に使ったログインの組の行が、同じ `user_id` で、読んだ `cognito_sub` と `version` のままであることの確認（`check`）。リクエスト元の対応の行とセッションの取り消しの行は、`dispatch` が足す照合が確かめる
  - 招待を受けても、チームの行の `version` を上げない。ログインの組の行の `account_label`・`email_verified`（表示のための写し）は照合に使わない
  - 副作用: DynamoDB の強い整合の読みと、利用者プールの `AdminGetUser`

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 最後の持ち主になる | 持ち主が 1 人だけの席の変更 | `ownersRemainAfter` が偽 | 呼び出し元へ返す | アイテムの 409 `last_owner` | 何も変わらない |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 要求した人がもう持ち主でない | 別の持ち主が先にその人を外すかメンバーにした | 試行ごとの `requesterIsOwner` | 呼び出し元へ返す | アイテムの 403 `role_insufficient`（席が無ければ 404 `not_found`） | 何も変わらない |
| `seatsUpdateHandler`・`seatsDeleteHandler` | チームの行・要求した人の席・ほかの持ち主の席が変わっていた | 並んだ席の変更 | トランザクションの条件の外れ | 再試行（`dispatch` が呼び直し、読み直して要求した人の役割と持ち主の人数を判定し直す） | 呼び直しの結果 | 呼び直しても二重に書き込まれない |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 対象の席が読んだ `version` と違う | 並んだ更新 | 席の行の条件の外れ | 呼び出し元へ返す | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| `invitationsAcceptHandler` | 招待が受け済み・取り下げ済み・期限切れ | 状態 | `invitationStateOf`（時計の今の時刻） | 呼び出し元へ返す | アイテムの 409 `invitation_accepted`・`invitation_withdrawn`・`invitation_expired` | 何も変わらない |
| `invitationsAcceptHandler` | 期限内だが、確定に要る残り時間が無い | 期限まで `INVITATION_COMMIT_MARGIN_MS` 以下 | 確定の上限と `expires_at` の比べ | 呼び出し元へ返す | アイテムの 409 `invitation_expiring`。画面は「まもなく期限が切れるため受けられない。持ち主に作り直してもらう」と案内する | 何も変わらない。持ち主が招待を作り直せば受けられる |
| `invitationsAcceptHandler` | メールが一致しない・招待が無い | 招待の相手でない。または、IdP 側でメールアドレスを変えた後にサインインし直し、利用者プールの値が変わった | `emailMatches` と招待の行の読み | 呼び出し元へ返す | アイテムの 404 `not_found`（どちらも同じ本文） | 何も変わらない |
| `invitationsAcceptHandler` | サインインが古い | 要求の token の IdP でのサインインから `INVITATION_REAUTH_MS` を過ぎている | 主体の `authTime` | 呼び出し元へ返す（招待を読まない） | アイテムの 409 `reauth_required`。画面は IdP のサインインし直しへ送る | 何も変わらない。サインインし直した後に送り直せる |
| `invitationsAcceptHandler` | 利用者プールに届かない | 障害・権限 | `CognitoAdmin` の例外 | 止める（席を作らず例外を投げる） | リクエスト全体の 503 `unavailable` | 何も変わらない。再実行できる |
| `invitationsAcceptHandler` | 照合に使ったログインが外された・付け替わった | 照合の後に別のセッションで `logins.delete` などが確定した | ログインの組の行の `check` の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 席も受けた印も書かれない |
| `invitationsAcceptHandler` | 既に席を持つ | 同じ人が 2 回受けた | 席の `putIfAbsent` の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 受け済みの印は変わらない |
| `invitationsDeleteHandler` | 受け済みか取り下げ済み | 状態 | `invitationStateOf` | 呼び出し元へ返す | アイテムの 409 `invitation_accepted`・`invitation_withdrawn` | 何も変わらない |
| `invitationsCreateHandler`・`invitationsDeleteHandler` | 要求した人がもう持ち主でない | 最初の認可の後に、別の持ち主がその人の席を外すかメンバーにした | 試行ごとの `requesterIsOwner`。読んだ後に変わったときは、席の確認（`check`）の外れで `dispatch` が呼び直し、読み直しで分かる | 呼び出し元へ返す | アイテムの 403 `role_insufficient`（席が無ければ 404 `not_found`） | 招待は作られず、取り下げも書かれない |
| `createSeatsOf` | 表に届かない | 障害 | 読みの例外 | 呼び出し元へ返す | リクエスト全体の 503 `unavailable` | 再実行できる |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `ownersRemainAfter` | 対象の席が持ち主で、`change` が `delete` か、`role` を `member` にする変更である。さらに、ほかの持ち主が 0 人 | 偽 |
| `ownersRemainAfter` | 対象の席がメンバーか、`role` を `owner` にする | 真 |
| `ownersRemainAfter` | 対象の席が持ち主で、ほかの持ち主が 1 人以上 | 真 |
| `invitationStateOf` | `accepted_at` がある | `accepted` |
| `invitationStateOf` | `accepted_at` が無く `withdrawn_at` がある | `withdrawn` |
| `invitationStateOf` | どちらも無く `expires_at` が `nowMs` 以前 | `expired` |
| `invitationStateOf` | 受けられても取り下げられてもおらず、`expires_at` が `nowMs` より後（期限内） | `pending` |

- 繰り返しの終わる条件: `emailMatches` はログインの配列を先頭から見て、最初に一致したところで終える
- 計算量の注意: `seats.update`・`seats.delete` は席をすべて読む。席の数は 1 チームで数十までを想定し、ページングは持たない

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `INVITATION_TTL_MS` | 定数 | `modules/teams/rules.ts` | 604,800,000（7 日） |
| `INVITATION_REAUTH_MS` | 定数 | `modules/teams/rules.ts` | `packages/core/src/auth/authenticate.ts` の `LOGIN_BIND_FRESH_MS`（300,000。5 分）を使い、値を写さない |
| `INVITATION_EMAIL_IDPS` | 定数 | `modules/teams/rules.ts` | `["google"]`。サインインのたびに `email` と `email_verified` を必ず返す IdP だけを載せる（設計書の決定 2・STD6） |
| `INVITATION_COMMIT_MARGIN_MS` | 定数 | `modules/teams/rules.ts` | `api-fn` のタイムアウトと同じ 10,000。`packages/core/src/idempotency.ts` の `API_FUNCTION_TIMEOUT_MS` を export して使い、値を写さない。状態の判定（`invitationStateOf`）には使わない。期限までこれ以下の招待は、状態は `pending` のまま、受ける操作で 409 `invitation_expiring` にする |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 2 人の持ち主が互いを外す `seats.delete` が 2 つ | チームの行・要求した人の席・ほかの持ち主の席 | チームの行の `version`、要求した人の席の版と役割、ほかの持ち主の席の版を条件にして 1 つずつにそろえる。後の方は組み直し、読み直すと自分の席が無いので 404 `not_found` になる（相手をメンバーにする変更なら 403 `role_insufficient`、持ち主の人数で止まれば `last_owner`） | 冪等キーの送り直しは保存した結果を返す |
| `invitations.create`・`invitations.delete` と、要求した人の席を外す・メンバーにする `seats.delete`・`seats.update` | 要求した人の席の行 | 招待の書き込みと同じトランザクションに、要求した人の席の `version` と役割 `owner` の確認を入れる。席の変更が先に確定すれば、招待の側は呼び直しで 403 か 404 になる | 冪等キーの送り直しは保存した結果を返す |
| `invitations.accept` と `seats.update` | チームの席 | 受ける側は `version` を上げず、席の `putIfAbsent` だけで足す。持ち主の判定は席を足しても壊れない | 受け済みの印を条件にして 1 回だけ受ける |
| `invitations.accept` と、照合に使ったログインの `logins.delete` | ログインの組の行 | 受ける側の確定のトランザクションに、ログインの組の行の `cognito_sub` と `version` の確認を入れる。外しが先に確定すれば、受ける側は 409 `state_mismatch` | 同上 |
| 同じ招待を 2 つの端末で受ける | 招待の行 | 招待の行の `version` を条件にする。負けた方は `invitation_accepted` | 同上 |
| `invitations.accept` と、期限の到来 | 招待の行の `expires_at` | 時刻が進んでも `version` は変わらないため、招待の行の条件に「`expires_at` が確定の上限より後」を足す。条件が外れたら `onConflict: "rebuild"` で読み直し、`invitation_expiring`・`invitation_expired`・`invitation_accepted` のどれかを返す | 期限の後に席は確定しない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `invitationsAcceptHandler` | 結果の種類（受けた・一致しない・期限切れ） | info | 招待のメールアドレス・受ける人のメールアドレス |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 結果の種類（変えた・最後の持ち主） | info | 席の持ち主の利用者の ID の一覧 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createSeatsOf` | `ScopeReader["seatsOf"]` の型と席の索引 | `grep -n "seatsOf" packages/core/src/authorize.ts`、`grep -n "user-seats" packages/core/src/db.ts` | 型と索引を使い、読む関数だけを作る |
| `ownersRemainAfter`・`invitationStateOf`・`emailMatches` | 招待の状態を導く既存の関数 | `grep -rn "withdrawn_at\|accepted_at" apps packages --include=*.ts` | 無い。作る |
| チームのハンドラー 11 | `core/conditional-write` の `putIfAbsent`・`replaceIfVersion`・`deleteIfVersion` と、`TransactItem` の `op: "check"` | `grep -n "op: \"check\"" packages/core/src/auth/authenticate.ts` | 使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ownersRemainAfter` | 持ち主が 2 人のときの変更と削除 | 持ち主 1 人・メンバーへの変更・メンバーの削除 | 持ち主 1 人を変える・外すと偽 |
| `requesterIsOwner` | 持ち主の席を版つきで返す | 要求した人が対象の席と同じ | 席が無い・`member` なら `null` |
| `invitationStateOf` | 4 つの状態。作ったばかりの招待が `pending` になり、`invitations.list` の結果が公開のスキーマ（`invitationListRow`）の検証を通る | `expires_at` と同じ時刻・1 ミリ秒前と後 | 受け済みで期限切れは `accepted`。契約に無い状態の名前（`open` など）を返すと、スキーマの検証で落ちる |
| `emailMatches` | 大文字小文字が違っても一致 | `email_verified` が偽 | 一致しない・`current` が `null` |
| `invitationsAcceptHandler` | 席と受けた印が書かれる。サインインから 5 分以内の token で受けられる | サインインからちょうど 5 分と、その 1 秒後。5 分を過ぎた token は、招待があってもなくても 409 `reauth_required` で、偽物の表と偽物の利用者プールを 1 回も読まない。`github` のログインは利用者プールの値が一致しても 404。期限の境。期限の `INVITATION_COMMIT_MARGIN_MS` より前に読んだ招待は受けられる。期限まで残りがそれ以下で、一覧では `pending` の招待は、409 `invitation_expiring`（`invitation_expired` ではない）で席が無い。処理の途中で期限をまたぐ場合（期限の 5 秒前に受諾を始め、確定の時点では期限を過ぎうる）も、409 `invitation_expiring` で席が無い。期限を過ぎた招待は 409 `invitation_expired`。書き込みの招待の行の条件に `expires_at` と確定の上限の比べが入っていること（外すと落ちる）と、偽物の表がその条件を評価して外れたときに読み直して `invitation_expired` を返すことを確かめる | 一致しないと 404・3 つの 409・同時の 2 つで 1 つだけ受ける。相手でない人が、受け済み・取り下げ済み・期限切れの招待で 404 になる（409 にならない）。ログインの組の写し（`account_label`）は一致するが利用者プールの今の `email` が違うと 404。利用者プールの偽物が失敗すると 503 で席が無い。照合の後に偽物の表でそのログインを外すと、確定が 409 `state_mismatch` で席が無い |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 変更・削除 | 持ち主が 2 人から 1 人になる | 最後の持ち主の 409・2 人が互いを外しても 1 人残り、先に外された側の要求は呼び直しの中で認可で止まる（404 か 403。席の行の変更も削除も確定しない）・最初の認可の後に要求した人をメンバーにすると 403・席の無い人は 404 |
| `teamsCreateHandler` | チームの行と持ち主の席 | 名前 100 字 | 名前が空 |
| `invitationsCreateHandler`・`invitationsDeleteHandler` | 持ち主が招待を作る・取り下げる | 要求した人の席の確認が、招待の書き込みと同じトランザクションに入る | 最初の認可の後、確定の前に要求した人の席を外すと、招待は作られず取り下げも書かれない（席が無ければ 404、メンバーにすれば 403）。トランザクションから席の確認を外すと落ちる |
| `createSeatsOf` | 席を、表の本体の行の役割で返す。索引の問い合わせに `ConsistentRead` を付けない | 席が無ければ空。索引に残っているが本体の席の行が消えた直後（席の削除）は返さない。索引は `owner` のままで本体が `member` の直後（降格）は `member` で返す | 表に届かないと投げる |

## Cognito の管理ポートと `verifyLoginToLink`

満たす決定: 決定 4・7、受け入れ条件 9〜13・47

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `verifyLoginToLink` | `packages/core/src/auth/verify-login-link.ts` | 新設 | `(loginToken: string, expected: { idp: "google" \| "github"; startedAt: number }, deps: AuthDeps) => Promise<{ ok: true; login: CognitoLogin; accountLabel: string; emailVerified: boolean } \| { ok: false; reason: "link_invalid" \| "already_linked" \| "account_unidentifiable" \| "unavailable" }>` | つなぐログインの access token を人の token と同じ検証で照合し、つなぐ主体を返す |

- `verifyLoginToLink`
  - 事前条件・事後条件・副作用: [全体の詳細設計の認証](../docs/design/detail.md#認証)のとおり。この設計は、成功の戻り値へ `emailVerified` を足し、`accountLabel` を小文字へそろえた値にする
  - 副作用: IdP の公開鍵の取得・DynamoDB の強い整合の読み・利用者プールの `AdminGetUser`

異常系の処理・単体テストの観点は、[全体の詳細設計](../docs/design/detail.md#認証)の表が持つ（失敗は 4 つで、増やさない）。この設計が足す観点は、次の表のとおりである。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `verifyLoginToLink` | 大文字を含むメールが小文字で返る。`email_verified` が真と偽の両方を返す | `auth_time` が新しさの境と `startedAt` の前後 | 全体の詳細設計の観点のとおり |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `verifyLoginToLink` | `createCognitoCheck`・`loginOf` | `grep -n "loginOf" packages/core/src/auth/authenticate.ts` | 検証と IdP の主体の取得は `loginOf` と同じ部品を使い、流れの照合だけを作る |

## 操作の定義と行の定義

満たす決定: 決定 2・5・6・7、受け入れ条件 8・22〜26・37・43。関数は足さず、値の定義だけを変える。

| 定義 | 保存先 | 変え方 |
| --- | --- | --- |
| `emailLabel`（zod。前後の空白を除き小文字へそろえ、1〜254 字） | `packages/contracts/src/rows/users.ts` | 新設。ログインの組の `account_label`・招待の `email`・`invitations.create` の入力が同じ定義を使う |
| `account_label`・`email_verified` | `packages/contracts/src/rows/users.ts` | ログインの組へ足す。`account_label` は任意 |
| `unlink_lease` | `packages/contracts/src/rows/users.ts` | 利用者の行へ足す。任意で、`{ idempotency_key: string; expires_at: 日時（末尾 `Z`）; idp: "google" \| "github"; subject: string; cognito_sub: string; cognito_username: string; delete_sent_at?: 日時（末尾 `Z`） }`（外す対象のログインと、`AdminDeleteUser` を送った印を含む。設計書の決定 10） |
| `email` | `packages/contracts/src/rows/teams.ts` | 招待の行へ足す |
| 7 つの理由のコード | `packages/contracts/src/operations/users.ts`・`teams.ts` | 次の行のとおり、操作ごとの理由の一覧へ足す。生成物は `npm run generate` で作り直す |
| 理由のコードを足す操作 | 同上 | `logins.delete` は `last_login`。`seats.update`・`seats.delete` は `last_owner`。`invitations.accept` は `invitation_accepted`・`invitation_withdrawn`・`invitation_expired`・`invitation_expiring`・`reauth_required` の 5 つ。`invitations.delete` は `invitation_accepted`・`invitation_withdrawn` の 2 つ |
| `idps` | `packages/contracts/src/web-config.ts` | 画面の設定へ足す。値は `("google" \| "github")[]`、1 つ以上 |
| `PUT /v1/users` と `users-api.ts` | `packages/contracts/src/users-api.ts` | 削除する |

## API の起点の配線

満たす決定: 決定 4・6、受け入れ条件 8・36・43

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `tableNamesOf` | `apps/api/src/entries/api-fn.ts` | 変更 | `(env: Readonly<Record<string, string \| undefined>>) => { names: TableNames; wired: ReadonlySet<TableName> } \| null` | `WIRED_TABLE_PURPOSES`（`users`・`teams`・`audit`・`idempotency`）の環境変数がすべてあれば、その名前を返す。今までの「10 用途すべてが要る」をやめる。1 つでも無いか空なら `null`。ほかの用途の環境変数は読まず、`names` のその用途には AWS へ届かない印の値を入れ、`wired` に入れない |
| `wiredOnlyDb` | `apps/api/src/entries/api-fn.ts` | 新設 | `(db: Db, wired: ReadonlySet<TableName>) => Db` | `Db` の各メソッドとトランザクションの各件の表の用途を確かめ、`wired` に無い用途なら AWS へ送らずに投げる（`TableNotWired`）。振り分けが 503 `unavailable` にする |
| `defaultApiDeps` | `apps/api/src/entries/api-fn.ts` | 変更 | `(env: Readonly<Record<string, string \| undefined>>, client?: DynamoDBDocumentClient) => ApiDeps` | ハンドラーの表を、利用者の 7 操作とチームの 11 操作で埋める。認証の読み手のうち 3 つと席の読み手には実装を与える。ほかの読み手は、これまでどおり常に「無い」を返す仮の実装のまま残す。Cognito の検証（`createCognitoCheck`）と管理ポートを環境変数から組む |

- `defaultApiDeps`
  - 事前条件: 環境変数に、配線した 4 用途の表の名前と Cognito の利用者プール・クライアントの ID がある。無ければ、これまでと同じく表の名前が足りない `Db` と閉じた検証で組み、振り分けが 503 か 401 にする。あれば、`createDb` で組んだ `Db` を `wiredOnlyDb` で包む
  - 事後条件: `handlers` の鍵が操作の表の 18 操作と一致する。`delegation`・`machine`・`lane` の読み手と、席以外の `ScopeReader` のメソッドは、これまでどおり「無い」を返す
  - 副作用: Cognito の SDK クライアントを 1 つ作る（呼び出しはしない）

単体テストの観点は、`handlers` の鍵と操作の表の一致、token の無い要求が 401 になること、環境変数が足りないとき既存の決まりのとおり 503 か 401 になることである。加えて、次の 2 つのテストで、スタックが渡す環境変数だけで起動できることを確かめる。(1) `apps/api/test/api-fn.test.ts`: `apiEnvNames` が挙げる名前（4 用途の表と Cognito の値）だけを持つ環境で `defaultApiDeps` を組み、偽物の DynamoDB と偽物の Cognito で `sessions.create` の初回が成功する。配線していない用途（`projects` など）の表へのアクセスは、AWS へ送らずに 503 になる。(2) `infra/test/app-stack.test.ts`: 合成した `api-fn` の環境変数の名前が、`apiEnvNames` の名前とちょうど一致する（足りない名前も余分な名前も無い）。

## アプリのスタックと反映の検査

満たす決定: 決定 6・7、受け入れ条件 42〜46

既にある `db-users` を作り直す反映の前の検査は、反映の経路の 2 つ（反映のパイプラインの `runDeployGuard` と、自分で設置する人の `nd-setup deploy`）が同じ関数 `guardUsersTable` を呼ぶ。切り戻しの反映もこの 2 つの経路を通るため、同じ検査を受ける。

置き換えになる変更は、`TableName`・`KeySchema` のほかにも、`ImportSourceSpecification` や既存の `AttributeDefinitions` の型の変更などがある（[DynamoDB の表の CloudFormation の仕様](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-dynamodb-table.html)）。テンプレートの比べで一覧を持つと見逃すので、置き換えか削除かは、CloudFormation が実際に作った変更セットで判定する。そのため、2 つの経路の反映は次の 4 つに分ける。変更セットの作成でもアセットを AWS へ公開するので、既存の検査は変更セットを作る前に済ませる。

- 既存の検査を、今までどおり AWS へ何も書かない段で打つ。反映のパイプラインでは `runDeployGuard`（始まり方・設定の版・合成の結果の形・権限の境界・bootstrap の版・S3 のテンプレートの中身）と、合成の結果の要約値と `EXPECTED_DIGEST` の照合である。`nd-setup deploy` では、確認の値の照合と bootstrap の検査である。どれかに外れれば、変更セットを作らずに止まる
- 変更セットを作るだけで実行しない（`cdk deploy --method=prepare-change-set --change-set-name <名前> --force`。資産の送り出しもここで済む。`--force` は、テンプレートが変わらないときも変更セットの作成まで進めるために付ける）
- その変更セットを読んで、`db-users` の置き換えを検査する（`guardUsersTable`。反映のパイプラインでは `runUsersTableGuard` から打つ）
- 検査を通ったときだけ、同じ変更セットを実行する（`aws cloudformation execute-change-set` の後に、スタックの更新なら `aws cloudformation wait stack-update-complete`、作成なら `stack-create-complete`）。変更が無くて `FAILED` の変更セットは実行しない。検査が投げたら実行しない

検査は次の 3 段で行う。

1. 反映済みのスタックのテンプレートから、保護する表（`db-users`）を、合成のときに付けた印で特定する。次のテンプレートの論理 ID や物理名では探さない。印の付いた表が無いときは、`db-users` を足す前の版（失う行が無い）と、印だけが消えた版を分ける。反映済みのテンプレートに、物理名が `db-users` の名前（`naming.ts`）の表があれば、印だけが消えた版として止める
2. その表が、変更セットで消えるか置き換わるか、印を外されるかを判定する。印を外す変更は、次の反映から 1 の特定を外し、検査なしで表を作り直せるようにするので、置き換えと同じに扱う。判定できないときも、置き換わるものとして扱い、3 の検査を通さずには進めない
3. 消えるか置き換わるなら、書き込みを止めた状態の表を、反映済みのスタックが持つ物理名で、強い整合で全ページ走査する。IdP の主体の一意の行が 1 行でもあれば止める

書き込みを止めた状態は、反映の経路の中だけで作る。作り直しの前の反映で、設定の値 `usersTableFrozen` を真にして `api-fn` へ環境変数 `USERS_TABLE_FROZEN=1` を渡す。この環境変数がある `api-fn` は、`db-users` へのすべての書き込み（初回のサインインを含む）をリクエスト全体の 503 `unavailable` にする。反映済みのテンプレートにこの環境変数があるだけでは、古い設定で始まった `api-fn` の実行が終わった証拠にならない。そこで、作り直しの反映の検査は、走査の前に次の 3 つを確かめる。

- 実際の関数の設定（`aws lambda get-function-configuration`）に `USERS_TABLE_FROZEN=1` があり、設定の更新（`LastUpdateStatus`）が `Successful` である
- 関数の設定を最後に変えた時刻（`LastModified`）から、関数のタイムアウト（同じ応答の `Timeout`）に `FREEZE_SETTLE_MARGIN_MS` を足した時間が過ぎている。古い設定で始まった実行は、タイムアウトまでに必ず終わる
- 実行する変更セットの次のテンプレートでも、`api-fn` に `USERS_TABLE_FROZEN=1` が残る。作り直しの反映そのものが書き込みを再開しないようにするためで、書き込みの再開は、新しい表ができた後の別の反映で行う

検査から置き換えまでの間に、別の反映が書き込みを再開することも防ぐ。検査の後に実行するのは、検査の前に作った変更セットだけである。その間に別の反映がスタックを更新すると、CloudFormation はその変更セットを古いもの（`ExecutionStatus` が `OBSOLETE`）にし、実行が失敗する。実行の直前に `ExecutionStatus` が `AVAILABLE` であることも確かめる。この 2 つで、走査の間と置き換えまでの間に行は増えない。DynamoDB の Scan は、強い整合を指定しても走査中の書き込みを含めた一時点の写しにはならない（[Scan の仕様](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Scan.html)）ため、書き込みを止めずに走査して空と判定することはしない。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `protectedUsersTableOf` | `infra/lib/deploy-guard.ts` | 新設 | `(deployed: unknown, usersTableName: string) => { logicalId: string; functionLogicalId: string } \| null` | 反映済み（今 AWS にある）のテンプレートから、印（`Metadata` の `nd:protected-table` が `users`）の付いた `AWS::DynamoDB::Table` と、印（同じ鍵が `users-writer`）の付いた `api-fn` の論理 ID を返す。印の付いた表が無く、`TableName` が `usersTableName` の表も無ければ `null`（`db-users` を足す前の版） |
| `usersTableRecreated` | `infra/lib/deploy-guard.ts` | 新設 | `(changeSet: unknown, next: unknown, logicalId: string) => boolean` | 反映済みのテンプレートの、その論理 ID の表が、変更セット（`aws cloudformation describe-change-set` の全ページの `Changes`）で置き換えか削除になるか、次のテンプレートで印を外されるかを判定する。判定できないときは真 |
| `checkUsersTableEmpty` | `infra/lib/deploy-guard.ts` | 新設 | `(tableName: string, aws: AwsCli) => Promise<void>` | 反映済みのスタックが持つ物理名の表を、強い整合で全ページ走査し、IdP の主体の一意の行が 1 行でもあれば投げる（表の作り直しで利用者のログインの結び付けが失われるため） |
| `guardUsersTable` | `infra/lib/deploy-guard.ts` | 新設 | `(stackName: string, changeSetName: string, next: unknown, aws: AwsCli) => Promise<void>` | 反映済みのテンプレートと物理名を AWS から読み、上の 3 つと書き込みの停止の確かめを順に打つ。反映のパイプラインと `nd-setup deploy` が同じこの関数を呼ぶ |
| `runUsersTableGuard` | `infra/lib/deploy-guard.ts` | 新設 | `(dir: string, changeSetName: string, env: Record<string, string \| undefined>, aws: AwsCli) => Promise<void>` | 反映の段で、変更セットを作った後に打つ。合成の結果のアプリのスタックのテンプレートを読み、`guardUsersTable` を打つ。既存の `runDeployGuard` の検査はここで打ち直さない |
| `main` | `infra/lib/deploy-guard.ts` | 変更 | `(aws?: AwsCli) => Promise<void>` | 引数で 2 つの段を選ぶ。`<合成の結果の置き場>` だけなら今までどおり `runDeployGuard`、`users-table <合成の結果の置き場> <変更セットの名前>` なら `runUsersTableGuard` を打つ |
| `deployBuildSpec` | `infra/lib/pipeline-stack.ts` | 変更 | `(appStack: string, cdkVersion: string, guard: string) => BuildSpec` | 反映の段のコマンドを次の順にする。(1) `runDeployGuard`。(2) 要約値と `EXPECTED_DIGEST` の照合。(3) 変更セットを作るだけの `cdk deploy`。(4) `runUsersTableGuard`。(5) 同じ変更セットの実行と完了の待ち。(1)(2) は今の位置（`cdk deploy` の前）のままにし、外れればアセットの公開も変更セットの作成もしない |
| `runDeploy` | `infra/setup/nd-setup.ts` | 変更 | `(a: DeployArgs, deps: SetupDeps) => Promise<number>` | 確認の値を照合した後、アプリのスタックは、変更セットを作るだけの `cdk deploy` → 保存済みの合成の結果のアプリのスタックのテンプレートとその変更セットで `guardUsersTable` → 同じ変更セットの実行、の順で反映する。検査が拒否したら、準備済みの変更セットを実行せず、新しい終了コード `EXIT.USERS_TABLE_GUARD` で終える |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | `(scope: Construct, id: string, props: AppStackProps)` | 4 つの表（`db-users`・`db-teams`・`db-audit`・`db-idempotency`）・`api-fn`・18 の経路・Cognito の管理の権限を足す。反映で古い `accounts` の表が消えないよう、その定義は残し、関数からの参照だけを外す。18 の経路は、利用者の 7 操作とチームの 11 操作である。HTTP API の JWT オーソライザーは足さない。Cognito は、承認済みの[基盤の文書](../docs/design/platform.md)の Cognito の行のとおりにする。アプリのクライアントの `callbackUrls` は、通常のサインインの戻り先（画面のルート URL）・ログインをつなぐ流れの戻り先（`<画面のオリジン>/me/logins/return`）・サインアウトの確認の戻り先（`<画面のオリジン>/signed-out`）の 3 つにする。`logoutUrls` は `/signed-out` だけにし、ルート URL を外す。利用者プールのドメインは `managedLoginVersion: ManagedLoginVersion.NEWER_MANAGED_LOGIN`（`ManagedLoginVersion` が 2）にし、画面のアプリのクライアントに `AWS::Cognito::ManagedLoginBranding`（`UseCognitoProvidedValues: true`）を 1 件結ぶ。今のスタックは旧 hosted UI のままで、`prompt`（招待のサインインし直しの `login` など）は managed login でだけ効くため、この変更が無いと招待の再認証が効かない（[Cognito の認可エンドポイント](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html)）。Google の IdP の `attributeMapping` に `emailVerified: ProviderAttribute.GOOGLE_EMAIL_VERIFIED` を足す。足さないと、Cognito は Google から写したメールを未検証として扱い、招待の受諾が 404 になる（[Cognito の属性の対応づけ](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-specifying-attribute-mapping.html)）。`db-users` と `api-fn` の `Metadata` に保護の印を付け、設定の値 `usersTableFrozen` が真なら `api-fn` へ `USERS_TABLE_FROZEN=1` を渡す |

- `protectedUsersTableOf`
  - 事前条件: `AppStack` が `db-users` の表と `api-fn` の関数の `Metadata` に印を付けている（鍵と値は `naming.ts` の定数）。印は論理 ID や物理名を変えても付いたまま残る
  - 事後条件: 反映済みのテンプレートで、印の付いた表がちょうど 1 つならその論理 ID を返す。0 で、`TableName` が `usersTableName`（`naming.ts` が組む `db-users` の物理名）の `AWS::DynamoDB::Table` も無ければ `null`（`db-users` を足す前の版。失う行が無い）。印の付いた表が 0 なのに、その物理名の表があるとき（印だけが消えた版）は、保護する表を特定できないとして投げる。2 つ以上か、印の付いた表があるのに印の付いた `api-fn` が無いときも投げる
  - 副作用: 無し
- `usersTableRecreated`
  - 事前条件: `logicalId` は `protectedUsersTableOf` が反映済みのテンプレートから返した論理 ID
  - 事後条件: 偽を返すのは、次の 2 つを両方満たすときだけである。(1) 変更セットにその論理 ID の変更が無いか、変更の `Action` が `Modify` で `Replacement` が `False`。(2) 次のテンプレートに同じ論理 ID の `AWS::DynamoDB::Table` があり、`DeletionPolicy` と `UpdateReplacePolicy` が `Retain` のままで、保護の印も付いたまま。印を外す変更を偽にすると、その次の反映で `protectedUsersTableOf` が表を見つけられず、検査なしで表を作り直せるため、真にする（書き込みを止めて空と確かめるまで、印は外せない）。`Action` が `Remove`、`Replacement` が `True` か `Conditional`、`Action` がそれ以外の値、変更の形を読めない、のどれかなら真（判定できないものは置き換えとして扱う）。置き換えの理由（物理名・鍵・`ImportSourceSpecification`・属性の型など）は、CloudFormation の判定に任せて一覧を持たない。反映済みの論理 ID で探すので、論理 ID と物理名を両方変える差分（変更セットでは `Remove`）も、表を消す差分も見逃さない
  - 副作用: 無し
- `checkUsersTableEmpty`
  - 事前条件: `tableName` は、反映済みのスタックの表の物理名（`aws cloudformation describe-stack-resource` の `PhysicalResourceId`）。反映のロールが `dynamodb:Scan` と `cloudformation:DescribeStackResource`・`cloudformation:DescribeStacks`・`cloudformation:GetTemplate`・`cloudformation:DescribeChangeSet`・`cloudformation:ExecuteChangeSet`・`lambda:GetFunctionConfiguration` を持つ
  - 事後条件: `aws dynamodb scan --consistent-read --select COUNT --no-paginate` で、IdP の主体の一意の行（`sk = "LOGIN"` かつ `pk` が `LOGIN#` で始まる行）だけを数える。1 回の応答は 1 MB までしか読まず、フィルターは読んだ後に掛かるため、応答に `LastEvaluatedKey` がある間は `--exclusive-start-key` に渡して繰り返し、全ページの `Count` を合計する。合計が 1 以上なら投げる。表が無い（`ResourceNotFoundException`）ときは 0 行として通る
  - 副作用: 反映先の DynamoDB への読み取り（`Scan`）
- `guardUsersTable`
  - 事前条件: `aws` は反映先のアカウントを読める AWS CLI を呼ぶ関数
  - 事後条件: 次の順で打つ。(1) 新設かどうかを判定する。新設のときも変更セットの作成が `REVIEW_IN_PROGRESS` のスタックを作るため、スタックの有無では判定しない（[CreateChangeSet の仕様](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)）。`aws cloudformation describe-stacks` の `StackStatus` が `REVIEW_IN_PROGRESS` で、(3) と同じく全ページ読んだ変更セットの変更がすべて `Action` が `Add` なら、作成種別が `CREATE` の変更セット（反映済みの資源が無い新設）として通る。`describe-change-set` の応答は作成種別を持たないため、この 2 つで判定する。ほかの状態のスタックでは、`aws cloudformation get-template` で反映済みのテンプレートを読む。読めなければ投げる（既存のスタックのテンプレートの取得の失敗を、新設として通さない）。(2) `protectedUsersTableOf` が `null` なら通る。(3) `aws cloudformation describe-change-set` で変更セットを `NextToken` が無くなるまで読む。状態が `CREATE_COMPLETE` でなければ、変更が無いことを理由に `FAILED` になったときだけ通り、ほかは投げる。`usersTableRecreated` が偽なら通る。(4) 書き込みが止まっていることを確かめる。反映済みのテンプレートの印の付いた `api-fn` と、`aws lambda get-function-configuration` で読んだ実際の関数の設定の両方に `USERS_TABLE_FROZEN=1` があり、`LastUpdateStatus` が `Successful` で、`LastModified` から `Timeout` の秒数と `FREEZE_SETTLE_MARGIN_MS` を足した時間が過ぎている。次のテンプレートの `api-fn` にも `USERS_TABLE_FROZEN=1` が残る。どれかに外れれば、外れた条件ごとの文（「先に `usersTableFrozen` を真にして反映し、書き込みを止める」「止めた反映から関数のタイムアウトが過ぎるまで待つ」「作り直しの反映では `usersTableFrozen` を真のままにする」）を出して投げる。(5) 反映済みの表の物理名を読み、`checkUsersTableEmpty` を打つ。(6) 呼び出し元は、通った後に変更セットの `ExecutionStatus` が `AVAILABLE` であることを確かめてから実行する
  - 副作用: 反映先の CloudFormation と DynamoDB の読み取り
- `runDeploy`（`nd-setup deploy`）
  - 事前条件: 確認の値が `diff` のときと同じ
  - 事後条件: 選んだスタックにアプリのスタックが含まれるときだけ、変更セットを作った後、実行の前に `guardUsersTable` を打つ。検査が拒否したら、準備済みの変更セットを実行しない。このときアセットの公開と変更セットの作成は済んでいるが、スタックの資源は変わらない。パイプラインと同じ関数を使い、検査の中身を 2 か所に書かない
  - 副作用: 反映先の CloudFormation と DynamoDB の読み取り

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkUsersTableEmpty` | 1 行以上ある | 実際の利用者がいる | 数えた結果 | 止める（`Error` を投げ、反映しない） | 反映の記録へ「`db-users` に利用者の行がある」と出し、反映の段が失敗する | 何も変えない。移行の手順を済ませるまで再実行しても止まる |
| `checkUsersTableEmpty` | 読めない | 権限が無い・通信の失敗 | `aws` の失敗 | 止める | 反映の記録へ AWS CLI のエラーの種類だけを出す | 権限を足した後に再実行できる |
| `guardUsersTable` | 変更セットを作れなかった | 変更が無い以外の理由の `FAILED` | 変更セットの状態 | 止める（実行しない） | 反映の段か `nd-setup deploy` が失敗する | 原因を直して再実行できる |
| `usersTableRecreated`・`protectedUsersTableOf` | テンプレートを読めない・保護する表を特定できない | 形の違う入力・印の付いた表が 2 つ以上・印の付いた `api-fn` が無い | JSON の形の検査と印の数え | 止める（安全側で真ではなく投げる） | 反映の段か `nd-setup deploy` が失敗する | テンプレートを直して再実行できる |
| `guardUsersTable` | 書き込みが止まっていない | 作り直しの前に `usersTableFrozen` を真にした反映をしていない | 反映済みの `api-fn` の環境変数と、実際の関数の設定 | 止める | 「先に `usersTableFrozen` を真にして反映し、書き込みを止める」 | 止める反映の後に再実行できる |
| `guardUsersTable` | 古い設定の実行が残っているかもしれない | 止める反映から関数のタイムアウトと余裕の時間が過ぎていない・設定の更新が `Successful` でない | 関数の設定の `LastModified`・`Timeout`・`LastUpdateStatus` | 止める | 「止めた反映から関数のタイムアウトが過ぎるまで待つ」 | 待った後に再実行できる |
| `guardUsersTable` | 作り直しの反映が書き込みを再開する | 次のテンプレートで `usersTableFrozen` を偽に戻した | 次のテンプレートの `api-fn` の環境変数 | 止める | 「作り直しの反映では `usersTableFrozen` を真のままにする」 | 設定を直して再実行できる |
| `runDeploy`・反映の段 | 検査の後に別の反映がスタックを更新した | 並んだ反映 | 変更セットの `ExecutionStatus` が `AVAILABLE` でない・実行の失敗 | 止める（実行しない） | 反映の段か `nd-setup deploy` が失敗する | 変更セットを作り直して、検査からやり直す |
| `runDeploy` | 検査が投げた | 上のどれか | `guardUsersTable` の例外 | 止める（準備済みの変更セットを実行しない） | 標準エラーへ理由の 1 行。終了コード `EXIT.USERS_TABLE_GUARD` | アセットの公開と変更セットの作成は済んでいるが、スタックの資源は変わらない。原因を直して `diff` から打ち直す |
| 反映の段 | 既存の検査か要約値の照合に外れた | 合成の結果が準備したものと違う・権限の境界やアセットの検査に外れた | `runDeployGuard` と `EXPECTED_DIGEST` の照合 | 止める（変更セットを作らない） | 反映の段が失敗する | アセットの公開も変更セットの作成もしない |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| 保護の印 | 定数 | `infra/lib/naming.ts` | `Metadata` の鍵 `nd:protected-table`、表の値 `users`、関数の値 `users-writer` |
| `usersTableFrozen` | 設定の値 | `packages/contracts/src/settings.ts`（設定のスキーマの正本。`parseSettings` が読む。`infra/lib/settings-file.ts` は読んだ値を渡すだけ） | 偽。真のとき `AppStack` が `api-fn` へ `USERS_TABLE_FROZEN=1` を渡す。`npm run generate` で設定の JSON Schema（`packages/contracts/schema/settings.schema.json`）と見本（`infra/settings.example.json`）を作り直す |
| `EXIT.USERS_TABLE_GUARD` | 終了コード | `packages/contracts/data/exit-codes.json`（終了コードの正本）と `packages/contracts/src/exit-codes.ts` の名前の一覧 | 既存の最大のコードの次の番号。意味は「`db-users` を作り直す反映を検査が止め、準備済みの変更セットを実行しなかった」。スタックの資源は変わらないが、アセットの公開と変更セットの作成は済んでいる場合がある。`npm run generate` で `docs/operations/setup.md` の終了コードの表を作り直す |
| `FREEZE_SETTLE_MARGIN_MS` | 定数 | `infra/lib/deploy-guard.ts` | 60,000。関数のタイムアウトに足す余裕。関数の設定の更新と時計のずれを見込む |
| `USERS_TABLE_FROZEN` | 環境変数 | `apiEnvNames`（`infra/lib/naming.ts`） | 無し。`1` のとき `defaultApiDeps` は `db-users` への書き込みをすべて 503 `unavailable` にする |
| `db-users`・`db-teams`・`db-audit`・`db-idempotency`・`api-fn` の名前 | 名前 | `infra/lib/naming.ts` | 既存の名前の組み方に従う。`accounts` と `users-api` の名前は残す |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `checkUsersTableEmpty` | 通ったときの「検査を通った: `db-users` が空」・止めた理由の 1 行 | 反映の段の標準出力 | 表の名前・件数以外の行の値 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `checkUsersTableEmpty`・`guardUsersTable` | `awsJson`・`errorCode`（`deploy-guard.ts`） | `grep -n "awsJson" infra/lib/deploy-guard.ts` | 使う。反映の段は `node:` の組み込みと AWS CLI だけを使う。`nd-setup deploy` も同じ `AwsCli` の型で呼ぶ |
| `usersTableRecreated` | CloudFormation の変更セット（置き換えと削除の判定） | `grep -rn "change-set\|ChangeSet" infra/lib` | CloudFormation の判定を使う。変更セットを読む関数だけを作り、置き換えになる属性の一覧は持たない |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `protectedUsersTableOf` | 印の付いた表と関数を返す | 印の付いた表も `db-users` の物理名の表も無ければ `null`（導入の前の版） | 印の付いた表が 2 つ・印の付いた関数が無いと投げる。印が無いのに `db-users` の物理名の表があると投げる（印だけが消えた版） |
| `usersTableRecreated` | 変更セットにその論理 ID が無ければ偽・`Modify` で `Replacement` が `False` なら偽・`Remove` なら真（論理 ID を変えた・表を消した・論理 ID と `TableName` を両方変えた）・`Replacement` が `True` なら真（`TableName`・`KeySchema`・`ImportSourceSpecification`・既存の `AttributeDefinitions` の型の変更を写した変更セットの見本で確かめる） | `Replacement` が `Conditional` なら真。印を外しただけの差分も真（偽にすると、次の反映で走査せずに表を作り直せる）。次のテンプレートの `DeletionPolicy` か `UpdateReplacePolicy` が `Retain` でなければ真 | 知らない `Action`・変更の形を読めないと真（偽にしない） |
| `checkUsersTableEmpty` | 0 行で通る・表が無くても通る。`--consistent-read` を付けて打つ | 1 ページ目が 0 件で `LastEvaluatedKey` があり、2 ページ目に 1 行あれば止まる。渡した物理名（反映済みの値）で走査し、次のテンプレートの名前を使わない | 読めないと止まる |
| `guardUsersTable` | 作り直さない反映は走査しない・新設（`StackStatus` が `REVIEW_IN_PROGRESS` で、変更がすべて `Add`）は反映済みのテンプレートを読まずに通る・変更が無くて `FAILED` の変更セットは通る | 書き込みを止めた反映の後、関数の `LastModified` から `Timeout` と `FREEZE_SETTLE_MARGIN_MS` を足した時間をちょうど過ぎたら走査し、その 1 秒前なら止まる | `USERS_TABLE_FROZEN` が無い作り直しは走査の前に止まる。`REVIEW_IN_PROGRESS` でない既存のスタックでテンプレートを読めなければ止まる（新設として通さない）。`REVIEW_IN_PROGRESS` でも `Add` 以外の変更があれば新設として通さない。印を外す反映と表を置き換える反映を別々に打つと、印を外す反映が（書き込みを止めて空と確かめるまで）止まり、次の反映まで印が残って置き換えも止まる。反映済みのテンプレートにはあるが、実際の関数の設定に無いか `LastUpdateStatus` が `Successful` でないと止まる。次のテンプレートで `USERS_TABLE_FROZEN` を外した作り直しも止まる |
| `runDeploy` | 作り直さない反映は、変更セットを作り、検査の後に同じ変更セットを実行する。検査の後に変更セットの `ExecutionStatus` が `OBSOLETE` になっていれば実行せずに止まる | アプリのスタックを選ばない反映は検査しない | 検査が投げると準備済みの変更セットを実行せず `EXIT.USERS_TABLE_GUARD`（変更セットを作る `cdk deploy` は呼ばれてよい）。切り戻し（前の版の合成の結果を渡す反映）で `db-users` が消える差分も止まる |
| `deployBuildSpec`・`main` | 反映の段のコマンドが、`runDeployGuard`・要約値の照合・変更セットの作成・`runUsersTableGuard`・実行の順に並ぶ | `main` の引数が置き場だけなら `runDeployGuard`、`users-table` なら `runUsersTableGuard` | `runDeployGuard` か要約値の照合に外れると、変更セットを作る `cdk deploy` の前で止まる（コマンドの順を入れ替えると落ちる） |
| `defaultApiDeps` | `USERS_TABLE_FROZEN` が無ければ書ける | — | `USERS_TABLE_FROZEN=1` なら `sessions.create` の初回が 503 で、`db-users` に行が増えない |
| `AppStack` | 合成の差分に古い表を消す行が無い・`db-users` が別の論理 ID・経路が 18・JWT オーソライザーが無い・アプリのクライアントの `CallbackURLs` が、画面のルート URL・`/me/logins/return`・`/signed-out` の URL の 3 つちょうどで、`LogoutURLs` が `/signed-out` の 1 つちょうど・利用者プールのドメインの `ManagedLoginVersion` が 2・同じスタックのアプリのクライアントの ID を参照する `AWS::Cognito::ManagedLoginBranding` が 1 件・Google の IdP の `AttributeMapping` に `email` と `email_verified` がある | 古い表の論理 ID。合成した `api-fn` の `Timeout`（秒）の 1,000 倍が `IDEMPOTENCY_LEASE_MS` より小さい | 古い表の論理 ID を変えると落ちる。`api-fn` のタイムアウトを `IDEMPOTENCY_LEASE_MS` 以上にすると落ちる |

## 画面の利用者の部分

満たす決定: 決定 8・9、受け入れ条件 19〜21・39〜41・44。サインアウトと外しの各段の中身は [画面の文書](../docs/design/screens.md#サインアウトで消す)が持ち、ここは関数の分け方と判定だけを決める。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createSession` | `apps/web/src/app/session-client.ts` | 新設 | `(apiUrl: string, token: string, idempotencyKey: string, fetchFn: typeof fetch) => Promise<SessionResult>` | `sessions.create` を 1 回送り、自分の利用者の行を返す。`SelfResult` の型もここへ移す |
| `boot` | `apps/web/src/app/boot.ts` | 変更 | `(deps: BootDeps) => Promise<BootState>` | token をメモリだけに置き、`createSession` が成功した後に `confirmSignin` で控えを置き、`users.get` へ進む。古い控えは読まずに消す。サインインへ送るとき、今の画面の経路が招待のリンクなら、`oidc-client-ts` の `signinRedirect` の `state` に戻る先として渡し、戻った後に `safeReturnPath` を通った値だけを開く。「招待を受ける」が 409 `reauth_required` を受けたときも、同じ招待の経路を `state` に入れ、認可の URL に `prompt=login` を付けて IdP のサインインし直しへ送る |
| `invitationLinkOf` | `apps/web/src/app/invitation-link.ts` | 新設 | `(origin: string, teamId: string, invitationId: string) => string` | 招待のリンク `<origin>/t/<teamId>?invitation=<invitationId>` を組む。R9 の招待を作った直後の告知と、招待の一覧の `pending` の行の「リンクをコピー」が使う |
| `safeReturnPath` | `apps/web/src/app/invitation-link.ts` | 新設 | `(value: unknown) => string \| null` | サインインから戻った `state` の値が、同じオリジンの `/t/<team>?invitation=<inv>` の形のときだけその経路を返す。ほかは `null`（別のサイトへ飛ばさない） |
| `confirmSignin` | `apps/web/src/offline/login-store.ts` | 変更 | `(userId: string) => Promise<void>` | 控えに `form_version` を書く |
| `readSession` | `apps/web/src/offline/login-store.ts` | 変更 | `() => Promise<{ userId: string; refreshExpiresAt: number } \| null>` | `form_version` が今の版と違う控えを、読まずに消して `null` を返す |
| `unlinkOutcomeOf` | `apps/web/src/offline/unlink-outcome.ts` | 新設 | `(first: UnlinkFirstResponse) => UnlinkOutcome` | 照合（再起動の後に同じ冪等キーで `logins.delete` を送り直す動き）で最初に受けた応答から、次の動きと `unlink_reason` を決める。`UnlinkOutcome` は `{ next: "check_session"; reason: string \| null }`（外しのフラグの段を「セッションを確かめる」にする）・`{ next: "signout" }`（サインアウトのフラグの段「証の準備」へ置き換える）・`{ next: "next_token" }`（段は「外しを送った」のまま、次の token の候補で照合を続ける）・`{ next: "retry" }`（段は「外しを送った」のまま、照合から続ける）・`{ next: "finish"; reason: "last_login" }`（外しのフラグを消し、R14 に理由を告知する）のどれか |
| `resumeActionOf` | `apps/web/src/offline/unlink-outcome.ts` | 新設 | `(flag: SignoutFlag) => "check_session" \| "resend_unlink" \| "continue_signout"` | 再開の最初の動きを、フラグの種類と段だけで決める |
| `readFlag` | `apps/web/src/offline/signout-flag.ts` | 新設 | `() => SignoutFlag \| null` | 途中のフラグを `localStorage` から読む |
| `updateFlag` | `apps/web/src/offline/signout-flag.ts` | 新設 | `(update: (flag: SignoutFlag) => SignoutFlag \| null) => SignoutFlag \| null` | 段・`unlink_reason`・結果を、`localStorage` への 1 回の書き込みで更新する。`null` を返す更新はフラグを消す |
| `runSignout` | `apps/web/src/app/signout.ts` | 新設 | `(deps: SignoutDeps) => Promise<void>` | 画面の文書の 1.〜7. の順にサインアウトを進める |
| `runUnlinkCurrent` | `apps/web/src/app/signout.ts` | 新設 | `(deps: SignoutDeps, item: UnlinkItem) => Promise<UnlinkResult>` | 今のログインを外し、最初の応答をフラグに書き、再開の動きに従って続ける |
| `startLink`・`handleLinkReturn`・`confirmLink` | `apps/web/src/app/link-flow.ts` | 新設 | `startLink(idp) => Promise<void>`・`handleLinkReturn(search: string) => Promise<LinkState>`・`confirmLink() => Promise<LinkState>` | ログインをつなぐ 3 つの画面の動き（流れの開始・戻りの受け取り・確定） |

- `unlinkOutcomeOf`
  - 事前条件: `first` は照合で最初に受けた `logins.delete` の応答。それ以前の `users.get` や再送の応答は渡さない
  - 事後条件: 設計書の「状態遷移」の表の行と 1 対 1 に対応させる。`unlink_reason` を持つのは、409 `state_mismatch`・409 `version_mismatch`・404 のときだけで、その理由のコードを `reason` に入れて `check_session` を返す。422 `idempotency_key_reused` は理由を持たず `check_session`。成功と 401 `session_ended` は `signout`。401 `unauthorized` は `next_token`。409 `last_login` は `finish`。409 `in_progress`・429・503・通信の失敗は `retry`。`retry` と `next_token` だけが「外しを送った」の段を残し、再送の対象になる
  - 副作用: 無し（純粋な関数）
- `resumeActionOf`
  - 事後条件: サインアウトのフラグなら `continue_signout`（外しを送り直さない）。外しのフラグで段が「セッションを確かめる」なら `check_session`。段が「外しを送った」なら `resend_unlink`。成功・401 `session_ended`・409 `last_login` を受けた外しは、その時点でサインアウトのフラグへ置き換えるか外しのフラグを消しているため、`resend_unlink` にならない
- `updateFlag`
  - 事前条件: `navigator.locks` の錠を持つ
  - 事後条件: 段と理由を、必ず `localStorage` の 1 つの鍵への 1 回の書き込みで更新する（段だけ・理由だけの書き込みを作らない）。フラグは、サインアウトの 5. で消す IndexedDB のデータベースの外に置くため、5. の後でもフラグを読み書きでき、6. と 7. の遷移・サインアウトの完了の告知・再開はフラグを読める（[画面の文書のサインアウトの途中のフラグ](../docs/design/screens.md#サインアウトで消す)のとおり）。フラグは秘密を含まないので暗号化しない
  - 副作用: `localStorage` への書き込み（ほかのタブには `storage` の事象が届く）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createSession` | 401 | token の期限・利用者プールに利用者が無い | 応答の状態 | 呼び出し元へ返す（`unauthorized`） | サインインの画面に「サインインを終えられませんでした。もう一度サインインしてください」。token はメモリから捨てる | 端末には何も置かない。サインインし直せる |
| `createSession` | 409・503・通信の失敗 | 競合・障害 | 応答の状態 | 呼び出し元へ返す（`error`） | 同じ告知か、つながっていないときの案内 | 控えを置かない。同じ冪等キーで送り直せる |
| `readSession` | 古い形の控え | 前のバージョンの画面が置いた | `form_version` の比べ | 失敗とせず続ける（消して `null`） | サインインの画面 | 控えを消すだけで再実行しても同じ |
| `updateFlag` | `localStorage` に書けない | 容量・拒否 | `setItem` の例外 | 止める（次の段へ進まない） | 「サインアウトを続けられません。もう一度試してください」 | フラグは前の段のまま。再実行できる |
| `runUnlinkCurrent` | 外しの照合の応答が 409 `in_progress`・429・503・通信の失敗 | 一時の失敗 | 応答の状態 | 再試行（「外しを送った」のまま、API の時刻で 23 時間未満と確かめた後に同じ冪等キーで送り直す） | 「確認中」 | 再実行できる |
| `runUnlinkCurrent` | 外しの照合の応答が 401 `unauthorized` | 使った token が通らない | 応答の状態 | 次の token の候補で照合を続ける。使い切ったらサインアウトへ移る | 「確認中」 | 再実行できる |
| `runUnlinkCurrent` | 外しの照合の応答が 409 `last_login` | 残るログインがこのログインだけ | 応答の理由のコード | 外しのフラグ・外しのキャッシュ・サインアウトの証を消し、R14 に戻る | R14 に「最後の 1 つのログインは外せません」 | 外れていない。送り直さない |
| `handleLinkReturn` | `error` つきの戻りか `code` が無い | 利用者の拒否・IdP のエラー | 検索の値 | 呼び出し元へ返す | 画面の文書のとおりの 2 つの告知 | キャッシュを消す。始め直せる |

### 処理の手順

`unlinkOutcomeOf` と `resumeActionOf` の判定は、設計書の「状態遷移」の表をそのまま単体テストの表にする。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `unlinkOutcomeOf` | 409 `state_mismatch`・409 `version_mismatch`・404 | `check_session`・理由は応答の理由のコード |
| `unlinkOutcomeOf` | 422 `idempotency_key_reused` | `check_session`・理由なし |
| `unlinkOutcomeOf` | 成功（外しの確定） | `signout`（サインアウトのフラグの「証の準備」へ置き換え、`unlink_result` は「外した」、`api_revoke` は「確定」） |
| `unlinkOutcomeOf` | 401 `session_ended` | `signout`（同上。`unlink_result` は「確認できず」、`api_revoke` は「確定」） |
| `unlinkOutcomeOf` | 401 `unauthorized` | `next_token`（段は「外しを送った」のまま） |
| `unlinkOutcomeOf` | 409 `last_login` | `finish`・理由は `last_login`（外しのフラグを消し、R14 に告知する。サインアウトへ移らない） |
| `unlinkOutcomeOf` | 409 `in_progress`・429・503・通信の失敗 | `retry`（段は「外しを送った」のまま） |
| `resumeActionOf` | サインアウトのフラグ | `continue_signout`（外しを送り直さず、サインアウトの段から続ける） |
| `resumeActionOf` | 外しのフラグで段が「セッションを確かめる」 | `check_session`（`logins.delete` を送らず `users.get` から続ける） |
| `resumeActionOf` | 外しのフラグで段が「外しを送った」 | `resend_unlink`（同じ冪等キーで照合から続ける） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `LOGIN_FORM_VERSION` | 定数 | `apps/web/src/offline/login-store.ts` | 2。前のバージョンの控え（版の列が無い）と区別する |
| `SignoutFlag` | 型 | `apps/web/src/offline/signout-flag.ts` | 画面の文書の途中のフラグの項目に `unlink_reason` と段（`check_session`・`sent`）を足した形。秘密を含まない |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| サインアウト・外し・起動の再開を打つ複数のタブ | フラグ（`localStorage`）・ログインの控え・IndexedDB | Web Locks の 1 つの錠。各段の前にフラグを読み直す（[画面の文書の実行の排他と照合](../docs/design/screens.md#サインアウトで消す)） | どの段も 2 回打っても結果が同じ。再開はフラグの段だけで決める |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createSession` | 結果の種類 | 画面のログ（warn は失敗のときだけ） | token・`sub`・メールアドレス |
| `unlinkOutcomeOf` | `stage` と `reason` の値 | 画面のログ（info） | 冪等キー・指紋 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createSession` | `fetchSelf`（`users-client.ts`） | `grep -rn "fetchSelf" apps/web/src` | 送り先と本文が違い、削除する関数のため作り直す |
| `readFlag`・`updateFlag` | `login-store.ts` の暗号化の読み書き・`erase.ts` | `grep -n "seal\|unseal" apps/web/src/offline` | どちらも使わない。フラグは秘密を含まず、5. で消す IndexedDB の外（`localStorage`）に置くため、`DeviceDb` の接続も暗号化も使わない |
| `runSignout` | `erase.ts` の `deleteDeviceData`・`settleForSignout` | `grep -n "export" apps/web/src/offline/erase.ts` | 使う（5. の消去と 2. の確定待ちの扱い） |
| `unlinkOutcomeOf`・`resumeActionOf` | 無し | `grep -rn "unlink" apps/web/src` | 無い。作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createSession` | 200 で利用者の行を返す | 同じ冪等キーの送り直し | 401 は `unauthorized`・409・503 は `error` |
| `boot` | `sessions.create` の後にだけ控えが置かれる | 控えの `form_version` が違う | 古い控えと `sessionStorage` の控えを読まずに消す。ダミーの応答を読まない |
| `readSession` | 今の版の控えを返す | 版の列が無い控え | 古い版は消して `null` |
| `unlinkOutcomeOf`・`resumeActionOf` | 上の表の 10 行。成功と 401 `session_ended` はサインアウトのフラグへ置き換わり、`resend_unlink` にならない。401 `unauthorized` は次の token へ進む。409 `last_login` は送り直さず理由を告知する | 422 は理由を持たない | 理由を持つ条件が 1 か所だけ（応答の種類ごとの分岐を足すと落ちる）。成功を `retry` にすると落ちる |
| `updateFlag` | 段と理由が `localStorage` への 1 回で書かれる | 錠を持たないと拒む | 書けなければ段を進めない |
| `runSignout` | 1.〜7. を通して完了する | 5. で IndexedDB のデータベースを消した直後にタブを閉じて再起動すると、フラグを読めて 6. から続き、完了の告知が出る | フラグを IndexedDB に置くと、この再起動の試験で落ちる |
| `runUnlinkCurrent` | 外しの成功 | 照合の途中でタブを閉じて再開 | 再開の後の 401 `session_ended` でも `unlink_result` は「外れなかった」のまま理由を告知へ渡す |
| `link-flow` の 3 つ | 開始・戻り・確定。Google でサインインした利用者が、別の Google のアカウントをつなげる（同じ IdP を理由に止めない） | `state` の不一致 | 拒否の戻り・`code` の欠け・確定の 409 |
| `invitationLinkOf`・`safeReturnPath` | 組んだリンクを `safeReturnPath` が受ける | クエリの順や余分な値 | 別のオリジン・`//` で始まる値・`/t/` 以外の経路は `null` |
| `boot`（招待のリンク） | サインインしていない人が招待のリンクを開くと、サインインと `sessions.create` の後に同じ招待の「招待を受ける」が開く。「招待を受ける」が 409 `reauth_required` を受けると、`prompt=login` を付けた IdP のサインインし直しへ送り、戻った後に同じ招待が開く | — | `state` が `safeReturnPath` を通らなければ既定の画面を開く |
