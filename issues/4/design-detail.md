# #4 の詳細設計: 利用者とチームの 18 操作を、ファイルと関数の粒度へ下ろす

設計書 [issue-4-design.md](design.md) の構成要素を、ファイルと関数の粒度へ下ろした文書である。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。要求は [issue-4-requirements.md](requirements.md) にある。受け入れ条件の番号はこの要求仕様書のものである。

関数の数は、新設が 51、シグネチャか責務を変える既存の関数が 14 である。新設が 2 つ以上あるため、詳細設計を設計書と別のファイルにしている。

この設計は、全体の詳細設計（[認証](../../docs/design/detail.md#認証)・[操作の振り分け](../../docs/design/detail.md#操作の振り分け)）が決めた形を変えない。変えるのは次の 2 点だけである。この 2 点は、実装を終えて確定仕様（`docs/specifications/`）へ書き直すときに、全体の詳細設計にも書き足す。書き足す先は、`docs/design/detail.md` の「認証」にある `verifyLoginToLink` と `AuthReaders.cognitoIdentity` の戻り値である。

- 検証済みのメールアドレスの印 `emailVerified` を、`verifyLoginToLink` の戻り値と `AuthReaders.cognitoIdentity` の戻り値に足す
- ログインの表示に使う名前 `accountLabel`（中身はメールアドレス）を、小文字へそろえた値にする

## 地図

パッケージ・モジュール構成（触るファイルだけ。`*` は新設）:

```text
packages/contracts/src/
  operations/users.ts  operations/teams.ts   # 18 操作の入出力・理由のコード・見本
  rows/users.ts  rows/teams.ts               # 足す列 3 つと emailLabel（メールの正規形）
  web-config.ts                              # idps（サインインに出す IdP の一覧）・IDP_PROVIDER_NAMES
  client.ts                                  # ダミーの再送の照合に結果の照会を足す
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
  assembly-check.ts                          # GuardConfig へ usersTable を足す
apps/web/src/
  app/session-client.ts *  app/signout.ts *  app/link-flow.ts *
  app/boot.ts  app/compose.ts  app/App.tsx  auth.ts
  offline/login-store.ts  offline/signout-flag.ts *  offline/unlink-outcome.ts *
  screens/signin.tsx  screens/me.tsx  screens/team.tsx  screens/organizers.tsx
  users-client.ts                            # 削除
```

依存の向き: 画面（`apps/web`）は `contracts` だけに依存し、`apps/api` と `infra` は `core` と `contracts` に依存する。`core` は `contracts` だけに依存する。`modules/teams/` は `modules/users/` を読まず、2 つのモジュールはどちらも `api-fn.ts` からだけ組み合わせる。Cognito の呼び出しは `core` が型だけを持ち、中身は `modules/users/cognito-admin.ts` が持つ。循環は無い。型の関係は設計書の構成要素の表が持ち、ここでは描き直さない。

| パス | 種類 | 役割 | 依存する先 | モジュール | 新設・変更する関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/core/src/auth/verify-login-link.ts` | 新設 | つなぐログインの token を照合する | `authenticate.ts` の型・`tokens.ts` | `verify-login-link` | `verifyLoginToLink`（新設） |
| `packages/core/src/auth/authenticate.ts` | 変更 | Cognito の管理ポートの型を足し、`CognitoLogin` に 2 項目を足す | `tokens.ts` | `authenticate` | `loginOf`（変更）。型 `CognitoAdmin`・`CognitoLogin`・`AuthReaders.cognitoIdentity` |
| `apps/api/src/modules/users/index.ts` | 新設 | 利用者の 7 操作のハンドラーを組む | `sessions.ts` ほか | `users` | `createUserHandlers`（新設） |
| `apps/api/src/modules/users/readers.ts` | 新設 | 認証が読む 3 つの読み手 | `contracts/rows/users`・`CognitoAdmin` | `users/readers` | `createAuthReaders`（新設） |
| `apps/api/src/modules/users/cognito-admin.ts` | 新設 | Cognito の SDK を 3 呼び出しのポートへ包み、再試行と時計の補正を切ったクライアントを作る | `@aws-sdk/client-cognito-identity-provider` | `users/cognito-admin` | `createCognitoAdmin`・`createCognitoClient`（新設） |
| `apps/api/src/modules/users/writes.ts` | 新設 | 5 つの書き込みの組み立て（初回・付け替え・つなぐ・解除の予約・解除の確定） | `core/conditional-write`・`contracts/rows/users` | `users/writes` | `buildFirstSignin`・`buildRelink`・`buildLink`・`buildReservation`・`buildUnlink`（新設） |
| `apps/api/src/modules/users/sessions.ts` | 新設 | `sessions.create`・`sessions.delete` | `writes.ts`・`contracts/rows/users` | `users/sessions` | `sessionsCreateHandler`・`sessionsDeleteHandler`（新設） |
| `apps/api/src/modules/users/profile.ts` | 新設 | `users.get`・`users.update` | `contracts/rows/users` | `users/profile` | `usersGetHandler`・`usersUpdateHandler`（新設） |
| `apps/api/src/modules/users/link.ts` | 新設 | `login_links.create`・`logins.create` | `core/auth`の `verifyLoginToLink`・`writes.ts` | `users/link` | `loginLinksCreateHandler`・`loginsCreateHandler`（新設） |
| `apps/api/src/modules/users/unlink.ts` | 新設 | `logins.delete`。解除の予約の扱いと、Cognito の利用者を消す手順 | `writes.ts`・`CognitoAdmin` | `users/unlink` | `loginsDeleteHandler`・`planUnlink`・`deleteCognitoUser`（新設） |
| `apps/api/src/modules/teams/index.ts` | 新設 | チームと席と招待の 11 操作のハンドラーを組む | 各ファイル | `teams` | `createTeamHandlers`（新設） |
| `apps/api/src/modules/teams/seats-of.ts` | 新設 | 認可が読む席の読み手 | `contracts/rows/teams` | `teams/seats-of` | `createSeatsOf`（新設） |
| `apps/api/src/modules/teams/rules.ts` | 新設 | 持ち主・招待・メールの照合の純粋な判定 | `contracts/rows` | `teams/rules` | `ownersRemainAfter`・`invitationStateOf`・`emailMatches`（新設） |
| `apps/api/src/modules/teams/teams.ts` | 新設 | `teams.list`・`get`・`create`・`update` | `rules.ts` | `teams/teams` | `teamsListHandler`・`teamsGetHandler`・`teamsCreateHandler`・`teamsUpdateHandler`（新設） |
| `apps/api/src/modules/teams/seats.ts` | 新設 | `seats.list`・`update`・`delete` | `rules.ts` | `teams/seats` | `seatsListHandler`・`seatsUpdateHandler`・`seatsDeleteHandler`（新設） |
| `apps/api/src/modules/teams/invitations.ts` | 新設 | `invitations.list`・`create`・`accept`・`delete` | `rules.ts` | `teams/invitations` | `invitationsListHandler`・`invitationsCreateHandler`・`invitationsAcceptHandler`・`invitationsDeleteHandler`（新設） |
| `apps/api/src/entries/api-fn.ts` | 変更 | 18 のハンドラーと本物の読み手を渡す | 両モジュール | `entries/api-fn` | `defaultApiDeps`（変更。「API の起点の配線」の節） |
| `packages/contracts/src/client.ts` | 変更 | ダミーの再送の照合が、結果の照会の項目をフィンガープリントから除き、記録が無ければ `result_unknown` を返す | `operation.ts` | `client` | `replayFingerprintOf`（新設）、`dummyReplayOf`・`replayCheckOf`（変更） |
| `infra/lib/deploy-guard.ts` | 変更 | `db-users` を作り直す反映の前の検査 | `assembly-check.ts` | `deploy-guard` | `usersTableRecreated`・`checkUsersTableEmpty`（新設）、`runDeployGuard`（変更） |
| `infra/lib/app-stack.ts` | 変更 | 表・関数・経路・権限を足す | `naming.ts` | `app-stack` | `AppStack` のコンストラクター（変更） |
| `apps/web/src/app/session-client.ts` | 新設 | `sessions.create` を送り、成功を受け入れるかを照合する | `contracts` | `session-client` | `createSession`・`acceptSignin`（新設） |
| `apps/web/src/offline/login-store.ts` | 変更 | ログインのキャッシュに形のバージョンを持たせ、古い形を消す | `crypto.ts`・`db.ts` | `login-store` | `confirmSignin`・`readSession`（変更） |
| `apps/web/src/offline/unlink-outcome.ts` | 新設 | 連携の解除の理由とフラグの段の判定 | なし | `unlink-outcome` | `unlinkOutcomeOf`・`resumeActionOf`（新設） |
| `apps/web/src/offline/signout-flag.ts` | 新設 | 途中のフラグの読み書き | `crypto.ts` | `signout-flag` | `readFlag`・`updateFlag`（新設） |
| `apps/web/src/app/signout.ts` | 新設 | サインアウトと今のログインの連携の解除の手順 | `signout-flag.ts`・`unlink-outcome.ts` | `signout` | `runSignout`・`runUnlinkCurrent`（新設） |
| `apps/web/src/app/link-flow.ts` | 新設 | ログインをつなぐ画面の流れ | `session-client.ts` | `link-flow` | `startLink`・`handleLinkReturn`・`confirmLink`（新設） |
| `apps/web/src/app/boot.ts` | 変更 | 起動の順を `sessions.create` の後にログインのキャッシュを置く形にし、IdP の選択を受ける | `session-client.ts`・`login-store.ts` | `boot` | `boot`（変更） |
| `apps/web/src/app/compose.ts` | 変更 | 本番の `userStore` を暗号化した IndexedDB のログインのキャッシュにする | `login-store.ts`・`auth.ts` | `compose` | `realDeps`（変更） |
| `apps/web/src/screens/signin.tsx` | 変更 | R1 の選択肢を `idps` から出す | `contracts/web-config` | `signin` | `SigninScreen`（変更） |
| `apps/web/src/screens/me.tsx` | 変更 | R14 のつなぐ候補を `idps` から出す | `contracts/web-config` | `me` | `MeScreen`（変更） |
| `apps/web/src/screens/team.tsx` | 変更 | チームの作成フォームを R2 からも使えるようにする | なし | `team` | `CreateTeam`（変更） |
| `apps/web/src/screens/organizers.tsx` | 変更 | R2（サインインの後に開くオーガナイザーの一覧の画面）を、区画（手元の会話の区画とサービスのオーガナイザーの区画）ごとに読むかの印で出し分ける | `team.tsx` | `organizers` | `readsOfSections`・`firstTeamDialogOpen`（新設）、`OrganizersScreen`（変更） |

画面の `App.tsx` と `auth.ts` は、上の関数を呼ぶ配線だけを変える。新設する関数も、シグネチャを変える関数も無いため、地図に名前を置かない。

この文書の表の「アイテム」は、1 回の呼び出しの入力の配列に入る操作の 1 件分である。「アイテムの 409」はその 1 件の失敗として返すエラー、「リクエスト全体の 503」は呼び出し全体のエラーである（[API の設計のエラーの形](../../docs/design/api.md#エラーの形)）。「確定仕様」は [ログインの連携の解除とセッションを守る部品の確定仕様](../../docs/specifications/login-unlink-and-session-guards.md) を指し、L1〜L7・K1〜K3 はその常に成り立つ条件の番号である。

## 利用者のモジュール

満たす決定: 決定 1・4・8、受け入れ条件 1・3〜7・9〜26

### 関数の仕様

この節では、[データの文書](../../docs/design/data.md)の行の名前を次の意味で使う。

| 行の名前 | 何を持つ行か |
| --- | --- |
| ログインの組 | 利用者と IdP のアカウントの対応 |
| 一意の行 | 同じ IdP のアカウントを 2 人の利用者に結ばせないための行 |
| 対応の行 | Cognito の `sub` から利用者を引くための行 |
| 流れの行 | ログインをつなぐ操作の進み具合 |
| 取り消しの行 | セッションを取り消したこと（セッションの取り消しの行） |

`dispatch` は、認証・認可・冪等キー・操作の記録・書き込みの確定を行う #2 の振り分けの部品である。

型の定義: `UserModuleDeps = { cognito: CognitoAdmin; clock: Clock; config: UserModuleConfig }`。`UserModuleConfig` は、`api-fn.ts` が環境変数から 1 回組む設定である。持つ項目と、環境変数の名前・値の形は、「内部のデータと定数」の表が決める。

読んだ行の組の型は 2 つある。どちらも、ハンドラーが強い整合で読んだ行を、読んだ時点のバージョン（`Stored`）つきで持つ。`RelinkRead` は、一意の行・その利用者のログインの組・前の対応の行・利用者の行・解除の予約の行（無ければ `null`）を持つ。`UnlinkRead` は、利用者の行・解除するログインの組・対応の行（Cognito を呼ぶときの `username` として `cognito_username` を持つ。行が無ければ `null`）・解除の予約の行（無ければ `null`）である。

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createUserHandlers` | `modules/users/index.ts` | 新設 | `(deps: UserModuleDeps) => Readonly<Record<UserOperationName, Handler>>` | 7 操作のハンドラーを組み、`dispatch` が参照する操作名とハンドラーの対応表（`api-fn.ts`）へ渡す |
| `createAuthReaders` | `modules/users/readers.ts` | 新設 | `(db: Db, cognito: CognitoAdmin, idps: IdpNames) => Pick<AuthReaders, "userOfSubject" \| "sessionRevocation" \| "cognitoIdentity">` | 対応の行・取り消しの行・利用者プールの利用者を読む |
| `createCognitoAdmin` | `modules/users/cognito-admin.ts` | 新設 | `(client: CognitoIdentityProviderClient, userPoolId: string) => CognitoAdmin` | SDK の 3 つの呼び出しを 1 つのポートへ包む。`signOut`・`deleteUser` は 1 回ずつだけ送り、一時の失敗でも送り直さない |
| `createCognitoClient` | `modules/users/cognito-admin.ts` | 新設 | `(opts: { region: string; requestHandler?: CognitoIdentityProviderClientConfig["requestHandler"] }) => CognitoIdentityProviderClient` | SDK の自動の再試行（`maxAttempts: 1`）と時計の補正（`disableClockSkewCorrection: true`）を切ったクライアントを作る。署名の時刻が `Date.now()` と同じになる（確定仕様の L6・L7）。`requestHandler` は、テストが擬似の網を差し込むための引数である |
| `buildFirstSignin` | `modules/users/writes.ts` | 新設 | `(login: CognitoLogin, userId: Id<"usr">, nowIso: string) => TransactItem[]` | 初回の 4 行（利用者・ログインの組・一意の行・対応の行）を、行が無いときだけ書く条件（`putIfAbsent`）つきで組む |
| `buildRelink` | `modules/users/writes.ts` | 新設 | `(login: CognitoLogin, read: RelinkRead, nowIso: string) => TransactItem[]` | 付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい Cognito の `sub` を既存の利用者へ結び直す処理）。次の 4 つを 1 つのトランザクションで行う。(1) 前の対応の行を消す。(2) 新しい対応の行を書く。(3) 読んだ `version` を条件に、ログインの組と一意の行の `cognito_sub`・`bound_auth_time` を書き換える。(4) 一意の行の利用者の解除の予約の行について、読んだ時に無ければ「行が無いこと」、別のログインのものなら「読んだ `version` のままであること」を照合する（確定仕様の L3。予約がこのログインのものなら、ハンドラーが書き込みを組まずに 409 `state_mismatch` を返す） |
| `buildLink` | `modules/users/writes.ts` | 新設 | `(link: Stored<LoginLinkRow>, user: Stored<UserRow>, nowIso: string) => TransactItem[]` | ログインをつなぐ確定の書き込みを組む。流れの行を `used` に書き換え、ログインの組・一意の行・対応の行の 3 行を書き、利用者の `login_count` を 1 足す |
| `buildReservation` | `modules/users/writes.ts` | 新設 | `(kind: "take" \| "takeover" \| "extend", read: UnlinkRead, run: { attemptId: string; leaseKey: string; nowMs: number }) => TransactItem[]` | `ctx.checkRequester(writes)` へ渡す 4 件を、この順に組む。[0] 解除の予約の行の書き込み。`take` は行が無いときだけ書く、`takeover` は `lease_until` が今より前のときだけ書き換える、`extend` は `attempt_id` が自分の実行の ID のときだけ `lease_until` を延ばす（確定仕様の「解除の予約とリースの長さ」の表。新しく取るとき以外は、`idp`・`subject`・`cognito_sub` が自分の値と同じことも条件に入れる）。リースの期限は `nowMs` に `LOGIN_DELETE_LEASE_MS` を足した時刻にする。[1] 利用者の行の `login_count` が 2 以上であることの照合（L2）。[2] ログインの組の行の `cognito_sub` と `bound_auth_time` が読んだ値であることの照合。[3] 対応の行の `user_id` と `bound_auth_time` が読んだ値であることの照合 |
| `buildUnlink` | `modules/users/writes.ts` | 新設 | `(read: UnlinkRead, attemptId: string) => TransactItem[]` | ログインの連携の解除を確定する書き込みを組む。ログインの組の行（`bound_auth_time` がアイテムの値であることも条件）・一意の行・対応の行を、読んだ値を条件に消す。解除の予約の行を、`attempt_id` が `attemptId` であることを条件に消す。利用者の行は `login_count` を 1 引いた行全体を、読んだ `version` を条件に置き換える（`onConflict: "rebuild"`） |
| `sessionsCreateHandler` | `modules/users/sessions.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 主体が `human`（利用者の行がある人）なら自分の行を返す。`newcomer`（利用者プールには居るが、利用者の行がまだ無い人）なら、一意の行を読んで初回・付け替え・別の要求が先に結んだ場合のどれかを返す。取り消しの行は照合しない（`dispatch` が足す） |
| `sessionsDeleteHandler` | `modules/users/sessions.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 取り消しの行を、無いときだけ書く。`revoked_at` は今の時刻、`expire_at` は `revoked_at` に `SESSION_REVOKED_KEEP_MS` を足した時刻を秒にした値にする。`ctx.sessionRevokedAt` があれば書かずに、その時刻を `revoked_at` として成功で返す（猶予の終わりの 1 秒前の送り直しも同じ時刻を返す） |
| `usersGetHandler` | `modules/users/profile.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 利用者の行・ログインの組・解除の予約の行（同じパーティションの `LOGIN_DELETE`）を 1 回の読みで返す。`is_current` は主体の `cognitoSub` との一致で付け、`delete_pending` は予約の行の `idp`・`subject` と一致するログインだけ真にする |
| `usersUpdateHandler` | `modules/users/profile.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 呼び名・言語・時刻帯を、読んだ `version` を条件に置き換える |
| `loginLinksCreateHandler` | `modules/users/link.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | `open` の流れの行を書き、Cognito の認可の URL を返す |
| `loginsCreateHandler` | `modules/users/link.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 1 回の呼び出しの `items` に入る 2 種類のアイテムを処理する。交換のアイテム（`code` を token に交換する項目）は流れの行を `verified` へ進め、確定のアイテム（つなぐことを確定する項目）は `buildLink` の書き込み（ログインの組などの 3 行と流れの行の `used`）を返す |
| `loginsDeleteHandler` | `modules/users/unlink.ts` | 新設 | `(deps: UserModuleDeps) => Handler` | 読んだ行を `planUnlink` で判定し、進めるときだけ解除の予約を `ctx.checkRequester(writes)` で取り、取れたときだけ `deleteCognitoUser` を呼び、続けて `buildUnlink` の書き込みを返す。手順の全体は [データの文書](../../docs/design/data.md#cognito-の主体の対応の行) の「ログインの連携を解除する（`logins.delete`）」の (1)〜(5) とし、ここは関数への分け方だけを決める |
| `planUnlink` | `modules/users/unlink.ts` | 新設 | `(read: UnlinkRead, item: { boundAuthTime: string; idempotencyKey: string }, run: { attemptId: string; nowMs: number }) => UnlinkPlan` | (1) の書く前の照合を純粋な関数にする。`UnlinkPlan` は `{ kind: "reject"; reason: "version_mismatch" \| "state_mismatch" \| "last_login" \| "login_delete_in_progress" }`・`{ kind: "unsettled" }`・`{ kind: "proceed"; lease: "take" \| "takeover" \| "extend" }` のどれか。判定の順は「処理の手順」の表 |
| `deleteCognitoUser` | `modules/users/unlink.ts` | 新設 | `(cognito: CognitoAdmin, username: string, expectedSub: string) => Promise<"deleted" \| "absent">` | (3) の Cognito の 3 回の呼び出し。`getUser` が `null` か別の `sub` を返したときは、残る 2 つを呼ばずに `absent` を返す。そうでなければ `globalSignOut`・`deleteUser` をこの順に 1 回ずつ送り、どちらの `UserNotFoundException` も済んだものとして `deleted` を返す。ほかの失敗は投げる |
| `loginOf` | `packages/core/src/auth/authenticate.ts` | 変更 | `(claims: CognitoClaims, deps: AuthDeps) => Promise<CheckResult<CognitoLogin>>` | `CognitoLogin` に `accountLabel`・`emailVerified` を載せる。シグネチャは変えない |

- `buildRelink` の `RelinkRead`
  - 事前条件: ハンドラーが一意の行・その利用者のログインの組・前の対応の行・利用者の行を強い整合で読み、各行を読んだ時点のバージョン（`stored`）を持っている
  - 事後条件: `login_count` は変わらない。前の対応の行は、読んだ時点のバージョンのままのときだけ消す
  - 副作用: 無し（書き込みは返すだけで、`dispatch` が確定する）
- `sessionsCreateHandler`
  - 事前条件: 主体は `human` か `newcomer`。`newcomer` の `login` は `authenticate` が利用者プールから得た値で、本文から採らない
  - 事後条件: `createdUserId` を、初回で利用者を作ったときだけ返す。`newcomer` が別の要求が先に結んだ一意の行（`cognito_sub` が token の `sub` と同じ）を読んだときは、書き込みの代わりに対応の行の照合（`check`）を 1 件だけ返す（確定仕様の「外部連携」の `sessions.create` の行）。取り消しの行は照合しない。どの 409 も理由のコードは `state_mismatch` にそろえる（[API の文書](../../docs/design/api.md)が `sessions.create` に理由のコードを足さないと決めている。画面の分岐を 1 つにする。条件 74）
  - 副作用: DynamoDB の強い整合の読み
- `loginsDeleteHandler`
  - 事前条件: 操作の定義が `syncOutbound` の印を持つ。ハンドラーは、利用者の行・解除するログインの組・対応の行・解除の予約の行を強い整合で読んで `UnlinkRead` を作ってから `planUnlink` へ渡す
  - 事後条件: `planUnlink` が `proceed` を返したときだけ、`buildReservation` の 4 件を `ctx.checkRequester(writes)` へ渡す。結果が `committed` のときだけ `deleteCognitoUser` を呼ぶ。`requester_failed` は、書き込みを持たない戻り値を返す（`dispatch` が 409 `state_mismatch` にする）。`write_failed` は、外れた件の番号のうち最も小さいものの理由で返す。[0] は 409 `login_delete_in_progress`、[1] は最後のログインの 409 `last_login`、[2] は 409 `version_mismatch`、[3] は 409 `state_mismatch` である。どの場合も Cognito を呼ばない。`deleteCognitoUser` が済んだ後にだけ、`buildUnlink` の書き込みを返す。確定の外れは、ログインの組の行と一意の行の件が `version_mismatch`、対応の行と予約の行の件が `state_mismatch`、利用者の行の件が組み直しである（データの文書の (5)）。`planUnlink` が `unsettled` を返したときは、書き込みを持たずに `unsettled: true` を返す
  - 副作用: 利用者プールの `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser`。Cognito の呼び出しの失敗は投げる（予約を残し、`dispatch` が要求全体を 503 `unavailable` にする）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `sessionsCreateHandler` | 初回の書き込みが、同じ IdP のアカウントの別のサインインに負けた | 一意の行を、書く前の読みの後に別の要求が先に書いた | `buildFirstSignin` の `putIfAbsent` の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない。送り直すと、書く前の読みで一意の行が見つかり、付け替えか既存の利用者の経路に入る |
| `sessionsCreateHandler` | 付け替えで読んだ行が変わった | 並んだ書き込み | `buildRelink` の条件の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない。送り直せる |
| `sessionsCreateHandler` | 解除の予約があるログインの付け替え | 連携の解除が途中で止まっている（確定仕様の L3） | 解除の予約の行の読み（`idp`・`subject` が一意の行と同じ） | 書き込みを組まずに呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない。そのログインの連携を解除し直して確定するまで続く |
| `sessionsCreateHandler` | 別の要求が先に結んだ一意の行を読んだが、token の `auth_time` が `bound_auth_time` より前 | 結んだ時より前にサインインした古いセッション | 一意の行の `bound_auth_time` との比べ | 書き込みを組まずに呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない |
| `sessionsCreateHandler` | 対応の行の照合が外れた | 読んだ後に連携の解除か付け替えで結び付きが変わった | 対応の行の `check` の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 何も書かれない。送り直せる |
| `createAuthReaders` | 表か利用者プールに届かない | 障害 | 読みの例外 | 呼び出し元へ返す（`authenticate` が `unavailable` にする） | リクエスト全体の 503 `unavailable` | 再実行できる |
| `usersUpdateHandler` | 読んだ `version` が古い | 並んだ更新 | `replaceIfVersion` の条件の外れ | 呼び出し元へ返す | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| `loginsDeleteHandler` | 利用者プールの呼び出しの失敗 | 障害・権限 | `CognitoAdmin` の例外。ただし `globalSignOut`・`deleteUser` の `UserNotFoundException` は失敗にせず、済んだとして進む（[データの文書の「ログインの連携を解除する」](../../docs/design/data.md#cognito-の主体の対応の行)の (3)） | 止める（行を書かず例外を投げる。解除の予約は残る） | リクエスト全体の 503 `unavailable` | ログインの行は変わらない。実行のリースの期限（`LOGIN_DELETE_LEASE_MS`）の後に、同じログインの連携を改めて解除すると、リースを引き継いで続きから再開する |
| `loginsDeleteHandler` | 最後のログイン | `login_count` が 1 | `planUnlink` | 予約を取らず、Cognito を呼ばずに呼び出し元へ返す | アイテムの 409 `last_login` | 何も変わらない |
| `loginsDeleteHandler` | 別のログインの予約がある。または同じログインの予約のリースが別の実行のもので、冪等キーも違う | 同時の連携の解除・止まった連携の解除 | `planUnlink` | Cognito を呼ばずに呼び出し元へ返す | アイテムの 409 `login_delete_in_progress` | 何も変わらない。止まった連携の解除は、その連携を改めて解除して確定するまで残る |
| `loginsDeleteHandler` | 同じログインの予約のリースを、同じ冪等キーの前の実行が期限の前に持っている | `result_only` を付けない同じ冪等キーの送り直し | `planUnlink` | Cognito を呼ばずに `unsettled: true` を返す | アイテムの 409 `in_progress`（冪等キーの済みの行には保存されない） | 実行のリース（`LOGIN_DELETE_LEASE_MS`）の期限の後に同じ冪等キーで送り直すと、リースを引き継いで再開する。期限の前の送り直しは、再び 409 `in_progress` になる |
| `loginsDeleteHandler` | 予約を取る件の照合が外れた | 読んだ後に別の要求が予約・利用者の行・ログインの行・対応の行を変えた | `checkRequester` の `write_failed` と `requester_failed` | 上の事後条件の対応表で返す。Cognito は呼ばない | `login_delete_in_progress`・`last_login`・`version_mismatch`・`state_mismatch`（リクエスト元の件が外れたときは `dispatch` が `state_mismatch`） | 何も変わらない。読み直して送り直せる |
| `loginsDeleteHandler` | `AdminGetUser` が利用者を返さない・別の `sub` を返す | 利用者プールの利用者が先に消えた | `deleteCognitoUser` の結果 | 失敗とせず続ける（残る 2 つを呼ばずに確定する） | 成功 | 再実行しても同じ結果 |
| `loginsDeleteHandler` | 確定のトランザクションが外れた | 並んだ書き込み | `onConflict: "rebuild"` | 再試行（`dispatch` が同じ `attemptId` で呼び直す。読み直した行で `planUnlink` が `extend` を返し、リースの期限の前でも予約を延ばす） | 呼び直しの結果 | 呼び直しは `AdminGetUser` が利用者を返さず、Cognito を再び消さない。呼び直しを使い切ると要求全体が 503 `unavailable` で、予約は残る |
| `loginsCreateHandler` | 流れの行の照合の外れ・期限切れ・`code` の交換の失敗 | 流れを外れた戻り | 流れの行の読みと `verifyLoginToLink` | 呼び出し元へ返す | アイテムの 409 `link_invalid`・`already_linked`・`account_unidentifiable`・`state_mismatch` | 結ばない。流れを始め直せる |
| `loginLinksCreateHandler` | 連携を有効にしていない IdP | 設定の値が無い | `config.linkIdps` の照合 | 呼び出し元へ返す | アイテムの 409 `link_invalid` | 何も書かない |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `sessionsCreateHandler` | 主体が `human` | 利用者の行を読んで返す。書き込みは無い |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行が無い | `buildFirstSignin` の 4 件を返し、`createdUserId` を付ける。利用者の ID は `newId("usr", clock)` |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が同じ、token の `auth_time` が一意の行の `bound_auth_time` より前 | 何も書かずに 409 `state_mismatch` を返す |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が同じ、`auth_time` が `bound_auth_time` 以後 | 利用者の行・ログインの組・一意の行を書かず、対応の行の照合（`user_id` が一意の行の利用者、`bound_auth_time` が一意の行の値）1 件を返し、既にある利用者の成功として返す。冪等キーの送り直しも、別のセッションの並んだサインインも、この行に当たる |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が違う、一意の行の利用者の解除の予約がこのログインのもの | 書き込みを組まずに 409 `state_mismatch` を返す |
| `sessionsCreateHandler` | 主体が `newcomer`、一意の行があり `cognito_sub` が違う、予約が無いか別のログインのもの | `buildRelink` の書き込みを返す |
| `planUnlink` | アイテムの `bound_auth_time` がログインの組の行と違う | `reject`（`version_mismatch`） |
| `planUnlink` | 対応の行が無い、または `user_id` が今の利用者でない | `reject`（`state_mismatch`） |
| `planUnlink` | 利用者の行の `login_count` が 2 未満 | `reject`（`last_login`） |
| `planUnlink` | 予約の行があり、別のログインのもの（期限の前後を問わない） | `reject`（`login_delete_in_progress`） |
| `planUnlink` | 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` が `run.attemptId` と同じ | `proceed`（`extend`） |
| `planUnlink` | 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` が違い、`lease_key` がアイテムの冪等キーと同じ | `unsettled` |
| `planUnlink` | 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` も `lease_key` も違う | `reject`（`login_delete_in_progress`） |
| `planUnlink` | 同じログインの予約があり、`lease_until` が今以前 | `proceed`（`takeover`） |
| `planUnlink` | 予約の行が無い | `proceed`（`take`） |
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

次の環境変数は、`app-stack.ts` が設定し、`defaultApiDeps` が読む。DynamoDB の表の名前の環境変数は、既存の `tableEnvOf` のままにする。

| 名前 | 値の形 | 読む先 |
| --- | --- | --- |
| `COGNITO_USER_POOL_ID` | 利用者プールの ID | `createCognitoCheck`・管理ポート |
| `COGNITO_APP_CLIENT_ID` | アプリのクライアントの ID | `createCognitoCheck`・`UserModuleConfig` |
| `COGNITO_AUTHORIZE_URL` | 認可の端点の URL（https） | `UserModuleConfig` |
| `COGNITO_TOKEN_URL` | トークンの端点の URL（https） | `UserModuleConfig` |
| `WEB_ORIGIN` | 画面のオリジン（https の origin。末尾の `/` 無し） | `UserModuleConfig` |
| `IDP_NAMES` | JSON。`{"google": "<Cognito での IdP の名前>", "github": "<同左>"}`。`app-stack.ts` が `IDP_PROVIDER_NAMES`（`packages/contracts/src/web-config.ts`）から作る。画面の `identity_provider` と同じ値の出所である | `UserModuleConfig` |
| `ENABLED_IDPS` | 連携を有効にする IdP をコンマで区切った文字列（例 `google,github`）。1 つ以上。`app-stack.ts` が、画面の設定の値 `idps` と同じ値から作る | `UserModuleConfig` |
| `AWS_REGION` | Lambda が渡すリージョン | `createCognitoClient` |
| `LOGIN_PROMPTS` | JSON。`{"google": "<prompt の値か null>", "github": "<同左>"}`。認可の URL の `prompt` パラメーターの値を IdP ごとに持つ（[詳細設計の `verifyLoginToLink`](../../docs/design/detail.md#認証) の (1)。Google は `select_account`、GitHub は `login`）。null の IdP には付けない | `UserModuleConfig` |

必須の値が無いか形が違うときは、`defaultApiDeps` が、要求をすべて拒む構成（失敗側に倒す構成）で組む。拒む応答の状態コード（503 か 401）は、この設計では決めず、振り分け（`dispatch`）が既存の決まりで返す。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ IdP のアカウントでの初回の `sessions.create` が 2 つ | IdP の主体の一意の行 | `putIfAbsent`。後の方は条件が外れて 409 `state_mismatch` になる。送り直すと、書く前の読みで一意の行が見つかり、既存の利用者の経路に入る | 冪等キーは、検証した `sub` と `auth_time` の組ごとに区別する。送り直しは初回の結果を返す |
| 別々のログインの連携を解除する `logins.delete` が 2 つ | 解除の予約の行・利用者の行の `login_count` | 予約を取る件が `login_count` の 2 以上を同じトランザクションで照合する。予約は利用者に 1 つだけなので、後の方は予約の行の条件が外れて 409 `login_delete_in_progress` になり、Cognito を呼ばない | 同じ冪等キーの送り直しは、リースの期限の前は 409 `in_progress`（`unsettled`）、後は引き継いで再開する |
| 同じログインの連携を解除する `logins.delete` が、別の冪等キーで 2 つ | 解除の予約の行 | 先の要求のリースの期限の前は、後の方が 409 `login_delete_in_progress`。期限の後は後の方が `takeover` で引き継ぎ、`AdminGetUser` から読み直す | 引き継いだ要求は、利用者が作り直されていれば削除を送らない（確定仕様の L1・L6・L7） |
| `logins.delete` と `users.update` | 利用者の行 | 同じ `version` 条件。連携の解除の確定の方が外れたら組み直す | `users.update` の方が外れたら 409 `version_mismatch` を返し、読み直して送り直す。`logins.delete` は確定を組み直す |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `sessionsCreateHandler` | 初回・既存・付け替え・拒否（予約・古い `auth_time`・負け）の別 | info | token・`sub`・メールアドレス・IdP の主体 |
| `loginsDeleteHandler` | `planUnlink` の結果の種類（拒否の理由・`unsettled`・リースの取り方 `take`/`takeover`/`extend`）と、Cognito の呼び出しごとの結果の種類（成功・利用者が無い・失敗の名前） | info・warn | `username`・メールアドレス・`attempt_id`・`lease_key` |
| `createCognitoAdmin` | 呼び出しの名前と失敗の名前 | warn | 応答の本文 |

操作の記録（audit）は `dispatch` が 1 操作 1 件で書く。ハンドラーは書かない。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createCognitoAdmin`・`createCognitoClient` | `@aws-sdk/client-cognito-identity-provider` | 設計書の外部の調査 LIB1。`grep -rn "cognito-identity-provider" apps packages` | 使う。`apps/api/package.json` へ 3.1170.0 で足す。再試行と時計の補正を切る設定は SDK の `maxAttempts`・`disableClockSkewCorrection` を使い、自前で再試行を書かない |
| `createAuthReaders` | `core/db` の `Db.get`・`readRow` | `grep -n "userOfSubject" packages apps` | 使う。読み手の型は `core` が持ち、本体は無いため作る |
| `buildFirstSignin`・`buildRelink`・`buildLink`・`buildReservation`・`buildUnlink` | `putIfAbsent`・`replaceIfVersion`・`deleteIfVersion`・`cond`。解除の予約の行の `loginDeleteCodec`・`loginDeleteKey`、実行のリースの長さ `LOGIN_DELETE_LEASE_MS`、`HandlerContext` の `attemptId`・`checkRequester`・`HandlerOutput` の `unsettled` | `grep -n "export function" packages/core/src/conditional-write.ts`。`grep -n "LOGIN_DELETE_LEASE_MS" packages/core/src/idempotency.ts`。`grep -n "attemptId\|checkRequester\|unsettled" packages/core/src/dispatch/types.ts` | 使う（確定仕様 [解除の予約とリースの長さ](../../docs/specifications/login-unlink-and-session-guards.md#解除の予約とリースの長さ)の契約どおり。部品は変えない）。件の組み方だけを作る |
| `sessionsCreateHandler` ほか 6 つのハンドラー | `core/dispatch` の `Handler` 型 | `grep -n "export type Handler" packages/core/src/dispatch/types.ts` | 型を使う。本体は作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `buildFirstSignin` | 4 件がすべて `putIfAbsent`・同じ `login_count` 1 | 利用者の ID の接頭辞 | 一意の行の条件を外すと落ちる |
| `buildRelink` | 前の対応の行の削除・新しい対応の行・2 行の書き換えで `login_count` が変わらない | `bound_auth_time` の更新。予約が無いときと、別のログインの予約があるときの照合 | 前の対応の行が変わっていたら条件が外れる。照合した予約の `version` が変わっていたら外れる |
| `buildReservation` | `take`・`takeover`・`extend` の予約の行の条件と、`login_count`・ログインの組・対応の行の照合の 4 件 | `lease_until` が今と同じ時刻（`takeover` は通る側と通らない側の境）。`extend` は期限の前でも通る | `attempt_id` が違う `extend`・期限の前の `takeover`・`idp`/`subject`/`cognito_sub` が違うと条件が外れる |
| `sessionsCreateHandler` | 初回・2 回目・付け替えの 3 つ。別の要求が先に結んだ一意の行には対応の行の照合 1 件だけを返す | 冪等キーの送り直しで行が増えない。`auth_time` が `bound_auth_time` と同じ | 古い `auth_time`・解除の予約があるログインの付け替え・初回の `putIfAbsent` の負けは 409 `state_mismatch` で何も書かない。ハンドラーは取り消しの行を照合しない |
| `sessionsDeleteHandler` | 行を `expire_at = revoked_at + SESSION_REVOKED_KEEP_MS` で書く | 猶予の終わりの 1 秒前の送り直しが同じ `revoked_at` を返す | 取り消しの行が既にあれば、`expire_at` を過ぎていても書き直さず、1 回目の `revoked_at` を返す |
| `planUnlink` | 上の表の 9 行 | `lease_until` が今と同じ時刻 | `bound_auth_time` の違い・対応の行が無い・`login_count` が 1 の順で最初に当たる理由を返す |
| `deleteCognitoUser` | 3 つをこの順に 1 回ずつ送る | `getUser` が `null`・別の `sub` | `globalSignOut`・`deleteUser` の `UserNotFoundException` は済みとして進む。ほかの失敗は投げる |
| `loginsDeleteHandler` | 3 行が消え `login_count` が減り、予約の行も消える | `login_count` が 2 と 1 | Cognito の失敗は 503 で、ログインの行は変わらず予約が残る。利用者が無ければ残る 2 つを呼ばない。並んだ 2 つの連携の解除で、予約を取った方だけが Cognito を呼ぶ。止めた要求の後に時計を進めても別のログインは 409 `login_delete_in_progress`。同じ冪等キーの期限の前の送り直しは `unsettled`。期限の後は引き継ぐ。確定が外れて呼び直されても、同じ `attemptId` で予約を延ばし、Cognito の変更を送らない（条件 15〜18・56〜68） |
| `createCognitoClient`・`createCognitoAdmin` | 擬似の網に、署名の時刻（`X-Amz-Date`）が `Date.now()` と同じ要求が届く | 時計を +360 秒へ決め直させる応答の後でも同じ | サインアウトと削除に一時の失敗を返しても、擬似の網に届く要求が 1 回ずつだけ（条件 59・60） |
| `loginsCreateHandler` | 交換で `verified`、確定で 3 行と `login_count` | `LOGIN_LINK_TTL_MS` の境 | 別のセッションからの送り直しは `link_invalid`。メール無しは `account_unidentifiable` |
| `usersGetHandler`・`usersUpdateHandler` | 一覧と更新 | 33 字の呼び名と空の時刻帯は `item_invalid` | 古い `version` は 409 |
| `createAuthReaders` | 3 つの読み | 取り消しの行の TTL 後も行があれば返す | 表に届かないと投げる |

## チームのモジュール

満たす決定: 決定 1・2・3・5、受け入れ条件 27〜35

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createTeamHandlers` | `modules/teams/index.ts` | 新設 | `(deps: TeamModuleDeps) => Readonly<Record<TeamOperationName, Handler>>` | 11 操作のハンドラーを組む。`TeamModuleDeps` は `{ clock: Clock }` |
| `createSeatsOf` | `modules/teams/seats-of.ts` | 新設 | `(db: Db) => ScopeReader["seatsOf"]` | 利用者の席を、席の索引（`user-seats`）から強い整合で読む |
| `ownersRemainAfter` | `modules/teams/rules.ts` | 新設 | `(seats: readonly SeatRow[], change: { kind: "role" \| "delete"; userId: Id<"usr">; role?: SeatRole }) => boolean` | 変えた後に持ち主が 1 人以上残るかを返す |
| `invitationStateOf` | `modules/teams/rules.ts` | 新設 | `(row: InvitationRow, nowMs: number) => "open" \| "accepted" \| "withdrawn" \| "expired"` | 招待の状態を、受けた時刻・取り下げの時刻・期限から導く。受け済みと取り下げ済みを期限より先に判定する |
| `emailMatches` | `modules/teams/rules.ts` | 新設 | `(invitationEmail: string, logins: readonly { accountLabel?: string; emailVerified: boolean }[]) => boolean` | 検証済みのログインのうち 1 つでもメールが一致するかを返す |
| `teamsListHandler`・`teamsGetHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | 席を持つチームだけを返す。一覧には席の無いチームを載せず、取得では 404 `not_found` を返す |
| `teamsCreateHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | チームの行と作った人の持ち主の席を 1 つのトランザクションで書く |
| `teamsUpdateHandler` | `modules/teams/teams.ts` | 新設 | `(deps) => Handler` | 持ち主だけが名前を、読んだ `version` を条件に変える |
| `seatsListHandler` | `modules/teams/seats.ts` | 新設 | `(deps) => Handler` | チームの席を返す |
| `seatsUpdateHandler`・`seatsDeleteHandler` | `modules/teams/seats.ts` | 新設 | `(deps) => Handler` | 持ち主が 0 人にならないときだけ、席の変更と削除を、チームの行の `version` と残る持ち主 1 人の席の `version` を条件に確定する |
| `invitationsListHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 招待を状態つきで返す |
| `invitationsCreateHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 招待の行を `INVITATION_TTL_MS` の期限つきで書く |
| `invitationsAcceptHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | 受ける人のログインを読む。先に招待の行の有無と `emailMatches` を判定し、招待が無いか一致しなければ 404 `not_found` を返す。その後に状態を判定し、`open` のときだけ席と受けた印を書く。状態の 409 は一致した人にだけ返す |
| `invitationsDeleteHandler` | `modules/teams/invitations.ts` | 新設 | `(deps) => Handler` | `open` と `expired` の招待に取り下げの印を書く |

- `createSeatsOf`
  - 事前条件: `db` は `db-teams` の席の索引を読める
  - 事後条件: 席の行を役割つきで返す。席が無ければ空配列
  - 副作用: DynamoDB の強い整合の読み
- `seatsUpdateHandler`・`seatsDeleteHandler`
  - 事前条件: 主体はチームの持ち主（認可が先に判定する）
  - 事後条件: 書き込みは、次の 3 つを 1 つのトランザクションにまとめる。(1) 席の行の更新か削除。(2) チームの行の `version` を 1 上げる更新。(3) 残る持ち主の席 1 つが変わっていないことの確認（`check`）。残る持ち主の席は、対象の席を除いた持ち主の席から 1 つだけ選ぶ。リクエストした人の席が対象でなければその席、対象ならほかの持ち主の席のうち利用者の ID が最も小さい席である（[#4 の設計の決定 3](design.md)）。新しい役割を持ち主にする `seats.update` では (3) を入れない。対象の席そのものが確定した後の持ち主になるので、対象を除いた持ち主の席が無くても確定する。トランザクションの件数は、`dispatch` が足す 4 件と合わせて 7 件（(3) を入れない場合は 6 件）で、持ち主と席の数によらない。チームの行の条件は `onConflict: "rebuild"`（条件が外れたときは、読み直して組み直す）
  - 副作用: DynamoDB の強い整合の読み
- `invitationsAcceptHandler`
  - 事前条件: 主体は `human`
  - 事後条件: 判定の順は、(1) 招待の行の有無と `emailMatches`、(2) `invitationStateOf` による状態。(1) で外れたら、招待が無いときと同じ応答（404 `not_found`）を返す。受け済み・取り下げ済み・期限切れの 409 は (1) を通った後にだけ返し、招待の相手でない人には状態を知らせない。招待を受けても、チームの行の `version` を上げない
  - 副作用: 受ける人のログインの組を読む

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 読んだ対象の席が、アイテムに載った `version` と違う | 古い一覧からの操作 | 強い整合で読んだ席の `version` とアイテムの `version` の照合（`ownersRemainAfter` を呼ぶ前に行う） | 呼び出し元へ返す。持ち主の人数は判定しない | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 変更の後に持ち主が 0 人になる | 持ち主が 1 人だけのチームで、その持ち主の席をメンバーにするか外す | 上の `version` の照合が通った後の `ownersRemainAfter` が偽 | 呼び出し元へ返す | アイテムの 409 `last_owner` | 何も変わらない |
| `seatsUpdateHandler`・`seatsDeleteHandler` | チームの行・残る持ち主の席が変わっていた | 並んだ席の変更 | トランザクションの条件の外れ | 再試行（`dispatch` が呼び直し、読み直して判定する。呼び直しの回数と使い切ったときの応答は [#4 の設計の決定 3](design.md) の手順 5） | 呼び直しの結果 | 呼び直しても二重に書き込まれない |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 読んだ後、書くまでの間に対象の席が変わった | 並んだ更新 | 席の行の条件の外れ | 呼び出し元へ返す | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| `invitationsAcceptHandler` | 招待が受け済み・取り下げ済み・期限切れ | 状態 | `invitationStateOf` | 呼び出し元へ返す | アイテムの 409 `invitation_accepted`・`invitation_withdrawn`・`invitation_expired` | 何も変わらない |
| `invitationsAcceptHandler` | メールが一致しない・招待が無い | 招待の相手でない | `emailMatches` と招待の行の読み | 呼び出し元へ返す | アイテムの 404 `not_found`（どちらも同じ本文） | 何も変わらない |
| `invitationsAcceptHandler` | 既に席を持つ | 招待を受けた人が、既にこのチームの席を持つ（例: 同じ招待をほぼ同時に 2 回受け、片方が先に席を作った） | 席の `putIfAbsent` の外れ | 呼び出し元へ返す | アイテムの 409 `state_mismatch` | 招待の行は書き換えない（受け済みの印は付かず、元のまま） |
| `invitationsDeleteHandler` | 受け済みか取り下げ済み | 状態 | `invitationStateOf` | 呼び出し元へ返す | アイテムの 409 `invitation_accepted`・`invitation_withdrawn` | 何も変わらない |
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
| `invitationStateOf` | どれにも当たらない | `open` |

- 繰り返しの終わる条件: `emailMatches` はログインの配列を先頭から見て、最初に一致したところで終える
- 計算量の注意: `seats.update`・`seats.delete` は席をすべて読む。席の数に上限は無いので、チームの席の読みはページを最後まで読む。書き込みの件数は席の数によらず 7 件（新しい役割を持ち主にする `seats.update` は 6 件）である

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `INVITATION_TTL_MS` | 定数 | `modules/teams/rules.ts` | 604,800,000（7 日） |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 2 人の持ち主が互いを外す `seats.delete` が 2 つ | チームの行・残る持ち主の席 | チームの行の `version` を条件にして 1 つずつにそろえ、残る持ち主の席の `version` も条件にする。後の方は組み直し、読み直して `last_owner` になる | 冪等キーの送り直しは保存した結果を返す |
| `invitations.accept` と `seats.update` | チームの席 | 受ける側は `version` を上げず、席の `putIfAbsent` だけで足す。持ち主の判定は席を足しても壊れない | 受け済みの印を条件にして 1 回だけ受ける |
| 同じ招待を 2 つの端末で受ける | 招待の行 | 招待の行の `version` を条件にする。負けた方は `invitation_accepted` | 同上 |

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
| `seatsUpdateHandler`・`seatsDeleteHandler` の理由のコード `last_owner` | `packages/contracts/src/operations/teams.ts` の理由の一覧 | `git grep -n "last_owner" -- packages/contracts/src`（2026-12-09 に 0 件） | 無い。足すのは [#262](https://github.com/devbasex/nd-factory/issues/262) の実装で、この課題は定義を使う。席のハンドラーのタスクは、#262 の実装のマージの後に置く |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ownersRemainAfter` | 持ち主が 2 人のときの変更と削除 | 持ち主 1 人・メンバーへの変更・メンバーの削除 | 持ち主 1 人を変える・外すと偽 |
| `invitationStateOf` | 4 つの状態 | `expires_at` と同じ時刻・1 ミリ秒前と後 | 受け済みで期限切れは `accepted` |
| `emailMatches` | 大文字小文字が違っても一致 | 検証済みが偽のログインだけの人 | 一致しない・ログインが無い |
| `invitationsAcceptHandler` | 席と受けた印が書かれる | 期限の境 | 一致しないと 404・3 つの 409・同時の 2 つで 1 つだけ受ける。相手でない人が、受け済み・取り下げ済み・期限切れの招待で 404 になる（409 にならない） |
| `seatsUpdateHandler`・`seatsDeleteHandler` | 変更・削除 | 持ち主が 2 人から 1 人になる。持ち主が 100 人のチームでも、持ち主の席の降格と削除が確定し、書き込みが 7 件である（自分の席を外す場合と、別の人の席を外す場合の両方）。持ち主が 1 人だけのチームで、その人が自分の席へ役割 `owner` を送る変更が確定し、書き込みが 6 件である | 最後の持ち主の 409・2 人が互いを外しても 1 人残る・席の無い人は 404・残る持ち主の席が確定の前に変わると呼び直す |
| `teamsCreateHandler` | チームの行と持ち主の席 | 名前 100 字は作れる | 名前が空 |
| `createSeatsOf` | 席を役割つきで返す | 席が無ければ空 | 表に届かないと投げる |

## Cognito の管理ポートと `verifyLoginToLink`

満たす決定: 決定 4・7、受け入れ条件 9〜13・47

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `verifyLoginToLink` | `packages/core/src/auth/verify-login-link.ts` | 新設 | `(loginToken: string, expected: { idp: "google" \| "github"; startedAt: number }, deps: AuthDeps) => Promise<{ ok: true; login: CognitoLogin; accountLabel: string; emailVerified: boolean } \| { ok: false; reason: "link_invalid" \| "already_linked" \| "account_unidentifiable" \| "unavailable" }>` | つなぐログインの access token を人の token と同じ検証で照合し、つなぐ主体を返す |

- `verifyLoginToLink`
  - 事前条件・事後条件・副作用: [全体の詳細設計の認証](../../docs/design/detail.md#認証)のとおり。この設計は、成功の戻り値へ `emailVerified` を足し、`accountLabel` を小文字へそろえた値にする
  - 副作用: IdP の公開鍵の取得・DynamoDB の強い整合の読み・利用者プールの `AdminGetUser`

異常系の処理・単体テストの観点は、[全体の詳細設計](../../docs/design/detail.md#認証)の表が持つ（失敗は 4 つで、増やさない）。この設計が足す観点は、次の表のとおりである。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `verifyLoginToLink` | 大文字を含むメールが小文字で返る。`email_verified` が真と偽の両方を返す | `auth_time` が新しさの境と `startedAt` の前後 | 全体の詳細設計の観点のとおり |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `verifyLoginToLink` | `createCognitoCheck`・`loginOf` | `grep -n "loginOf" packages/core/src/auth/authenticate.ts` | 検証と IdP の主体の取得は `loginOf` と同じ部品を使い、流れの照合だけを作る |

## 操作の定義と行の定義

満たす決定: 決定 2・5・6・7、受け入れ条件 8・22〜26・37・43・69。値の定義を変える。関数は、ダミーの再送の照合（`client.ts`）の 3 つだけを足すか変える。

| 定義 | 保存先 | 変え方 |
| --- | --- | --- |
| `emailLabel`（zod。前後の空白を除き小文字へそろえ、1〜254 字） | `packages/contracts/src/rows/users.ts` | 新設。ログインの組の `account_label`・招待の `email`・`invitations.create` の入力が同じ定義を使う |
| `account_label`・`email_verified` | `packages/contracts/src/rows/users.ts` | ログインの組へ足す。`account_label` は任意 |
| `email` | `packages/contracts/src/rows/teams.ts` | 招待の行へ足す |
| 4 つの理由のコード | `packages/contracts/src/operations/users.ts`・`teams.ts` | 次の行のとおり、操作ごとの理由の一覧へ足す。`last_owner` は足さない（#262 の実装が足す。この課題の席のハンドラーは、その定義を使う）。生成物は `npm run generate` で作り直す |
| 理由のコードを足す操作 | 同上 | `logins.delete` は `last_login`。`invitations.accept` は `invitation_accepted`・`invitation_withdrawn`・`invitation_expired` の 3 つ。`invitations.delete` は `invitation_accepted`・`invitation_withdrawn` の 2 つ。この 4 つのコードを、翻訳のファイルの日本語と英語の両方に足す（条件 81） |
| `idps` | `packages/contracts/src/web-config.ts` | 画面の設定の形（`webConfigSchema`。厳密な形）へ足す。値は `("google" \| "github")[]`、1 つ以上、重複なし。スタックは、`login.github.client_id` がある設置でだけ `github` を含める |
| `IDP_PROVIDER_NAMES` | `packages/contracts/src/web-config.ts` | 新設する定数。`{ google: "Google", github: "github" }`。画面が R1 で渡す `identity_provider` の値と、スタックが作る `IDP_NAMES`・GitHub の IdP の名前の 1 か所の出所にする。`infra/lib/app-stack.ts` の `GITHUB_IDP_NAME` は、この定数の `github` に置き換える |
| `PUT /v1/users` と `users-api.ts` | `packages/contracts/src/users-api.ts` | 削除する |
| `replayFingerprintOf`・`dummyReplayOf`・`replayCheckOf` | `packages/contracts/src/client.ts` | 下の箇条のとおり |

- `replayFingerprintOf(op, item)`: アイテムから `op.resultOnlyField` の項目を、値の有無によらず除いて、`itemFingerprintOf` でフィンガープリントを作る。呼び手（再送の記録を作る `dummyReplayOf` と、照合する側の 2 か所の呼び出し）は、`itemFingerprintOf` を直に呼ばずにこの関数を使う（確定仕様の K3）
- `dummyReplayOf(op, item, result)`: 責務を変える。記録のフィンガープリントを `replayFingerprintOf` で作る。シグネチャは変えない
- `replayCheckOf(pick, op, key, fingerprint, resultOnly)`: シグネチャを変える。`resultOnly` はアイテムの `resultOnlyField` の項目が真か。記録がありフィンガープリントが同じなら `replay`、フィンガープリントが違えば `reused`。記録が無く `resultOnly` が真なら、連携の解除を実行せずに `{ kind: "unknown" }` を返し、呼び手が 409 `result_unknown` のアイテムにする。記録が無く `resultOnly` が偽なら `null`

## API の起点の配線

満たす決定: 決定 4・6、受け入れ条件 8・36・43

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `defaultApiDeps` | `apps/api/src/entries/api-fn.ts` | 変更 | `(env: Readonly<Record<string, string \| undefined>>, client?: DynamoDBDocumentClient) => ApiDeps` | ハンドラーの表を、利用者の 7 操作とチームの 11 操作で埋める。認証の読み手のうち 3 つと席の読み手には実装を与える。ほかの読み手は、これまでどおり常に「無い」を返す仮の実装のまま残す。Cognito の検証（`createCognitoCheck`）と管理ポートを環境変数から組む。管理ポートの SDK クライアントは `createCognitoClient` で作る |

- `defaultApiDeps`
  - 事前条件: 環境変数に表の名前と Cognito の利用者プール・クライアントの ID がある。無ければ、これまでと同じく表の名前が足りない `Db` と閉じた検証で組み、振り分けが 503 か 401 にする
  - 事後条件: `handlers` の鍵が操作の表の 18 操作と一致する。`delegation`・`machine`・`lane` の読み手と、席以外の `ScopeReader` のメソッドは、これまでどおり「無い」を返す
  - 副作用: Cognito の SDK クライアントを 1 つ作る（呼び出しはしない）。クライアントは自動の再試行と時計の補正を切って作る（確定仕様の L6・L7）

単体テストの観点は、`handlers` の鍵と操作の表の一致、token の無い要求が 401 になること、環境変数が足りないとき既存の決まりのとおり 503 か 401 になることである。

## アプリのスタックと反映の検査

満たす決定: 決定 6・7、受け入れ条件 42〜46

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `usersTableRecreated` | `infra/lib/deploy-guard.ts` | 新設 | `(deployed: unknown, next: unknown, usersTable: { logicalId: string; tableName: string }) => boolean` | 反映済み（今 AWS にある）のテンプレートにある `db-users`（論理 ID か物理名で探す）が、次のテンプレートで置き換えか削除になるかを判定する |
| `checkUsersTableEmpty` | `infra/lib/deploy-guard.ts` | 新設 | `(config: GuardConfig, aws: AwsCli) => Promise<void>` | `db-users` の IdP の主体の一意の行を数え、1 行でもあれば投げる（表の作り直しで利用者のログインの結び付けが失われるため） |
| `runDeployGuard` | `infra/lib/deploy-guard.ts` | 変更 | `(dir: string, env: Record<string, string \| undefined>, aws: AwsCli) => Promise<void>` | 既存の検査の後に、`usersTableRecreated` が真のときだけ `checkUsersTableEmpty` を打つ |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | `(scope: Construct, id: string, props: AppStackProps)` | 3 つの表（`db-teams`・`db-audit`・`db-idempotency`）・`api-fn`・18 の経路・Cognito の管理の権限を足す。`db-users` の表は、この設計より先に反映した #86（GitHub のサインインの仲介の課題）が、構成の ID（CDK のコンストラクト ID）`DbUsers` で作った。この設計はその表をそのまま使い、作り足さず、構成の ID も変えない。反映で古い `accounts` の表が消えないよう、その定義は残し、関数からの参照だけを外す。18 の経路は、利用者の 7 操作とチームの 11 操作である。HTTP API の JWT オーソライザーは足さない。`api-fn` のタイムアウトは `API_FUNCTION_TIMING.functionTimeoutSeconds` で指定する（確定仕様の L4）。画面の設定の値（`config.json`）へ `idps` を足し、環境変数 `ENABLED_IDPS` と同じ値から作る。`IDP_NAMES` と GitHub の IdP の名前は `IDP_PROVIDER_NAMES` から作る |

- `usersTableRecreated`
  - 事前条件: `GuardConfig` に `usersTable: { logicalId: string; tableName: string }` を足し、`pipeline-stack.ts` が `naming.ts` から埋める
  - 事後条件: 次の順で判定する。(1) 反映済みのテンプレートの `AWS::DynamoDB::Table` から、論理 ID が `usersTable.logicalId` と一致するもの、または `TableName` が `usersTable.tableName` と一致するものを探す。(2) どちらでも見つからなければ偽（失う行が無い）。(3) 見つかった表それぞれについて、次のテンプレートに、同じ論理 ID・同じ `TableName`・同じ `KeySchema`・同じ `LocalSecondaryIndexes` の表が無ければ真。論理 ID だけで探さないのは、次の理由による。論理 ID や物理名を変える反映では、`naming.ts` の値は次のテンプレート側の新しい値になる。その値は反映済みのテンプレートには無い
  - 副作用: 無し
- `checkUsersTableEmpty`
  - 事前条件: `aws` は AWS CLI を呼ぶ関数。反映のロールが `dynamodb:Scan` を持つ
  - 事後条件: `aws dynamodb scan --select COUNT` で、IdP の主体の一意の行（`sk = "LOGIN"` かつ `pk` が `LOGIN#` で始まる行）だけを数え、1 以上なら投げる。表が無い（`ResourceNotFoundException`）ときは 0 行として通る
  - 副作用: 反映先の DynamoDB への読み取り（`Scan`）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkUsersTableEmpty` | 1 行以上ある | 実際の利用者がいる | 数えた結果 | 止める（`Error` を投げ、反映しない） | 反映の記録へ「`db-users` に利用者の行がある」と出し、反映の段が失敗する | 何も変えない。一意の行が 1 行でもある間は、再実行しても止まる。先へ進める手順は、Pull Request の本文の「移行の手順」（要求仕様書の非機能の「移行性」が決める反映の順）に書く |
| `checkUsersTableEmpty` | 読めない | 権限が無い・通信の失敗 | `aws` の失敗 | 止める | 反映の記録へ AWS CLI のエラーの種類だけを出す | 権限を足した後に再実行できる |
| `usersTableRecreated` | テンプレートを読めない | 形の違う入力 | JSON の形の検査 | 止める（安全側で真ではなく投げる） | 反映の段が失敗する | 再実行できる |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `GuardConfig.usersTable` | 型の項目 | `infra/lib/assembly-check.ts` | `logicalId` と `tableName`。値は `naming.ts` が持ち、`pipeline-stack.ts` が埋め込む |
| `db-users`・`db-teams`・`db-audit`・`db-idempotency`・`api-fn` の名前 | 名前 | `infra/lib/naming.ts` | 既存の名前の組み方に従う。`accounts` と `users-api` の名前は残す |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `checkUsersTableEmpty` | 通ったときの「検査を通った: `db-users` が空」・止めた理由の 1 行 | 反映の段の標準出力 | 行の値（表の名前と件数は出す。それ以外の行の値は出さない） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `checkUsersTableEmpty` | `awsJson`・`errorCode`（`deploy-guard.ts`） | `grep -n "awsJson" infra/lib/deploy-guard.ts` | 使う。反映の段は `node:` の組み込みと AWS CLI だけを使う |
| `usersTableRecreated` | テンプレートの比べ | `grep -rn "KeySchema" infra/lib` | 無い。作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `usersTableRecreated` | 同じ定義は偽・論理 ID だけを変えると真・`TableName` だけを変えると真・`KeySchema` が変わると真 | 反映済みのテンプレートに論理 ID の表も `tableName` の表も無ければ偽 | 形が違うと投げる |
| `checkUsersTableEmpty` | 0 行で通る・表が無くても通る | 1 行で止まる | 読めないと止まる |
| `AppStack` | 合成の差分に古い表を消す行が無い・`db-users` の論理 ID が古い `accounts` の表の論理 ID と別・経路が 18・JWT オーソライザーが無い | 古い表の論理 ID | 古い表の論理 ID を変えると落ちる |

## 画面の利用者の部分

満たす決定: 決定 7・8・9・10・11、受け入れ条件 2・19〜21・39〜41・44・69〜76・80・81。サインアウトと連携の解除の各段の中身は [画面の文書](../../docs/design/screens.md#サインアウトで消す)が持ち、ここは関数の分け方と判定だけを決める。

この節の「R2」は、サインインの後に開くオーガナイザーの一覧の画面である。R2 には、利用者が手元のマシンで起動したオーガナイザーとの会話を並べる「手元の会話の区画」と、サービスが立てるオーガナイザーを並べる「サービスのオーガナイザーの区画」がある。「証の準備」は、サインアウトの証（`sessions.delete` に送る access token を、再読み込みをまたいで失わないよう IndexedDB へ置いたもの）を用意する段である。

この節の「ログインのキャッシュ」は、サインインの後に端末の IndexedDB へ置く、利用者の ID とリフレッシュの期限（`readSession` が返す値）である。設計書の「ログインのキャッシュ」と同じものを指す。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createSession` | `apps/web/src/app/session-client.ts` | 新設 | `(apiUrl: string, token: string, idempotencyKey: string, fetchFn: typeof fetch) => Promise<SessionResult>` | `sessions.create` を 1 回送り、自分の利用者の行を返す。`SelfResult` の型もここへ移す |
| `acceptSignin` | `apps/web/src/app/session-client.ts` | 新設 | `(check: { flagged: boolean; returnRecord: string \| null; sent: string; cache: string \| null }) => { accept: true } \| { accept: false; reason: "flagged" \| "no_record" \| "cache_mismatch" }` | `sessions.create` を送る前と、成功を受けた後の 2 回、同じ 3 つの照合を行う。`flagged` はサインアウトか解除の途中のフラグがあるか、`returnRecord` はこのタブのメモリにあるサインインの戻りの記録のフィンガープリント、`sent` は送った token のフィンガープリント、`cache` はログインのキャッシュのセッションのフィンガープリント（キャッシュが無ければ `null`） |
| `boot` | `apps/web/src/app/boot.ts` | 変更 | `(deps: BootDeps) => Promise<BootState>` | token をメモリだけに置く。`acceptSignin` を通した後に `createSession` を送り、成功を受けて再び `acceptSignin` を通ったときだけ `confirmSignin` でログインのキャッシュを置き、`users.get` へ進む。古いキャッシュは読まずに消す。`BootDeps` へ `loginStore` を足す。`BootState` は、`signin` に `idps` と `signin: (idp) => Promise<void>`（選んだ IdP の `IDP_PROVIDER_NAMES` の値を `identity_provider` として渡す）を持たせ、`ready` に `idps` を持たせる |
| `realDeps` | `apps/web/src/app/compose.ts` | 変更 | `(win: Window & typeof globalThis) => RealDeps` | 本番の `createAuth` の `userStore` を、`DEVICE_PARTS.createLoginStore`（`openDb`・`flagged`・`log` を渡す。`flagged` は `signout-flag.ts` が持つ、同期に答えられる印）で作る暗号化した IndexedDB のログインのキャッシュにする（`WebStorageStateStore` の `sessionStorage` に置くのをやめる）。`stateStore`（認可の途中の `state`）は今のまま `sessionStorage` に置く。同じ `loginStore` を `boot` へも渡す |
| `SigninScreen` | `apps/web/src/screens/signin.tsx` | 変更 | `({ idps, onSignin, offline }: { idps: readonly Idp[]; onSignin: (idp: Idp) => void; offline: boolean }) => JSX.Element` | `idps` の IdP ごとにボタンを出す。`idps` に無い IdP は出さない |
| `MeScreen` | `apps/web/src/screens/me.tsx` | 変更 | `MeProps` へ `idps: readonly Idp[]` を足す | つなぐ候補を、決まった一覧（`IDPS`）でなく `idps` のうち、まだ結んでいない IdP にする |
| `CreateTeam` | `apps/web/src/screens/team.tsx` | 変更 | `({ frame, action, online, defaultName }: { …; defaultName: string }) => JSX.Element` | 書き出して R2 からも使えるようにし、名前の初期値 `defaultName` を受ける。R9 は空の値を渡し、R2 は翻訳のキー `screens.team.defaults.name`（日本語と英語の両方）で、利用者の言語の初期値を渡す |
| `readsOfSections` | `apps/web/src/screens/organizers.tsx` | 新設 | `(flags: { local: boolean; service: boolean }) => readonly ReadSpec[]` | R2 が読む操作を、区画ごとに実際のデータを読むかの印（以下「区画の印」。決定 10）から決める。`teams.list` は常に含め、`service` が真のときだけ `organizers.list`・`projects.list` を含める。`local`（手元の会話の区画）が真のときの読み出しは #399 が足す |
| `firstTeamDialogOpen` | `apps/web/src/screens/organizers.tsx` | 新設 | `(teams: readonly { team_id: string }[] \| null) => boolean` | 席を持つチームが 0 件と分かったときだけ、チームの作成ダイアログを開く。読めていない（`null`）・1 件以上は偽 |
| `OrganizersScreen` | `apps/web/src/screens/organizers.tsx` | 変更 | シグネチャは変えない | 区画の印 `SECTION_READS = { local: false, service: false }`（画面のコードの定数）を `readsOfSections` へ渡し、読まない区画は操作を呼ばない。読まない区画は、空の状態として「AI のオーガナイザーは、まだ使えません」と次にすること（`teams.list` のチームから R9 へ、自分の設定 R14 へ）を出す。`firstTeamDialogOpen` が真なら、`CreateTeam` のダイアログを開く。区画の印を「読む」に替えるのは #399（手元の会話）と #10（サービスの区画） |
| `confirmSignin` | `apps/web/src/offline/login-store.ts` | 変更 | `(userId: string) => Promise<void>` | キャッシュに `form_version` を書く |
| `readSession` | `apps/web/src/offline/login-store.ts` | 変更 | `() => Promise<{ userId: string; refreshExpiresAt: number } \| null>` | `form_version` が今のバージョンと違うキャッシュを、読まずに消して `null` を返す |
| `unlinkOutcomeOf` | `apps/web/src/offline/unlink-outcome.ts` | 新設 | `(first: UnlinkFirstResponse) => { stage: "check_session" \| "sent"; reason: string \| null }` | 段が `sent` の間に受けた `logins.delete` の応答から、フラグに書く段（`stage`。`check_session` は `logins.delete` を送らず `users.get` で確かめる段、`sent` は `logins.delete` を送った段）と、フラグの `unlink_reason` に書く理由（`reason`）を決める |
| `resumeActionOf` | `apps/web/src/offline/unlink-outcome.ts` | 新設 | `(flag: { stage: "check_session" \| "sent" }) => "check_session" \| "resend_unlink"` | 再開の最初の動きを、フラグの段だけで決める |
| `readFlag` | `apps/web/src/offline/signout-flag.ts` | 新設 | `() => Promise<SignoutFlag \| null>` | 途中のフラグを読む |
| `updateFlag` | `apps/web/src/offline/signout-flag.ts` | 新設 | `(update: (flag: SignoutFlag) => SignoutFlag) => Promise<SignoutFlag>` | 段・`unlink_reason`・結果を 1 回の書き込みで更新する |
| `runSignout` | `apps/web/src/app/signout.ts` | 新設 | `(deps: SignoutDeps) => Promise<void>` | 画面の文書の 1.〜7. の順にサインアウトを進める |
| `runUnlinkCurrent` | `apps/web/src/app/signout.ts` | 新設 | `(deps: SignoutDeps, item: UnlinkItem) => Promise<UnlinkResult>` | 今のログインの連携を解除し、段が `sent` の間に受けた `logins.delete` の応答（最初の送信、再起動の後の照合、送り直しのどれの応答も）を `unlinkOutcomeOf` で判定してフラグに書き、再開の動きに従って続ける |
| `startLink`・`handleLinkReturn`・`confirmLink` | `apps/web/src/app/link-flow.ts` | 新設 | `startLink(idp) => Promise<void>`・`handleLinkReturn(search: string) => Promise<LinkState>`・`confirmLink() => Promise<LinkState>` | ログインをつなぐ 3 つの画面の動き（流れの開始・戻りの受け取り・確定） |

- `unlinkOutcomeOf`
  - 事前条件: `first` は、段が `sent` の間に受けた `logins.delete` の応答である。渡す応答は、利用者が解除を押したときの最初の送信（`result_only` なし）の応答、再起動の後の照合の応答、401 `unauthorized`・409 `in_progress`・429・503・通信の失敗の後の送り直しの応答のすべてである。このため、最初の送信・照合・送り直しを通して最初に受けたアイテムの結果（アイテムのエラー）がここで判定される。段が `check_session` になった後は `logins.delete` を送らないので、渡す応答は無い。`users.get` の応答は渡さない。成功（解除の確定）と 401 `session_ended` は渡さず、`runUnlinkCurrent` がフラグをサインアウトのフラグへ置き換える
  - 事後条件: 理由を持つのは、`UnlinkFirstResponse` が 409 `state_mismatch`・409 `version_mismatch`・409 `login_delete_in_progress`・最後のログインの 409・404 のときだけで、`check_session` とその理由のコードを `reason` に入れる。409 `result_unknown` と 422 `idempotency_key_reused` は `check_session` で理由を持たない。それ以外の応答は `sent` で理由を持たない
  - 副作用: 無し（純粋な関数）
- `acceptSignin`
  - 事前条件: 引数は、錠（サインアウトの錠）を持ったまま集めた値である
  - 事後条件: 照合は次の順に当てる。(1) `flagged` が真なら `flagged`。(2) `returnRecord` が `null`、または `sent` と違うなら `no_record`。(3) `cache` が `null` でなく、`sent` と違うなら `cache_mismatch`。`cache` が `null` であることは失敗に数えない（正常な初めてのサインインでは、成功を受けた時点でキャッシュが無い）。3 つとも通ったときだけ `accept: true` を返す
  - 副作用: 無し（純粋な関数）。`accept: false` を受けた `boot` は、成功を捨て、端末の今の状態（フラグ・キャッシュ）に従う
- `readsOfSections`・`firstTeamDialogOpen`
  - 副作用: 無し（純粋な関数）。`OrganizersScreen` が読み出しの一覧と、ダイアログを開くかを決めるために呼ぶ
- `updateFlag`
  - 事前条件: `navigator.locks` の錠を持つ
  - 事後条件: 段と理由を、必ず 1 回の IndexedDB の書き込みで更新する（段だけ・理由だけの書き込みを作らない）
  - 副作用: IndexedDB への書き込み

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createSession` | 401 | token の期限・利用者プールに利用者が無い | 応答の状態 | 呼び出し元へ返す（`unauthorized`） | サインインの画面に「サインインを終えられませんでした。もう一度サインインしてください」。token はメモリから捨てる | 端末には何も置かない。サインインし直せる |
| `createSession` | 409・503・通信の失敗 | 競合・障害 | 応答の状態 | 呼び出し元へ返す（`error`） | 同じ告知か、つながっていないときの案内 | キャッシュを置かない。同じ冪等キーで送り直せる |
| `readSession` | 古い形のキャッシュ | 前のバージョンの画面が置いた | `form_version` の比べ | 失敗とせず続ける（消して `null`） | サインインの画面 | キャッシュを消すだけで再実行しても同じ |
| `boot` | `sessions.create` のアイテムの 409 `state_mismatch` | サインアウトしたセッションのサインイン・解除の予約があるログインの付け替え・同時のサインインに負けた | 応答の状態 | 得た token をメモリから捨てる。token の取り直しもサインアウトもしない（条件 74） | サインインの画面に「サインインを終えられませんでした。もう一度サインインしてください」 | 端末には何も置かない。サインインし直せる |
| `boot` | `acceptSignin` が `accept: false` | サインアウトの途中・戻りの記録が無い・別のセッションのキャッシュ（条件 75） | `acceptSignin` の結果 | 成功を捨て、ログインのキャッシュを置かず、サインイン済みに戻らない。端末の今の状態に従う | フラグもキャッシュも無ければサインインの画面のまま | 端末の状態を書き換えない。サインインし直せる |
| `updateFlag` | IndexedDB に書けない | 容量・拒否 | 書き込みの失敗 | 止める（次の段へ進まない） | 「サインアウトを続けられません。もう一度試してください」 | フラグは前の段のまま。再実行できる |
| `runUnlinkCurrent` | 連携の解除の `logins.delete` の応答（最初の送信・照合・送り直し）が 409 `in_progress`・429・503・通信の失敗 | 一時の失敗 | 応答の状態 | 再試行（`sent` のまま、間を空けて、同じ冪等キーとアイテムに `result_only: true` を付けて送り直す。時刻で送るかを判定しない） | 「確認中」 | 再実行できる |
| `runUnlinkCurrent` | 連携の解除の `logins.delete` の応答（最初の送信・照合・送り直し）が 401 `session_ended` | 解除の確定などで、セッションがすでに終わっている | 応答の状態と理由のコード | 送り直さない。`unlinkOutcomeOf` を呼ばず、フラグをサインアウトのフラグ（段は「証の準備」）へ置き換えて、サインアウトの手順へ移る | サインアウトの進み。`unlink_result` は設計書の「状態遷移」の表のとおり | フラグの置き換えの後は、再開してもサインアウトの手順から続く |
| `runUnlinkCurrent` | 連携の解除の `logins.delete` の応答（最初の送信・照合・送り直し）が 401 `unauthorized` | 照合に使った token が使えない（期限など） | 応答の状態と理由のコード | `sent` のまま、次の token の候補（画面の文書の「サインアウトの証」と同じ順で得る、同じセッションの別の token）で、同じ冪等キーとアイテムに `result_only: true` を付けて照合を送り直す。候補を使い切ったらサインアウトの手順へ移る | 「確認中」。候補を使い切った後はサインアウトの進み | 候補が残っていれば再実行できる |
| `handleLinkReturn` | `error` つきの戻りか `code` が無い | 利用者の拒否・IdP のエラー | 検索の値 | 呼び出し元へ返す | 画面の文書のとおりの 2 つの告知 | キャッシュを消す。始め直せる |

### 処理の手順

`unlinkOutcomeOf` と `resumeActionOf` の判定は、設計書の「状態遷移」の表をそのまま単体テストの表にする。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `unlinkOutcomeOf` | 409 `state_mismatch`・409 `version_mismatch`・409 `login_delete_in_progress`・最後のログインの 409・404 | `check_session`・理由は応答の理由のコード |
| `unlinkOutcomeOf` | 409 `result_unknown` | `check_session`・理由なし |
| `unlinkOutcomeOf` | 422 `idempotency_key_reused` | `check_session`・理由なし |
| `unlinkOutcomeOf` | 401 `unauthorized`・409 `in_progress`・429・503・通信の失敗 | `sent`・理由なし |
| `runUnlinkCurrent`（`unlinkOutcomeOf` の外で扱う） | 成功（解除の確定）・401 `session_ended` | `unlinkOutcomeOf` を呼ばない。フラグをサインアウトのフラグ（段は「証の準備」）へ置き換え、照合を送り直さずにサインアウトの手順へ移る |
| `resumeActionOf` | 段が `check_session` | `check_session`（`logins.delete` を送らず `users.get` から続ける） |
| `resumeActionOf` | 段が `sent` | `resend_unlink`（同じ冪等キーとアイテムに `result_only: true` を付けて照合から続ける。`result_only` なしで送るのは最初の送信の 1 回だけで、時刻で送るかを判定しない） |
| `acceptSignin` | フラグがある | `accept: false`（`flagged`） |
| `acceptSignin` | フラグが無く、戻りの記録が無いか、`sent` と違う | `accept: false`（`no_record`） |
| `acceptSignin` | フラグも記録も通り、キャッシュがあって `sent` と違う | `accept: false`（`cache_mismatch`） |
| `acceptSignin` | フラグが無く、記録が `sent` と同じで、キャッシュが無いか `sent` と同じ | `accept: true` |
| `firstTeamDialogOpen` | `teams` が `null` | 偽 |
| `firstTeamDialogOpen` | `teams` が 0 件 | 真 |
| `firstTeamDialogOpen` | `teams` が 1 件以上 | 偽 |
| `readsOfSections` | `service` が偽 | `teams.list` だけ。`organizers.*`・`organizer_messages.*`・`projects.list` を含めない |
| `readsOfSections` | `service` が真 | `teams.list`・`organizers.list`・`projects.list` |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `LOGIN_FORM_VERSION` | 定数 | `apps/web/src/offline/login-store.ts` | 2。前のバージョンのキャッシュ（バージョンの列が無い）と区別する |
| `SignoutFlag` | 型 | `apps/web/src/offline/signout-flag.ts` | 画面の文書の途中のフラグの項目に `unlink_reason` と段（`check_session`・`sent`）を足した形。秘密を含まない |
| `SECTION_READS` | 定数 | `apps/web/src/screens/organizers.tsx` | `{ local: false, service: false }`。区画ごとに実際のデータを読むかの印。#399 が `local` を、#10 が `service` を真にする |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| サインアウト・連携の解除・起動の再開を打つ複数のタブ | フラグ・ログインのキャッシュ・IndexedDB | Web Locks の 1 つの錠。各段の前にフラグを読み直す（[画面の文書の実行の排他と照合](../../docs/design/screens.md#サインアウトで消す)） | どの段も 2 回打っても結果が同じ。再開はフラグの段だけで決める |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createSession` | 結果の種類 | 画面のログ（warn は失敗のときだけ） | token・`sub`・メールアドレス |
| `unlinkOutcomeOf` | `stage` と `reason` の値 | 画面のログ（info） | 冪等キー・フィンガープリント |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `createSession` | `fetchSelf`（`users-client.ts`） | `grep -rn "fetchSelf" apps/web/src` | 送り先と本文が違い、削除する関数のため作り直す |
| `readFlag`・`updateFlag` | `login-store.ts` の暗号化の読み書き・`erase.ts` | `grep -n "seal\|unseal" apps/web/src/offline` | 暗号化は使わない（秘密を含まないフラグ）。保存先の `DeviceDb` の接続は使う |
| `runSignout` | `erase.ts` の `deleteDeviceData`・`settleForSignout` | `grep -n "export" apps/web/src/offline/erase.ts` | 使う（5. の消去と 2. の確定待ちの扱い） |
| `unlinkOutcomeOf`・`resumeActionOf` | 無し | `grep -rn "unlink" apps/web/src` | 無い。作る |
| `acceptSignin` | 画面の文書の「サインインの成功を受け入れる照合」の 3 つの照合の関数 | `grep -rn "returnRecord\|acceptSignin" apps/web/src` | 無い。作る |
| ログインのキャッシュを `userStore` にする切り替え | `createLoginStore`（`login-store.ts`）。暗号化と鍵の部品 | `grep -n "createLoginStore" apps/web/src` | 部品は `DEVICE_PARTS.createLoginStore` として既にあり、本番の `createAuth` につながっていない（2026-12-09 の `git grep` の当たりは `device.ts` と `login-store.ts` だけ）。`realDeps` でつなぐ（決定 11） |
| `readsOfSections`・`firstTeamDialogOpen`・`CreateTeam` | R2 の読み出しの一覧（`OrganizersScreen` の `spec`）・R9 の作成フォーム（`team.tsx` の `CreateTeam`） | `grep -n "teams.create\|organizers.list" apps/web/src/screens/*.tsx` | 読み出しの一覧は `OrganizersScreen` の中の定数のため、区画の印で出し分ける関数を作る。作成フォームは再利用する |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createSession` | 200 で利用者の行を返す | 同じ冪等キーの送り直し | 401 は `unauthorized`・409・503 は `error` |
| `boot` | `sessions.create` の後にだけキャッシュが置かれる | キャッシュの `form_version` が違う | 古いキャッシュと `sessionStorage` のキャッシュを読まずに消す。これまで画面が読んでいたダミーの応答（#28 が置いた仮の応答）を読まない |
| `readSession` | 今のバージョンのキャッシュを返す | バージョンの列が無いキャッシュ | 古いバージョンは消して `null` |
| `boot`（IdP の選択） | R1 の選択肢が `idps` と同じ。`signin(idp)` が `IDP_PROVIDER_NAMES` の値を `identity_provider` に渡す | `idps` が `["google"]` だけ | `idps` に無い IdP の選択肢が出ると落ちる |
| `realDeps` | `createAuth` の `userStore` が暗号化した IndexedDB のログインのキャッシュで、`sessionStorage` へ token を置かない | `confirmSignin` の前は IndexedDB に何も無い | `userStore` を `WebStorageStateStore` のままにすると落ちる（条件 43・44） |
| `acceptSignin` | 上の表の 4 行 | キャッシュが無い初めてのサインインは受け入れる（条件 76） | フラグ・記録なし・キャッシュ違いは捨てる（条件 75） |
| `SigninScreen`・`MeScreen` | R1 の選択肢と R14 のつなぐ候補が `idps` だけから出る | 結んだ IdP は R14 の候補から外れる | 決まった一覧を読むと落ちる（条件 2） |
| `readsOfSections`・`firstTeamDialogOpen`・`OrganizersScreen` | 上の表の行。サインインの後に R2 が開き、`teams.list` だけを呼ぶ | 席を持つチームが 0 件ならダイアログが開く。`SECTION_READS` を「読む」にした合成のテストでは `organizers.list` を呼ぶ | `organizers.*` を呼ぶ・ダミーのデータを出す・0 件でダイアログを開かないと落ちる（条件 80。決定 10） |
| `CreateTeam` | `defaultName` が名前の初期値に入る。R9 は空の初期値 | 日本語と英語の初期値 | `defaultName` を無視すると落ちる |
| `unlinkOutcomeOf`・`resumeActionOf` | 上の表の 6 行と、409 `in_progress`・429・503・通信の失敗 | 409 `result_unknown` と 422 は `check_session` で理由を持たない | 理由を持つのが 409 `state_mismatch`・409 `version_mismatch`・409 `login_delete_in_progress`・最後のログインの 409・404 だけで、ほかの応答はすべて理由を持たない（理由を決める所を 1 か所に保つ。応答の種類ごとの分岐を足すと落ちる） |
| `updateFlag` | 段と理由が 1 回で書かれる | 錠を持たないと拒む | 書けなければ段を進めない |
| `runUnlinkCurrent` | 連携の解除の成功。最初の送信だけが `result_only` を持たず、再開・試し直しの送り直しはすべて `result_only: true` を持つ | 照合の途中でタブを閉じて再開 | 再開の後の 401 `session_ended` でも `unlink_result` は「解除できなかった」のまま理由を告知へ渡す。409 `result_unknown` の後に閉じて再開すると `logins.delete` を送らず、`unlink_result` は「確認できず」で理由を持たない |
| `link-flow` の 3 つ | 開始・戻り・確定 | `state` の不一致 | 拒否の戻り・`code` の欠け・確定の 409 |
