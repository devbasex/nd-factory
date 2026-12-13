# 利用者とチームの 18 操作（API・スキーマの正本・スタック）

## 概要

利用者が Google か GitHub でサインインし、チームを作り、メールアドレスで人を招けるよう、操作の表の 18 操作を API の起点（`api-fn`）で受けている。18 操作は、利用者とログインの 7 操作と、チーム・席・招待の 11 操作である。

| 区分 | 操作 |
| --- | --- |
| 利用者とログイン（7） | `sessions.create`・`sessions.delete`・`users.get`・`users.update`・`login_links.create`・`logins.create`・`logins.delete` |
| チーム・席・招待（11） | `teams.list`・`teams.get`・`teams.create`・`teams.update`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.accept`・`invitations.delete` |

この文書は、API の側（ハンドラー・認証の読み手・Cognito の管理の呼び出し）、スキーマの正本（`packages/contracts/`）、アプリのスタックと反映の前の検査を書く。画面の側（サインインの順・ログインのキャッシュ・サインアウトと連携の解除の途中のフラグ・R2 の見せ方）は [利用者とチームの画面](../nd-factory/detail/signin.md) にある。

## 用語

語の意味は [用語集](../glossary.md) に従う。用語集に無い語のうち、この文書で使うものは次のとおりである。行の名前は [データの文書](../design/data.md) の行を指す。

| 語 | 意味 |
| --- | --- |
| ログインの組 | 利用者と IdP のアカウントの対応の行（`USER#<利用者>` / `LOGIN#<IdP>#<主体>`） |
| 一意の行 | 同じ IdP のアカウントを 2 人の利用者に結ばせないための行（`LOGIN#<IdP>#<主体>` / `LOGIN`） |
| 対応の行 | Cognito の `sub` から利用者を引くための行（`COGNITO#<sub>` / `COGNITO`） |
| 流れの行 | ログインをつなぐ操作の進み具合の行（`open`・`verified`・`used`） |
| 取り消しの行 | セッションを取り消したことの行 |
| 付け替え | Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい Cognito の `sub` を既にいる利用者へ結び直すこと |
| 残る持ち主の席 | 席の変更・削除で、確定した後も持ち主であることを条件に入れる、対象以外の持ち主の席 1 つ |
| アイテム | 1 回の呼び出しの入力の配列に入る操作の 1 件分。「アイテムの 409」はその 1 件の失敗として返すエラー |

「確定仕様の L1〜L7・K1〜K3」は、[ログインの連携の解除とサインインを守る横断の部品](login-unlink-and-session-guards.md) の常に成り立つ条件の番号である。

## 構成要素と責務

| 要素 | 置き場 | 責務 |
| --- | --- | --- |
| 利用者のモジュール | `apps/api/src/modules/users/` | 利用者とログインの 7 操作のハンドラー。初回・付け替え・つなぐ・解除の予約・解除の確定の 5 つの書き込みの組み立て（`writes.ts`）。認証へ渡す 3 つの読み手（`readers.ts`） |
| Cognito の管理の呼び出し | 型は `packages/core/src/auth/authenticate.ts` の `CognitoAdmin`、中身は `apps/api/src/modules/users/cognito-admin.ts` | `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` を 1 つの型にまとめ、テストで差し替える |
| つなぐログインの照合 | `packages/core/src/auth/verify-login-link.ts` | `logins.create` の交換で、つなぐログインの access token を照合し、つなぐ主体を返す |
| チームのモジュール | `apps/api/src/modules/teams/` | チーム・席・招待の 11 操作のハンドラー。持ち主・招待の状態・メールの照合の判定（`rules.ts`）。認可へ渡す席の読み手（`seats-of.ts`） |
| API の起点の配線 | `apps/api/src/entries/api-fn.ts` | 18 のハンドラーと本物の読み手を `dispatch` へ渡す。環境変数から Cognito と利用者のモジュールの設定を組む |
| スキーマの正本 | `packages/contracts/src/operations/users.ts`・`teams.ts`・`rows/users.ts`・`rows/teams.ts`・`web-config.ts`・`api-env.ts`・`client.ts` | 18 操作の入出力と理由のコード、行の列、画面の設定の値 `idps`、環境変数の名前、ダミーの API の再送の照合 |
| アプリのスタック | `infra/lib/app-stack.ts` | 表・`api-fn`・18 の経路・Cognito の管理の権限・画面の設定の値 `idps` |
| 反映の前の検査 | `infra/lib/deploy-guard.ts` | 既にある `db-users` を作り直す反映の前に、利用者の行が無いことを確かめる |

`modules/teams/` は `modules/users/` を読まず、2 つのモジュールは `api-fn.ts` からだけ組み合わせる。認証・認可・冪等キー・操作の記録・書き込みの確定は、すべての操作が通る共通の処理 `dispatch` が持つ。ハンドラーは書き込みを組んで返すだけで、自分では確定しない。

```mermaid
graph TD
    W["画面"] --> G["HTTP API<br/>POST /v1/操作 の 18 経路"]
    G --> F["api-fn<br/>dispatch → 利用者・チームのモジュール"]
    F --> C["利用者プール（Cognito）<br/>Google と、仲介を通る GitHub"]
    F --> T["db-users・db-teams<br/>db-audit・db-idempotency"]
```

## 背景

サインイン・チーム・席・招待の処理を、全体の設計（[API](../design/api.md)・[データ](../design/data.md)・[詳細設計](../design/detail.md)）が決めた形のまま実装した。主な判断は次のとおりである。

- 個人で使う人のチームも、利用者が `teams.create` で作る。サインインの書き込みにチームを含めない。チームを作る経路を 1 つに保ち、名前の初期値を画面が利用者の言語で作れるようにするためである
- 招待は作ってから 7 日で切れ、受ける人が結んだログインの検証済みメールアドレスが招待の相手と一致するときだけ受けられる。席を足すとチームのプロジェクトが見える人が増えるため、招待のリンクが漏れても本人だけが受けられるようにしている。GitHub の組織への招待と同じ期限と照合である
- 最後の持ち主を残すため、席の変更と削除は、チームの行の `version` を条件にして 1 件ずつ確定し、残る持ち主の席 1 つが持ち主のままであることも条件に入れる。持ち主の数を別の列に持たず、持ち主の人数によらずトランザクションの件数を一定に保つためである
- Cognito の呼び出しはポートの裏に置き、本番は SDK の自動の再試行と時計の補正を切ったクライアントで作る。連携の解除の同時の順や遅れて届いた削除を、差し替えた偽物で再現してテストで縛るためである
- 409 の理由のコードは状態ごとに分ける（`last_login`・`last_owner`・`invitation_accepted`・`invitation_withdrawn`・`invitation_expired`）。受け済みなら何もしなくてよく、期限切れなら作り直してもらうなど、利用者が次にすることが違うためである
- GitHub は Cognito の IdP として直に受けられない（GitHub は OAuth の流れで ID token を出さない）。[GitHub のサインインの仲介](github-signin-broker.md) を通して受け、仲介を設定した設置でだけサインインの選択肢に出す

## 対象範囲

- 対象: 18 操作のハンドラー、認証と認可へ渡す読み手、Cognito の管理の呼び出し、スキーマの正本の操作と行の定義、アプリのスタックの表・関数・経路、`db-users` を作り直す反映の前の検査
- 対象外: 画面の側（[利用者とチームの画面](../nd-factory/detail/signin.md)）。解除の予約・実行のリース・結果の照会・サインアウトしたセッションの照合の部品そのもの（[横断の部品の確定仕様](login-unlink-and-session-guards.md)）。GitHub の仲介（[GitHub のサインインの仲介](github-signin-broker.md)）。委任の token（[#11](https://github.com/devbasex/nd-factory/issues/11)）。古い利用者の表 `accounts` の削除（[#15](https://github.com/devbasex/nd-factory/issues/15)）

## 仕様

### 集約

| 集約 | 根の行 | 含む行 |
| --- | --- | --- |
| 利用者 | 利用者の行（`USER#<利用者>` / `USER`。`login_count`・`version` を持つ） | ログインの組・解除の予約の行。一意の行と対応の行は、利用者の行と同じトランザクションでだけ書く |
| チーム | チームの行（`TEAM#<チーム>` / `TEAM`。`version` を持つ） | 席の行・招待の行 |

### 常に成り立つ条件

| # | 条件 |
| --- | --- |
| U1 | 同じ IdP のアカウントは、1 人の利用者にだけ結ばれる（一意の行の `putIfAbsent`） |
| U2 | 利用者は、結んだログインを 1 つ以上持つ。`login_count` が 1 なら連携の解除は 409 `last_login` で、解除の予約を取らず Cognito も呼ばない |
| U3 | 解除の予約があるログインには付け替えない（確定仕様の L3） |
| U4 | 1 つのリースの間に、Cognito へサインアウトと削除を 1 回ずつだけ送る（確定仕様の L6・L7） |
| T1 | チームの持ち主は 1 人以上いる。持ち主を減らす書き込みはチームの行の `version` を条件にして上げ、確定の時点で残る持ち主の席が持ち主のままであることを条件にする |
| T2 | 席の変更・削除の書き込みは、`dispatch` が足す 4 件を含めて 7 件（新しい役割を持ち主にする `seats.update` は 6 件）で、持ち主と席の数によらない |
| T3 | 招待を受けられるのは、受ける人の検証済みのログインのメールアドレスが招待の `email` と一致する人だけである。一致しない人には、招待が無いときと同じ 404 `not_found` を返し、招待の状態を知らせない |
| T4 | 招待を受けて席を足す書き込みは、チームの行の `version` を上げない（持ち主は減らない） |

### 経路と認証

18 操作は、それぞれ `POST /v1/<操作の区分>/<操作>`（例 `/v1/sessions/create`）の経路で受ける。経路はスキーマの正本から作る `packages/contracts/generated/routes.json` から合成し、手で書かない。HTTP API に JWT のオーソライザーは置かず、認証は `api-fn` の `dispatch` の 1 か所で行う。token の無い要求は 401 になる。

委任・手元のマシン・レーンの token を読む関数は、常に「無い」を返す。このため 18 の経路は、人の利用者の token でしか通らない。次の 11 操作は、操作の定義に `human_only` の印を持つ。委任を実装した後は、段階 `human` の設置で委任の token を 403 `human_only` で拒む（[API の文書の `human_only` の操作の扱い](../design/api.md#human_only-の操作の扱い)）。

- `teams.create`・`seats.update`・`seats.delete`・`invitations.create`・`invitations.accept`・`invitations.delete`
- `sessions.create`・`sessions.delete`・`login_links.create`・`logins.create`・`logins.delete`

### サインイン（`sessions.create`）

`sessions.create` は、初回・既にいる利用者・付け替えを同じ操作で受け、サインインした本人の利用者の ID を返す。主体が `human`（利用者の行がある人）なら、利用者の行を読んで返し、何も書かない。主体が `newcomer`（利用者プールには居るが、利用者の行がまだ無い人）なら、一意の行を強い整合で読み、次の表で分ける。

| 一意の行 | 条件 | 結果 |
| --- | --- | --- |
| 無い | — | 初回。利用者・ログインの組・一意の行・対応の行の 4 行を、行が無いときだけ書く条件で 1 つのトランザクションにする（`buildFirstSignin`）。利用者の ID は `newId("usr", clock)` |
| あり、`cognito_sub` が同じ | token の `auth_time` が一意の行の `bound_auth_time` より前 | 結んだ時より前にサインインした古いセッション。何も書かずに 409 `state_mismatch` |
| あり、`cognito_sub` が同じ | `auth_time` が `bound_auth_time` 以後 | 別の要求が先に結んだ。行を書かず、対応の行の照合（`user_id` と `bound_auth_time`）1 件だけを返し、既にいる利用者の成功にする |
| あり、`cognito_sub` が違う | 一意の行の利用者に、このログインの解除の予約がある | 書き込みを組まずに 409 `state_mismatch`（U3） |
| あり、`cognito_sub` が違う | 予約が無いか、別のログインの予約 | 付け替え（`buildRelink`）。前の対応の行を消し、新しい対応の行を書き、ログインの組と一意の行の `cognito_sub`・`bound_auth_time` を読んだ `version` を条件に書き換える。予約の行は、読んだ時に無ければ「無いこと」、別のログインのものなら「読んだ `version` のままであること」を照合する。`login_count` は変えない |

どの 409 も理由のコードは `state_mismatch` にそろえる（画面の分岐を 1 つにするため）。同じ IdP のアカウントの初回が 2 つ並ぶと、後の方は一意の行の条件が外れて 409 になり、送り直すと書く前の読みで一意の行が見つかって既にいる利用者の経路に入る。サインアウトしたセッションの照合は `dispatch` が足し、ハンドラーは取り消しの行を照合しない。

### サインアウト（`sessions.delete`）

取り消しの行を、無いときだけ書く。`revoked_at` は今の時刻、`expire_at` は `revoked_at` に `SESSION_REVOKED_KEEP_MS` を足した時刻を秒にした値である。`dispatch` が渡す `ctx.sessionRevokedAt` があれば書かずに、その時刻を `revoked_at` として成功で返す。並んだ取り消しに負けたときは、先に書かれた行の `revoked_at` を返す。このため、猶予の終わりの 1 秒前の送り直しも、1 回目と同じ時刻を返す。

### 利用者の設定（`users.get`・`users.update`）

`users.get` は、利用者の行・ログインの組・解除の予約の行（同じパーティションの `LOGIN_DELETE`）を 1 回の読みで返し、利用者プールを呼ばない。ログインごとに次の値を付ける。

| 値 | 決め方 |
| --- | --- |
| `account_label` | ログインの組の行の `account_label`（結んだ時の小文字のメールアドレス）。メールアドレスを返さない IdP では持たない |
| `is_current` | ログインの組の `cognito_sub` が、今の主体の `cognitoSub` と同じなら真 |
| `delete_pending` | 解除の予約の行の `idp`・`subject` と一致するログインだけ真 |

`users.update` は、呼び名・言語・時刻帯を、読んだ `version` を条件に置き換える。古い `version` は 409 `version_mismatch` である。値の検証はスキーマの正本が持ち、33 字以上の呼び名・空の時刻帯・IANA でない時刻帯は `item_invalid` になる。日時は時刻帯を持つ形だけを受け、保存と応答は末尾 `Z` の UTC で返す。

### ログインをつなぐ（`login_links.create`・`logins.create`）

`login_links.create` は、`open` の流れの行を書き、Cognito の認可の URL を返す。流れの行の期限は `LOGIN_LINK_TTL_MS`（600,000 ミリ秒。`apps/api/src/modules/users/link.ts`）である。連携を有効にしていない IdP（環境変数 `ENABLED_IDPS` に無い）は、アイテムの 409 `link_invalid` で何も書かない。

`logins.create` は、1 回の呼び出しで 2 種類のアイテムを受ける。

| アイテム | 流れの行 | 結果 |
| --- | --- | --- |
| 交換（`code` を token に交換する） | `open`・期限の前 | Cognito のトークンの端点で認可コードを交換し、`verifyLoginToLink` を通して、`verified` への書き換え 1 件を返す |
| 交換・確定 | `verified` か `used` で、冪等キーが同じ | 流れの行に残した結果を返す。書き込みも交換もしない |
| 確定（つなぐことを確定する） | `verified` | 候補の利用者を `AdminGetUser` で確かめ、流れの行を `used` に書き換え、ログインの組・一意の行・対応の行の 3 行を書き、`login_count` を 1 足す（`buildLink`） |

`verifyLoginToLink` は、つなぐログインの access token を人の token と同じ Cognito の検証と `loginOf` で照合し、次の順に外れを判定する。

1. 流れを始める前のサインイン（`auth_time` が流れの行の `created_at` より前）、検証の外れ、新しさの外れ → `link_invalid`
2. 利用者プールから得た IdP が流れの行の `idp` と違う → `link_invalid`（既に結んだことより先に判定する）
3. 対応の行がある（既に結んだ主体） → `already_linked`
4. 属性 `email` が無いか空 → `account_unidentifiable`
5. 利用者プールか表に届かない → `unavailable`（503）

通ったときは、つなぐ主体・`accountLabel`（属性 `email` の前後の空白を除いて小文字へそろえた値）・`emailVerified`（属性 `email_verified`。無ければ偽）を返す。別の利用者に結ばれたログインをつなごうとすると、409 `already_linked` で一意の行は 1 件のままである。

### ログインの連携の解除（`logins.delete`）

`logins.delete` は、利用者の行・解除するログインの組・対応の行・解除の予約の行を強い整合で読み、`planUnlink` で判定してから、解除の予約を取り、Cognito を呼び、1 つのトランザクションで確定して予約を消す。手順の全体は [データの文書の「ログインの連携を解除する」](../design/data.md#cognito-の主体の対応の行) の (1)〜(5) で、予約の行の条件とリースの長さは [横断の部品の確定仕様](login-unlink-and-session-guards.md#解除の予約とリースの長さ) に従う。

`planUnlink` は、次の表を上から当て、最初に当たった行の結果を返す。

| 条件 | 結果 |
| --- | --- |
| アイテムの `bound_auth_time` がログインの組の行と違う | 409 `version_mismatch` |
| 対応の行が無い、または `user_id` が今の利用者でない | 409 `state_mismatch` |
| 利用者の行の `login_count` が 2 未満 | 409 `last_login` |
| 予約の行があり、別のログインのもの（期限の前後を問わない） | 409 `login_delete_in_progress` |
| 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` が自分の実行の ID と同じ | 進める（リースを延ばす `extend`） |
| 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` が違い、`lease_key` がアイテムの冪等キーと同じ | 結果を確定しない（`unsettled: true`。アイテムの 409 `in_progress` で、冪等キーの済みの行には保存されない） |
| 同じログインの予約があり、`lease_until` が今より後で、`attempt_id` も `lease_key` も違う | 409 `login_delete_in_progress` |
| 同じログインの予約があり、`lease_until` が今以前 | 進める（引き継ぐ `takeover`） |
| 予約の行が無い | 進める（新しく取る `take`） |

進めるときは、`buildReservation` の 4 件を `ctx.checkRequester(writes)` へ渡して予約を取る。4 件は、[0] 解除の予約の行の書き込み、[1] 利用者の行の `login_count` が 2 以上であることの照合、[2] ログインの組の行の `cognito_sub` と `bound_auth_time` の照合、[3] 対応の行の `user_id` と `bound_auth_time` の照合である。リースの期限は今の時刻に `LOGIN_DELETE_LEASE_MS` を足した時刻にする。予約を取れなかったときは、外れた件の番号のうち最も小さいものの理由で返し、Cognito を呼ばない。

| 外れた件 | 理由 |
| --- | --- |
| [0] 予約の行 | 409 `login_delete_in_progress` |
| [1] 利用者の行 | 409 `last_login` |
| [2] ログインの組 | 409 `version_mismatch` |
| [3] 対応の行 | 409 `state_mismatch` |
| リクエスト元の照合（`requester_failed`） | 409 `state_mismatch`（`dispatch` が返す） |

予約を取れたら、`deleteCognitoUser` が Cognito を呼ぶ。`AdminGetUser` が利用者を返さないか別の `sub` を返したときは、残る 2 つを呼ばずに済んだものとする。そうでなければ `AdminUserGlobalSignOut`・`AdminDeleteUser` をこの順に 1 回ずつ送り、どちらの `UserNotFoundException` も済んだものとする。その後に `buildUnlink` で確定する。確定は、ログインの組・一意の行・対応の行を読んだ値を条件に消し、予約の行を `attempt_id` が自分の実行の ID であることを条件に消し、利用者の行を `login_count` を 1 引いた行で読んだ `version` を条件に置き換える。

確定のトランザクションが利用者の行の件で外れたときは、`dispatch` が同じ実行の ID でハンドラーを呼び直す。呼び直しでは `planUnlink` が `extend` を返してリースを延ばし、`AdminGetUser` が利用者を返さないので、Cognito を再び消さない。

### チーム（`teams.*`）

| 操作 | 振る舞い |
| --- | --- |
| `teams.list`・`teams.get` | 席を持つチームだけを返す。一覧には席の無いチームを載せず、取得では 404 `not_found` を返す |
| `teams.create` | チームの行と、作った人の持ち主の席を 1 つのトランザクションで書く。名前は 1〜100 字 |
| `teams.update` | 持ち主だけが、読んだ `version` を条件に名前を変える |

### 席（`seats.*`）

`seats.list` はチームの席を返す。`seats.update`・`seats.delete` は、持ち主だけが呼べ（認可が先に判定する）、次の順で処理する。

1. チームの行とチームの席を強い整合で読む。席の読みは、ページを最後まで読む
2. 対象の席が無ければ 404 `not_found`
3. 読んだ対象の席の `version` が、アイテムの `version` と違えば 409 `version_mismatch`。持ち主の人数は判定しない
4. 変えた後に持ち主が 0 人になるなら（`ownersRemainAfter` が偽）、409 `last_owner`
5. 書き込みを組む
   - 席の行の更新か削除。アイテムの `version` と一致することを条件にし、外れたら 409 `version_mismatch`
   - チームの行の `version` を 1 上げる更新。読んだ `version` を条件にし、外れたら組み直す
   - 残る持ち主の席が、読んだ `version` のままで役割が持ち主であることの確認（書き換えない）。外れたら組み直す。新しい役割を持ち主にする `seats.update` では入れない

残る持ち主の席は、対象の席を除いた持ち主の席から 1 つ選ぶ。リクエストした人の席が対象でなければその席、対象ならほかの持ち主の席のうち利用者の ID が最も小さい席である。組み直しは `dispatch` がハンドラーを呼び直して行い、1 つのトランザクションにつき `DISPATCH_REBUILD_LIMIT` 回（3 回）までで、使い切ると要求全体が 503 `unavailable` になる。2 人の持ち主が同時に互いを外すと、後の方は組み直しで読み直して 409 `last_owner` になる。`last_owner` の判定の順と画面の表示は [チームの最後の持ち主を外す・メンバーにする失敗の理由](../nd-factory/detail/users-and-teams.md) にある。

### 招待（`invitations.*`）

招待の状態は、行の値から次の順に導く（`invitationStateOf`）。受け済みと取り下げ済みを期限より先に判定し、期限と同じ時刻は期限切れとする。

| 条件 | 状態 |
| --- | --- |
| `accepted_at` がある | `accepted` |
| `accepted_at` が無く `withdrawn_at` がある | `withdrawn` |
| どちらも無く `expires_at` が今以前 | `expired` |
| どれにも当たらない | `open` |

| 操作 | 振る舞い |
| --- | --- |
| `invitations.list` | 招待を状態つきで返す |
| `invitations.create` | アイテムごとに、招く相手の `email`（小文字へそろえる）と役割（`owner` か `member`）を持つ招待の行を、期限 `INVITATION_TTL_MS`（7 日）で書く。持ち主だけが呼べる |
| `invitations.accept` | 招待の行を読み、受ける人のログインの組をページの最後まで強い整合で読む。招待が無いか、検証済みのログインのメールが一致しなければ 404 `not_found`。一致した人にだけ、状態が `open` でなければ 409 `invitation_<状態>` を返す。`open` なら席を行が無いときだけ書き、招待の行に `accepted_by`・`accepted_at` を書く。既に席を持てば 409 `state_mismatch`、別の端末が先に受けていれば 409 `invitation_accepted` |
| `invitations.delete` | `open` と `expired` の招待に `withdrawn_at` を書く。受け済み・取り下げ済みは 409 `invitation_accepted`・`invitation_withdrawn` |

メールの照合（`emailMatches`）は、`email_verified` が真のログインだけを見て、前後の空白と大文字小文字を無視して比べ、最初に一致したところで終える。期限を過ぎた招待は、取り下げて作り直す。

## データ・設定

### 行に足した列

| 行 | 列 | 意味 |
| --- | --- | --- |
| ログインの組 | `account_label`（任意。1〜254 字、小文字のメールアドレス） | 結ぶときに利用者プールの属性 `email` から写す。`users.get` と招待の照合が読む。メールアドレスを返さない IdP では持たない |
| ログインの組 | `email_verified`（真偽） | 結ぶときに属性 `email_verified` から写す |
| 招待 | `email`（小文字のメールアドレス） | 招く相手。招待の行は受けた後・取り下げた後も残す |

メールアドレスの形は `emailLabel`（`packages/contracts/src/rows/users.ts`。前後の空白を除いて小文字へそろえ、1〜254 字）が 1 か所で持ち、ログインの組・招待・`invitations.create` の入力が同じ定義を使う。

### 理由のコード

| 理由のコード | 操作 | いつ |
| --- | --- | --- |
| `last_login`（409） | `logins.delete` | 結んでいるログインが 1 つだけ |
| `last_owner`（409） | `seats.update`・`seats.delete` | 変えた後に持ち主が 0 人になる |
| `invitation_accepted`・`invitation_withdrawn`・`invitation_expired`（409） | `invitations.accept` | 招待が受け済み・取り下げ済み・期限切れ |
| `invitation_accepted`・`invitation_withdrawn`（409） | `invitations.delete` | 招待が受け済み・取り下げ済み |

ほかの理由のコード（`state_mismatch`・`version_mismatch`・`login_delete_in_progress`・`result_unknown`・`link_invalid`・`already_linked`・`account_unidentifiable` など）を含め、操作ごとの一覧はスキーマの正本の操作の定義が持ち、`npm run generate` が `packages/contracts/generated/reasons.json` へ書き出す。

### 定数

| 名前 | 置き場 | 値 |
| --- | --- | --- |
| `INVITATION_TTL_MS` | `apps/api/src/modules/teams/rules.ts` | 604,800,000（7 日） |
| `LOGIN_LINK_TTL_MS` | `apps/api/src/modules/users/link.ts` | 600,000（10 分） |
| `SESSION_REVOKED_KEEP_MS`・`LOGIN_DELETE_LEASE_MS` | `packages/core/src/auth/authenticate.ts`・`packages/core/src/idempotency.ts` | [横断の部品の確定仕様](login-unlink-and-session-guards.md#データ設定) のとおり |
| `IDP_PROVIDER_NAMES` | `packages/contracts/src/web-config.ts` | `{ google: "Google", github: "github" }`。画面が渡す `identity_provider`、環境変数 `IDP_NAMES`、スタックの GitHub の IdP の名前の 1 か所の出所 |

### 画面の設定の値 `idps`

画面の設定の値（`config.json`。形は `webConfigSchema`）は、サインインに出す IdP の名前の配列 `idps`（`google`・`github`。1 つ以上、重複なし）を持つ。スタックは、設定の値 `login.github.client_id` がある設置でだけ `github` を含め、同じ値から環境変数 `ENABLED_IDPS` を作る。GitHub の IdP をスタックに合成するかも同じ設定の値で決まるので、合成された IdP と画面の選択肢は食い違わない。

### `api-fn` の環境変数

名前は `packages/contracts/src/api-env.ts` の `API_ENV_NAMES` が 1 か所で持ち、アプリのスタックと `api-fn.ts` はこれを読む。DynamoDB の表の名前の環境変数は、既存の `tableEnvOf` の名前である。

| 名前 | 値の形 |
| --- | --- |
| `COGNITO_USER_POOL_ID` | 利用者プールの ID |
| `COGNITO_APP_CLIENT_ID` | アプリのクライアントの ID |
| `COGNITO_AUTHORIZE_URL`・`COGNITO_TOKEN_URL` | 認可の端点・トークンの端点の URL（https） |
| `WEB_ORIGIN` | 画面のオリジン（https。末尾の `/` 無し） |
| `IDP_NAMES` | JSON。`{"google": "<Cognito での IdP の名前>", "github": "<同左>"}` |
| `ENABLED_IDPS` | 連携を有効にする IdP をコンマで区切った文字列（例 `google,github`） |
| `LOGIN_PROMPTS`（任意） | JSON。IdP ごとの認可の URL の `prompt` の値か `null`。無ければ Google は `select_account`、GitHub は `login` |
| `AWS_REGION` | Lambda が渡すリージョン |

必須の値が無いか形が違うときは、`defaultApiDeps` が要求をすべて拒む構成で組み、`dispatch` が既存の決まりで 503 か 401 を返す。

表の名前の環境変数は、アプリのスタックが作った表の分だけ渡る（今は `users`・`teams`・`audit`・`idempotency`・`local`。ほかの表は、行を最初に書く課題がスタックへ足す）。`tableNamesOf` は渡らない表を空の名前にし、`createDb` はその表へ触れる読み書きだけを、表へ送らずに `TableNamesMissing` で断る（振り分けが 503 にする）。1 つでも欠けたら全体を断つと、すべての操作が 503 `audit_unavailable` になるためである。

### アプリのスタックの資源

| 資源 | 扱い |
| --- | --- |
| `db-users` | [GitHub のサインインの仲介](github-signin-broker.md) が構成の ID `DbUsers` で作った表をそのまま使う |
| `db-teams`・`db-audit`・`db-idempotency` | 既存の表の部品（`ServiceTable`）で、構成の ID `DbTeams`・`DbAudit`・`DbIdempotency` で持つ |
| 古い利用者の表 `accounts` | 反映で消えないよう、論理 ID・名前・残す設定を変えずに定義だけを残す。関数の環境変数と権限からは外している。消すのは [#15](https://github.com/devbasex/nd-factory/issues/15) |
| `api-fn` | 構成の ID `ApiFunction`。4 つの表の読み書きと、Cognito の管理の権限（`cognito-idp:AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser`）を持つ。手元のマシンと手元の会話の 6 操作も受けるので、表 `db-local` の読み書きと KMS のキーの使用、WebSocket の接続の管理の権限も持つ（#399） |
| HTTP API | 18 の経路（と、#399 の人が呼ぶ 6 の経路・nd ランタイムが呼ぶエンドポイント machine の経路）。JWT のオーソライザーを持たない。CORS は画面のオリジンから `POST` だけを許し、`date` を公開する |

## 外部連携

| 相手 | 呼び出し | 扱い |
| --- | --- | --- |
| 利用者プール（Cognito） | `AdminGetUser`（認証の読み手・つなぐ確定・連携の解除）・`AdminUserGlobalSignOut`・`AdminDeleteUser`（連携の解除） | `@aws-sdk/client-cognito-identity-provider` のクライアントを `createCognitoClient` で作る。`maxAttempts: 1` で自動の再試行を切り、`disableClockSkewCorrection: true` で時計の補正を切る。署名の時刻は `Date.now()`（リースの期限と同じ時計）になる |
| Cognito のトークンの端点 | `logins.create` の交換のアイテムで、認可コードを access token に交換する | 端点が拒めば `link_invalid`、届かなければ要求全体の 503 |
| DynamoDB | `db-users`・`db-teams`・`db-audit`・`db-idempotency` | 書き込みの確定は `dispatch` が行う |

認証の読み手（`createAuthReaders`）は、対応の行（`userOfSubject`）・取り消しの行（`sessionRevocation`）・利用者プールの利用者（`cognitoIdentity`）の 3 つを読む。`cognitoIdentity` は、`sub`・`identities`・属性 `email`・`email_verified` を返し、`identities` の IdP の名前を `IDP_NAMES` で `google`・`github` へ当てる。

## エラー処理

| 失敗 | 応答 | 後始末と再実行 |
| --- | --- | --- |
| token と利用者プールの突き合わせが外れた | 401 `unauthorized`（理由を明かさない） | 何も書かない |
| 初回のサインインが同時のサインインに負けた・付け替えで読んだ行が変わった・古い `auth_time`・解除の予約があるログインの付け替え | アイテムの 409 `state_mismatch` | 何も書かない。送り直せる（解除の予約がある間は、解除を確定するまで続く） |
| 表か利用者プールに届かない | 要求全体の 503 `unavailable` | 再実行できる |
| 連携の解除の Cognito の呼び出しの失敗（`UserNotFoundException` を除く） | 要求全体の 503 `unavailable` | ログインの行は変わらず、予約は残る。リースの期限の後に同じログインの連携を改めて解除すると、引き継いで続きから再開する |
| 連携の解除の確定の組み直しを使い切った | 要求全体の 503 `unavailable` | 予約は残る |
| `users.update`・`teams.update`・席の変更で読んだ `version` が古い | アイテムの 409 `version_mismatch` | 読み直して送り直す |
| 招待の相手でない・招待が無い | アイテムの 404 `not_found`（同じ本文） | 何も変わらない |
| 席の変更・削除で持ち主が 0 人になる | アイテムの 409 `last_owner` | 何も変わらない |
| つなぐ流れを外れた戻り・既に結んだ主体・メールアドレスが無い | アイテムの 409 `link_invalid`・`already_linked`・`account_unidentifiable` | 結ばない。流れを始め直せる |

## セキュリティ

- token・Cognito の `sub`・メールアドレス・IdP の主体・`username`・`attempt_id`・`lease_key` は、ログ・操作の記録・エラーの本文に出さない。ハンドラーのログは結果の種類だけを出す。操作の記録は `dispatch` が 1 操作 1 件で書き、ハンドラーは書かない
- 招待の相手でない人には、招待の有無も状態も知らせない（T3）
- 利用者の `account_label`・`email_verified` は、結ぶ時に利用者プールから得た値だけを使い、要求の本文から採らない。`sessions.create` の主体の値も、`authenticate` が利用者プールから得たものである
- 例とテストの値は作り物（`123456789012`・`acme`・`ops@example.com`）だけを使う

## 運用

### `db-users` を作り直す反映の前の検査

反映の前の検査（`runDeployGuard`）は、既存の検査の後に、`usersTableRecreated` が真のときだけ `checkUsersTableEmpty` を打つ。

- `usersTableRecreated`: 反映済みのテンプレートの `AWS::DynamoDB::Table` から、論理 ID か `TableName` が `db-users` と同じ表を探す。見つからなければ偽。見つかった表について、次のテンプレートに、同じ論理 ID・`TableName`・`KeySchema`・`LocalSecondaryIndexes` の表が無ければ真。テンプレートを読めなければ投げて止める
- `checkUsersTableEmpty`: `aws dynamodb scan --select COUNT` で、一意の行（`sk = "LOGIN"` かつ `pk` が `LOGIN#` で始まる行）だけを数える。1 行でもあれば、実際の利用者がいるので反映を止める。表が無い（`ResourceNotFoundException`）ときは 0 行として通す。読めないときは止める

`db-users` の論理 ID と名前は `naming.ts` の `usersTableIdentity` が持ち、`pipeline-stack.ts` が検査の設定 `GuardConfig.usersTable` へ埋め込む。反映のパイプラインのロールは、`db-users` への `dynamodb:Scan` を持つ。

### 切り戻し

古い表の定義を残しているので、スタックの変更は Pull Request を戻して再び反映すれば戻る。`db-users` に書かれた行は戻さない。

## テスト観点

| 観点 | 確かめること |
| --- | --- |
| 初回と冪等 | 初回は 4 行が 1 回で書かれ、2 回目と冪等キーの送り直しは行を増やさず同じ結果を返す |
| サインインの拒否 | 5 分を過ぎた token・利用者の無い token・別の `sub` は同じ 401 `unauthorized`。古い `auth_time`・解除の予約があるログインの付け替え・初回の負けは 409 `state_mismatch` で何も書かない |
| サインアウト | 取り消しの行の `expire_at` が `revoked_at` に `SESSION_REVOKED_KEEP_MS` を足した時刻で、猶予の終わりの 1 秒前の送り直しが同じ時刻を返す |
| 経路 | `v1/users` の経路が操作の表の 2 つだけで、骨組みの `PUT /v1/users` と `users-api` が合成に無い。ハンドラーの鍵が操作の表の 18 操作と一致する。11 操作の定義が `human_only` の印を持つ |
| つなぐ | 流れの外れは `link_invalid`、メール無しは `account_unidentifiable`、確定の送り直しで 1 件だけ増える。別の利用者に結ばれたログインは `already_linked` で一意の行が 1 件のまま |
| 連携の解除 | 3 行が消え `login_count` が減る。並んだ 2 つの解除は予約を取った片方だけが Cognito を呼ぶ。`login_count` が 1 なら予約を取らず `last_login`。リースの期限の前は引き継がず、後は引き継ぐ。止めておいた古い削除は、作り直した利用者に作用しない。呼び直しは同じ実行の ID でリースを延ばす |
| Cognito のクライアント | サインアウトと削除は一時の失敗でも擬似の網に 1 回ずつだけ届き、時計を +360 秒へ決め直させる応答の後でも署名の時刻が `Date.now()` と同じ |
| `users.get`・`users.update` | `delete_pending` は予約のあるログインだけ真。33 字の呼び名・空の時刻帯・時刻帯の無い日時は拒む |
| チームと席 | メンバーは作成以外の変更の操作を拒まれる。2 人が同時に互いを外しても 1 人残る。持ち主が 100 人のチームでも降格と削除が 7 件の書き込みで確定する。持ち主 1 人が自分へ `owner` を送る変更は 6 件で確定する |
| 招待 | 招待の相手だけが受け、リンクだけでは席が作れない。メールの照合は小文字でそろえ、検証済みのログインだけを見る。7 日の境と、受け済み・取り下げ済み・期限切れの 409。相手でない人には 404 |
| 場面ごとの結合 | `dispatch` と本物のハンドラーと擬似の表を組み、データの文書の場面 (a)〜(c) と初めてのサインインの場面が表と同じ結果になる（`apps/api/test/modules/users-scenarios.test.ts`） |
| スタック | 合成の差分に古い表を消す行が無い。`db-users` を作り足さない。`idps` は GitHub の client ID がある合成でだけ `github` を含む。合成の出力に実在の値が無い |
| 反映の前の検査 | 同じ定義は偽、論理 ID・`TableName`・`KeySchema` のどれかを変えると真。0 行と表が無いときは通り、1 行で止まり、読めないと止まる |
| ダミーの再送の照合 | `result_only` の有無だけが違う要求が 422 にならず、記録が無ければ 409 `result_unknown` を返す（`replayFingerprintOf`） |

実際の Google と GitHub のアカウントでの一巡、`email_verified` と `identities` が利用者プールへ写ること、反映のロールが `db-users` を数えられることは、検証環境へ反映した後に手で確かめる（CI は AWS の資格情報を持たない）。

## 関連リンク

- [利用者とチームの画面](../nd-factory/detail/signin.md)
- [ログインの連携の解除とサインインを守る横断の部品](login-unlink-and-session-guards.md)
- [チームの最後の持ち主を外す・メンバーにする失敗の理由](../nd-factory/detail/users-and-teams.md)
- [GitHub のサインインの仲介](github-signin-broker.md)
- 全体の設計: [API](../design/api.md)・[データ](../design/data.md)・[詳細設計](../design/detail.md)
- 課題: 利用者とチーム（ [#4](https://github.com/devbasex/nd-factory/issues/4) ）
