# セッションの取り消しの行: サインアウトの送り直しが、受け付ける間ずっと 1 回目の取り消しの時刻を返す（#108）

これまでの設計では、取り消しの行を残す長さ（31 日）が、サインアウトが期限切れの token を受け付ける猶予（30 日）を数えておらず、送り直しの猶予の内に行が消えて別の取り消しの時刻を返し得た。また、長さの計算に使う access token の寿命（15 分）を、スタックのアプリのクライアントは指定していなかった。この設計では、行を残す長さを、refresh token の寿命・access token の寿命・猶予の和に余裕の 1 日を足した 61 日 15 分にする。2 つの寿命はスキーマの正本の定数にし、スタックのすべてのアプリのクライアントがその定数で寿命を指定し、スタックのテストが合成の結果で一致を検査する。採らなかった案は「決定の記録」に、調べた仕様は末尾の「外部の調査」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-108-requirements.md](./issue-108-requirements.md)。要求の正）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまでの設計では、サインインの直後に取り消したセッションの行は、サインインから約 31 日で消えるのに対し、サインアウトの送り直しを受け付ける期間は、サインインから約 60 日 15 分まで続いた。

```mermaid
graph TD
    A["0 日: サインインして すぐサインアウト<br/>取り消しの時刻 T1 で行を書く"] --> B["31 日: 行が消える<br/>**まだ送り直しを受け付ける**"]
    B --> C["31 日から 60 日 15 分:<br/>サインアウトの後に取り直した token で送り直し"]
    C --> D["新しい行を書く<br/>**1 回目と違う時刻 T2 を返す**"]
```

設計に要る今の構造は次のとおりである。

| 観点 | これまでの構造 |
| --- | --- |
| 行を残す長さ | `SESSION_REVOKED_KEEP_MS`。31 日。取り消しの時刻から数えた。設計の文書にだけあり、コードには無かった |
| 送り直しを受け付ける長さ | `SESSION_DELETE_EXPIRED_GRACE_MS`。30 日。送った access token の期限から数えた（[`packages/core/src/auth/authenticate.ts`](../packages/core/src/auth/authenticate.ts)） |
| 長さの決め方 | 行を残す長さは「refresh token の寿命と access token の寿命の和より長く」だけで決め、猶予を数えなかった（[データの文書のセッションの取り消しの行](../docs/design/data.md#セッションの取り消しの行)） |
| 最後の access token の期限 | Cognito の refresh token の取り消しが失敗すると、取り消した後も access token が出る。最後の期限は取り消しの時刻でなく、サインインから最大で 30 日 15 分後になる |
| アプリのクライアントの寿命 | 全体の設計の文は refresh token 30 日・access token 15 分とする。スタックの画面のアプリのクライアント（[`infra/lib/app-stack.ts`](../infra/lib/app-stack.ts) の `WebClient`）は寿命を指定せず、CDK の既定（refresh token 30 日・access token 60 分）になっていた（STD3）。設計が足すと決めている CLI のアプリのクライアント（[プラットフォームの文書の資源ごとの形](../docs/design/platform.md#資源ごとの形)）は「寿命も画面と同じ」とだけ書き、値を持たなかった |

## 文脈と制約

- アプリのクライアントは refresh token のローテーション（rotation）を使わず、refresh token の寿命をサインインから数える（要求仕様書の前提 1）
- Cognito の refresh token の寿命は 60 分から 10 年、access token の寿命は 5 分から 1 日の範囲で、access token は refresh token より長くできない（STD1・STD3）。この設計の値（30 日・15 分）はこの範囲に入る
- DynamoDB の TTL は、期限より後、数日以内に行を削除する（STD2）。TTL は行を期限より早く消さないため、行を残す長さの下限だけを設計し、削除の遅れは上限として使わない。認証は行があれば `expire_at` によらず断つ（今のとおり）
- スタック（`infra/`）はスキーマの正本（`@nd-factory/contracts`）に依存し、横断の部品（`@nd-factory/core`）には依存しない。core もスキーマの正本に依存する
- 取り消しの行の書き込み（`sessions.delete` のハンドラー）は [#4](https://github.com/devbasex/nd-factory/issues/4) が実装する。この設計は、行を残す長さ、寿命の定数と置き場所、スタックの寿命の指定と検査、文書と単体テストの観点を決める
- API の形と応答は変えない
- この設計では、寿命の設定を変える課題が入ったときに、定数を変えれば行を残す長さとスタックの指定が一緒に変わるようにする

## 解き方の全体像

この設計に沿って実装を終えると、取り消しの行は、そのセッションから出た最後の access token の期限に猶予を足した時刻より前に消えず、送り直しは常に 1 回目の取り消しの時刻を返す。この設計では、長さの計算に使う寿命と、スタックが指定する寿命を同じ定数から作り、合成の結果で一致を検査する。

```mermaid
graph TD
    T["スキーマの正本の定数<br/>refresh 30 日 access 15 分"] --> K["行を残す長さ<br/>寿命 + 猶予 30 日 + 余裕 1 日<br/>61 日 15 分"]
    T --> S["スタックのすべての<br/>アプリのクライアントの寿命"]
    S --> V["スタックのテスト<br/>合成の結果と定数を比べる"]
```

この設計では、次のようにする。

- `REFRESH_TOKEN_LIFETIME_MS`（30 日）と `ACCESS_TOKEN_LIFETIME_MS`（15 分）をスキーマの正本（`packages/contracts`）に置く。スタックと core の両方がここから読む
- 行を残す長さ `SESSION_REVOKED_KEEP_MS` を、2 つの寿命・猶予・余裕の 4 つの定数の和（5,271,300,000 ミリ秒。61 日 15 分）にする。数え始めは取り消しの時刻のままである
- スタックの画面のアプリのクライアントが、2 つの定数で refresh token と access token の寿命を指定する。CLI のアプリのクライアントを足す課題も同じ定数で指定する
- スタックのテストが、合成した結果のすべてのアプリのクライアント（`AWS::Cognito::UserPoolClient`）について、寿命を単位で換算して 2 つの定数と同じであることを検査する。寿命を指定しないクライアントを足すと、このテストが落ちる
- 行を残す長さと猶予の 2 つの定数の説明（詳細設計）と、データの文書の「残す長さ」の行は、同じ関係（行を残す長さは猶予を含む）を書き、食い違わせない

## 決定の記録

### 決定 1: 送り直しの猶予の間ずっと行を残すため、行を残す長さを 3 つの長さの和に余裕を足した値にする

- 質問: 取り消しの行を、いつまで残すか。数え始めと長さを決める
- 選んだ案: 数え始めは取り消しの時刻のまま、長さは refresh token の寿命・access token の寿命・猶予・余裕（1 日）の和（61 日 15 分）にする
- 理由: そのセッションの最後の access token の期限は、サインインの時刻（取り消しの時刻以前）から数えて 30 日 15 分後が上限で、猶予はそこから 30 日である。送り直しを受け付けるのはサインインから最大 60 日 15 分までで、取り消しの時刻はサインイン以後である。そのため、取り消しの時刻から 60 日 15 分より長く残せば足りる。余裕の 1 日は、行が早く消える向きの差だけを吸収する。1 つ目は、時計のずれである。token の期限は Cognito の時計で数え、取り消しの時刻は API の関数の時計で決める。Cognito の時計が進んでいると、最後の access token の期限と猶予の終わりが、取り消しの時刻から数えた長さより後に来る。2 つ目は、`exp` が秒に丸められる差である。どちらも秒の単位で、1 日はそれより十分に大きい。余裕の大きさは外部の根拠が無く、設計の選択である
- 採らなかった案: サインインの時刻（`auth_time`）から数え、行を残す長さを 60 日 15 分に余裕を足した長さにする。行が残る時刻は、選んだ案より短くできる（取り消しがサインインより遅いほど早く消える）。採らない理由は 2 つある。1 つ目に、`auth_time` は Cognito が token に書く値で、取り消しの行を書く API の時計で決めた時刻ではないため、2 つの時計のずれを別に吸収する必要がある。2 つ目に、`sessions.delete` のハンドラーが token の `auth_time` を行へ渡す経路が増える。行の数と読む回数はどちらの案でも同じで、採るか採らないかの判断には効かない
- 採らなかった案: 猶予を 1 日以下に縮めて 31 日のままにする（猶予は、refresh token を取り直せない端末が、期限切れの token でも取り消しの行を書けるようにするための長さである。縮めると 401 になる範囲が広がり、API の観測できる振る舞いが変わる）
- 代償: 取り消しの行が今の設計の約 2 倍の長さ残る。行の数は変わらず、読むのはセッションごとに 1 行のままである
- 根拠: Value 10「正しいデータ構造から作る」・Value 17「目先の手間より、長く良い形を選ぶ」（MVV バージョン 5）。STD1・STD2

### 決定 2: 寿命を 1 か所で持つため、2 つの寿命をスキーマの正本の定数にし、行を残す長さとスタックの指定の両方をそこから作る

- 質問: token の寿命を、どこに、どの形で持つか
- 選んだ案: `REFRESH_TOKEN_LIFETIME_MS` と `ACCESS_TOKEN_LIFETIME_MS` を `packages/contracts` に置く。core は 2 つと猶予と余裕（`SESSION_REVOKED_KEEP_MARGIN_MS`。1 日）の和で `SESSION_REVOKED_KEEP_MS` を作り、スタックは同じ 2 つでアプリのクライアントの寿命を指定する
- 理由: スタックは core に依存しないため、両方が読めるのはスキーマの正本である。同じ定数から作れば、寿命を変えたときに行を残す長さだけが古いまま残ることが無い
- 採らなかった案: 61 日の数の値を書く（寿命や猶予を変えたとき、行を残す長さだけが古いまま残る。同じ値を 2 か所に持つ）
- 採らなかった案: 寿命を core に置き、スタックには別に数を書く（スタックの値と core の値が別々に動き、一致はテストでしか守れない）
- 代償: スキーマの正本に、API の形でない定数が 2 つ増える
- 根拠: Value 13「重複と冗長を作らない」（MVV バージョン 5）

### 決定 3: 実際の寿命が計算の寿命より長くならないよう、スタックが寿命を指定し、合成の結果で全クライアントを検査する

- 質問: アプリのクライアントの実際の寿命と、計算に使う寿命の一致を、何で守るか
- 選んだ案: スタックの画面のアプリのクライアントが 2 つの定数で寿命を指定する。スタックのテストは、合成した結果のすべての `AWS::Cognito::UserPoolClient` の寿命を単位で換算して定数と比べる。CLI のアプリのクライアントを足すときも、このテストが同じく検査する
- 理由: CDK の既定の access token の寿命は 60 分で、指定しなければ計算の 15 分より長くなる（STD3）。クライアントを名前で選ばずに全件を検査すれば、後から足すクライアントも漏れない
- 採らなかった案: 計算の寿命を CDK の既定（60 分）に合わせ、スタックは指定しない（既定の値は CDK の版で変わり得て、リポジトリのどこにも値が残らない。全体の設計の 15 分も直す必要がある）
- 採らなかった案: 設置の後に AWS の実際のクライアントを読んで検査する（CI は AWS の資格情報を持たない。合成の結果で足りる）
- 代償: スタックのテストに検査が 1 つ増える。画面のアプリのクライアントの access token の寿命が 60 分から 15 分になり、画面は今より 4 倍の頻度で token を取り直す
- 作り方: ライブラリやサービスを使う
- 比べた候補: STD1 / STD3
- 根拠: Value 13（MVV バージョン 5）。STD3

## 影響と危険

- **働く範囲**: このリポジトリだけ。利用先のリポジトリでは働かない
- **プロジェクトごとに違うもの**: 無し。長さと寿命は定数で、設定では受けない
- **当たるモード**: `standard`

| 壊れうる箇所 | 扱い |
| --- | --- |
| 公開インタフェース | 変わらない |
| データ | 取り消しの行の `expire_at` が約 2 倍先になる。行の形と列は変わらない。実装の前で、移行する既存の行は無い |
| 画面の token の取り直し | access token の寿命が 15 分になり、画面の取り直しが増える。取り直しは今の画面の手順のまま行う |
| スタックの反映 | 画面のアプリのクライアントの寿命の指定は、利用者プールのクライアントの更新で反映され、作り直しにならない（CloudFormation の `AccessTokenValidity` と `RefreshTokenValidity` の更新は中断を伴わない。STD4）。反映の後に出た token から新しい寿命になる |
| 退行 | 猶予を過ぎた token のサインアウトは、今のとおり 401 `unauthorized`。取り消しの行があるセッションのサインアウト以外の操作は、今のとおり 401 `session_ended` |
| 全体の設計の文書 | データの文書の「残す長さ」の行、詳細設計の定数の表の `SESSION_DELETE_EXPIRED_GRACE_MS` と `SESSION_REVOKED_KEEP_MS` の行、プラットフォームの文書の画面と CLI のアプリのクライアントの行（寿命を定数で指定する）を同じ変更で直す |
| 同じファイルを触る別の変更 | 触るファイルのうち `packages/core/src/auth/authenticate.ts`・`packages/core/test/auth.test.ts` は、同じ時期に設計した 3 つの課題（#106・#107・#158）とは重ならない。`infra/lib/app-stack.ts`（#106 が API の関数のタイムアウトを定数から読む形に変える）と `docs/design/data.md`・`docs/design/detail.md` は重なるため、実装は 1 本ずつ順に進む |

## テスト設計

この課題で実装するのは定数・スタックの指定・文書で、取り消しの行を書く `sessions.delete` のハンドラーは #4 が実装する。そのため、この課題のテストは定数の値と合成の結果を確かめ、行の `expire_at` を確かめるテストは #4 が持つ。「担当」の列は、どの課題の実装の Pull Request がそのテストを書くかを表す。

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか | 担当 |
| --- | --- | --- | --- |
| 条件 1 | サインインの時刻を T とし、取り消しの時刻も T とする（最も早い取り消し）。T に `SESSION_REVOKED_KEEP_MS` を足した時刻が、最後の access token の期限（T に 2 つの寿命を足した時刻）に猶予を足した時刻の 1 秒前より後である。定数だけで計算する | `SESSION_REVOKED_KEEP_MS` を 31 日へ戻す | #108（`packages/core/test/auth.test.ts`） |
| 条件 1 | 時計を注入し、サインインの直後に取り消したセッションで、猶予の終わりの 1 秒前に送り直すと、1 回目と同じ取り消しの時刻が返る | ハンドラーが別の長さで `expire_at` を書く | #4（`sessions.delete` のハンドラーの単体テスト） |
| 条件 2 | `SESSION_REVOKED_KEEP_MS` が、refresh token の寿命・access token の寿命・猶予の和（60 日 15 分）以上である | 和に猶予を入れない | #108（`packages/core/test/auth.test.ts`） |
| 条件 3 | 2 つの定数の説明とデータの文書の「残す長さ」の行が、行を残す長さは猶予を含むことを書く（文書のレビュー） | 文書の片方だけを直す | #108（実装の Pull Request のレビュー） |
| 条件 4 | 詳細設計の単体テストの観点に、「猶予の終わり（最後の access token の期限に猶予を足した時刻）の 1 秒前の送り直しが、1 回目と同じ取り消しの時刻を返す」が載っている | 観点を書かない | #108（実装の Pull Request のレビュー） |
| 条件 5（退行） | 猶予を過ぎた token のサインアウトが 401 `unauthorized` のまま。取り消しの行があるセッションのサインアウト以外の操作が 401 `session_ended` のまま | 行を残す長さの変更で認証の分岐が変わる | #108（`packages/core/test/auth.test.ts` の既存のテストが通り続ける） |
| 条件 6 | 合成した結果のすべての `AWS::Cognito::UserPoolClient` の access token と refresh token の寿命が、単位で換算して 2 つの定数と同じである | 画面のクライアントの寿命の指定を外す・寿命を指定しないクライアントを足す・定数と違う値を書く | #108（`infra/test/app-stack-login.test.ts`） |
| 決定 2 | `SESSION_REVOKED_KEEP_MS` が、`REFRESH_TOKEN_LIFETIME_MS`・`ACCESS_TOKEN_LIFETIME_MS`・`SESSION_DELETE_EXPIRED_GRACE_MS`・`SESSION_REVOKED_KEEP_MARGIN_MS` の和である | 61 日の数の値を書く | #108（`packages/core/test/auth.test.ts`） |
| 決定 2 | 取り消しの行の `expire_at` が、取り消しの時刻に `SESSION_REVOKED_KEEP_MS` を足した値になる | `expire_at` を別の長さで作る | #4（`sessions.delete` のハンドラーの単体テスト） |

## どこを変えるか

詳細設計は別ファイルにせず、このセクションに畳んだ（新設する関数は 0、シグネチャを変える既存の関数は 0）。

| ファイル | 変える中身 | 決定 |
| --- | --- | --- |
| `packages/contracts/src/tokens.ts` | 定数 `REFRESH_TOKEN_LIFETIME_MS`（2,592,000,000）と `ACCESS_TOKEN_LIFETIME_MS`（900,000）を置く。パッケージの公開パス `./tokens` は既にある | 2 |
| `packages/core/src/auth/authenticate.ts` | 猶予の定数 `SESSION_DELETE_EXPIRED_GRACE_MS` の隣に、`SESSION_REVOKED_KEEP_MARGIN_MS`（86,400,000）と `SESSION_REVOKED_KEEP_MS`（2 つの寿命・猶予・余裕の和。5,271,300,000）を公開の定数で置く。猶予の定数の値と認証の分岐は変えない | 1・2 |
| `packages/contracts/src/rows/users.ts` | 取り消しの行の `expire_at` のコメントに、定数の置き場所（`packages/core/src/auth/authenticate.ts`）と、長さが猶予を含むことを書く。これまでのコメントは、まだコードに無い定数を名前で指すだけだった。行の形は変えない | 1 |
| `infra/lib/app-stack.ts` | `userPool.addClient("WebClient", …)` に `accessTokenValidity: Duration.millis(ACCESS_TOKEN_LIFETIME_MS)` と `refreshTokenValidity: Duration.millis(REFRESH_TOKEN_LIFETIME_MS)` を足す。定数は `@nd-factory/contracts/tokens` から読む | 3 |
| `packages/core/test/auth.test.ts` | 「テスト設計」の表で担当の列が #108 の行のうち、定数の値と和の関係を確かめる | 1・2 |
| `infra/test/app-stack-login.test.ts` | 合成したすべての `AWS::Cognito::UserPoolClient` の 2 つの寿命を、`TokenValidityUnits` の単位で換算して定数と比べる。今のテストはクライアントのプロパティの全体を比べるため、期待値（`clientProps`）にも寿命と単位を足す | 3 |
| `docs/design/data.md`・`docs/design/detail.md`・`docs/design/platform.md` | 「影響と危険」の全体の設計の文書の行のとおり。詳細設計の単体テストの観点に、猶予の終わりの 1 秒前の送り直しが 1 回目と同じ取り消しの時刻を返すことを足す | 1〜3 |
| `issues/issue-4-requirements.md` | この文書の「設計の結果」の表の後に書いた #4 の受け入れ条件を、#4 の要求仕様書に足す | 1・2 |

## 設計の結果

#108 の実装の Pull Request は、定数とスタックの指定と、そのテストと、全体の設計の文書を実装する。取り消しの行を書く `sessions.delete` のハンドラーは #4 が実装し、行の `expire_at` を取り消しの時刻に `SESSION_REVOKED_KEEP_MS` を足した値で書く。要求仕様書の対象範囲は、この分け方に合わせて 2026-12-08 に直した。

触るファイルごとの中身は「どこを変えるか」にある。

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #108 | 実装する | — | `docs/design/data.md`、`docs/design/detail.md`、`docs/design/platform.md`、`issues/issue-4-requirements.md`、`packages/contracts/src/tokens.ts`、`packages/core/src/auth/authenticate.ts`、`packages/core/test/auth.test.ts`、`packages/contracts/src/rows/users.ts`、`infra/lib/app-stack.ts`、`infra/test/app-stack-login.test.ts` |
| #4 | 実装する（この設計に沿う部分） | — | `sessions.delete` のハンドラーとそのテスト。取り消しの行の `expire_at` を `SESSION_REVOKED_KEEP_MS` で書く。ファイルは #4 の設計で決める |

#4 の要求仕様書（`issues/issue-4-requirements.md`）には、`sessions.delete` が `expire_at` を `SESSION_REVOKED_KEEP_MS` で書くこと（「テスト設計」の表で担当の列が #4 の 2 行）を、#108 の実装の Pull Request で受け入れ条件として足す。

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | Cognito の token の寿命の既定と変えられる範囲、CDK の既定、DynamoDB の TTL の削除の遅れ、CloudFormation の更新の振る舞いが、長さと検査の形を決める |
| 主要な製品 | 調べない | 行を残す長さは、nd-factory の token の寿命と猶予の和から導く値で、ほかの製品の値を採る場面が無い |
| ライブラリとサービス | 調べない | 定数の和を作り、既に使っている CDK の項目で寿命を指定するだけで、新しいライブラリを足す場面が無い。CDK の項目は標準・仕様の STD3 で調べた |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | Amazon Cognito の refresh token | 既定では、利用者がサインインしてから 30 日で refresh token の期限が来る。期限は 60 分から 10 年の間で変えられる | refresh token の寿命を 30 日とし、定数にする（決定 1・2） | https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-refresh-token.html （2026-12-03） |
| STD2 | Amazon DynamoDB の TTL | 期限の列を持つ行を、期限の後、数日以内に自動で削除する。期限より前には消さない | 行を残す長さの下限だけを設計し、削除の遅れを長さの計算に入れない（決定 1） | https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html （2026-12-03） |
| STD3 | AWS CDK の `UserPoolClientOptions` | `accessTokenValidity` の既定は 60 分で、5 分から 1 日の範囲、refresh token の寿命より長くできない。`refreshTokenValidity` の既定は 30 日で、60 分から 10 年の範囲。`enableTokenRevocation` の既定は新しいクライアントで真 | 指定しないと access token が 60 分になるため、スタックで 15 分を指定する（決定 3） | https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_cognito.UserPoolClientOptions.html （2026-12-08） |
| STD4 | AWS CloudFormation の `AWS::Cognito::UserPoolClient` | `AccessTokenValidity` と `RefreshTokenValidity` の更新は中断を伴わない（Update requires: No interruption） | 寿命の指定を足しても、クライアントは作り直されない（「影響と危険」のスタックの反映） | https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cognito-userpoolclient.html （2026-12-08） |

調べた量: 候補 4 件・取得の試み 4 回。
