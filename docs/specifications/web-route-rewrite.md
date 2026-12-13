# 画面の配信の書き換え（画面のルートを直に開いても `index.html` を返す）

## 概要

画面の配信（CloudFront のディストリビューション）は、画面のルート（`/me`・`/p/<プロジェクト>/approvals/<承認>` など）へのリクエストを、保存先（S3）の `index.html` に書き換えて返す。共有された URL・Web Push の通知・外部の認証サービスからの戻りで画面のルートを直に開いても、Service Worker の保存の有無によらず画面が出る。

- 書き換えるのは、path の最後の `/` より後ろに `.` が無いリクエストだけである。`.` を含む path（`/config.json`・`/sw.js` など）は書き換えず、保存先に無ければ 403 のまま返す
- 画面のビルドの成果物（`/assets/*`）は別のキャッシュビヘイビアで返し、書き換えの関数を動かさない
- 403・404 を `index.html` に差し替えるエラーレスポンスは置かない
- 反映のパイプラインが使う実行のロールは、この設置の書き換えの関数だけを作成・更新・公開・削除できる

書き換えの方法と対象は [決定 141](../nd-factory/detail/app-stack.md#決めたことと理由) が正である。この文書は、その決定が今のコードとテストでどう実現されているかを書く。

## 用語

語の意味は [用語集](../glossary.md) に従う。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| 画面の配信 | 画面のファイルを配る CloudFront のディストリビューション。アプリのスタック（`infra/lib/app-stack.ts`）が作る |
| 保存先 | 画面のファイルを置く非公開の S3 のバケット。配信だけが OAC（Origin Access Control）で読む |
| 振る舞い | CloudFront のキャッシュビヘイビア。path のパターンごとに、読む保存先・HTTPS への転送・結ぶ関数を決める。パターンに当たらないリクエストは既定の振る舞いが受ける |
| 書き換えの関数 | 既定の振る舞いに viewer request（CloudFront がブラウザーからリクエストを受けた時点）で結ぶ CloudFront Function。名前は `<prefix>-<environment>-web-rewrite` |
| 最後の区切り | path の最後の `/` より後ろの文字列。`/me/` のように後ろが空なら `.` は無い |
| 実行のロール | 反映のパイプラインで、CloudFormation が資源を作るときに使うロール。許可は管理ポリシー 1 つ（上限 6,144 文字）で、アプリ専用の bootstrap のテンプレートが作る（[反映のパイプライン](../nd-factory/detail/pipeline.md)） |

## 構成要素と責務

| 要素 | 置き場 | 責務 |
| --- | --- | --- |
| 書き換えの関数のコード | `infra/lib/web-rewrite.ts` の文字列定数 `WEB_REWRITE_CODE` | CloudFront Function の `handler(event)` を ES5.1 の範囲（`var` と `function` だけ）で持つ。配信に載せるものと単体テストが評価するものは、この 1 つの文字列である |
| 配信の定義 | `infra/lib/app-stack.ts` の `AppStack.addWeb` | 保存先・OAC・書き換えの関数・ディストリビューションを作る。関数を既定の振る舞いに viewer request で結び、`/assets/*` の振る舞いを足す |
| 資源の名前 | `infra/lib/naming.ts` の `appResourceNames` の `webRewriteFunction` | 関数の名前 `<prefix>-<environment>-web-rewrite` を作る |
| 実行のロールの許可 | `infra/lib/app-bootstrap-template.ts` の `EXECUTION_ALLOW` の `AWS::CloudFront::Function` の行と、`arnShapes` の `tagged` | この設置の名前とタグを持つ関数だけを扱える許可を作る |
| スタックの決まりの検査 | `infra/test/support.ts` の `stackRuleViolations`・`distributionViolations` | 合成したテンプレートで、配信の 3 つの決まりに反する箇所を返す |
| 名前の検査 | `infra/test/support.ts` の `NAME_KEYS` | 関数の名前の頭が `<prefix>-<environment>-` であることを見る |

```mermaid
graph TD
    V["ブラウザー"] --> D["既定の振る舞い<br/>書き換えの関数あり"]
    V --> A["/assets/* の振る舞い<br/>関数なし"]
    D --> S[("保存先")]
    A --> S
    R["実行のロールの許可"] -.反映のとき.-> D
```

## 背景

画面のルートを直に開くと、保存先に同じ名前のファイルが無いため、配信が 403 を返していた。Service Worker の保存がある端末では画面が出るが、初めて開いた端末と、保存を返さずに配信へ取りに行くサインアウトの戻り先（`/signed-out`）では画面が出なかった。決定 141 は配信の側で書き換えると決めており、その実装として次の判断をした。

| 判断 | 理由 |
| --- | --- |
| 関数のコードを TypeScript の文字列定数で持ち、テストは同じ文字列を評価する | 配信に載せるコードとテストが呼ぶコードを同じにする。`.js` のファイルに分けるとコードを TypeScript だけで書く決まり（決定 140）に反し、TypeScript から変換して載せると変換の前後で文字列が変わる |
| 判定は最後の区切りの `.` の有無だけで行い、書き換え先は常に `/index.html` にする | 画面の最初のファイルは 1 つである。画面のルートの一覧を関数に持つと、画面マップと関数の 2 か所が正本になる。CloudFront Functions は保存先にファイルがあるかを引けないので、「実在するファイルを先に返す」順序を `.` の有無で近似する |
| エラーレスポンスで 403・404 を `index.html` に差し替えない | 無い設定のファイルやビルドの成果物まで HTML の 200 で返すと、配信の失敗が隠れ、Service Worker が誤った中身を保存する（決定 141） |
| 関数の許可を、既存の「タグを持つ資源にだけ許す」文に、名前で限った ARN として足す | 名前だけで限る独立の文を足すと、最長の設定で管理ポリシーの上限を超える。タグだけで限ると別の設置の名前の関数まで許す |

## 対象範囲

- 含む: 書き換えの関数、配信の振る舞いの分け方、関数の名前、実行のロールの関数の許可、配信の 3 つの決まりの検査
- 含まない: 画面の側のルートと、画面マップに無いルートを `/` へ移す処理（[画面の基盤の仕様](./screen-foundation.md)）、配信の応答のヘッダー・キャッシュの設定・独自のドメイン、本番の環境への反映

## 仕様

### 常に成り立つ条件

- 既定の振る舞いには、viewer request の書き換えの関数がちょうど 1 つ結ばれている
- `/assets/*` の振る舞いには、CloudFront Function も Lambda@Edge も結ばれていない
- 配信は 403・404 を差し替えるエラーレスポンス（`CustomErrorResponses`）を持たない
- 2 つの振る舞いは同じ保存先を同じ OAC で読み、どちらも HTTP を HTTPS へ転送する
- 関数が変えるのはリクエストの `uri` だけで、検索の値（`querystring`）・ヘッダー・リクエストの方法は渡されたまま返す。ブラウザーの URL も変わらない
- 関数の名前は `<prefix>-<environment>-` で始まり、`prefix` 20 文字・`environment` 10 文字の最長の設定でも 43 文字で、CloudFront の上限の 64 文字に収まる

### 書き換えの判定

関数は、`uri.lastIndexOf(".") < uri.lastIndexOf("/")` のときだけ `request.uri` を `/index.html` にして、同じリクエストを返す。関数は例外を投げず、`uri` の値も検査しない（`uri` は CloudFront が必ず `/` で始まる path を渡す）。

| リクエストの path | 関数 | 保存先から取るもの | 保存先に無いとき |
| --- | --- | --- | --- |
| 最後の区切りに `.` が無い（`/`・`/me`・`/me/`・`/p/a.b/approvals`・`/me/logins/return`・`/signed-out`・画面マップに無い `/foo`） | 動き、`uri` を `/index.html` にする | `/index.html` | 403 |
| 最後の区切りに `.` がある（`/config.json`・`/sw.js`・`/p/a/b.c`） | 動くが書き換えない | その path のまま | 403 |
| `/assets/` の下（`/assets/app.js`・`/assets/foo`） | 動かない | その path のまま | 403 |

- 検索の値は `uri` と別のフィールドで渡るので、`/approvals?next=a.b` のように検索の値に `.` があっても判定は変わらない
- CloudFront は書き換える前の path で振る舞いを選ぶ。そのため `/assets/*` の振る舞いは書き換えと関係なく決まる
- 画面マップに無いルートも `index.html` を返し、画面がそれを `/` へ移す
- 最後の区切りに `.` を含む画面のルートは作れない（403 になる）。画面マップのルートの最後の区切りは固定の名前か識別子で、識別子は `.` を含まない

利用者が `/me?x=y` を開いたときの流れは次のとおりである。

```mermaid
sequenceDiagram
    participant B as ブラウザー
    participant C as CloudFront
    participant F as 書き換えの関数
    participant S as 保存先
    B->>C: GET /me?x=y
    C->>F: 既定の振る舞いで viewer request
    F-->>C: uri を /index.html に変える
    C->>S: GET /index.html
    S-->>C: index.html
    C-->>B: 200（ブラウザーの URL は /me?x=y のまま）
```

### 配信の資源

`AppStack.addWeb` は、次の 4 つの資源をこの順で作る（保存先の方針を含め、合成したテンプレートでは 5 つになる）。

| 資源 | 論理 ID | 設定 |
| --- | --- | --- |
| 保存先 | `WebBucket` | 公開をすべて止め、S3 の鍵で暗号化し、HTTPS でない要求を拒む。スタックを消しても残す |
| OAC | `WebOriginAccess` | 名前は `<prefix>-<environment>-web` |
| 書き換えの関数 | `WebRewrite` | コードは `WEB_REWRITE_CODE`、実行環境は JavaScript 2.0、作成と同時に公開する |
| ディストリビューション | `WebDistribution` | `/` で返すファイルは `index.html`。価格クラスは 100。既定の振る舞いと `/assets/*` の振る舞いの 2 つを持つ |

画面のファイルの反映（`BucketDeployment`）は旧いファイルを消さず（`prune: false`）、反映の後に配信の全体を無効にする。

### 実行のロールの許可

`EXECUTION_ALLOW` の `AWS::CloudFront::Function` の行は、許可を 2 つの文に分けて置く。`allowStatements` が資源の形ごとに 1 つの文へまとめるので、どちらもディストリビューションの行と同じ文に入る。

| 文 | 操作 | 資源と条件 |
| --- | --- | --- |
| この設置のタグを付ける要求だけに許す | `CreateFunction`・`TagResource` | 資源は `*`、条件は `aws:RequestTag` がこの設置のタグ。`CreateFunction` は資源を指定できない。作成した直後の関数はまだタグを持たないので、CloudFormation が作成の後に `TagResource` でタグを付ける場合もこの文で通す |
| この設置のタグを持つ資源にだけ許す | `*Function` | 資源は `arnShapes` の `tagged`。関数は名前で限った `arn:<パーティション>:cloudfront::<アカウント>:function/<prefix>-<environment>-*`。条件は `aws:ResourceTag` がこの設置のタグ |

- 後者の文で関数の ARN に効く操作は、更新・公開・削除（`UpdateFunction`・`PublishFunction`・`DeleteFunction`）、取得（`DescribeFunction`・`GetFunction`）、試しの実行（`TestFunction`）、ディストリビューションの行の `*Resource*` によるタグの操作（`TagResource`・`UntagResource`・`ListTagsForResource`）である
- そのため、実行のロールはこの設置の関数から設置のタグを外せる。外した関数は以後この文の許可から外れ、別の設置の資源を扱えるようにはならない。ディストリビューションにも同じ範囲を許している
- `*Function` は名前が `Function` で終わるほかの操作にも当たるが、この文では効かない。`CreateFunction` と `ListDistributionsByLambdaFunction` は資源を指定できず、接続の関数（`connection-function`）の操作は資源の形が違う
- 最長の設定（`prefix` 20 文字・`environment` 10 文字・パーティション `aws-us-gov`）で、実行の管理ポリシーは 6,122 文字で、上限まで 22 文字である（2026-12-08、`1ff82f8` で `appExecutionPolicy` の出力を測った）。資源の型をさらに足すと、この余白に入らない可能性が高い。そのときはポリシーの分け方を先に決める

### スタックの決まりの検査

`stackRuleViolations` は、型が `AWS::CloudFront::Distribution` の資源の `DistributionConfig` を `distributionViolations` で見て、次の 3 つの決まりに反すれば返す。ほかの 8 つの決まりは [アプリのスタックのインフラの仕様](../nd-factory/detail/app-stack.md#スタックの決まりの検査) にある。

| 決まり | 破れとして返すもの |
| --- | --- |
| `web_rewrite_missing` | 既定の振る舞いの `FunctionAssociations` に `viewer-request` の関数が無い |
| `assets_function` | `PathPattern` が `/assets/*` の振る舞いが `FunctionAssociations` か `LambdaFunctionAssociations` を持つ |
| `error_fallback` | `CustomErrorResponses` に `ErrorCode` が 403 か 404 の行がある |

## データ・設定

新しい設定のファイルのキーは無い。関数の名前と許可の条件は、設定の `prefix` と `environment` から作る。

| 値 | 置き場 | 値 |
| --- | --- | --- |
| 関数の名前 | `appResourceNames(s).webRewriteFunction` | `<prefix>-<environment>-web-rewrite` |
| 関数のコード | `WEB_REWRITE_CODE` | 上の「書き換えの判定」の 1 関数。10 KB の上限に遠く及ばない |
| 名前の検査のキー | `NAME_KEYS` の `AWS::CloudFront::Function` | `Name` |

1 アカウントの CloudFront の関数の上限は 100 で、1 つの設置は関数を 1 つだけ使う。

## エラー処理

| 場面 | 振る舞い |
| --- | --- |
| 保存先に `index.html` が無い | 書き換えた後のリクエストに保存先が 403 を返し、配信も 403 を返す |
| `.` を含む path・`/assets/*` のファイルが保存先に無い | 403 を返す。HTML の 200 にしない |
| 関数が実行時に失敗する（上限を超えるなど） | CloudFront がそのリクエストに 503 を返す。関数の中では扱わない |
| bootstrap とパイプラインのスタックを更新する前に、関数を足す反映を流す | 反映の直前の検査が止めるか、関数を作る許可が無く CloudFormation が失敗して巻き戻す。配信は反映の前のまま残る |

## セキュリティ

- 保存先は公開せず、配信だけが OAC で読む。書き換えはこの設定を変えない
- 実行のロールが扱える関数は、名前が `<prefix>-<environment>-` で始まり、この設置のタグを持つものだけである。別の設置の名前かタグを持つ関数と、タグの無い関数の更新・公開・削除は許さない
- アプリのロールの権限の境界は、関数のために広げていない

## 運用

- 反映のパイプラインを使う設置で、実行のロールの許可を変える変更を入れるときは、アプリ専用の bootstrap の更新 → パイプラインのスタックの反映 → アプリの変更の反映、の順に行う。bootstrap の更新は持ち主の承認が要る操作である（[反映のパイプラインの「承認を受ける操作」](../nd-factory/detail/pipeline.md#承認を受ける操作)、手順は [手順書の「bootstrap を作る・版を上げる」](../operations/pipeline-approval.md#bootstrap-を作る版を上げる)）
- 設置のコマンドだけで反映する設置は、操作が変わらない
- 実際の配信の応答は CI では確かめない（CI は AWS の資格情報を持たない）。反映の後に、検証環境の配信へ `curl -i` とブラウザーで確かめる

## テスト観点

| 観点 | テスト |
| --- | --- |
| `WEB_REWRITE_CODE` を評価して得た関数に、画面のルート（`/`・`/me`・`/signin`・`/t/team_x/usage`・`/p/prj_x/approvals/apr_y`）と戻り先（`/me/logins/return`・`/signed-out`）と画面マップに無い `/foo` を渡すと、`uri` が `/index.html` になる | `infra/test/web-rewrite.test.ts` |
| `/config.json`・`/sw.js`・`/assets/app.js` は書き換えない。`.` は最後の区切りだけで判定し（`/me/` と `/p/a.b/approvals` は書き換え、`/p/a/b.c` は書き換えない）、検索の値の `.` は判定に入れない | `infra/test/web-rewrite.test.ts` |
| 書き換えた後も、検索の値・ヘッダー・リクエストの方法は渡したときと同じである | `infra/test/web-rewrite.test.ts` |
| 合成したテンプレートで、既定の振る舞いに viewer request の関数がちょうど 1 つ、`/assets/*` の振る舞いに関数が 0 個あり、2 つの振る舞いが同じ保存先を読んで HTTPS へ転送する。403・404 のエラーレスポンスが無い | `infra/test/app-stack.test.ts` |
| 配信の資源の論理 ID・並び・プロパティ（保存先の暗号化と非公開・OAC・関数の名前とコードと実行環境と自動の公開・`/` で返すファイル・`prune: false`） | `infra/test/app-stack-web.test.ts` |
| スタックの決まりの検査が、今の AppStack では 0 件で、3 つの違反を 1 つずつ入れたテンプレートでは入れた違反だけを返す | `infra/test/stack-rules.test.ts` |
| 関数の名前が `<prefix>-<environment>-` で始まり、最長の設定でも 64 文字に収まる | `infra/test/naming.test.ts` |
| 合成したスタックの資源の型が、関数を含めてすべて許可の表にある | `infra/test/app-bootstrap-template.test.ts` |
| 許可の評価で、この設置の名前とタグの関数の作成・更新・公開・削除と、作成した直後の関数への `TagResource` が許される。別の設置の名前かタグの関数とタグの無い関数には許されない。関数の行が要求のタグの文に `CreateFunction` と `TagResource` を持つ | `infra/test/app-bootstrap-template.test.ts` |
| 3 つのパーティションの最長の設定で、実行の管理ポリシーが 6,144 文字、bootstrap のテンプレートが 51,200 バイトに収まる | `infra/test/app-bootstrap-template.test.ts` |
| 検証環境の配信で、`/me/logins/return?code=x&state=y`・`/signed-out?error=login_required&state=y`・`/approvals` が `index.html` を 200 で返す。`/config.json` と `/sw.js` は HTML を返さない。`/no-such.json` と `/assets/no-such.js` は 403 を返す。Service Worker の保存が無いブラウザーで `/me` を開くと画面かサインインの画面が出る | 反映の後の手での確認（`curl -i` とブラウザー） |

## 関連リンク

- [決定 141](../nd-factory/detail/app-stack.md#決めたことと理由)・[画面の設計の画面マップ](../design/screens.md#画面マップ)
- [反映のパイプライン](../nd-factory/detail/pipeline.md)・[アプリのスタックのインフラの仕様](../nd-factory/detail/app-stack.md)・[画面の基盤の仕様](./screen-foundation.md)
- 課題: 画面のルートを直に開いても画面が出るよう、配信の側で `index.html` に書き換える（ https://github.com/devbasex/nd-factory/issues/177 ）
