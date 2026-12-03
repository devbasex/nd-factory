# 利用者とチーム: サインインし、チームを作って人を招けるようにする（#4）

これまで骨組みには、利用者の行を作る `PUT /v1/users` しか無く、サインアウト・チーム・席・招待を扱う処理が API に無かった。この設計では、操作の表にある 18 の操作の処理を `apps/api/src/modules/` に足して画面 R1（サインイン）・R9（チーム）・R14（自分の設定）をつなぎ、骨組みの経路・表・関数を設計の名前と形に置き換える。GitHub のログインを、利用者プール（Cognito）が仲介なしに直に受けられないことを、外部の調査で確かめた。そのため、GitHub と利用者プールの間に置く仲介の IdP を決める [#86](https://github.com/devbasex/nd-factory/issues/86) まで、GitHub の IdP をスタックの合成に入れない。GitHub は設定の値で足せる形にする。比べた案は決定の記録に、調べた標準・製品・ライブラリは末尾の外部の調査にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-4-requirements.md](./issue-4-requirements.md)。要求の正）にある。この文書は「どう作るか」と「なぜその作り方か」だけを書く。

これまで、API の起点（`api-fn`）はハンドラーの表が空で、人の token はどれも通らなかった。サインインだけは骨組みの関数（`users-api`）が `PUT /v1/users` で受け、`accounts` の表に利用者の ID と作成時刻の行を書いていた。画面 R1・R9・R14 は、#28 が作ったダミーの応答を読んでいた。

```mermaid
graph TD
    W["画面 R1・R9・R14<br/>ダミーの応答を読む"] -.-> X["18 の操作の処理<br/>この設計で足す"]
    S["骨組みの画面の利用者の表示"] --> P["PUT /v1/users<br/>users-api・accounts の表<br/>この設計で置き換える"]
    X --> A["api-fn<br/>ハンドラーの表が空<br/>この設計で埋める"]
```

設計の側で決まっていることは、要求仕様書の「今の姿」が挙げる文書（[API](../docs/design/api.md)・[データ](../docs/design/data.md)・[画面](../docs/design/screens.md)・[詳細設計](../docs/design/detail.md)・[決定 2](../docs/design/decisions.md)）にある。この設計はそれらを決め直さず、実装の形と、要求仕様書の「未決」の表がこの課題の詳細設計書（[issue-4-design-detail.md](./issue-4-design-detail.md)）へ渡した項目を決める。

## 文脈と制約

- 認証・認可・冪等キー・操作の記録・書き込みの確定は、#2 が作った `dispatch` が持つ。この設計が足すのは、操作ごとのハンドラーと、`dispatch` へ渡す行の読み出し関数だけである
- `packages/core` は `apps/*` に依らない。Cognito と DynamoDB の読み書きは、`core` が型だけを持つポートの裏に置き、`apps/api/src/modules/` が中身を渡す（[詳細設計の地図](../docs/design/detail.md#地図)）
- CI は AWS の資格情報を持たない。Cognito と DynamoDB を差し替えた単体テストと合成したテンプレートのテストで確かめ、IdP との往復は検証環境へ反映した後に手で確かめる（要求の前提 4）
- 操作の入出力の形・理由のコードは `packages/contracts/` の操作の定義だけが持ち、全体の設計の文書には写さない（[API の決定 56](../docs/design/api.md#決定の記録)）
- 古い利用者の表 `accounts` は、この設計では消さない。消すのは #15 で、既存の反映の経路だけで 2 回に分けて行う
- GitHub を Cognito の IdP として直に受けられない（外部の調査の STD3・STD4）。要求仕様書の前提 1（直に受けられる）はこの時点で外れている。前提 1 は、外れたとき課題を止めて持ち主に戻すと定めており、この設計は Google の部分だけを進め、GitHub の部分は持ち主が決める（「人へ残す判断」）。GitHub でのサインインを求める受け入れ条件 2 は、#86 の結論まで満たせない。条件 52・55 は、要求仕様書で Google だけの操作に改められているので、この課題で満たす。条件 47 は外部の調査で確かめ、結論を決定 7 に書いた
- 実在の値（アカウント・資源の ID・クライアントの値）はリポジトリに置かず、例とテストは作り物の値（`123456789012`・`acme`・`ops@example.com`）にする

## 解き方の全体像

```mermaid
graph TD
    W["画面 R1・R9・R14<br/>操作の表の 18 操作を呼ぶ"] --> G["HTTP API<br/>POST /v1/操作 の 18 経路"]
    G --> F["api-fn<br/>dispatch → users・teams のモジュール"]
    F --> C["利用者プール（Cognito）<br/>AdminGetUser ほかをポート越しに呼ぶ"]
    F --> T["db-users・db-teams<br/>db-audit・db-idempotency"]
```

- この設計では、18 の操作を 2 つのモジュール（利用者とログイン、チームと席と招待）のハンドラーにし、`api-fn` のハンドラーの表と認証・認可の読み手へつなぐ。`PUT /v1/users`・`users-api`・`accounts` の読み書き・画面の `fetchSelf` は同じ変更で無くなる
- この設計では、サインインは、画面が IdP から戻った token で `sessions.create` を送り、成功した後にだけログインの控えを端末へ置く。ログインの控えは、端末の IndexedDB に置く、サインインを続けるための記録である。中身と暗号化は「データ構造」を参照する。サインアウトとログインの外しは、画面が実装する。進め方は、画面の文書が決めたフラグ（サインアウトや外しの途中の状態を端末へ残す記録）の段の順である。「状態遷移」を参照
- この設計では、個人で使う人のチームは、サインインでは作らない。席を持つチームが 0 件のとき、画面が R9 の作成ダイアログを開き、利用者が 1 回押して `teams.create` を送る（決定 1）
- この設計では、招待は 7 日で切れ、受ける直前に IdP でサインインし直した人のうち、そのサインインで利用者プールに書かれた検証済みメールアドレスが一致する人だけが受けられる。席の役割の変更と席の削除は、チームの行の `version` を条件にして同時の変更を 1 つずつにそろえ、最後の持ち主を残す（決定 2・3）
- この設計では、反映は、`db-users` などの表と `api-fn` を足し、古い表の定義を残したまま関数からの参照だけを外す。GitHub の IdP と R1 の GitHub の選択肢は設定の値が揃ったときだけ出す（決定 6・7）

## 構成要素

| 要素 | 責務 |
| --- | --- |
| 利用者のモジュール（`apps/api/src/modules/users/`。新設） | `sessions.*`・`users.*`・`login_links.create`・`logins.*` のハンドラー。初回・付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい Cognito の `sub` を既存の利用者へ結び直す処理）・つなぐ・外すの書き込みの組み立て。認証へ渡す行の読み出し関数（利用者・Cognito の主体の対応の行・セッションの取り消しの行・利用者プールの読み出し） |
| チームのモジュール（`apps/api/src/modules/teams/`。新設） | `teams.*`・`seats.*`・`invitations.*` のハンドラー。認可へ渡す席の読み出し関数（`seatsOf`） |
| Cognito の管理ポート（`core` の `AuthDeps` に型、`apps/api` に中身） | `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` を 1 つの型にまとめ、テストで差し替える（決定 4）。チームのモジュールも、招待の照合で `AdminGetUser` を使う |
| `verifyLoginToLink`（`packages/core/src/auth/`） | `logins.create` の交換で、つなぐログインの token を照合し、つなぐ主体を返す（[詳細設計の認証](../docs/design/detail.md#認証)） |
| 操作の定義（`packages/contracts/`） | 18 操作の入出力・理由のコード・見本。骨組みの `users-api.ts` を削除する |
| アプリのスタック（`infra/lib/app-stack.ts`） | `db-users`・`db-teams`・`db-audit`・`db-idempotency`・`api-fn`・18 の経路。HTTP API の JWT オーソライザーを外す。Cognito の管理の権限。古い表の定義の保持。Cognito は、承認済みの[基盤の文書](../docs/design/platform.md)の Cognito の行に合わせる。これまでのスタックは旧 hosted UI で、戻り先はルート URL だけだった。この設計では、アプリのクライアントの戻り先（`callbackUrls`）をルート URL・ログインをつなぐ流れの戻り先 `/me/logins/return`・サインアウトの確認の戻り先 `/signed-out` の 3 つにし、サインアウトの戻り先（`logoutUrls`）を `/signed-out` だけにする（[画面の文書](../docs/design/screens.md)）。利用者プールのドメインを managed login にし、アプリのクライアントに managed login のブランディングを結ぶ（`prompt` は managed login でだけ効く）。Google の IdP の属性の対応づけに `email_verified` を足す（決定 2） |
| 反映の検査（`infra/lib/deploy-guard.ts`。`infra/setup/nd-setup.ts` の `deploy` も同じ関数を呼ぶ） | 既にある `db-users` を作り直す反映（表の論理 ID の変更など）の前に、利用者の行を失わないよう、`db-users` に IdP の主体の一意の行（1 つの IdP のアカウントを 1 人の利用者にだけ結ぶ行）が 0 行であることを確かめる。1 行でもあれば実際の利用者がいるので、作り直しを止める（決定 6） |
| 画面の利用者の部分（`apps/web/src/`） | 起動の順（サインイン → `sessions.create` → ログインの控え）・R1・R9・R14・サインアウト・外しのフラグ・つなぐ流れ（決定 8・9）。R9 では、持ち主が招待を作った直後と招待の一覧の待ちの行から、招待のリンク（`/t/<チーム>?invitation=<招待>`）をコピーできる。サインインしていない人が招待のリンクを開くと、サインインと `sessions.create` の後に同じ招待へ戻る。招待を受ける操作が 409 `reauth_required` を返したときは、IdP でサインインし直させてから同じ招待へ戻す（決定 2） |

18 の操作の経路は、`routes.json` から作る既存の部品（`infra/lib/api-routes.ts`）でつなぎ、手で書かない。呼べるのは人の利用者（`user`）の token だけである。

## データ構造

行の形・鍵・書き込みは [データの文書](../docs/design/data.md) が決めており、この設計は表の中身を変えない。足す項目は 5 つである。DynamoDB の列 4 つ（ログインの組に 2 つ、招待に 1 つ、利用者の行に 1 つ）は、操作の定義と同じ `packages/contracts/src/rows/` に置き、端末の IndexedDB の項目 1 つ（`form_version`）は画面が持つ。

| 行 | 足す項目 | 意味 |
| --- | --- | --- |
| ログインの組（`USER#<利用者>` / `LOGIN#<IdP>#<主体>`） | `account_label`（文字列、1〜254 字、小文字へそろえたメールアドレス）・`email_verified`（真偽） | 結ぶときに利用者プールの属性 `email`・`email_verified` から写す。`users.get` の `logins[].account_label` の表示だけが読む。招待の照合は、この写しを使わず、受ける時点で利用者プールを読む（決定 2）。メールアドレスを返さない IdP では、`account_label` の列を持たない |
| 利用者の行（`USER#<利用者>` / `USER`） | `unlink_lease`（任意。`{ idempotency_key, expires_at, idp, subject, cognito_sub, cognito_username }`） | ログインを外す途中の借りと、外す対象のログイン。Cognito を呼ぶ前に置き、確定で外す。確定の前に止まった外しは、次の外しが対象を読んで復旧する（決定 10） |
| 招待（`TEAM#<チーム>` / `INVITE#<招待>`） | `email`（文字列、小文字へそろえたメールアドレス） | 招く相手。招待の行は受けた後・取り下げた後も残す |
| 画面のログインの控え（IndexedDB） | `form_version`（整数） | 控えの形の版。前のバージョンの画面が残した控えを読まずに消すために使う |

ログインの控えは、端末の IndexedDB に置く、サインインを続けるための記録である。中身は refresh token と `form_version` で、[画面の文書の暗号化](../docs/design/screens.md#暗号化) のとおり 1 件ごとに暗号化して置く。access token と、IdP から戻った直後の token は含めず、メモリだけに置く。この設計では、控えを置くのは `sessions.create` が成功した後だけにする（決定 8）。

`account_label` を行へ持つのは、`users.get` が利用者プールを呼ばずに 1 回の読みで返すためである（決定 4）。メールアドレスはログ・操作の記録・エラーの本文に出さない。

## 入出力のコントラクト

この設計では、API の経路を操作の表の 18 経路にする。骨組みの `PUT /v1/users` は無くし、互換の経路は持たない。HTTP API の CORS は、許すメソッドを PUT から POST に替える。

| 操作 | この設計が決めること |
| --- | --- |
| `sessions.create` | 初回・既存の利用者・付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直すこと。新しい Cognito の `sub` を既にいる利用者へ結び直す）を、同じ操作で受ける。返すのは、サインインした本人の利用者の行である。IdP の主体の一意の行（同じ IdP のアカウントを 2 人の利用者に結ばせない行）が、書く前の読みで既に見つかったときは、`sub` が違っても同じ IdP の主体なら、409 を返さず、その行の利用者へ結び直す。409 になるのは、書く前の読みでは一意の行が無かったのに、書く時点で別のサインインが先に同じ一意の行を作っていた場合だけである（条件付きの書き込みが負けた側）。負けた側の送り直しは、書く前の読みで一意の行が見つかり、結び直しの経路に入る。冪等キーをどの単位で区別するかは、[API の冪等キー](../docs/design/api.md#冪等キー) の決まりに従う |
| `invitations.create` | 呼び出し側は、アイテム（操作の入力の 1 件分）の配列を 1 回で送る。この設計では、アイテムに招く相手の `email` を持たせる。役割は `owner` か `member` |
| `invitations.accept`・`invitations.delete`・`seats.update`・`seats.delete` | アイテムはチームの ID を持つ。加えて、招待の操作は招待の ID を、席（チームの中の 1 人分の所属と役割）の操作は利用者の ID を持つ。同時の変更を見分けるため、直前に読んだ `version` も持つ |
| 新しい理由のコード | 下の表のとおり（分け方の理由は決定 5） |

| 理由のコード | 操作 | いつ |
| --- | --- | --- |
| `last_login`（409） | `logins.delete` | 結んでいるログインが 1 つだけ |
| `last_owner`（409） | `seats.update`・`seats.delete` | チームの持ち主が 1 人だけのとき、その人の役割をメンバーに変える、またはその人の席を削除する |
| `invitation_accepted`・`invitation_withdrawn`・`invitation_expired`（409） | `invitations.accept`（3 つとも） | 招待が、すでに受けられている・取り下げられている・期限が切れている |
| `invitation_expiring`（409） | `invitations.accept` | 招待は期限内だが、期限までの残りが受ける処理の確定に要る時間（`api-fn` のタイムアウト）より短い（決定 2） |
| `reauth_required`（409） | `invitations.accept` | 要求の token の IdP でのサインインから 5 分を過ぎている（決定 2） |
| `invitation_accepted`・`invitation_withdrawn`（409） | `invitations.delete` | 招待が、すでに受けられている・取り下げられている |

この設計で決めた API の形（経路と入出力）は、次の 2 つの検査で確かめる。1 つは `npm run generate` で作り直した生成物との差である。もう 1 つは、操作の表と、画面・MCP のツール・API の経路が食い違っていないかを突き合わせる検査（全体の設計の不変条件 I14）である。

## 処理の流れ

サインインの確定の順を示す。IdP から戻った token は、`sessions.create` が成功するまで端末へ保存しない。

```mermaid
sequenceDiagram
    participant B as ブラウザー
    participant A as api-fn
    participant P as 利用者プール
    participant D as db-users
    B->>A: sessions.create（IdP から戻った token）
    A->>P: AdminGetUser（username）
    P-->>A: sub・identities・email
    A->>D: 利用者・ログインの組・一意の行・対応の行を 1 つのトランザクションで書く
    D-->>A: 確定（書く前の読みで一意の行があれば結び直し。書く時点で別のサインインに負けたら 409）
    A-->>B: 自分の利用者の行
    B->>B: ログインの控えを IndexedDB へ置く
    B->>A: users.get
```

失敗は 3 つに分かれる。token と利用者プールの突き合わせが外れれば 401 `unauthorized`（理由を明かさない）、同時のサインインに負けて一意の行を書けなかったときは 409（送り直せば結び直しになる）、利用者プールか表に届かなければ 503 `unavailable` である。3 つのどの失敗でも、端末には何も置かない。

`logins.delete` の Cognito の呼び出し 3 回と確定のトランザクションの順は、[データの文書](../docs/design/data.md#cognito-の主体の対応の行) の「ログインを外す」の行のとおりである。この設計は、Cognito を呼ぶ前に、利用者の行に外しの借り（`unlink_lease`）を置く手順を足す（決定 10）。同じ利用者の別々のログインを同時に外す 2 つのリクエストのうち、Cognito を呼べるのは借りを置けた 1 つだけになる。

## 状態遷移

外しのフラグ（今のログインを外す途中の記録）の `unlink_reason` と再開の分かれを、1 つの表で決める。表で使う語は次のとおりである。

- 「フラグの段」: 途中の記録の進み具合。「外しを送った」「セッションを確かめる」と、サインアウトのフラグの「証の準備」（段の名は[画面の文書](../docs/design/screens.md#サインアウトで消す)が決める）がある
- 「外しを送った」: 外しの操作を送った後で、結果を確かめていない段
- 「セッションを確かめる」: 外しを送り直さず、`users.get` で今のセッションが続いているかを確かめる段
- 「照合」: 再起動の後に、外しの結果を確かめる動き（下の手順 1〜4）。この動きで最初に送る `logins.delete` への応答を、表では「最初に受けた応答」と呼ぶ。token と利用者プールの突き合わせ（`sessions.create` の検証）とは別の動きである

照合は次の順に行う。

1. `users.get` で API の時刻（レスポンスの `Date`）を得る
2. その時刻と外しのフラグの始めた時刻の差が 23 時間未満のときだけ、同じ冪等キーで `logins.delete` を送り直す
3. 次のどれかのときは送らない。差が 23 時間以上、始めた時刻が無いか読めない、`users.get` の失敗、`Date` が無い。冪等キーの保持期間（24 時間）を過ぎたキーで送ると、新しい外しが実行されてしまうためである
4. 送らないときは、段を「セッションを確かめる」へ書き換え、`unlink_reason` を持たずに `users.get` と一覧で確かめる

[画面の文書](../docs/design/screens.md#サインアウトで消す) の (1)〜(4) の文は、1 つずつ実装の分岐にする。

「`unlink_result`」は、再開の後に 401 `session_ended` を受けたときの、外しの結果を表す画面の状態の値である。理由のコードがあれば外しは確定していないので「外れなかった」、理由が無ければ確定したか分からないので「確認できず」とする。

| 照合で最初に受けた `logins.delete` の応答 | フラグの段 | `unlink_reason` | 再開の後に 401 `session_ended` を受けたときの `unlink_result` | 再起動の後の最初の動き |
| --- | --- | --- | --- | --- |
| 409 `state_mismatch`・409 `version_mismatch`・404 | 「セッションを確かめる」 | 応答の理由のコード | 外れなかった | `logins.delete` を送らず、`users.get` で存続を確かめる |
| 422 `idempotency_key_reused` | 「セッションを確かめる」 | 持たない | 確認できず | `logins.delete` を送らず、`users.get` で存続を確かめる |
| 成功（外しの確定） | サインアウトのフラグ（段は「証の準備」）へ置き換える | 持たない | 外した。同じ行で、`api_revoke`（API の側でセッションを取り消したかの確認。画面の文書が決める）は「確定」 | 照合を送り直さず、サインアウトの手順へ移る |
| 401 `session_ended` | サインアウトのフラグ（段は「証の準備」）へ置き換える | 持たない | 確認できず（`api_revoke` は「確定」） | 照合を送り直さず、サインアウトの手順へ移る |
| 409 `last_login` | 外しのフラグ・外しのキャッシュ・サインアウトの証を消す（外しを終える） | 持たない | サインアウトへ移らないため、使わない | 照合を送り直さない。R14 に、最後の 1 つのログインは外せないことを告知する。このログインは外れておらず、セッションは続く |
| 401 `unauthorized` | 「外しを送った」のまま | 持たない | 確認できず | 次の token の候補（サインアウトの証の順で得る、同じセッションの別の token）で照合を続ける。候補を使い切ったらサインアウトへ移る |
| 409 `in_progress`・429・503・通信の失敗 | 「外しを送った」のまま | 持たない | 確認できず | 照合から続ける。API の時刻で 23 時間未満と確かめた後にだけ送り直し、確かめられなければ送らず `users.get` で確かめる |

409 `last_login` は、この設計で足した理由のコードで、画面の文書の (2) の分かれ（`state_mismatch`・`version_mismatch`・404）には入らない。外しは確定しておらず、残るログインは今のセッションのログインだけなので、セッションの存続を確かめる必要も、サインアウトへ移る必要も無い。そのため送り直しの対象にせず、フラグを消して理由を告知する。フラグを消す前にタブを閉じたときは、段が「外しを送った」のまま残り、再開の照合で同じ冪等キーの `logins.delete` を送り直して、また 409 `last_login` を受ける（ログインの数は変わっていないため）。

理由のコードと段は、同じ書き込みでフラグへ書く。再開の後に 401 `session_ended` を受けたときの `unlink_result` は、表の列のとおり、理由のコードがあれば「外れなかった」、無ければ「確認できず」である。理由があるときは、フラグの理由を画面の告知へ渡す。理由を決める関数は、最初の応答を受ける 1 か所だけにする（決定 9）。

## 決定の記録

### 決定 1: 初回の手数を 1 つに抑えつつ全体の設計を動かさないため、個人で使う人のチームは利用者が作成ダイアログで作る

- **質問**: 個人で使う人の 1 人のチームを、初めてのサインインの中で作るか、利用者の操作で作るか
- **選んだ案**: チームを作る操作は `teams.create` だけにする。サインインの後に席を持つチームが 0 件なら、画面が R9 の作成ダイアログを開き、名前の初期値を利用者の言語で入れる。利用者は確かめて 1 回押す。初回に増える手数は 1 つである
- 採らなかった案: 初めてのサインインのトランザクションでチームと席も書く（全体の設計が決めた書き込みの組を変える。サーバーには言語ごとの名前を作る材料が無く、固定の名前を保存することになる）
- 採らなかった案: `teams.list` が空のとき API が作る（読む操作が書き込みを起こす。`human_only` の `teams.create` を通らない作り方が増える）
- **代償**: 新しい利用者は、チームを作るまで 1 手待たされる。ダイアログを閉じた利用者は、チームの無い画面を見る
- 根拠: Value 1 / Value 9 / Value 5（MVV バージョン 4）

### 決定 2: 席の追加はチームのデータを見られる人を増やす判断なので、受けられる人を狭めるため、招待は 7 日で切れ、受ける時点で検証済みのメールアドレスが招いた相手と一致する人だけが受けられる

- **質問**: 招きの期限の長さと、受ける人が招待の相手に当たるかの照合を、どう決めるか
- **選んだ案**: 期限は作ってから 7 日（定数 `INVITATION_TTL_MS`）にする。受ける人の照合には、要求を送ったセッションのログイン（リクエストの主体の Cognito の利用者）だけを使う。利用者プールの属性は、IdP が今回返したことを証明しない。利用者プールは、IdP がサインインで属性を返したときだけ書き換え、返さなかったときは前の値を残す。サインインし直していないセッションでも、最後に保存した値を返す（STD5）。そこで、受ける直前のサインインで IdP が返したメールアドレスだけで照合するよう、次の 3 つを組み合わせる
  - サインインの新しさ: 要求の token の `auth_time`（IdP でサインインした時刻）が、受ける時点から `INVITATION_REAUTH_MS`（5 分。`sessions.create` の新しさの境 `LOGIN_BIND_FRESH_MS` と同じ値）以内でなければ、招待を読む前に 409 `reauth_required` を返し、席を作らない。招待を読む前に返すので、招待があるかどうかは伝わらない。画面は、IdP でのサインインし直し（認可の URL に `prompt=login` を付ける）へ送り、戻った後に同じ招待を開き直す
  - 照合に使える IdP: サインインのたびに `email` と `email_verified` を必ず返す IdP（定数 `INVITATION_EMAIL_IDPS`。今は `google` だけ。Google は `email` の scope を求めると、ID token に 2 つを必ず入れる。STD6）のログインだけで照合する。ほかの IdP のログインは、所有を確かめられないので一致しないものとして扱う
  - 照合の値: 主体の対応の行の `cognito_username` で利用者プールを読み（`AdminGetUser`）、利用者があり、`sub` が主体の `sub` と同じで、`email_verified` が真で、`email` が招待の `email` と一致すれば受ける（小文字へそろえて比べる）。上の 2 つを満たしたログインでは、この値は受ける直前のサインインで IdP が返した値である
  - 一致しないとき: 招待が無いときと同じ 404 `not_found` を返し、席も作らず、招待も変えない。利用者プールに届かないときは 503 `unavailable` にし、席を作らない
  - 期限の条件: 時刻が進んでも招待の行の `version` は変わらないため、招待の行を受けた状態へ書き換える条件に、期限内であること（`expires_at` が確定の上限より後）を入れる。確定の上限は、受ける処理を始めた時刻に `api-fn` のタイムアウトを足した時刻である（データの文書の「招待を受ける」の、期限の前を条件にする書き込み）。招待の状態（期限切れかどうか）は、一覧と同じく今の時刻で判定する。期限内でも期限まで確定の上限より短い招待は、期限切れ（`invitation_expired`）とせず、409 `invitation_expiring` を返し、画面は「まもなく期限が切れるため受けられない。持ち主に作り直してもらう」と案内する
  - 属性の対応づけ: Cognito は、IdP から写したメールの検証の状態を、対応づけていなければ未検証として扱う。そのため、Google の IdP の属性の対応づけに `email` と `email_verified` の両方を置く（[Cognito の属性の対応づけ](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-specifying-attribute-mapping.html)）
  - 確定の条件: 招待の行の更新・席の追加と同じトランザクションで、照合に使ったログインの組の行が、同じ利用者に結ばれ、照合のときに読んだ `cognito_sub` と `version` のままであることを確かめる。リクエスト元の対応の行とセッションの取り消しの行は、`dispatch` が足す照合が確かめる。照合の後にそのログインが外されていれば、席を作らない
  - ログインの組の行の `account_label`・`email_verified` は `users.get` の表示のための写しで、招待の照合には使わない
  - 期限を過ぎた招待は、使わずに取り下げて作り直す
- 採らなかった案: 30 日にする（席の追加は見える範囲を広げる判断で、放置された招待の有効な期間を短くしたい。再送は作り直しで足りる）
- 採らなかった案: 招待のリンクを知る人なら誰でも受ける（Value 9 に反する。要求の条件 30 が禁じている）
- 採らなかった案: ログインを結んだ時に写した `account_label`・`email_verified` で照合する（IdP 側でメールアドレスを手放した人が、過去の検証済みの値で招待を受けられる）
- 採らなかった案: 受ける時点で利用者プールを読むだけにする（IdP が属性を返さなくなったか、サインインし直していないセッションでは、利用者プールに残った古い検証済みの値で、メールアドレスを手放した人が受けられる）
- 採らなかった案: 受ける人に確認のメールを送ってリンクを踏ませる（nd-factory はメールを送らない。送る仕組みを足すと、送信のサービスと秘密が増える）
- 採らなかった案: 利用者が結んだすべてのログインを利用者プールで読む（ログインごとに呼び出しが増え、確定の条件に入れる行も増える。招いたメールアドレスのアカウントでサインインし直せば足りる）
- **代償**: 招待を受ける操作が利用者プールに依存し、届かないときは受けられない。招いたメールアドレスと違うログインでサインインしている人は、そのメールアドレスのアカウントでサインインし直すまで受けられない。サインインから 5 分を過ぎたセッションの人は、受ける前に IdP でサインインし直す。`INVITATION_EMAIL_IDPS` に無い IdP のアカウントでは、受けられない
- 作り方: 自前で作る
- 比べた候補: PRD1 / PRD2
- 根拠: Value 9 / P2（MVV バージョン 4）。PRD1・STD5・STD6

### 決定 3: 最後の持ち主を残すため、席の役割の変更と席の削除は、チームの行の `version` が変わっていないことを条件にして 1 件ずつ処理し、対象の席とほかの持ち主の席の `version` も条件に入れる

- **質問**: 同時に 2 人の持ち主が互いをメンバーにしたり外したりしても、持ち主が 0 人にならないようにするには、どうするか
- **選んだ案**: `seats.update`・`seats.delete` は、次の順で処理する
  1. チームの行とチームの席を強い整合で読む。読んだ席の中で、要求した人の席が今も `owner` であることを確かめる。席が無いか `member` なら、認可で止めたときと同じ 403 `role_insufficient` を返す（席が無ければ 404 `not_found`）。`dispatch` は呼び直しのときも最初の認可の結果（`h.authz`）を渡すだけで認可を判定し直さないため、この確かめはハンドラーが試行ごとに行う
  2. 席を変えた後に持ち主が 0 人になるなら、409 `last_owner` を返す
  3. 0 人にならないなら、次の 4 つを 1 つのトランザクションで書く
     - 席の行の更新（または削除）。対象の席の行は、アイテム（操作の入力の 1 件分）に載った席の `version`（画面が直前に読んだ値）と一致することを条件にする
     - チームの行の `version` を 1 上げる更新
     - 要求した人の席の行が、読んだ `version` のままで役割が `owner` であることの確認（要求した人が対象の席と同じなら、対象の席の条件に役割の条件を足して 1 件にする）
     - ほかの持ち主の席の行が、読んだ `version` のままであることの確認
  4. 書き込みが外れたときの扱いは次のとおりである
     - 対象の席の `version` が外れたときは、呼び直さず 409 `version_mismatch` を返す
     - チームの行の `version`、要求した人の席の確認、ほかの持ち主の席の確認のどれかが外れたときだけ、`dispatch` がハンドラーを呼び直す（[この課題の詳細設計](issue-4-design-detail.md) の異常系の表と同じ）
  5. 呼び直したハンドラーは、チームの行と席を強い整合で読み直す。読み直した値で、要求した人が今も持ち主であることと、持ち主の人数を判定し直す。先に持ち主の席を失った人の要求は、ここで 403 `role_insufficient` になる。書くときは、読み直したチームの行の `version` を条件にする。アイテムに載った席の `version` は読み直さず、そのまま条件に使う。そのため、呼び直しの間に対象の席が変わっていれば、その席の `version` が外れて 409 `version_mismatch` を返す
  6. 呼び直しの回数と、使い切ったときの結果は、ほかの操作と同じ `dispatch` の決まりに従う（[全体の詳細設計の処理の手順](../docs/design/detail.md#処理の手順)）。`dispatch` がハンドラーを呼び直して書き込みを組み直すのは、書き込み 1 回分（1 つのトランザクション）につき `DISPATCH_REBUILD_LIMIT`（`packages/core/src/dispatch/dispatch.ts` の定数）の回数までである。使い切れば、リクエスト全体が 503 `unavailable` になる。席の変更のためだけに、別の回数や別の応答は設けない

  招待の作成（`invitations.create`）と取り下げ（`invitations.delete`）も持ち主に限る変更なので、同じ理由で、試行ごとに要求した人の席を読み直し、その席が読んだ `version` のままで役割が `owner` であることの確認を、招待の書き込みと同じトランザクションに入れる。持ち主の人数は変わらないため、チームの行の `version` は条件にしない

  招待を受けて席を足す書き込みは、チームの行の `version` を上げない。席を足しても持ち主は減らず、持ち主が 0 人になるかの判定は壊れないためである
- 採らなかった案: チームの行に持ち主の数の列を持つ（同じ事実を 2 か所に持つことになる。Value 10）
- 採らなかった案: 席の行だけを条件にする（2 人が互いを外すと、どちらの確認も通って持ち主が 0 人になる）
- 採らなかった案: 要求した人の役割を、最初の認可の結果だけで判断する（持ち主どうしが互いを外すと、先に外された人の保留中の要求が、呼び直しの中で持ち主に限られる変更を確定できる）
- **代償**: チームの名前の変更と席の変更が同時に走ると、後の方が呼び直しになる。席の変更のたびにチームの席をすべて読むので、席の数が多いチームほど 1 回の読みで読む量が増える
- 根拠: Value 9 / Value 10（MVV バージョン 4）

### 決定 4: ログインの結び付けを全体の設計のとおりに実装しつつテストで確かめられるよう、書き込みを操作ごとの関数にし、Cognito の呼び出しをテストで差し替えられる窓口（ポート）に分けて置く

- **質問**: 初回・付け替え・つなぐ・外すの 4 つの書き込みと、Cognito の 3 つの呼び出しを、どう実装し、どう確かめるか
- **選んだ案**: 書き込みの組み立てを、操作ごとの関数にする。Cognito の `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` は、`core` の `AuthDeps` が持つ 1 つのポートにまとめ、本番は AWS SDK の Cognito クライアント（LIB1）で、単体テストは差し替えた偽物で動かす。利用者の `account_label` と `email_verified` は、ログインの組の行へ結ぶときに書き、`users.get` はその行だけから返す
- 採らなかった案: `users.get` のたびに利用者プールを読んでメールアドレスを返す（読む操作が外の系の障害で 503 になり、ログインごとに呼び出しが増える）
- 採らなかった案: 外す途中の確定を Step Functions などで段階に分ける（全体の設計が、リクエストの中で 3 回呼んで 1 つのトランザクションで確定すると決めており、決め直すことになる）
- **代償**: 結んだ後に IdP の側で変わったメールアドレスは、次のサインインで付け替えが起きるまで古いままになる
- 作り方: ライブラリやサービスを使う
- 比べた候補: LIB1 / LIB2 / STD2
- 根拠: Value 11 / Value 15（MVV バージョン 4）。LIB1・STD2

### 決定 5: 画面が理由ごとに違う文を出せるよう、409 の理由のコードを状態ごとに分けて名付ける

- **質問**: 受け入れ条件 15・31・33・34 の 409 の理由のコードを、1 つにまとめるか、状態ごとに分けるか
- **選んだ案**: 上の表の 7 つ（`last_login`・`last_owner`・`invitation_accepted`・`invitation_withdrawn`・`invitation_expired`・`invitation_expiring`・`reauth_required`）にする。コードはスキーマの正本の操作ごとの一覧に書き、画面の翻訳ファイルにコードごとの文を書く
- 採らなかった案: 招待の 3 状態を 1 つのコード（`invitation_closed`）にまとめる（受けた人には「すでに参加済み」、期限切れには「作り直してもらう」と、次にすることが違う）
- **代償**: 翻訳のキーが 7 つ増える
- 根拠: Value 1 / Value 5（MVV バージョン 4）

### 決定 6: 利用者の行を失う反映を止められるよう、新しい表と関数を足して古い表の定義を残し、既にある `db-users` を作り直す反映の前に、`db-users` に IdP の主体の一意の行（利用者がいる印）が無いことを確かめる

- **質問**: 骨組みの表・関数・経路を、1 つの Pull Request でどう置き換え、利用者の行の作り直しをどう守るか
- **選んだ案**: `db-users`・`db-teams`・`db-audit`・`db-idempotency` を、既存の表の部品（`ServiceTable`）で別の論理 ID で足す。古い `accounts` の表の定義（同じ論理 ID・同じ名前・残す設定）は残し、関数の環境変数と権限からだけ外す。関数は `api-fn` へ置き換え、経路は 18 の経路にして HTTP API の JWT オーソライザーを外す。反映の検査（`deploy-guard`）は、次の 4 点で決める
  - 検査を走らせる条件: 反映が既にある `db-users` を作り直す（置き換える・消す）こと。経路の有無では決めない。`db-users` を作り直さない通常の反映では走らせない。作り直すかは、反映済みのスタックのテンプレートで、合成のときに付けた印から保護する表を特定し、その論理 ID の表を CloudFormation が実際に作った変更セットが削除か置き換えにするかで決める。置き換えになる属性の一覧は持たず、判定できないときは置き換えとして扱う。そのため、2 つの反映の経路は、既存の検査 → 変更セットを作る → 置き換えの検査 → 同じ変更セットの実行、の順にする。変更セットの作成でもアセットを公開するので、パイプラインの既存の検査と合成の結果の要約値の照合は、これまでどおり変更セットを作る前に打つ。次のテンプレートの論理 ID や物理名では探さない。保護の印を外す変更も作り直しと同じに扱う（印が消えると次の反映で表を特定できず、検査なしで作り直せるため）。反映済みのテンプレートに印が無いときは、`db-users` の物理名の表があれば止め、無ければ導入の前の版として通す。新設は、変更セットの作成が `REVIEW_IN_PROGRESS` のスタックを作るので、スタックの有無ではなく、その状態と変更がすべて追加であることで判定する
  - 検査の内容: 反映済みのスタックが持つ物理名の `db-users` のうち、IdP の主体の一意の行（1 つの IdP のアカウントを 1 人の利用者にだけ結ぶ行）の件数を、強い整合で全ページ走査して数え、1 行でもあれば反映を止める。この行は利用者が初めてサインインしたときに、利用者・ログインの組・対応の行と一緒に書かれるので、実際の利用者の行が 1 人でもいれば 1 行以上になる。ほかの種類の行は数えない
  - 書き込みの停止: Scan は走査中の書き込みを含めた一時点の写しにならないため、作り直しの前の反映で `api-fn` の `db-users` への書き込みを止め（設定の値 `usersTableFrozen`）、止まっていることを確かめてから走査する。止まっている証拠には、反映済みのテンプレートではなく、実際の関数の設定と、その設定を変えてから関数のタイムアウトが過ぎたことを使う（古い設定で始まった実行は、タイムアウトまでに終わる）。作り直しの反映でも書き込みを止めたままにし、検査の前に作った変更セットだけを実行する。検査の後に別の反映がスタックを変えると、その変更セットは実行できなくなるので、検査から置き換えまでに書き込みは再開しない
  - 表が無いとき: 0 行として通す。0 行なら失う行が無いので、作り直してよい
  - 検査を打つ経路: 反映のパイプラインの検査と、自分で設置する人の `nd-setup deploy` が同じ関数を打つ。切り戻しの反映も、この 2 つの経路を通るので同じ検査を受ける
  - 検査の権限と本文: 検査が読む権限は、パイプラインのスタックの反映のロールに足す。Pull Request の本文に「利用者の行は次のサインインで作り直す」「移行の手順」を書く
- 採らなかった案: 古い行を新しい表へ移す（今の行は ID と作成時刻だけで、IdP の主体の一意の行を作る材料が無い）
- 採らなかった案: `accounts` の表を同じ論理 ID のまま改名する（CloudFormation が古い表を管理の外へ外し、後で消すのに反映の経路の外の操作が要る。P1）
- **代償**: 既にサインインしている利用者は、反映の後に 1 回サインインし直す。利用者の行の作成時刻は作り直した時刻になる。反映の検査の権限を足すため、パイプラインのスタックの反映が先に要る。`db-users` を作り直すときは、書き込みを止める反映を先に 1 回行い、その間はサインインと利用者の設定の変更が 503 になる
- 根拠: Value 7 / P1（MVV バージョン 4）

### 決定 7: GitHub を直に受けられない前提を受けつつ #4 の残りを進めるため、サインインの手段の IdP を設定の値で足せる形にし、GitHub の合成と R1 の選択肢は仲介が決まるまで出さない

- **質問**: GitHub を Cognito の IdP として直に受けられないとき、F1 の GitHub の部分を、どう扱うか
- **選んだ案**: `idp` の値（`google`・`github`）と、利用者プールの `identities` から IdP の名前を引く対応は、今の形のまま持つ。画面の設定の値（`config.json`）に、サインインに出す IdP の一覧（`idps`）を足し、R1 はその一覧だけを選択肢にする。Google だけを合成し、GitHub の IdP と選択肢は、仲介の IdP が決まって設定の値が揃ったときに足す。仲介の形と、受け入れ条件 2 の扱いは、人へ残す判断の表にある。ログインをつなぐ流れは、同じ IdP の別のアカウントもつなげる。つなぐ候補を区別するのは IdP の主体（IdP とその IdP の利用者の識別子の組）で、IdP の種類ではない。そのため、Google でサインインした利用者は、別の Google のアカウントを 2 つ目のログインとしてつなげる（受け入れ条件 55）
- 採らなかった案: GitHub の選択肢を出して失敗させる（サインインの画面から通らない選択肢が見える）
- 採らなかった案: この課題で仲介の IdP を自前で作る（仲介は署名鍵と GitHub の client secret を持つ認証の部品で、全体の設計を直す Pull Request が先に要る。#86）
- **代償**: 仲介が決まるまで、GitHub でのサインインとログインのつなぎは使えない。2 つ目のログインに足せるのは、別の Google のアカウントだけである
- 根拠: Value 9 / Value 15（MVV バージョン 4）。STD3・STD4

### 決定 8: 前のバージョンの画面が残した控えで進めないよう、サインインの確定の後にだけ控えを置き、古い控えは読まずに消す

- **質問**: `sessions.create` の前に token を端末へ置くか、前のバージョンの画面の控えをどう扱うか
- **選んだ案**: IdP から戻った token はメモリだけに置き、`sessions.create` が成功した後に、ログインの控え（IndexedDB。形の版を持つ）を置く。起動のとき、骨組みの `sessionStorage` の控えと、形の版が今と違う IndexedDB の控えは、読まずに消して IdP のサインインへ戻す。骨組みの `fetchSelf` と `sessionStorage` の読み書きは残さない
- 採らなかった案: 古い控えの token を使って `sessions.create` を送る（利用者プールの利用者はあっても、対応の行が無く、`sessions.create` の照合で外れる）
- **代償**: 反映の後に 1 回、サインインの画面へ戻される
- 根拠: Value 3 / Value 7（MVV バージョン 4）

### 決定 9: ログインを外す操作が途中で止まったときの理由を 1 か所で決めるため、最初の応答から理由を導く関数を 1 つにし、再開は途中の記録（フラグ）の進み具合だけで分ける

- **質問**: ログインをつなぐ流れと外す流れを決めた設計 PR #84 の確認の指摘 2 件（`unlink_reason` を持つ条件、タブを閉じた後の再開）を、実装でどう守るか
- **選んだ案**: 最初の `logins.delete` の応答から、フラグの段と `unlink_reason` を返す純粋な関数を 1 つ作り、「状態遷移」の表を単体テストの表にする。再開の動きは、フラグの段だけで決める。段が「セッションを確かめる」（状態遷移の表の 1・2 行目）なら `users.get` から続け、それ以外は照合から続ける（送り直すのは、API の時刻で 23 時間未満と確かめた後だけ）
- 採らなかった案: 応答の種類ごとに画面の分岐へ理由の書き込みを散らす（理由を持つ条件が 2 か所以上に分かれ、#84 の指摘が再発する）
- **代償**: フラグの書き込みと段の更新を、必ず 1 回の書き込みにする制約が実装に残る
- 根拠: Value 14 / Value 11（MVV バージョン 4）

### 決定 10: 同じ利用者の 2 つのログインを同時に外しても、残すログインの Cognito の利用者を消さないため、Cognito を呼ぶ前に利用者の行へ外しの借りを置く

- **質問**: ログインが 2 つの利用者が別々のログインを同時に外すと、どちらも `login_count` を 2 と読んで Cognito の利用者を消してから、確定の `version` 条件で片方だけが負ける。負けた側のログインは行が残るのに Cognito の利用者もセッションも失われる。これをどう防ぐか
- **選んだ案**: `logins.delete` は、Cognito を呼ぶ前に、利用者の行に外しの借り（`unlink_lease`）を置く。借りは、同じ利用者のほかのログインの外しを待たせるための期限つきの印で、置いたアイテムの冪等キーと期限と、外す対象のログインを持つ。借りを置く書き込みは、利用者の行の読んだ `version` を条件にする。置けるのは、読んだ行の借りが「無い」「同じ冪等キー」「期限を過ぎ、下の 2 で復旧の判定を済ませた」のどれかのときだけである。この書き込みは、`dispatch` のリクエスト元の照合と同じトランザクションで打つ。借りを置けたリクエストだけが Cognito を呼ぶ。確定のトランザクションは、ログインの 3 行を消し、`login_count` を 1 引き、借りを外す。順は次のとおりである
  1. 利用者の行・対象のログインの組の行・対象の対応の行を強い整合で読む。対象の照合（行が無い・別の利用者・`bound_auth_time` の違い）と `login_count` の判定（1 なら 409 `last_login`）を行う。どれかに当たれば、借りを置かず Cognito も呼ばない
  2. 別の冪等キーの借りが期限の前なら、アイテムの 409 `in_progress` を返す（同じ利用者の別のログインの外しが途中）。Cognito は呼ばない。期限を過ぎていても、その借りを上書きして進めはしない。借りを置いた外しが Cognito の利用者を消した後、確定の前に止まっていると、`login_count` はまだ消したログインを数えているためである。この古い件数で次の外しを進めると、残すべきログインの Cognito の利用者まで消す。そこで、期限を過ぎた別の借りがあれば、先にその外しを復旧する
     - 借りには、外す対象（IdP・主体・Cognito の `sub` と `username`）を記録しておく。Cognito の削除と DynamoDB の確定は 1 つにまとめられないので、`AdminDeleteUser` を送る前に、借りへ「削除を送った」印（`delete_sent_at`）を、借りを置いた後の `version` を条件に書く。復旧のときは、記録した対象の Cognito の利用者を `AdminGetUser` で読み、印の有無と合わせて判定する。呼び出し元のタイムアウトは Cognito の側の削除の終わりを約束しないので、印のある借りは「削除の結果が分からない」状態として扱う
     - 記録した `sub` の利用者が残り、印が無ければ、先の外しは削除を送っていない。その借りを自分の借りに置き換えて 3 へ進む。置き換えで `version` が変わるので、先の外しが後から印を書こうとしても外れ、削除を送らない
     - 記録した `sub` の利用者が残り、印があれば、先の削除の結果が分からない。別のログインの削除へ進まず、先の外しの削除を送り直す。成功するか利用者が無ければ、次の行の確定へ進む。失敗すれば何も書かずに 503 `unavailable` にし、結果が分かるまで別のログインを消さない
     - 利用者が無いか `sub` が違えば、先の外しは Cognito の利用者を消した後に止まっている。記録した対象のログインの 3 行を消し、`login_count` を 1 引き、借りを外す確定（先の外しが打つはずだった確定と同じ形）を、リクエスト元の照合と同じトランザクションで書く。消すのは、ログインの組と一意の行の `cognito_sub` が借りに記録した値と同じときだけである。消した後に同じ IdP のアカウントで入り直すと、付け替えが同じ 2 行を新しい `sub` に書き換えるので、`sub` が違えば行を消さず、借りだけを外す。付け替えと復旧はどちらも 2 行の版を条件にするので、同じ条件付き書き込みで排他になる。書いた後は 1 から読み直す（`login_count` が 1 になれば 409 `last_login`）。リクエスト元の照合に外れたら、読み直しても解消しないので 409 `state_mismatch` をすぐ返す。条件が外れたときだけ読み直し、その回数は 3 と同じ `DISPATCH_REBUILD_LIMIT` に数える
     - `AdminGetUser` に届かなければ、何も書かずにリクエスト全体の 503 `unavailable` にする
  3. 借りを置く。条件が外れたら、ハンドラーが 1 から読み直してやり直す（先に確定した外しがあれば、`login_count` が 1 になって 409 `last_login` になる）。やり直しの回数は `DISPATCH_REBUILD_LIMIT` までで、使い切ればリクエスト全体の 503 `unavailable` にする
  4. Cognito を 3 回呼び、確定のトランザクションを返す
  - 借りの期限は、冪等キーの借りと同じ `IDEMPOTENCY_LEASE_MS`（`packages/core/src/idempotency.ts`）にする。リクエストが途中で止まっても、期限の後には別の外しが進める
  - 借りを置いたリクエストが、期限を過ぎてから Cognito の利用者を消すことは無くす。そのため次の 2 つを決める。(1) `IDEMPOTENCY_LEASE_MS` は `api-fn` のタイムアウトより長くする。Cognito の 3 回の呼び出しは同じ関数の実行の中で行うので、その時間はタイムアウトに含まれる。今の値は 20 秒で、タイムアウトの 10 秒より長い。スタックのテストで、合成した `api-fn` のタイムアウトがこの期限より短いことを確かめ、どちらかを変えて条件が崩れたら落ちる。(2) `AdminDeleteUser` を呼ぶ前に、借りに削除を送った印を、借りを置いた後の `version` を条件に書く。借りが期限を過ぎて別の外しに置き換えられていれば、この書き込みが外れ、削除を送らない。Cognito の 1 回の呼び出しの上限（`COGNITO_CALL_TIMEOUT_MS`。SDK のクライアントに設定する）は呼び出し元が待つ時間で、Cognito の側の削除の終わりを約束しない。そのため、残り時間の比べでは削除の重なりを防げず、印で「未送信」と「結果が分からない」を分ける
  - 同じ冪等キーの送り直しと、確定が外れた後の呼び直しは、自分の借りを持つので 2 で止まらず、Cognito の呼び出しから続ける（`AdminGetUser` が利用者を返さなければ残る 2 つを飛ばす）
  - `users.update` は利用者の行の `unlink_lease` を書き換えずに残す
- 採らなかった案: 確定のトランザクションの `version` 条件だけで 1 つずつにそろえる（データの文書の手順のまま。条件を確かめるのが Cognito の呼び出しの後になり、負けた側の Cognito の利用者がすでに消えている）
- 採らなかった案: 外しを Step Functions などの別の段に分ける（全体の設計の、リクエストの中で 3 回呼んで 1 つのトランザクションで確定する決まりを変える。決定 4）
- **代償**: 利用者の行に列が 1 つ増える。同じ利用者のログインの外しは、借りの期限の間 1 つずつしか進まず、後の方は 409 `in_progress` を受けて送り直す。実装を終えて確定仕様へ書き直すとき、[データの文書](../docs/design/data.md#cognito-の主体の対応の行) の「ログインを外す」の手順へ、この借りを書き足す
- 根拠: Value 9 / Value 10（MVV バージョン 4）

## 影響と危険

- **働く範囲**: このリポジトリの API・画面・インフラ。自分で設置する人には、新しい表・関数・経路と、サインインの控えの作り直しが入る。GitHub 用の設定の値は、#86 の結論まで増やさない
- **プロジェクトごとに違うもの**: 反映のパイプラインを使うか、設置のコマンドで反映するかで、反映の前の確認を打つ場所が違う。確認の読み取りの権限は、パイプラインのスタックの設定で受ける
- **当たるモード**: `standard`

壊れうる箇所と扱いを示す。

| 壊れうる箇所 | 扱い |
| --- | --- |
| 反映の後、サインイン済みの端末が使えなくなる | 控えを読まずに消してサインインへ戻す（決定 8）。利用者の行は次のサインインで作り直す（C3。利用者のデータを変える操作の区分）。Pull Request の本文に書き、差分に出る表の追加を、`develop` へのマージの前に持ち主が Pull Request の差分で確認する（パイプラインには人の承認の段が無く、`develop` へのマージだけで検証環境へ反映されるため）。`main` へのマージの前のリリース承認ゲートでも見る |
| 反映の検査が権限を持たず、読めずに止まる | 読めないときは止める（安全側）。パイプラインのスタックを先に反映する手順を移行の手順に書く |
| 18 の経路を足した反映で、HTTP API の JWT オーソライザーを外す | 認証は `api-fn` の中の 1 か所で行う（[API の決定 48](../docs/design/api.md#決定の記録)）。経路ごとのテストで、token の無い要求が 401 になることを確かめる |
| 同じファイルを触る別の変更 | `packages/contracts/src/operations/` の `users.ts`・`teams.ts` は #28 が書いた形を直す。#5・#6 は `api-fn.ts` のハンドラーの表と `app-stack.ts` を触るため、足す行を重ねない（設計の結果の触るファイルを、スプリントの並列の判定が見る） |
| #86 が決まらず、GitHub の受け入れ条件が残る | 人へ残す判断の表にある。決まるまで Google だけで他の条件を満たす |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1・3・5 | 初回は 4 行が 1 回で書かれ、同じ人の 2 回目と冪等キーの送り直しは行を増やさず同じ結果を返す | 一意の行を条件付きで書かない・冪等キーを区切らないと落ちる |
| 4・50 | 5 分を過ぎた token・利用者の無い token・別の `sub` は同じ 401 `unauthorized` | 理由ごとに応答を変えると落ちる |
| 6・7 | `sessions.delete` の確定と再送、期限から 30 日の内外 | 猶予を外す・取り消しの行を書かないと落ちる |
| 8・43 | `v1/users` の当たりが操作の表の 2 経路だけ。`users-api` が合成に無い | 経路を 1 つ残すと落ちる |
| 9・11・12・13 | つなぐ流れの外れは 409 `link_invalid`、メール無しは `account_unidentifiable`、確定の送り直しで 1 件だけ増える | 流れの照合を省く・流れを 1 回で使い切らないと落ちる |
| 10・I16 | 別の利用者に結ばれたログインのつなぎは 409 `already_linked` で一意の行が 1 件のまま | 一意の行を 2 つ書けるようにすると落ちる |
| 14〜18 | 外すと 3 行が消え `login_count` が減る。最後の 1 つは Cognito を呼ばずに 409 `last_login`。並んだ 2 つの外しでも 1 つ残り、外せなかった側は Cognito を 1 回も呼ばず、残したログインの token で認証が通る。1 つ目の外しが Cognito の利用者を消した後、確定の前に止まり、借りの期限が過ぎてから 2 つ目の外しを送ると、1 つ目の確定を復旧して 409 `last_login` になり、残したログインの Cognito の利用者は消えない。対象の行が無いか別の利用者なら 409 `state_mismatch`、`bound_auth_time` が違えば 409 `version_mismatch` で、どれも Cognito を呼ばない。Cognito の失敗は 503 で行が変わらない。付け替えで戻る | 借りを置かずに Cognito を呼ぶ・対象の照合を省く・確定を組み直さない・Cognito を外した後に失敗を握りつぶす・期限を過ぎた別の借りを復旧せずに上書きすると落ちる |
| 19・20・21 | 「状態遷移」の表の行ごとに、フラグの段と `unlink_reason` と再開の動き、告知の文 | 422 で理由を持つ・再開で `logins.delete` を送り直すと落ちる |
| 22〜24 | `users.update` の値の検証と `version` の増え方。33 字・空の時刻帯・IANA でない値は `item_invalid`。古い `version` は 409 | 検証を緩める・`version` を上げないと落ちる |
| 25・26・I15 | 時刻帯の無い日時を拒む。保存と応答が末尾 `Z`。R14 で時刻帯を変えると表示が変わる | 通るようにすると落ちる |
| 27〜29 | チームの作成と持ち主の席、`teams.update`・`invitations.create` の役割の確認。`invitations.create`・`invitations.delete` は、要求した人の席が今も `owner` であることを、招待の書き込みと同じトランザクションで確かめる。最初の認可の後に持ち主の席を失った人の招待の作成と取り下げは確定しない | メンバーに許す・確定の条件から要求した人の席を外すと落ちる |
| 30・31・32・決定 2 | 招待の相手だけが受ける。メールの照合は小文字でそろえ、受ける時点で利用者プールから読んだ検証済みの値だけを見る。サインインから 5 分を過ぎた token は、招待を読む前に 409 `reauth_required` で席を作らない（招待の有無で応答が変わらない）。`INVITATION_EMAIL_IDPS` に無い IdP のログインは一致しない。結んだ時の写しが一致しても、利用者プールの今の値が違えば 404。照合の後にそのログインを外すと席を作らない。7 日の境と、受け済み・取り下げ済み・期限切れの 409。期限の直前に始めて処理の途中で期限をまたぐ受諾は、席を作らず 409 `invitation_expiring`。一覧で `pending` の招待は、期限を過ぎるまで `invitation_expired` にならない | リンクだけで席が作れる・写しで照合する・サインインの新しさを確かめない・確定の条件からログインの組を外す・期限の境が違う・確定の条件から期限を外すと落ちる |
| 33・34・35・決定 3 | 最後の持ち主の 409 `last_owner`。2 人が同時に互いを外しても 1 人が残り、先に外された側の要求は呼び直しの中で 403 `role_insufficient` になる。席を持たない人は 404 | 席の行だけを条件にする・要求した人の役割を判定し直さないと落ちる |
| 36 | 委任の token は 6 つのチーム・席の操作と 5 つのサインインの操作を拒まれる | 人だけの印を外すと落ちる |
| 37・38・I14 | 18 の操作が正本・経路・MCP のツール・画面にそろう。画面だけの操作を足すと検査が落ちる | 経路か画面の呼び出しを 1 つ抜くと落ちる |
| 39・40・41・44 | R1 は `sessions.create` の後に進む。R9 と R14 は API の応答を表示し、メンバーには操作を出さない。古い控えは読まずに消す | ダミーのデータを読む・古い控えを使うと落ちる |
| 42・45・46 | 合成の差分に古い表を消す行が無く、`db-users` が別の論理 ID。既にある `db-users` を作り直す反映の検査が、行があれば止まり、読めなければ止まる。論理 ID と物理名を両方変える・表を消す差分も、パイプラインと `nd-setup deploy` の両方で止まる。2 ページ目にだけ行があっても止まり、書き込みを止めていない作り直しは止まる | 古い表の論理 ID を変える・検査を通す・次のテンプレートの名前で探す・1 ページだけ数えると落ちる |
| 49・50 | 18 操作が 1 件ずつ記録を残し、token・メールアドレス・`sub` が記録とログに出ない。合成の出力に実在の値が無い | 値を 1 つでも出すと落ちる |
| 47 | 外部の調査（STD3・STD4）で確かめ済み。結論は決定 7 | — |
| 2 | #86 の結論の後に、検証環境で手で確かめる | — |
| 52〜55 | 検証環境へ反映した後に、実際の Google のアカウントで手で確かめる。55 は、Google でサインインした利用者が別の Google のアカウントをつないでから外す。つなぐ流れの画面の動きは、Task 10 の画面テストで Google から別の Google のアカウントをつないで確かめる | — |
| 51 | 既存の単体テストと e2e | — |

## 設計の結果

詳細設計書は [issue-4-design-detail.md](./issue-4-design-detail.md)（新設する関数が 2 つ以上あるため、別ファイルにする）。

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #4 | 実装する | — | `packages/contracts/src/operations/users.ts`、`packages/contracts/src/operations/teams.ts`、`packages/contracts/src/rows/users.ts`、`packages/contracts/src/rows/teams.ts`、`packages/contracts/src/web-config.ts`、`packages/contracts/src/settings.ts`、`packages/contracts/src/exit-codes.ts`、`packages/contracts/data/exit-codes.json`、`packages/contracts/schema/settings.schema.json`、`infra/settings.example.json`、`docs/operations/setup.md`、`packages/contracts/test/settings.test.ts`、`packages/contracts/test/exit-codes.test.ts`、`packages/contracts/src/users-api.ts`（削除）、`packages/contracts/generated/routes.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/mcp-tools.json`、`packages/contracts/generated/pending.json`、`packages/contracts/generated/input-fields.md`、`packages/contracts/test/user-operations.test.ts`、`packages/contracts/test/rows.test.ts`、`packages/contracts/test/web-config.test.ts`、`packages/contracts/test/users-api.test.ts`（削除）、`packages/core/src/auth/authenticate.ts`、`packages/core/src/auth/verify-login-link.ts`（新設）、`packages/core/test/auth.test.ts`、`packages/core/test/verify-login-link.test.ts`（新設）、`apps/api/src/entries/api-fn.ts`、`apps/api/src/modules/users/`（新設）、`apps/api/src/modules/teams/`（新設）、`apps/api/src/users-handler.ts`（削除）、`apps/api/src/user-store.ts`（削除）、`apps/api/package.json`、`apps/api/test/api-fn.test.ts`、`apps/api/test/modules/users.test.ts`（新設）、`apps/api/test/modules/teams.test.ts`（新設）、`apps/api/test/users-handler.test.ts`（削除）、`apps/api/test/user-store.test.ts`（削除）、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/lib/deploy-guard.ts`、`infra/lib/pipeline-stack.ts`、`infra/lib/settings-file.ts`、`infra/setup/nd-setup.ts`、`packages/core/src/dispatch/types.ts`、`packages/core/src/dispatch/dispatch.ts`、`packages/core/src/idempotency.ts`、`packages/core/test/dispatch.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/app-stack-login.test.ts`、`infra/test/deploy-guard.test.ts`、`infra/test/nd-setup.test.ts`、`infra/test/settings-file.test.ts`、`infra/test/naming.test.ts`、`infra/test/pipeline-stack.test.ts`、`apps/web/src/users-client.ts`（削除）、`apps/web/src/app/boot.ts`、`apps/web/src/app/session-client.ts`（新設）、`apps/web/src/app/signout.ts`（新設）、`apps/web/src/app/link-flow.ts`（新設）、`apps/web/src/app/invitation-link.ts`（新設）、`apps/web/src/offline/signout-flag.ts`（新設）、`apps/web/src/offline/unlink-outcome.ts`（新設）、`apps/web/src/app/compose.ts`、`apps/web/src/app/App.tsx`、`apps/web/src/auth.ts`、`apps/web/src/offline/login-store.ts`、`apps/web/src/screens/signin.tsx`、`apps/web/src/screens/me.tsx`、`apps/web/src/screens/team.tsx`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/users-client.test.ts`（削除）、`apps/web/test/boot.test.ts`、`apps/web/test/me-screen.test.tsx`、`apps/web/test/team-screen.test.tsx`、`apps/web/test/offline/login-store.test.ts`、`apps/web/test/session-client.test.ts`（新設）、`apps/web/test/signout.test.ts`（新設）、`apps/web/test/link-flow.test.ts`（新設）、`apps/web/test/invitation-link.test.ts`（新設）、`apps/web/test/offline/signout-flag.test.ts`（新設）、`apps/web/test/offline/unlink-outcome.test.ts`（新設） |

画面のサインアウト・外しのフラグ・つなぐ流れを置く新しいファイルの名前は、詳細設計書が決め、上の「触るファイル」へ足してある。

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| GitHub のサインインを仲介する OIDC の IdP の受け持ちを決める（#86）。決まるまで、この課題の GitHub の受け入れ条件（2・52・55）を Google の部分と分けて閉じるか | C1 / C2 | 仲介は GitHub の client secret と ID token の署名鍵を持ち、誰がサインインできるかを決める認証の部品を新しく足す。C1（秘密に触れる）と C2（認証を変える）に当たるため、利用者が決める |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| Google の `email_verified` の写し | 利用者プールの Google の IdP の属性の対応に `email_verified` を足したとき、真が利用者プールの属性に入ること。検証環境へ反映した後に、`AdminGetUser` の結果で確かめる。入らなければ、招待の照合（決定 2）は検証済みのログインを 1 つも見つけられない |
| 属性の書き換えの時機 | 利用者プールが、Google でサインインし直すたびに `email`・`email_verified` を書き換えること（STD5・STD6）。検証環境で、Google 側のメールアドレスを変えてサインインし直し、`AdminGetUser` の結果で確かめる。書き換わらなければ、招待の照合（決定 2）は古い値で行われるので、Google を `INVITATION_EMAIL_IDPS` から外し、招待を受けられないようにする |
| `identities` 属性の形 | 利用者プールの利用者の `identities` の IdP の名前と利用者の ID が、Google で設計の想定（IdP の名前を `google` へ当てる）と同じこと。検証環境で確かめる |
| 反映の検査の読み取りの権限 | パイプラインのスタックの反映のロールが `db-users` を数えられること。反映前の検査が通ることを、検証環境で確かめる |
| GitHub の仲介の IdP | 仲介を置いた後の、`prompt` の効き方・メールアドレスの検証済みの値・主体の写し方。#86 の結論の後に、仲介の候補で確かめる |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 利用者プールが IdP に求める条件と、GitHub が出す認証の情報が、F1 の GitHub の可否を決める |
| 主要な製品 | 調べる | 招きの期限と相手の照合は、開発チームが使う主要な製品の運用と比べて決める |
| ライブラリとサービス | 調べる | Cognito の管理の呼び出しを自前で書くか、公式の SDK を使うかを決める |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | Cognito の OIDC の IdP の条件 | IdP は `client_secret_post` を受け、ID token を HMAC・ECDSA・RSA で署名し、`jwks_uri` で `kid` を公開する。端点は HTTPS で 1 MB 以下 | GitHub が条件を満たすかの照合に使った | https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-idp.html （2026-12-01） |
| STD2 | Cognito の OIDC の認証の流れ | 利用者プールは認可コードを ID token と access token に交換し、`jwks_uri` の鍵で署名を検証し、access token で `userInfo` を呼んで属性を写す | IdP が ID token と `userInfo` を出すことが前提と読む。`identities` 属性の出所 | https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-flow.html （2026-12-01） |
| STD3 | GitHub の認証の発見の文書 | 「GitHub は OAuth の流れで OpenID Connect を実装しておらず、利用者にもアプリにも ID token を出さない」。公開の文書は MCP のクライアント向けで、公開プレビュー | 決定 7 の根拠。GitHub を Cognito の IdP として直に受けられない | https://docs.github.com/en/apps/github-authentication-discovery-endpoints （2026-12-01） |
| STD4 | GitHub の OIDC の発見の文書の中身 | `claims_supported` は `sub`・`aud`・`exp`・`nbf`・`iat`・`iss`・`act` で `email` を含まず、`userinfo_endpoint` が無い。`scopes_supported` は `openid`・`offline_access` | STD3 を実際の応答で照らした。メールアドレスを返せず、`userInfo` も無い | https://github.com/login/oauth/.well-known/openid-configuration （2026-12-01） |
| STD5 | Cognito の IdP の属性の対応 | 連携した IdP でサインインするたびに、対応づけた利用者プールの属性を IdP が返した値で書き換える。IdP が属性を返さなかったときは前の値を残す。サインインし直していないセッションでも、利用者プールは最後に保存した値を返す | 決定 2。利用者プールの値は、IdP が今回返したことを証明しない。受ける直前のサインインと、属性を必ず返す IdP に限って照合する | https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-specifying-attribute-mapping.html （2026-12-03） |
| STD6 | Google の OpenID Connect | `email` の scope を求めると、ID token に `email` と `email_verified` の claim を入れる | 決定 2。Google は照合に使える IdP（`INVITATION_EMAIL_IDPS`）に入れる | https://developers.google.com/identity/openid-connect/openid-connect （2026-12-03） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | GitHub の組織への招待 | 招待は 7 日で切れる。メールアドレスで招いたとき、受けられるのは、そのメールアドレスが受ける人の個人アカウントの検証済みメールアドレスと一致するときだけ。期限切れは再送か取り消し | 決定 2 の期限 7 日と、検証済みのメールアドレスの一致に倣う | https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization （2026-12-01） |
| PRD2 | Slack のワークスペースへの招待 | 招待は送ってから 30 日有効。オーナーと管理者が再送できる | 30 日は採らず、7 日にする（決定 2） | https://slack.com/help/articles/201330256-Invite-new-members-to-your-workspace （2026-12-01） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | `@aws-sdk/client-cognito-identity-provider` | 3.1183.0（リポジトリの SDK の系列に合わせて 3.1170.0 で固定する） | Apache-2.0 | 2026-12-01 | 無し | 満たす（3 つの管理の呼び出しを持つ） | https://registry.npmjs.org/@aws-sdk/client-cognito-identity-provider （2026-12-01） |
| LIB2 | `aws-jwt-verify` | 5.2.1（既に依存） | Apache-2.0 | 2026-06-05 | 無し | 満たす（人の token と、つなぐログインの token の検証に使う） | https://registry.npmjs.org/aws-jwt-verify （2026-12-01） |
| LIB3 | `oidc-client-ts` | 3.5.0（既に依存） | Apache-2.0 | 2026-03-13 | 無し | 満たす（認可コードと PKCE の画面側） | https://registry.npmjs.org/oidc-client-ts （2026-12-01） |

### 確かめられなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| GitHub の仲介の IdP の候補（自前の OIDC の端点・既存の部品） | 試していない | 仲介の形は #86 の対象で、この設計の範囲に入れていない |
| `identities` 属性の実際の形 | 試していない | 実際の利用者プールが要り、CI は資格情報を持たない（未確認のまま残ること） |

調べた量: 候補 11 件（標準・仕様 6・製品 2・ライブラリ 3）。
