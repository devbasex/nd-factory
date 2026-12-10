# 利用者とチーム: サインインし、チームを作って人を招けるようにする（#4）

これまで骨組みには、利用者の行を作る `PUT /v1/users` しか無く、サインアウト・チーム・席・招待を扱う処理が API に無かった。この設計では、操作の表にある 18 の操作の処理を `apps/api/src/modules/` に足して画面 R1（サインイン）・R9（チーム）・R14（自分の設定）をつなぎ、骨組みの経路・表・関数を設計の名前と形に置き換える。GitHub のログインを、利用者プール（Cognito）が仲介なしに直に受けられないことを、外部の調査で確かめた。そのため、この設計では、GitHub と利用者プールの間に置く仲介の IdP を決める [#86](https://github.com/devbasex/nd-factory/issues/86) まで、GitHub の IdP をスタックの合成に入れず、設定の値で後から足せる形にしておく。#86 は仲介を決めて作る課題で、この課題より先に反映し、そのときに `db-users` の表も作る。この設計はその表を使う（決定 6）。比べた案は決定の記録に、調べた標準・製品・ライブラリは末尾の外部の調査にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-4-requirements.md](./issue-4-requirements.md)。要求の正）にある。この文書は「どう作るか」と「なぜその作り方か」だけを書く。

これまで、API の起点（`api-fn`）はハンドラーの表が空で、人の token はどれも通らなかった。サインインだけは骨組みの関数（`users-api`）が `PUT /v1/users` で受け、`accounts` の表に利用者の ID と作成時刻の行を書いていた。画面 R1・R9・R14 は、#28 が作ったダミーの応答を読んでいた。

```mermaid
graph TD
    W["画面 R1・R9・R14<br/>ダミーの応答を読む"] -.-> X["18 の操作の処理<br/>この設計で足す"]
    S["骨組みの画面の利用者の表示"] --> P["PUT /v1/users<br/>users-api・accounts の表<br/>この設計で置き換える"]
    X --> A["api-fn<br/>ハンドラーの表が空<br/>この設計で埋める"]
```

設計の側で決まっていることは、要求仕様書の「今の姿」が挙げる文書（[API](../docs/design/api.md)・[データ](../docs/design/data.md)・[画面](../docs/design/screens.md)・[詳細設計](../docs/design/detail.md)・[全体の設計の決定 2](../docs/design/decisions.md)）にある。全体の設計の決定 2 は、この設計書の決定 2 とは別のものである。この設計はそれらを決め直さず、実装の形と、要求仕様書の「未決」の表がこの課題の詳細設計書（[issue-4-design-detail.md](./issue-4-design-detail.md)）へ渡した項目を決める。

## 文脈と制約

- 認証・認可・冪等キー・操作の記録・書き込みの確定は、#2 が作った `dispatch` が持つ。この設計が足すのは、操作ごとのハンドラーと、`dispatch` へ渡す行の読み出し関数だけである
- `packages/core` は `apps/*` に依らない。Cognito と DynamoDB の読み書きは、`core` が型だけを持つポートの裏に置く決まりである。この設計では、新設する `apps/api/src/modules/` がポートの中身を渡す（[詳細設計の地図](../docs/design/detail.md#地図)）
- CI は AWS の資格情報を持たない。Cognito と DynamoDB を差し替えた単体テストと合成したテンプレートのテストで確かめ、IdP との往復は検証環境へ反映した後に手で確かめる（要求の前提 4）
- 操作の入出力の形・理由のコードは `packages/contracts/` の操作の定義だけが持ち、全体の設計の文書には写さない（[API の決定 56](../docs/design/api.md#決定の記録)）
- 古い利用者の表 `accounts` は、この設計では消さない。消すのは #15 で、既存の反映の経路だけで 2 回に分けて行う
- GitHub を Cognito の IdP として直に受けられない（外部の調査の STD3・STD4）。要求仕様書の前提 1（直に受けられる）はこの時点で外れている。前提 1 は、外れたとき課題を止めて持ち主に戻すと定めており、この設計は Google の部分だけを進め、GitHub の部分は持ち主が決める（「人へ残す判断」）。受け入れ条件 2・52・55 の GitHub の部分は #86 の結論まで満たせない。条件 47 は外部の調査で確かめ、結論を決定 7 に書いた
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
- この設計では、招待は 7 日で切れ、相手が結んだログインの検証済みメールアドレスと一致する人だけが受けられる。席の役割の変更と席の削除は、チームの行の `version` を条件にして同時の変更を 1 つずつにそろえ、最後の持ち主を残す（決定 2・3）
- この設計では、反映は、`db-teams`・`db-audit`・`db-idempotency` の表と `api-fn` を足し（`db-users` は先に反映する #86 が作った表を使う。決定 6）、古い表の定義を残したまま関数からの参照だけを外す。GitHub の IdP と R1 の GitHub の選択肢は設定の値が揃ったときだけ出す（決定 6・7）

## 構成要素

| 要素 | 責務 |
| --- | --- |
| 利用者のモジュール（`apps/api/src/modules/users/`。新設） | `sessions.*`・`users.*`・`login_links.create`・`logins.*` のハンドラー。初回・付け替え（Cognito の利用者が作り直された後に、同じ IdP のアカウントで入り直したとき、新しい Cognito の `sub` を既存の利用者へ結び直す処理）・つなぐ・外すの書き込みの組み立て。認証へ渡す行の読み出し関数（利用者・Cognito の主体の対応の行・セッションの取り消しの行・利用者プールの読み出し） |
| チームのモジュール（`apps/api/src/modules/teams/`。新設） | `teams.*`・`seats.*`・`invitations.*` のハンドラー。認可へ渡す席の読み出し関数（`seatsOf`） |
| Cognito の管理ポート（`core` の `AuthDeps` に型、`apps/api` に中身） | `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` を 1 つの型にまとめ、テストで差し替える（決定 4） |
| `verifyLoginToLink`（`packages/core/src/auth/`） | `logins.create` の交換で、つなぐログインの token を照合し、つなぐ主体を返す（[詳細設計の認証](../docs/design/detail.md#認証)） |
| 操作の定義（`packages/contracts/`） | 18 操作の入出力・理由のコード・見本。骨組みの `users-api.ts` を削除する |
| アプリのスタック（`infra/lib/app-stack.ts`） | `db-teams`・`db-audit`・`db-idempotency`・`api-fn`・18 の経路（`db-users` は #86 が作った表をそのまま使う）。HTTP API の JWT オーソライザーを外す。Cognito の管理の権限。古い表の定義の保持 |
| 反映の検査（`infra/lib/deploy-guard.ts`） | 既にある `db-users` を作り直す反映（表の論理 ID の変更など）の前に、利用者の行を失わないよう、`db-users` に IdP の主体の一意の行（1 つの IdP のアカウントを 1 人の利用者にだけ結ぶ行）が 0 行であることを確かめる。1 行でもあれば実際の利用者がいるので、作り直しを止める（決定 6） |
| 画面の利用者の部分（`apps/web/src/`） | 起動の順（サインイン → `sessions.create` → ログインの控え）・R1・R9・R14・サインアウト・外しのフラグ・つなぐ流れ（決定 8・9） |

18 の操作の経路は、`routes.json` から作る既存の部品（`infra/lib/api-routes.ts`）でつなぎ、手で書かない。呼べるのは人の利用者（`user`）の token だけである。

## データ構造

行の形・鍵・書き込みは [データの文書](../docs/design/data.md) が決めており、この設計はデータの文書が決めた鍵と書き込みを変えない。この設計では、データの文書に無い項目を 4 つ足す。DynamoDB の列 3 つ（ログインの組に 2 つ、招待に 1 つ）は、操作の定義と同じ `packages/contracts/src/rows/` に置き、端末の IndexedDB の項目 1 つ（`form_version`）は画面が持つ。

| 行 | 足す項目 | 意味 |
| --- | --- | --- |
| ログインの組（`USER#<利用者>` / `LOGIN#<IdP>#<主体>`） | `account_label`（文字列、1〜254 字、小文字へそろえたメールアドレス）・`email_verified`（真偽） | 結ぶときに利用者プールの属性 `email`・`email_verified` から写す。`users.get` の `logins[].account_label` と、招待の照合が読む。メールアドレスを返さない IdP では、`account_label` の列を持たない |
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

`logins.delete` の Cognito の呼び出し 3 回と確定のトランザクションの順は、[データの文書](../docs/design/data.md#cognito-の主体の対応の行) の「ログインを外す」の行のとおりで、この設計は変えない。

## 状態遷移

外しのフラグ（今のログインを外す途中の記録）の `unlink_reason` と再開の分かれを、1 つの表で決める。表で使う語は次のとおりである。

- 「フラグの段」: 途中の記録の進み具合。「外しを送った」「セッションを確かめる」と、サインアウトのフラグの「証の準備」がある。「証の準備」は、サインアウトの証（`sessions.delete` に送る access token を、再読み込みをまたいで失わないよう IndexedDB へ置いたもの）を用意する段である。段の名と証の中身は[画面の文書](../docs/design/screens.md#サインアウトで消す)が決める
- 「外しを送った」: 外しの操作を送った後で、結果を確かめていない段
- 「セッションを確かめる」: 外しを送り直さず、`users.get` で今のセッションが続いているかを確かめる段
- 「照合」: 再起動の後に、外しの結果を確かめる動き。外しの途中のフラグに残した同じ冪等キーとアイテムに `result_only: true` を足して `logins.delete` を送る、結果の照会（[API の文書の冪等キー](../docs/design/api.md#冪等キー)）である。401 `unauthorized`・409 `in_progress`・429・503・通信の失敗を受けて、段が「外しを送った」のまま送り直す `logins.delete` も照合に含める。下の表は、段が「外しを送った」の間に受けた `logins.delete` の応答ごとに当てる。当てる応答は、利用者が外しを押したときの最初の送信（`result_only` なし）の応答、再起動の後の照合の応答、送り直しの応答の 3 つである。401 `unauthorized` と一時の失敗の行は段を変えないので、送り直しで返った次の応答にも表を当てる。このため、`unlink_reason` と段は、最初の送信・照合・送り直しを通して最初に受けたアイテムの結果（成功か、アイテムのエラー）か 401 `session_ended` で決まる。token と利用者プールの突き合わせ（`sessions.create` の検証）とは別の動きである

この設計では、`logins.delete` を `result_only` なしで送るのは、利用者が外しを押したときの最初の送信の 1 回だけにする。再開の後の照合と、409 `in_progress`・429・503・通信の失敗の後の試し直しは、すべて `result_only: true` を付けて送る。結果の照会は、冪等キーの保持期限（24 時間）の前に届いても後に届いても、API が連携の解除を実行しない。このため画面は、送り直してよいかを時刻で判定しない。始めてからの経過を見る 23 時間の判定、`users.get` の `Date` の読み取り、判定のための始めた時刻の保存は持たない（[#4 の要求仕様書](issue-4-requirements.md)の条件 70）。照合と各応答の後の手順の細部は、[画面の文書](../docs/design/screens.md#サインアウトで消す) の「サインアウトで消す」の節の「今のログインの連携を解除した後」が決め、この表はその分岐と一致させる。

[画面の文書](../docs/design/screens.md#サインアウトで消す) の「サインアウトで消す」の節にある (1)〜(4) の文（(2')・(2'') を含む）は、1 つずつ実装の分岐にする。

「`unlink_result`」は、再開の後に 401 `session_ended` を受けたときの、外しの結果を表す画面の状態の値である。外しの確定（成功）を受けていれば「外した」とする。そうでなく、理由のコードがあれば、外しは確定していないので「外れなかった」とする。どちらでもなければ、確定したか分からないので「確認できず」とする。

| 段が「外しを送った」の間に受けた `logins.delete` の応答（最初の送信・照合・送り直し） | フラグの段 | `unlink_reason` | 再開の後に 401 `session_ended` を受けたときの `unlink_result` | 再起動の後の最初の動き |
| --- | --- | --- | --- | --- |
| 409 `state_mismatch`・409 `version_mismatch`・409 `login_delete_in_progress`・最後のログインの 409・404 | 「セッションを確かめる」 | 応答の理由のコード | 外れなかった | `logins.delete` を送らず、`users.get` で存続を確かめる |
| 409 `result_unknown` | 「セッションを確かめる」 | 持たない | 確認できず | `logins.delete` を送らず、`users.get` で存続を確かめる。存続していれば、一覧を読み直して「ログインの連携を解除できたかを確認できませんでした」の案内を出す |
| 422 `idempotency_key_reused` | 「セッションを確かめる」 | 持たない | 確認できず | `logins.delete` を送らず、`users.get` で存続を確かめる |
| 成功（外しの確定） | サインアウトのフラグ（段は「証の準備」）へ置き換える | 持たない | 外した。同じ行で、`api_revoke`（API の側でセッションを取り消したかの確認。画面の文書が決める）は「確定」 | 照合を送り直さず、サインアウトの手順へ移る |
| 401 `session_ended` | サインアウトのフラグ（段は「証の準備」）へ置き換える | 持たない | 確認できず（`api_revoke` は「確定」） | 照合を送り直さず、サインアウトの手順へ移る |
| 401 `unauthorized` | 「外しを送った」のまま | 持たない | 確認できず | 次の token の候補（画面の文書の「サインアウトの証」と同じ順で得る、同じセッションの別の token）で照合を続ける。候補を使い切ったらサインアウトへ移る |
| 409 `in_progress`・429・503・通信の失敗 | 「外しを送った」のまま | 持たない | 確認できず | 照合から続ける。間を空けて、同じ冪等キーとアイテムに `result_only: true` を付けて送り直す。時刻の判定はしない |

理由のコードと段は、同じ書き込みでフラグへ書く。再開の後に 401 `session_ended` を受けたときの `unlink_result` は、表の列のとおり、成功を受けていれば「外した」、理由のコードがあれば「外れなかった」、どちらでもなければ「確認できず」である。理由があるときは、フラグの理由を画面の告知へ渡す。理由を決める関数は、`logins.delete` の応答を受ける 1 か所だけにする（決定 9）。段が「外しを送った」の間に受けた `logins.delete` の応答は、最初の送信の応答、照合の応答、送り直しの応答のどれも、すべてこの関数に渡す。

## 決定の記録

### 決定 1: 初回の手数を 1 つに抑えつつ全体の設計を動かさないため、個人で使う人のチームは利用者が作成ダイアログで作る

- **質問**: 個人で使う人の 1 人のチームを、初めてのサインインの中で作るか、利用者の操作で作るか
- **選んだ案**: チームを作る操作は `teams.create` だけにする。サインインの後に席を持つチームが 0 件なら、画面が R9 の作成ダイアログを開き、名前の初期値を利用者の言語で入れる。利用者は確かめて 1 回押す。初回に増える手数は 1 つである
- 採らなかった案: 初めてのサインインのトランザクションでチームと席も書く（全体の設計が決めた書き込みの組を変える。サーバーには言語ごとの名前を作る材料が無く、固定の名前を保存することになる）
- 採らなかった案: `teams.list` が空のとき API が作る（読む操作が書き込みを起こす。`human_only` の `teams.create` を通らない作り方が増える）
- **代償**: 新しい利用者は、チームを作るまで 1 手待たされる。ダイアログを閉じた利用者は、チームの無い画面を見る
- 根拠: Value 1 / Value 9 / Value 5（MVV バージョン 4）

### 決定 2: 席の追加はチームのデータを見られる人を増やす判断なので、受けられる人を狭めるため、招待は 7 日で切れ、結んだログインの検証済みメールアドレスが招いた相手と一致する人だけが受けられる

- **質問**: 招きの期限の長さと、受ける人が招待の相手に当たるかの照合を、どう決めるか
- **選んだ案**: 期限は作ってから 7 日（定数 `INVITATION_TTL_MS`）にする。受ける人の利用者が結んでいるログインのうち、`email_verified` が真のものの `account_label` が、招待の `email` と一致すれば受ける（小文字へそろえて比べる）。一致しなければ、招待が無いときと同じ 404 `not_found` を返し、席も作らず、招待も変えない。期限を過ぎた招待は、使わずに取り下げて作り直す
- 採らなかった案: 30 日にする（席の追加は見える範囲を広げる判断で、放置された招待の有効な期間を短くしたい。再送は作り直しで足りる）
- 採らなかった案: 招待のリンクを知る人なら誰でも受ける（Value 9 に反する。要求の条件 30 が禁じている）
- 採らなかった案: 受ける時に利用者プールからメールアドレスを読む（受ける操作が外の系に依存し、`users.get` と値の出所が 2 つになる）
- **代償**: ログインを結んだ後に IdP 側でメールアドレスを変えた人は、結んだ時の値で照合される。メールアドレスを返さない IdP のアカウントでは、受けられない
- 作り方: 自前で作る
- 比べた候補: PRD1 / PRD2
- 根拠: Value 9 / P2（MVV バージョン 4）。PRD1

### 決定 3: 最後の持ち主を残すため、席の役割の変更と席の削除は、チームの行の `version` が変わっていないことを条件にして 1 件ずつ処理し、対象の席と、残る持ち主 1 人の席の `version` も条件に入れる

- **質問**: 同時に 2 人の持ち主が互いをメンバーにしたり外したりしても、持ち主が 0 人にならないようにするには、どうするか
- **選んだ案**: `seats.update`・`seats.delete` は、次の順で処理する
  1. チームの行とチームの席を強い整合で読む。持ち主の人数を判定する前に、読んだ対象の席の `version` を、アイテム（操作の入力の 1 件分）に載った席の `version`（画面が直前に読んだ値）と照合する。違えば、人数を判定せずに 409 `version_mismatch` を返す。一致したときだけ人数を判定し、席を変えた後に持ち主が 0 人になるなら、409 `last_owner` を返す。この順では、`version_mismatch` を `last_owner` より先に返す。これは [api.md の「持ち主を 0 人にしない」](../docs/design/api.md)に書いた判定の順に合わせたもので、この順の理由は [最後の持ち主の失敗の理由の確定仕様](../docs/specifications/team-last-owner.md)の「背景」にある
  2. 0 人にならないなら、次の 3 つを 1 つのトランザクションで書く
     - 席の行の更新（または削除）。対象の席の行は、アイテムに載った席の `version` と一致することを条件にする
     - チームの行の `version` を 1 上げる更新。チームの行は、手順 1 で読んだ `version` のままであることを条件にする
     - 残る持ち主 1 人の席（以下「残る持ち主の席」）の行が、手順 1 で読んだ `version` のままで、役割が持ち主であることの確認（書き換えはしない）。残る持ち主の席は、対象の席を除いた持ち主の席から 1 つだけ選ぶ。リクエストした人の席が対象でなければ、その席を選ぶ（席の操作は人だけが呼べ、呼ぶ人は持ち主なので、この席は持ち主の席である）。リクエストした人が自分の席を変える・外すときは、ほかの持ち主の席のうち利用者の ID が最も小さい席を選ぶ

     新しい役割を持ち主にする `seats.update` では、3 つ目の確認を入れず、席の行とチームの行の 2 つだけを書く。対象の席そのものが持ち主として書き込まれ、確定した後の持ち主になるためである。この場合は、持ち主が 1 人だけのチームで、その人が自分の席へ役割 `owner` を送る要求のように、対象を除くと持ち主の席が残らなくても確定する。もとからメンバーの席を持ち主にする要求も、同じ扱いにする

     確かめる席を 1 つに絞るのは、トランザクションの件数を持ち主の人数によらず一定にするためである。DynamoDB の 1 つのトランザクションは 100 件まで（`packages/core/src/conditional-write.ts` の `TRANSACT_MAX_ITEMS`）で、持ち主の席をすべて確かめると、件数は持ち主の人数に 5 を足した数になり、持ち主が 96 人以上のチームで書き込みが拒まれる。持ち主の数に上限は無く、招待を持ち主として受ければ増える。この方式の件数は、上の 3 件に、`dispatch` が足す 4 件（操作の記録、冪等キー、リクエスト元の照合 2 件）を加えた 7 件で、チームの人数によらない。新しい役割を持ち主にする `seats.update` は、残る持ち主の席の確認が無いので 6 件である。1 つに絞っても持ち主は 0 人にならない。持ち主を減らす書き込み（`seats.update`・`seats.delete`）はどれもチームの行の `version` を条件にして上げるので、同じチームでは 1 つずつしか確定しない。そのうえで、確定の時点で残る持ち主の席が持ち主のままであることを条件にするので、確定した後に少なくともその 1 人が残る
  3. 書き込みの条件のどれかが外れて、トランザクションが書かれなかったときの扱いは次のとおりである
     - 対象の席の `version` が外れたときは、ほかの条件が外れたかどうかにかかわらず、呼び直さず 409 `version_mismatch` を返す
     - 対象の席の条件は通り、チームの行の `version` か、残る持ち主の席の確認が外れたときだけ、`dispatch`（操作ごとのハンドラーを呼ぶ共通の処理）がハンドラーを呼び直す（[この課題の詳細設計](issue-4-design-detail.md) の異常系の表と同じ）
  4. 呼び直したハンドラーは、チームの行と席を強い整合で読み直す。読み直した値で、手順 1 と同じく対象の席の `version` の照合を先に行い、その後に持ち主の人数を判定し直す。書くときは、読み直したチームの行の `version` を条件にする。アイテムに載った席の `version` は読み直さず、そのまま条件に使う。そのため、呼び直しの間に対象の席が変わっていれば、その席の `version` が外れて 409 `version_mismatch` を返す
  5. 呼び直しの回数と、使い切ったときの結果は、ほかの操作と同じ `dispatch` の決まりに従う（[全体の詳細設計の処理の手順](../docs/design/detail.md#処理の手順)）。`dispatch` がハンドラーを呼び直して書き込みを組み直すのは、書き込み 1 回分（1 つのトランザクション）につき `DISPATCH_REBUILD_LIMIT` 回（3 回）までである。使い切れば、リクエスト全体が 503 `unavailable` になる。席の変更のためだけに、別の回数や別の応答は設けない

  招待を受けて席を足す書き込みは、チームの行の `version` を上げない。席を足しても持ち主は減らず、持ち主が 0 人になるかの判定は壊れないためである
- 採らなかった案: チームの行に持ち主の数の列を持つ（同じ事実を 2 か所に持つことになる。Value 10）
- 採らなかった案: 席の行だけを条件にする（2 人が互いを外すと、どちらの確認も通って持ち主が 0 人になる）
- 採らなかった案: ほかの持ち主の席をすべて確かめる（トランザクションの件数が持ち主の人数とともに増え、持ち主が 96 人以上になると 100 件の上限を越えて、席の変更と削除ができなくなる。外したい利用者のアクセスを取り消せない）
- **代償**: チームの名前の変更と席の変更が同時に走ると、後の方が呼び直しになる。席の変更のたびにチームの席をすべて読むので、席の数が多いチームほど 1 回の読みで読む量が増える
- 根拠: Value 9 / Value 10（MVV バージョン 4）。Value 9 と Value 10 は、このリポジトリの判断の基準（`.ndf/mvv.md`）の項目である。Value 9 は、プロジェクトを割り当てたチームの人にだけ見せることを求める。Value 10 は同じ事実を 2 か所に持たないことを求めており、この決定は持ち主の数を列に持たず、席から数える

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
- **選んだ案**: 上の表の 5 つ（`last_login`・`last_owner`・`invitation_accepted`・`invitation_withdrawn`・`invitation_expired`）にする。コードはスキーマの正本の操作ごとの一覧に書き、画面の翻訳ファイルにコードごとの文を書く
- 採らなかった案: 招待の 3 状態を 1 つのコード（`invitation_closed`）にまとめる（受けた人には「すでに参加済み」、期限切れには「作り直してもらう」と、次にすることが違う）
- **代償**: 翻訳のキーが 5 つ増える
- 根拠: Value 1 / Value 5（MVV バージョン 4）

### 決定 6: 利用者の行を失う反映を止められるよう、新しい表と関数を足して古い表の定義を残し、既にある `db-users` を作り直す反映の前に、`db-users` に IdP の主体の一意の行（利用者がいる印）が無いことを確かめる

- **質問**: 骨組みの表・関数・経路を、1 つの Pull Request でどう置き換え、利用者の行の作り直しをどう守るか
- **選んだ案**: 新しい表 `db-users`・`db-teams`・`db-audit`・`db-idempotency` は、既存の表の部品（`ServiceTable`）で、古い表と別の論理 ID で持つ。この課題が足すのは `db-teams`・`db-audit`・`db-idempotency` の 3 つである。`db-users` は、先に反映する [#86](https://github.com/devbasex/nd-factory/issues/86)（GitHub のサインイン）が構成の ID `DbUsers` で作り、#4 はその定義をそのまま使って作り足さない（2026-12-03 追記）。古い `accounts` の表の定義（同じ論理 ID・同じ名前・残す設定）は残し、関数の環境変数と権限からだけ外す。関数は `api-fn` へ置き換え、経路は 18 の経路にして HTTP API の JWT オーソライザーを外す。反映の検査（`deploy-guard`）は、次の 4 点で決める
  - 検査を走らせる条件: 反映が既にある `db-users` を作り直す（置き換える・消す）こと。経路の有無では決めない。`db-users` を作り直さない通常の反映では走らせない
  - 検査の内容: `db-users` のうち、IdP の主体の一意の行（1 つの IdP のアカウントを 1 人の利用者にだけ結ぶ行）の件数を数え、1 行でもあれば反映を止める。この行は利用者が初めてサインインしたときに、利用者・ログインの組・対応の行と一緒に書かれるので、実際の利用者の行が 1 人でもいれば 1 行以上になる。ほかの種類の行は数えない
  - 表が無いとき: 0 行として通す。0 行なら失う行が無いので、作り直してよい
  - 検査の権限と本文: 検査が読む権限は、パイプラインのスタックの反映のロールに足す。Pull Request の本文に「利用者の行は次のサインインで作り直す」「移行の手順」を書く
- 採らなかった案: 古い行を新しい表へ移す（今の行は ID と作成時刻だけで、IdP の主体の一意の行を作る材料が無い）
- 採らなかった案: `accounts` の表を同じ論理 ID のまま改名する（CloudFormation が古い表を管理の外へ外し、後で消すのに反映の経路の外の操作が要る。P1）
- **代償**: 既にサインインしている利用者は、反映の後に 1 回サインインし直す。利用者の行の作成時刻は作り直した時刻になる。反映の検査の権限を足すため、パイプラインのスタックの反映が先に要る
- 根拠: Value 7 / P1（MVV バージョン 4）

### 決定 7: GitHub を直に受けられない前提を受けつつ #4 の残りを進めるため、サインインの手段の IdP を設定の値で足せる形にし、GitHub の合成と R1 の選択肢は仲介が決まるまで出さない

- **質問**: GitHub を Cognito の IdP として直に受けられないとき、F1 の GitHub の部分を、どう扱うか
- **選んだ案**: `idp` の値（`google`・`github`）と、利用者プールの `identities` から IdP の名前を引く対応は、今の形のまま持つ。画面の設定の値（`config.json`）に、サインインに出す IdP の一覧（`idps`）を足し、R1 はその一覧だけを選択肢にする。Google だけを合成し、GitHub の IdP と選択肢は、仲介の IdP が決まって設定の値が揃ったときに足す。仲介の形と、受け入れ条件 2・52・55 の扱いは、人へ残す判断の表にある
- 採らなかった案: GitHub の選択肢を出して失敗させる（サインインの画面から通らない選択肢が見える）
- 採らなかった案: この課題で仲介の IdP を自前で作る（仲介は署名鍵と GitHub の client secret を持つ認証の部品で、全体の設計を直す Pull Request が先に要る。#86）
- **代償**: 仲介が決まるまで、GitHub でのサインインとログインのつなぎは使えない。Google のログインを 1 つだけ結んだ利用者は、GitHub を結べないので、2 つ目のログインを足せない
- 根拠: Value 9 / Value 15（MVV バージョン 4）。STD3・STD4

### 決定 8: 前のバージョンの画面が残した控えで進めないよう、サインインの確定の後にだけ控えを置き、古い控えは読まずに消す

- **質問**: `sessions.create` の前に token を端末へ置くか、前のバージョンの画面の控えをどう扱うか
- **選んだ案**: IdP から戻った token はメモリだけに置き、`sessions.create` が成功した後に、ログインの控え（IndexedDB。形の版を持つ）を置く。起動のとき、骨組みの `sessionStorage` の控えと、形の版が今と違う IndexedDB の控えは、読まずに消して IdP のサインインへ戻す。骨組みの `fetchSelf` と `sessionStorage` の読み書きは残さない
- 採らなかった案: 古い控えの token を使って `sessions.create` を送る（利用者プールの利用者はあっても、対応の行が無く、`sessions.create` の照合で外れる）
- **代償**: 反映の後に 1 回、サインインの画面へ戻される
- 根拠: Value 3 / Value 7（MVV バージョン 4）

### 決定 9: ログインを外す操作が途中で止まったときの理由を 1 か所で決めるため、外しの応答から理由を導く関数を 1 つにし、再開は途中の記録（フラグ）の進み具合だけで分ける

- **質問**: ログインをつなぐ流れと外す流れを決めた設計 PR #84 の確認の指摘 2 件（`unlink_reason` を持つ条件、タブを閉じた後の再開）を、実装でどう守るか
- **選んだ案**: 段が「外しを送った」の間に受けた `logins.delete` の応答（最初の送信、再起動の後の照合、送り直しのどれの応答も）から、フラグの段と `unlink_reason` を返す純粋な関数を 1 つ作り、「状態遷移」の表を単体テストの表にする。再開の動きは、フラグの段だけで決める。段が「セッションを確かめる」（状態遷移の表の 1〜3 行目）なら `users.get` から続け、それ以外は照合から続ける（送り直しはすべて `result_only: true` を付けた結果の照会にし、時刻で送るかを判定しない）
- 採らなかった案: 応答の種類ごとに画面の分岐へ理由の書き込みを散らす（理由を持つ条件が 2 か所以上に分かれ、#84 の指摘が再発する）
- **代償**: フラグの書き込みと段の更新を、必ず 1 回の書き込みにする制約が実装に残る
- 根拠: Value 14 / Value 11（MVV バージョン 4）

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
| #86 が決まらず、GitHub の受け入れ条件が残る | 人へ残す判断の表にある。#86 の設計の案（#86 の決定 8）は、#86 の実装をこの課題の実装より先に反映し、この課題は Google と GitHub の両方で条件 2・52・55 を満たして閉じるとしている。#86 が決まるまでは、Google だけで他の条件を満たす |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1・3・5 | 初回は 4 行が 1 回で書かれ、同じ人の 2 回目と冪等キーの送り直しは行を増やさず同じ結果を返す | 一意の行を条件付きで書かない・冪等キーを区切らないと落ちる |
| 4・50 | 5 分を過ぎた token・利用者の無い token・別の `sub` は同じ 401 `unauthorized` | 理由ごとに応答を変えると落ちる |
| 6・7 | `sessions.delete` の確定と再送、期限から 30 日の内外 | 猶予を外す・取り消しの行を書かないと落ちる |
| 8・43 | `v1/users` の当たりが操作の表の 2 経路だけ。`users-api` が合成に無い | 経路を 1 つ残すと落ちる |
| 9・11・12・13 | つなぐ流れの外れは 409 `link_invalid`、メール無しは `account_unidentifiable`、確定の送り直しで 1 件だけ増える | 流れの照合を省く・流れを 1 回で使い切らないと落ちる |
| 10・I16 | 別の利用者に結ばれたログインのつなぎは 409 `already_linked` で一意の行が 1 件のまま | 一意の行を 2 つ書けるようにすると落ちる |
| 14〜18 | 外すと 3 行が消え `login_count` が減る。最後の 1 つは 409 `last_login`。並んだ 2 つの外しでも 1 つ残る。Cognito の失敗は 503 で行が変わらない。付け替えで戻る | 確定を組み直さない・Cognito を外した後に失敗を握りつぶすと落ちる |
| 19・20・21・70 | 「状態遷移」の表の行ごとに、フラグの段と `unlink_reason` と再開の動き、告知の文。送り直しがすべて `result_only: true` を持つ | 422・409 `result_unknown` で理由を持つ・再開で `logins.delete` を送り直す・送り直しに `result_only` が無いと落ちる |
| 22〜24 | `users.update` の値の検証と `version` の増え方。33 字・空の時刻帯・IANA でない値は `item_invalid`。古い `version` は 409 | 検証を緩める・`version` を上げないと落ちる |
| 25・26・I15 | 時刻帯の無い日時を拒む。保存と応答が末尾 `Z`。R14 で時刻帯を変えると表示が変わる | 通るようにすると落ちる |
| 27〜29 | チームの作成と持ち主の席、`teams.update`・`invitations.create` の役割の確認 | メンバーに許すと落ちる |
| 30・31・32・決定 2 | 招待の相手だけが受ける。メールの照合は小文字でそろえ、検証済みのログインだけを見る。7 日の境と、受け済み・取り下げ済み・期限切れの 409 | リンクだけで席が作れる・期限の境が違うと落ちる |
| 33・34・35・決定 3 | 最後の持ち主の 409 `last_owner`。2 人が同時に互いを外しても 1 人が残る。席を持たない人は 404 | 席の行だけを条件にすると落ちる |
| 決定 3 | 持ち主が 100 人のチームで、別の人の席と自分の席のどちらでも、持ち主の降格と削除が確定する。トランザクションは 7 件で、100 件の上限に収まる | ほかの持ち主の席をすべて確かめると落ちる |
| 決定 3 | 持ち主が 1 人だけのチームで、その人が自分の席へ役割 `owner` を送る `seats.update` が確定し、トランザクションは 6 件である。メンバーの席を持ち主にする要求も 6 件で確定する | 対象以外の持ち主の席を必ず確かめると落ちる |
| 36 | 委任の token は 6 つのチーム・席の操作と 5 つのサインインの操作を拒まれる | 人だけの印を外すと落ちる |
| 37・38・I14 | 18 の操作が正本・経路・MCP のツール・画面にそろう。画面だけの操作を足すと検査が落ちる | 経路か画面の呼び出しを 1 つ抜くと落ちる |
| 39・40・41・44 | R1 は `sessions.create` の後に進む。R9 と R14 は API の応答を表示し、メンバーには操作を出さない。古い控えは読まずに消す | ダミーのデータを読む・古い控えを使うと落ちる |
| 42・45・46 | 合成の差分に古い表を消す行が無く、`db-users` の論理 ID が古い `accounts` の表の論理 ID と別である。条件 42 の `db-users` は #86 が作った表で、この課題の差分では足さない（決定 6）。既にある `db-users` を作り直す反映の検査が、行があれば止まり、読めなければ止まる | 古い表の論理 ID を変える・検査を通すと落ちる |
| 49・50 | 18 操作が 1 件ずつ記録を残し、token・メールアドレス・`sub` が記録とログに出ない。合成の出力に実在の値が無い | 値を 1 つでも出すと落ちる |
| 47 | 外部の調査（STD3・STD4）で確かめ済み。結論は決定 7 | — |
| 2・52・55 | #86 の結論の後に、検証環境で手で確かめる。条件 52〜55 は、実際の Google と GitHub のアカウントで手で確かめる | — |
| 51 | 既存の単体テストと e2e | — |

## 設計の結果

詳細設計書は [issue-4-design-detail.md](./issue-4-design-detail.md)（新設する関数が 2 つ以上あるため、別ファイルにする）。

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #4 | 実装する | — | `packages/contracts/src/operations/users.ts`、`packages/contracts/src/operations/teams.ts`、`packages/contracts/src/rows/users.ts`、`packages/contracts/src/rows/teams.ts`、`packages/contracts/src/web-config.ts`、`packages/contracts/src/users-api.ts`（削除）、`packages/contracts/generated/routes.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/mcp-tools.json`、`packages/contracts/generated/pending.json`、`packages/contracts/generated/input-fields.md`、`packages/contracts/test/user-operations.test.ts`、`packages/contracts/test/rows.test.ts`、`packages/contracts/test/web-config.test.ts`、`packages/contracts/test/users-api.test.ts`（削除）、`packages/core/src/auth/authenticate.ts`、`packages/core/src/auth/verify-login-link.ts`（新設）、`packages/core/test/auth.test.ts`、`packages/core/test/verify-login-link.test.ts`（新設）、`apps/api/src/entries/api-fn.ts`、`apps/api/src/modules/users/`（新設）、`apps/api/src/modules/teams/`（新設）、`apps/api/src/users-handler.ts`（削除）、`apps/api/src/user-store.ts`（削除）、`apps/api/package.json`、`apps/api/test/api-fn.test.ts`、`apps/api/test/modules/users.test.ts`（新設）、`apps/api/test/modules/teams.test.ts`（新設）、`apps/api/test/users-handler.test.ts`（削除）、`apps/api/test/user-store.test.ts`（削除）、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/lib/deploy-guard.ts`、`infra/lib/assembly-check.ts`、`infra/lib/pipeline-stack.ts`、`infra/test/app-stack.test.ts`、`infra/test/app-stack-login.test.ts`、`infra/test/deploy-guard.test.ts`、`infra/test/assembly-check.test.ts`、`infra/test/naming.test.ts`、`infra/test/pipeline-stack.test.ts`、`apps/web/src/users-client.ts`（削除）、`apps/web/src/app/boot.ts`、`apps/web/src/app/session-client.ts`（新設）、`apps/web/src/app/signout.ts`（新設）、`apps/web/src/app/link-flow.ts`（新設）、`apps/web/src/offline/signout-flag.ts`（新設）、`apps/web/src/offline/unlink-outcome.ts`（新設）、`apps/web/src/app/compose.ts`、`apps/web/src/app/App.tsx`、`apps/web/src/auth.ts`、`apps/web/src/offline/login-store.ts`、`apps/web/src/screens/signin.tsx`、`apps/web/src/screens/me.tsx`、`apps/web/src/screens/team.tsx`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/test/users-client.test.ts`（削除）、`apps/web/test/boot.test.ts`、`apps/web/test/me-screen.test.tsx`、`apps/web/test/team-screen.test.tsx`、`apps/web/test/offline/login-store.test.ts`、`apps/web/test/session-client.test.ts`（新設）、`apps/web/test/signout.test.ts`（新設）、`apps/web/test/link-flow.test.ts`（新設）、`apps/web/test/offline/signout-flag.test.ts`（新設）、`apps/web/test/offline/unlink-outcome.test.ts`（新設） |

画面のサインアウト・外しのフラグ・つなぐ流れを置く新しいファイルの名前は、詳細設計書が決め、上の「触るファイル」へ足してある。

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| GitHub のサインインを仲介する OIDC の IdP の受け持ちを決める（#86）。決まるまで、この課題の GitHub の受け入れ条件（2・52・55）を Google の部分と分けて閉じるか（#86 の設計の案の決定 8 は、分けずに、#86 の実装を先に反映して閉じるとしている。#86 の設計承認ゲートで決まる） | C1 / C2 | 仲介は GitHub の client secret と ID token の署名鍵を持ち、誰がサインインできるかを決める認証の部品を新しく足す。C1（秘密に触れる）と C2（認証を変える）に当たるため、利用者が決める |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| Google の `email_verified` の写し | 利用者プールの Google の IdP の属性の対応に `email_verified` を足したとき、真が利用者プールの属性に入ること。検証環境へ反映した後に、`AdminGetUser` の結果で確かめる。入らなければ、招待の照合（決定 2）は検証済みのログインを 1 つも見つけられない |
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

調べた量: 候補 9 件（標準・仕様 4・製品 2・ライブラリ 3）。
