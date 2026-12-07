# 画面の配信: 画面のルートを直に開いても画面が出るよう、配信の側で index.html に書き換える（#177）

画面のルート（`/me` など）を URL で直に開くと、保存先に同じ名前のファイルが無いため、配信が 403 を返していた（[要求仕様書](./issue-177-requirements.md)）。この設計では、承認済みの決定 141 に沿って、配信の既定の振る舞いに CloudFront Function を結び、path の最後の区切りに `.` が無いリクエストを `/index.html` に書き換える。画面のビルドの成果物は別の振る舞いに分けて関数を結ばず、反映のパイプラインが使う実行のロールの許可に関数の分を足す。比べた事例とサービスは末尾の「外部の調査」に、採らなかった案は「決定の記録」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は [要求仕様書](./issue-177-requirements.md) にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまで、画面の配信（CloudFront のディストリビューション）は、既定の振る舞いを 1 つだけ持っていた。リクエストの path をそのまま画面の保存先（S3）のキーとして引き、`/` だけを既定のルートオブジェクトとして `index.html` に解決していた。`/me` のように保存先にキーが無い path は 403 になっていた。原因は 1 つで、配信が「保存先に無い path を画面の最初のファイルに解決する仕組み」を持たないことである。この設計が扱う課題は #177 の 1 件だけで、ほかの課題と 1 本の設計にまとめていない。

下の図は、変更の位置を示す。新設と変更は括弧で添えた。

```mermaid
graph TD
    V["ブラウザー"] --> B1["既定の振る舞い<br/>（変更: 関数を結ぶ）"]
    V --> B2["assets の振る舞い<br/>（新設）"]
    B1 --> F["書き換えの関数<br/>（新設）"]
    F --> S[("画面の保存先")]
    B2 --> S
    R["実行のロールの許可<br/>（変更: 関数を足す）"] -.反映のとき.-> F
```

## 文脈と制約

- 書き換えの方法・対象・置かない設定（403・404 を `index.html` に差し替えるエラーレスポンス）は、承認済みの決定 141（[プラットフォームの文書](../docs/design/platform.md)）が決めている。この設計は決定 141 を変えず、実装の形だけを決める
- 関数が `uri` を書き換えても、CloudFront が選ぶ振る舞いと送り先は変わらない。選ぶのは書き換え前の path である（STD1）。そのため `/assets/*` の振る舞いは、書き換えと関係なく決まる
- 検索の値（`?` より後ろ）は `uri` と別のフィールド（`querystring`）で渡る（STD1）。`uri` だけを変えれば、検索の値はそのまま画面へ届く
- 関数の名前は 1〜64 文字の英数字・ハイフン・アンダースコアである（STD3）。設定の `prefix` は 20 文字、`environment` は 10 文字までである（[設定の形](../packages/contracts/src/settings.ts)）。関数のコードは 10 KB 以内、1 アカウントに 100 関数までである（STD5）
- コードは TypeScript だけで書く（決定 140、[言語と書き方の決まり](../docs/design/platform.md#言語と書き方の決まり)）。関数が動く実行環境は JavaScript で、ES5.1 と ES6〜12 の一部を使える（STD2）
- 反映のパイプラインが使う実行のロール（CloudFormation が資源を作るときに使うロール。以下、実行のロール）の許可は管理ポリシー 1 つで、上限は 6,144 文字である。最長の設定は、`prefix` 20 文字・`environment` 10 文字・パーティション `aws-us-gov` である。この設定で今は 5,972 文字になり、残りは 172 文字しかない（`2d385b7` で `appExecutionPolicy` の出力を実測。2026-12-02）。bootstrap のテンプレートは同じ設定で約 30.9 KB で、上限の 51,200 バイトに余裕がある
- 画面のビルドの成果物は `/assets/` の下に出る（Vite の既定の出力先。[vite.config.ts](../apps/web/vite.config.ts) は変えていない）
- CI は AWS の資格情報を持たない（[AGENTS.md](../AGENTS.md)）。実機の応答は、検証環境へ反映した後に手で見る

## 解き方の全体像

```mermaid
graph TD
    V["ブラウザー"] --> D["既定の振る舞い<br/>関数あり"]
    V --> A["assets の振る舞い<br/>関数なし"]
    D --> S[("画面の保存先")]
    A --> S
```

- この設計では、path の最後の区切りに `.` が無いリクエストを、配信が `/index.html` の中身（200）で返す。`.` を含む path（`/config.json` など）は書き換えず、保存先に無ければ 403 のまま返す
- この設計では、書き換えの関数のコードを `infra/lib/web-rewrite.ts` の文字列定数に 1 か所だけ置く。配信への結び付けとテストが、同じ文字列を使う
- この設計では、画面のビルドの成果物を `/assets/*` の振る舞いに分け、関数を動かさない。403・404 を `index.html` に差し替える設定は置かない
- この設計では、実行のロールが、名前が `<prefix>-<environment>-` で始まり設置のタグを持つ関数だけを作成・更新・公開・削除できるようにする

## 構成要素

| 要素 | 責務 |
| --- | --- |
| 書き換えの関数のコード（新設 `infra/lib/web-rewrite.ts`） | CloudFront Function に載せるコードを、文字列定数 `WEB_REWRITE_CODE` で持つ。リクエストの `uri` の最後の `/` より後ろに `.` が無ければ `uri` を `/index.html` にして、同じリクエストを返す。ES5.1 の範囲で書く |
| 配信の定義（変更 `infra/lib/app-stack.ts`） | これまでは既定の振る舞いだけを持っていた。この設計では、関数（実行環境 JS 2.0・作成と同時に公開）を作って既定の振る舞いに viewer request で結び、`/assets/*` の振る舞いを足す。`/assets/*` は既定の振る舞いと同じ保存先（同じ OAC）を指し、HTTP を HTTPS へ転送し、関数を結ばない。`defaultRootObject`・OAC・エラーレスポンスは今のまま（エラーレスポンスは置かない） |
| 資源の名前（変更 `infra/lib/naming.ts`） | 関数の名前 `<prefix>-<environment>-web-rewrite` を、アプリのスタックの資源の名前の一覧に 1 行足す（最長でも 43 文字） |
| 実行のロールの許可（変更 `infra/lib/app-bootstrap-template.ts`） | 資源の型 `AWS::CloudFront::Function` を許可の表に足す。作成とタグ付け（`CreateFunction`・`TagResource`）は、「この設置のタグを付ける要求だけに許す」既存の文へ足す。更新・公開・取得・削除は、「この設置のタグを持つ資源にだけ許す」既存の文へ足す。後者の文には、許可の表のディストリビューションの行が足したタグの操作も入る。後者には、名前で限った関数の ARN（`function/<prefix>-<environment>-*`）を加える（決定 3） |
| スタックの決まりの検査（変更 `infra/test/support.ts`） | これまでの 8 つの決まりに、配信の 3 つの違反（既定の振る舞いに書き換える関数が無い・`/assets/*` の振る舞いに関数がある・403 か 404 を差し替えるエラーレスポンスがある）を見つける決まりを足し、11 にする |
| 名前の検査（変更 `infra/test/support.ts`） | 名前を持つ資源の一覧に関数の型を足し、名前の頭が `<prefix>-<environment>-` であることを検査する |

## 入出力のコントラクト

変わる約束は、画面の配信の URL に対する応答である。API・設定のファイルの形・設置のコマンドは変わらない（[要求仕様書の「影響」](./issue-177-requirements.md)）。仕様記述の形式で書く API は無いので、この設計の後の応答を表で示す。

| リクエストの path | 関数 | 保存先から取るもの | 保存先に無いとき |
| --- | --- | --- | --- |
| 最後の区切りに `.` が無い（`/`・`/me`・`/me/`・`/p/prj_x/approvals/apr_y`・`/p/a.b/approvals`・`/me/logins/return`・`/signed-out`・`/foo`） | 動く。`uri` を `/index.html` にする | `/index.html` | `index.html` が無ければ 403 |
| 最後の区切りに `.` がある（`/config.json`・`/sw.js`・`/p/a/b.c`） | 動くが書き換えない | その path のまま | 403 |
| `/assets/` の下（`/assets/app.js`・`/assets/foo`） | 動かない | その path のまま | 403 |

- 検索の値・ヘッダー・リクエストの方法は変えない。ブラウザーの URL も変わらず、画面が path と検索の値を読む
- これまで 200 だった path（`/` と保存先にあるファイル）の応答は変わらない。互換性は保つ
- 検査は、関数の単体テストと、合成したテンプレートのテストで行う（「テスト設計」）

## 処理の流れ

利用者が `/me?x=y` を開いたときの、実行時の流れである。`.` を含む path は関数を通っても書き換わらず、`/assets/*` は関数を通らない。資源の名前・実行のロールの許可・2 つの検査は、反映と検査のときに働く要素なので、この図には描かない。

```mermaid
sequenceDiagram
    participant B as ブラウザー
    participant C as CloudFront
    participant F as 書き換えの関数
    participant S as 画面の保存先
    B->>C: GET /me?x=y
    C->>F: 既定の振る舞いで viewer request
    F-->>C: uri を /index.html に変える
    C->>S: GET /index.html
    S-->>C: index.html
    C-->>B: 200（ブラウザーの URL は /me?x=y のまま）
```

## 非機能の実現方式

要求仕様書の「非機能の条件」の 3 行に対する実現方式である。

| 大項目 | 要求の条件 | 実現方式 | 確かめ方 |
| --- | --- | --- | --- |
| 性能・拡張性 | 関数を動かすのは既定の振る舞いだけで、画面のビルドの成果物の取得では動かさない。毎月 200 万回の無料の呼び出しを超えた分は 100 万回あたり 0.10 ドルの費用になる（プラットフォームの文書の決定 141 と、同じ文書で CloudFront Functions の料金を調べた LIB94） | `/assets/*` を別の振る舞いに分け、関数を結ばない | 受け入れ条件 9 の合成したテンプレートのテスト |
| 移行性 | 反映のパイプラインを使う設置は、アプリ専用の bootstrap の更新 → パイプラインのスタックの反映 → この変更の反映の順に行う。順を守らないと反映が失敗し、画面の配信は反映の前のまま残る | 実装の Pull Request の「移行の手順」に順と手順書へのリンクを書く。検証環境では、`develop` へのマージの前に、持ち主の承認を受けた更新が済んでいることを見る | 要求仕様書の「手動確認（マージ前）」 |
| セキュリティ | 画面の保存先は公開しない。実行のロールに足す権限は、この設置の書き換えの関数を扱う操作だけにする。アプリのロールの権限の境界は広げない | 保存先と OAC の設定は変えない。許可は名前とタグの両方で関数を限る。アプリのロールの権限の境界（permissions boundary）の定義は触らない | 受け入れ条件 14・16〜18 のテスト |

## 決定の記録

### 決定 1: 載せるコードとテストが呼ぶコードを同じものにするため、関数のコードを TypeScript の文字列定数で持つ

- **質問**: 関数のコードを、どの形で持てば、配信に載せるものと単体テストが呼ぶものが同じだと言えるか
- **選んだ案**: この設計では、`infra/lib/web-rewrite.ts` が ES5.1 の範囲で書いた関数のコードを文字列定数 `WEB_REWRITE_CODE` で持つ。配信の定義はこの定数をインラインのコードとして載せ、テストは同じ定数を評価して関数を取り出し、直に呼ぶ。実行環境は JS 2.0 を明示する。ES5.1 の範囲のコードは、1.0 と 2.0 のどちらでも同じ結果になる
- 採らなかった案: `.js` のファイルに分けて載せる（決定 140 の「コードは TypeScript だけ」に反し、型検査と lint の外に新しい種類のファイルが増える）
- 採らなかった案: TypeScript の関数を書き、文字列に変換して載せる（Node の型除去と vitest の変換で、変換後の文字列が変わる。載せるコードとテストが呼ぶコードが同じだと言えない）
- 採らなかった案: esbuild でバンドルして載せる（数行の関数のために、ビルドのステップと生成物が増える）
- **代償**: 文字列の中は、型検査と lint が働かない。単体テストと、ES5.1 の範囲で書く約束（定数の直上のコメントに残す）で補う
- MVV との関係: 関数のコードを 1 か所に置き、載せる側とテストがそれを参照する（Value 13「重複と冗長を作らない」）。変更のたびに自動のテストで関数を確かめる（Value 14「モダンな開発の手順で品質を確かめる」）
- 根拠: Value 13 / Value 14（MVV バージョン 4）

### 決定 2: 画面マップのコピーを関数に持たないため、`.` の位置だけで判定する短い関数を自前で書く

- **質問**: 書き換える path を、どの規則と部品で判定するか
- **選んだ案**: この設計では、`uri` の最後の `/` より後ろに `.` が無いとき（`uri.lastIndexOf(".") < uri.lastIndexOf("/")`）に書き換える関数を、自前で書く。関数は `uri` を `/index.html` にして、同じリクエストを返す。書き換え先は常に `/index.html` である。画面のルートの一覧は持たない
- 採らなかった案: AWS の公式サンプルをそのまま使う（`.` が無い path の後ろに `/index.html` を足す形で、サブフォルダごとにファイルを持つ静的サイト向けである。画面の最初のファイルは 1 つなので、書き換え先が合わない。PRD1）
- 採らなかった案: 画面のルートの一覧を関数に書く（画面マップと関数の 2 か所が正本になる。決定 141 が退けている）
- 採らなかった案: 保存先に実在するファイルかを関数で引く（CloudFront Functions は保存先を引けない。PRD2・PRD3 が持つ「実在するファイルを先に返す」順序を、`.` の有無で近似する）
- **代償**: 最後の区切りに `.` を含む画面のルートは作れない（403 になる）。画面マップのルートの最後の区切りは、固定の名前か識別子である。識別子は `.` を含まない（例: プロジェクトの識別子は `prj_` と UUIDv7 の形。[形の定義](../packages/contracts/src/db-prep.ts)）
- 作り方: 自前で作る・標準に倣う
- 比べた候補: STD1 / STD2 / PRD1 / PRD2 / PRD3
- MVV との関係: 画面のどのルートも配信から直に開ける（Value 1「操作を速く分かりやすく」・Value 3「どこでも、つながらなくても使える」）。画面マップのルートの一覧を関数に写さない（Value 13「重複と冗長を作らない」）
- 根拠: Value 1 / Value 3 / Value 13（MVV バージョン 4）

### 決定 3: 実行のロールの許可を管理ポリシーの上限に収めるため、関数の許可を既存のタグで限る文に、名前で限った ARN を足す

- **質問**: 関数の許可を、実行のロールのどの文に、どの条件で置くか
- **選んだ案**: この設計では、許可の表に `AWS::CloudFront::Function` を足し、関数の作成とタグ付けの許可と、作った後の操作の許可を、次の 2 つの既存の文に分けて置く。名前とタグの両方が合うときだけ許す。最長の設定で 6,108 文字になる
  - **作成とタグ付け**: `CreateFunction` と `TagResource` を、ディストリビューションの作成と同じ「この設置のタグを付ける要求だけに許す」文へ足す。この文の条件は `aws:RequestTag`、資源は `*` である。`CreateFunction` は資源を指定できず、条件に `aws:RequestTag` を使える（STD4）。STD4 の操作と権限の対応では、`CreateFunction` には `TagResource` の権限も要る。CloudFormation が作成の後に別の要求（`TagResource`）でタグを付ける場合も、作成した直後の関数にはまだタグが無いので、「この設置のタグを持つ資源にだけ許す」文では拒まれる。そのため `TagResource` も要求のタグで許す文に置き、どちらの経路でもタグ付けが通るようにする。`TagResource` はディストリビューションの行がすでにこの文へ足しているので、文を 1 つにまとめた後の文字数は増えない
  - **作った後の操作**: 「この設置のタグを持つ資源にだけ許す」既存の文へ、次の 2 つを足す。1 つは操作のワイルドカード `*Function` で、既存の文の `*Distribution*` と同じ書き方である。もう 1 つは名前で限った ARN（`function/<prefix>-<environment>-*`）である。この文で許されるのは、関数の ARN を対象に取る次の 9 つの操作である（2026-12-02 の STD4 の一覧）。許可の表は、資源の型ではなく ARN の形（`arnShapes` の `tagged` など）ごとに、操作を 1 つの文へまとめる。そのため、ディストリビューションの行が足した `*Resource*` も同じ文に入り、関数の ARN に効く
    - 更新・公開・削除: `UpdateFunction`・`PublishFunction`・`DeleteFunction`
    - 取得: `DescribeFunction`・`GetFunction`
    - 試しの実行: `TestFunction`（関数に試しの入力を渡して結果を見る操作で、資源を変えない）
    - タグの操作（ディストリビューションの行の `*Resource*` から）: `TagResource`・`UntagResource`・`ListTagsForResource`
  - そのため、実行のロールはこの設置の関数から設置のタグを外せる（`UntagResource`）。外すと、その関数は以後この文の許可から外れ、別の設置の資源を扱えるようにはならない。ディストリビューションにもすでに同じ範囲を許している。関数の行だけ `*Resource*` を除く別の文に分けると文字数が増え、上限までの余白（下の代償）を使うので、分けない
  - `*Function` は名前が `Function` で終わるほかの操作にも当たるが、この文では許されない。`CreateFunction` と `ListDistributionsByLambdaFunction` は資源を指定できない操作で、資源を ARN に限ったこの文には当たらない。`CreateConnectionFunction` などの接続の関数（`connection-function`）の操作は、資源の形がこの文の ARN と違う
- 採らなかった案: 名前だけで限る独立の文を足す（最長の設定で 6,151 文字になり、上限の 6,144 文字を 7 文字超える。2026-12-02 に実測）
- 採らなかった案: タグだけで限る `function/*` を既存の文へ足す（6,076 文字で入るが、名前の縛りが無い。受け入れ条件 18 は、別の設置の名前の関数を許さないことを求める）
- 採らなかった案: 管理ポリシーを 2 つに分ける（bootstrap のテンプレートと実行のロールの付け方を変える。この課題の範囲を超える）
- **代償**: 最長の設定で上限まで残り 36 文字になる。次に資源の型を足す変更は、この余白に入らない可能性が高く、ポリシーの分け方を先に決める必要がある
- MVV との関係: Value 6「自前の構成で、誰でも安く設置できる」と Value 17「目先の手間より、長く良い形を選ぶ」に沿う。操作の対応は STD4 による
- 根拠: Value 6 / Value 17（MVV バージョン 4）

## 影響と危険

- **働く範囲**: このリポジトリの画面の配信と、実行のロールの許可。自分で設置する人も同じスタックを使うので、同じ変更が入る。利用先のリポジトリには働かない
- **プロジェクトごとに違うもの**: 関数の名前と許可の条件は、設定の `prefix` と `environment` から作る。新しい設定の項目は足さない
- **当たるモード**: `standard`（NDF の工程の振り分けの区分）。設計と詳細設計を書き、設計承認ゲートで人が承認してから実装へ進む
- bootstrap とパイプラインのスタックを更新する前に、この変更を反映すると、関数を作る権限が無く反映が失敗する（配信は反映の前のまま残る）。更新はプロジェクト MVV の P1（`cdk bootstrap` を打つ・その版を上げる）に当たる操作で、リリース承認ゲートで持ち主が承認する。この設計は、更新の順を実装の Pull Request の「移行の手順」と、マージ前の確認（要求仕様書の前提 4）に載せる
- この設計の実装の後、ポリシーの余白は 36 文字になる。実装で受け入れ条件 19（ポリシーの文字数）のテストが落ちたときは、関数の許可の形を設計に戻して見直す。ほかの文を削って収める直しはしない
- この変更が触る `infra/lib` は、次の 3 か所だけである
  - `infra/lib/app-stack.ts` の配信の部分
  - `infra/lib/naming.ts` の名前の一覧の 1 行
  - `infra/lib/app-bootstrap-template.ts` の許可の表の 1 型
- [全体の開発計画](../docs/development-plan.md)の段 1 には、`infra` を触る課題がほかに 4 つある。4 つとも題と本文に配信の話は無いので、`app-stack.ts` の配信の部分とは重ならないと見ている。資源を足す課題は名前の一覧と許可の表に行を足すので、そこでは行の追加どうしがぶつかりうるが、1 行ずつの追加なので直しは小さい。ただし各課題の `infra` の変更はまだ設計されておらず、触る行は決まっていない
  - GitHub のサインインを仲介する IdP を決める課題（[#86](https://github.com/devbasex/nd-factory/issues/86)）: Cognito の利用者プールの IdP の設定
  - 利用者とチームの課題（[#4](https://github.com/devbasex/nd-factory/issues/4)）: 利用者の表（`db-users`）と Cognito の設定
  - 画面の基盤の続きの課題（[#196](https://github.com/devbasex/nd-factory/issues/196)）: 計画の表は `infra` を触るとするが、課題の本文に `infra` の変更の中身は無い（未確認: どの資源を触るか）
  - プロジェクトとリポジトリの課題（[#5](https://github.com/devbasex/nd-factory/issues/5)）: 計画の表は `infra` を触るとするが、課題の本文に `infra` の変更の中身は無い（未確認: どの資源を触るか）
- 1 アカウントの関数の上限は 100 である（STD5）。1 つの設置は関数を 1 つだけ使う

## テスト設計

| 受け入れ条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1・2 | 関数のコード（`WEB_REWRITE_CODE`）を評価して得た関数に、画面の path と 2 つの戻り先を渡すと、`uri` が `/index.html` になる | 判定を常に「書き換えない」にすると落ちる |
| 3 | 画面マップに無い `/foo` を渡すと `/index.html` になる | 画面のルートの一覧だけを書き換える形にすると落ちる |
| 4 | `.` を含む 3 つの path を渡すと、`uri` が変わらない | 判定を常に「書き換える」にすると落ちる |
| 5 | `.` は最後の区切りだけで判定する（`/me/` と `/p/a.b/approvals` は書き換え、`/p/a/b.c` は書き換えない） | path のどこかに `.` があれば書き換えない形にすると落ちる |
| 6 | 検索の値に `.` があっても判定は変わらない | 判定に検索の値を含めると落ちる |
| 7 | 検索の値・ヘッダー・リクエストの方法が、渡したときと同じである | 戻り値でリクエストを作り直して、検索の値かヘッダーを落とすと落ちる |
| 8・9・10 | 合成したテンプレートで、既定の振る舞いに viewer request の関数が 1 つ、`/assets/*` の振る舞いに関数が 0 個、同じ保存先、HTTPS への転送がある | 既定の振る舞いから関数を外す・`/assets/*` に関数を結ぶ・保存先か転送の設定を変えると落ちる |
| 11 | 配信にエラーレスポンスの設定が無い | 403 か 404 のエラーレスポンスを足すと落ちる |
| 12 | スタックの決まりの検査が、3 つの違反を 1 つずつ入れたとき、その違反だけを返す | 3 つの決まりのどれかの判定を外すと落ちる |
| 13 | 関数の名前が `<prefix>-<environment>-` で始まり、最長の設定でも 64 文字以内である | 名前から接頭辞を外す・用途の名前（今は `web-rewrite` の 11 文字）を今より 22 文字以上長くして、最長の設定で 64 文字を超えると落ちる |
| 14 | `/` で返すファイル・HTTPS への転送・非公開の保存先と OAC・`prune: false` が今のままである。HTTPS への転送は、これまで検査するテストが無いので足す | OAC を外す・転送を外す・旧いファイルを消す設定にすると落ちる |
| 15 | 合成の出力に実在の値が入らない（今あるテストが通る） | 作り物でない値を足すと落ちる |
| 16 | 合成したスタックの資源の型が、すべて許可の表にある | 許可の表から関数の型を消すと落ちる |
| 17・18 | 許可の評価で、この設置の名前とタグの関数の作成・更新・公開・削除が許される。作成した直後のタグがまだ無い関数に、この設置のタグを付ける要求（`TagResource`）も許される。一方、別の設置のタグか名前を持つ関数（`other-test-…`）とタグの無い関数には、更新・公開・削除が許されない。タグを外す要求（`UntagResource`）も許されない。ただし、この設置の関数の `UntagResource` は、決定 3 のとおり許される | 条件のタグか名前の縛りを外すと落ちる。ディストリビューションの行が同じ操作を許しているので、管理ポリシーの全体の評価だけでは関数の行の `TagResource` の抜けに気づけない。許可の表の関数の行が、要求のタグで許す文に `CreateFunction` と `TagResource` を持つことも確かめ、`TagResource` を外すと落ちるようにする |
| 19 | 3 つのパーティションの最長の設定で、実行のロールの管理ポリシーが 6,144 文字、bootstrap のテンプレートが 51,200 バイトに収まる | 名前だけで限る独立の文を足すと落ちる（6,151 文字） |
| 20〜25 | 検証環境へ反映した後に、`curl -i` で 20〜24 を、ブラウザーで 25 を見る（CI は資格情報を持たない） | 関数を結ばずに反映すると 20〜22 と 25 が 403 になる。`/assets/*` に関数を結ぶと 24 が HTML の 200 になる |

## どこを変えるか

詳細設計は別の文書に分けず、このセクションに書く。新設する関数が 1 つ（`WEB_REWRITE_CODE` の中の `handler`）で、シグネチャを変える関数が無いためである。`appResourceNames` と `stackRuleViolations` は、引数と宣言した戻り値の型を変えない。前者は返すオブジェクトに名前を 1 つ足し、後者は戻り値の要素の `rule` が取る値を 3 つ増やすだけで、今の呼び出し側は直さずに通る。テストのファイルにも、新しい補助の関数は足さない。

| ファイル | 変える中身 | 決定 |
| --- | --- | --- |
| `infra/lib/web-rewrite.ts`（新設） | 文字列定数 `WEB_REWRITE_CODE` を export する。中身は CloudFront Function の関数 `handler(event)` 1 つで、ES5.1 の範囲で書く（`var` と `function` だけを使う）。**入力**: CloudFront のイベント（`event.request.uri` は `/` で始まる path）。**返り**: `event.request` そのもの。`uri.lastIndexOf(".") < uri.lastIndexOf("/")` のときだけ、`request.uri` を `/index.html` に置き換えてから返す。ほかのフィールド（`querystring`・`headers`・`method`）は触らない。**異常系**: 関数の中で例外を投げない。`uri` は CloudFront が必ず渡すので、値の検査はしない。実行時の失敗（上限を超えるなど）は CloudFront がその要求に 503 を返す仕組みに任せ、関数の中では扱わない。定数の直上のコメントに「ES5.1 の範囲で書く・単体テストが同じ文字列を評価する」を残す | 1・2 |
| `infra/lib/app-stack.ts` | コンストラクタの配信の部分だけを変える。`Function`（`aws-cdk-lib/aws-cloudfront`）を `functionName: names.webRewriteFunction`・`code: FunctionCode.fromInline(WEB_REWRITE_CODE)`・`runtime: FunctionRuntime.JS_2_0`・`autoPublish: true` で作る。それを `defaultBehavior.functionAssociations` に `FunctionEventType.VIEWER_REQUEST` で結ぶ。`additionalBehaviors` に `"/assets/*"` を足し、既定の振る舞いと同じ origin の値（同じ OAC）と `ViewerProtocolPolicy.REDIRECT_TO_HTTPS` を渡し、関数は結ばない。origin の値は変数に 1 回だけ作り、2 つの振る舞いで共有する。`defaultRootObject`・`errorResponses`（置かない）・`BucketDeployment` は変えない | 1・2 |
| `infra/lib/naming.ts` | `appResourceNames` の返すオブジェクトに `webRewriteFunction: resourceName(s, "web-rewrite")` を 1 行足す | 2 |
| `infra/lib/app-bootstrap-template.ts` | `arnShapes` の `tagged` に `arn("cloudfront", \`function/${prefix}-*\`, "")` を足す（`prefix` は今ある `<prefix>-<environment>` の変数）。`EXECUTION_ALLOW` に `"AWS::CloudFront::Function"` の行を足し、`grant("requestTagged", "cloudfront", "CreateFunction TagResource")` と `grant("tagged", "cloudfront", "*Function")` を置く。`allowStatements` が資源の形ごとに 1 つの文へまとめるので、関数の操作はディストリビューションの行と同じ 2 つの文に入る。`tagged` の上のコメントに関数を加える | 3 |
| `infra/test/support.ts` | `StackRule` に `web_rewrite_missing`（既定の振る舞いに viewer request の関数が無い）・`assets_function`（`/assets/*` の振る舞いに関数がある）・`error_fallback`（403 か 404 の `CustomErrorResponses` がある）を足す。`stackRuleViolations` のループで、型が `AWS::CloudFront::Distribution` の資源の `DistributionConfig` を見て、3 つを判定する。判定は既存の決まりと同じ形でループの中に書き、補助の関数は足さない。コメントの「8 つの決まり」を「11 の決まり」にする。`NAME_KEYS` に `"AWS::CloudFront::Function": "Name"` を足す | 1・2 |
| `infra/test/web-rewrite.test.ts`（新設） | `new Function(\`${WEB_REWRITE_CODE}; return handler;\`)()` で関数を取り出し、受け入れ条件 1〜7 の path と検索の値・ヘッダーを渡して `uri` を確かめる | 1・2 |
| `infra/test/app-stack.test.ts` | 合成したテンプレートで、受け入れ条件 8〜11・14 を確かめる。HTTPS への転送は、2 つの振る舞いの両方で見る | 1・2 |
| `infra/test/stack-rules.test.ts` | 今の AppStack で 0 件のままであることに加え、3 つの違反を 1 つずつ入れたテンプレートで、その違反だけが返ることを確かめる（受け入れ条件 12） | 1・2 |
| `infra/test/naming.test.ts` | 関数の名前が `<prefix>-<environment>-` で始まり、最長の設定で 64 文字以内であることを確かめる（受け入れ条件 13） | 2 |
| `infra/test/app-bootstrap-template.test.ts` | 許可の評価で受け入れ条件 16〜18 を確かめ、許可の表の関数の行が要求のタグの文に `CreateFunction` と `TagResource` を持つことを見る。今ある最長の設定の文字数と bootstrap のテンプレートのバイト数のテスト（受け入れ条件 19）は、そのまま関数の分を含めて通す | 3 |

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #177 | 実装する | — | `infra/lib/web-rewrite.ts`、`infra/lib/app-stack.ts`、`infra/lib/naming.ts`、`infra/lib/app-bootstrap-template.ts`、`infra/test/web-rewrite.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/stack-rules.test.ts`、`infra/test/support.ts`、`infra/test/app-bootstrap-template.test.ts`、`infra/test/naming.test.ts` |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| CloudFormation が関数にタグを付ける経路と、許可の文がそれを通すか | 合成したテンプレートに `Tags` が出ることはテストで見る。CloudFormation が作成の要求（`CreateFunction`）にタグを載せるか、作成の後に `TagResource` で付けるかは、実際の反映でしか分からない。決定 3 は、どちらの経路でも `aws:RequestTag` の条件で通るように、2 つの操作を同じ文に置く。bootstrap の更新の後に、検証環境へ最初に反映したときに分かる。通らなければ、作成とタグ付けの許可の条件を設計に戻して見直す |
| 関数が実機で受け取る `uri` の形（末尾の `/`・連続する `/`） | 受け入れ条件 20〜22・25 の確認で、代表の path が `index.html` を返すかを見る。`/me/` は検証環境の確認に足すかを実装の計画で決める |

## 外部の調査

調べた日は 2026-12-02 である。

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 関数が受け取るイベントの形・実行環境・名前の制約・IAM の資源の形が AWS の仕様で決まり、権限の設計がそれに依る |
| 主要な製品 | 調べる | 画面の単一ページのルートを、静的な保存先の前でどう解くかを、AWS の公式サンプルと同種の製品で比べる |
| ライブラリとサービス | 調べる | CloudFront Functions と CDK の部品を使うか、別の仕組みを使うかを比べる |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | CloudFront Functions のイベントの構造 | `request.uri` は path で、書き換えは `/` で始める。書き換えても、振る舞いの選択と送り先は変わらない。検索の値は別の `querystring` で渡る | `uri` だけを変えて同じリクエストを返す。`/assets/*` は書き換えと関係なく選ばれる | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html （2026-12-02） |
| STD2 | CloudFront Functions の JavaScript 実行環境 2.0 | ES5.1 を満たし、ES6〜12 の一部（`const`・`let`・アロー関数）と `String.prototype.lastIndexOf` を使える | ES5.1 の範囲で書き、JS 2.0 を明示する | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html （2026-12-02） |
| STD3 | CloudFront の CreateFunction API の名前の制約 | 名前は 1〜64 文字で、`[a-zA-Z0-9-_]` | 名前を `<prefix>-<environment>-web-rewrite` にし、最長でも 43 文字 | https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_CreateFunction.html （2026-12-02） |
| STD4 | CloudFront の IAM（認可の参照） | 関数の ARN は `arn:<パーティション>:cloudfront::<アカウント>:function/<名前>`。`CreateFunction` は資源を指定できず、`aws:RequestTag` を使え、`TagResource` の権限も要る。`TagResource` は関数の ARN と `aws:RequestTag`・`aws:ResourceTag` を使える。更新・公開・取得・削除・テストは関数の ARN と `aws:ResourceTag` を使える | 作成とタグ付けはタグを付ける要求の文、ほかは名前とタグの文に置く | https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudfront.html （2026-12-02） |
| STD5 | CloudFront の関数の上限 | 1 アカウントに 100 関数、関数のコードは 10 KB まで | 設置ごとに関数を 1 つにする。コードは 10 KB に遠く及ばない | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html （2026-12-02） |
| STD6 | CloudFormation の `AWS::CloudFront::Function` | `Name`・`AutoPublish`・`Tags` を持つ | 作成と同時に公開し、タグを付ける | https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cloudfront-function.html （2026-12-02） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | AWS の公式サンプル（url-rewrite-single-page-apps） | `.` の無い path の後ろに `/index.html` を足す。サブフォルダごとにファイルを持つ静的サイト向け | `.` の有無で判定する規則に倣う。書き換え先は常に `/index.html` にする | https://raw.githubusercontent.com/aws-samples/amazon-cloudfront-functions/main/url-rewrite-single-page-apps/README.md （2026-12-02） |
| PRD2 | Netlify | `/* /index.html 200` の書き換えを足す。保存先に実在するファイルは書き換えず、そのまま返す（既定の動作） | 実在するファイルを HTML にしない原則に倣う。関数は保存先を引けないので `.` の有無で近似する | https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/ （2026-12-02） |
| PRD3 | Firebase Hosting | 応答の優先順位は、完全一致する静的なファイル → 書き換え → 404。単一ページの書き換えは、実在するファイルの後に当たる | PRD2 と同じ | https://firebase.google.com/docs/hosting/full-config （2026-12-02） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | CDK の CloudFront の `Function`（L2。`aws-cdk-lib`） | 2.277.0（リポジトリの固定。最新は 2.278.0） | Apache-2.0 | 2026-11-20（パッケージ全体の更新） | 無し | 満たす。関数のコード・実行環境・名前・作成と同時の公開を指定でき、配信の振る舞いへ結べる。L2 の `Function` が作る L1 の `CfnFunction` はタグを付けられる資源（`ITaggableV2`）なので、スタックの全体にタグを付ける今の処理（`infra/lib/naming.ts` の `Tags.of(scope).add`）で、L1 を直に触らずに設置のタグが付く | https://registry.npmjs.org/aws-cdk-lib （2026-12-02。`npm view aws-cdk-lib@2.277.0 license` の結果） |
| LIB2 | CloudFront Functions（viewer request） | — | AWS のサービス | — | 無し | 満たす。軽い JavaScript で `uri` を書き換えられ、毎月 200 万回の呼び出しまで無料（プラットフォームの文書の LIB94 と同じ） | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html （2026-12-02） |
| LIB3 | Lambda@Edge（viewer request） | — | AWS のサービス | — | 無し | 満たす。ただし CloudFront Functions で足りる単純な書き換えに、Lambda の実行・バージョン・リージョンの制約を持ち込む。採らない | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html （2026-12-02） |
| LIB4 | CloudFront のカスタムエラーレスポンス（403・404 を `index.html` に差し替える） | — | AWS のサービス | — | 無し | 満たさない。無い `config.json` やビルドの成果物まで HTML の 200 で返し、配信の失敗が隠れる（決定 141 が退けている） | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html （2026-12-02。差し替えの副作用は決定 141 の記述による） |

### 確かめられなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| 実際の関数のテスト（`aws cloudfront test-function`） | 試していない | CI も作業の環境も AWS の資格情報を持たない。関数の単体テストで代える |
| Lambda@Edge の料金と、CloudFront Functions との費用の比較 | 試していない | LIB3 は機能の違いだけで採らないと決まり、費用の比較は決定に影響しない |

調べた量: 候補 13 件・取得の試み 19 回。
