# 画面の通信の部品: 画面から API へ送る部品の置く場所・送り先・送り直しの決まりを設計書から読め、検査で守れるようにする（#92）

これまで、画面が API へ要求を送る部品の置く場所と送り先は確定仕様にだけ書かれて設計書の横断の部品の表と食い違い、大域の `fetch` を呼ぶ場所は書き方の約束だけで守られていた。この設計では、画面の設計書（`docs/design/screens.md`）に、送る部品（スキーマの正本の `httpTransport` と画面の送信の口の 2 つ）・送り先（設定の値の `api_url`。画面とは別のオリジン）・冪等キーを持たない操作の送り直しの決まりを書く。あわせて、`fetch` という名前のプロパティを読むコードを ESLint で 4 つのファイルに限り、大域のオブジェクトを別の名前で受けてから `fetch` を読む書き方も落とす。採らなかった案は「決定の記録」に、調べた標準とライブラリは末尾の「外部の調査」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-92-requirements.md](requirements.md)。要求の正）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまでの、画面から API へ要求が届くまでの部品の並びは次のとおりである。太字の 2 か所が、決まりが設計書に無いか、検査で守られていない所である。

```mermaid
graph TD
    M["画面の起点<br/>main.tsx"] -->|"window を渡す"| C["起動の組み立て<br/>app/compose.ts"]
    C -->|"win.fetch を包んで渡す<br/>**検査の外**"| S["送信の口<br/>offline/api-transport.ts"]
    B["起動<br/>app/boot.ts"] -->|"api_url を baseUrl に渡す"| S
    R["画面とルートごとのクライアント<br/>screens/・app/operations.ts"] --> S
    S --> H["スキーマの正本の送り方<br/>contracts の httpTransport"]
    H -->|"POST api_url/v1/..."| API["API Gateway<br/>**設計書に送り先が無い**"]
    W["Service Worker<br/>sw/service-worker.ts"] -->|"sw.fetch で設定の値と画面の殻"| O["画面の配信<br/>CloudFront"]
```

設計に要る今の構造は次のとおりである。

| 観点 | 今の構造 |
| --- | --- |
| 送る部品 | スキーマの正本の `httpTransport` が `POST <baseUrl><操作の経路>` を組み、`fetch` は引数で受ける。画面の送信の口（`createGuardedSender`・`createApiSender`）が、サインインのロックと送るセッションの照合を通した後に `httpTransport` を呼び、通信の失敗を `network` に分ける。画面（`screens/`）は送信の口とスキーマの正本の汎用のクライアントを値として import できない（依存の検査の規則 `screens-use-route-client-only`） |
| 大域の `fetch` を読む場所 | `fetch` という名前のプロパティを読むのは、起動の組み立て（`win.fetch`）・Service Worker（`sw.fetch`）・送信の口（`d.fetch`。渡された関数）・起動（`deps.fetch`。渡された関数）の 4 ファイルだけである（`apps/web/src` を `\.fetch\b` と `"fetch"` で検索した結果。2026-12-02） |
| ESLint の検査 | `no-restricted-globals` が直の `fetch` と、`window`・`self`・`globalThis`・`global` からの参照を落とし、`no-restricted-syntax` が大域のオブジェクトからの分割代入を落とす。大域のオブジェクトを別の名前の変数か引数で受けた後の `.fetch` は落とさない |
| 依存の検査 | 画面は `packages/core` のうち `clock`・`ids`・`redact`・`log` だけを使える（規則 `web-uses-browser-core-only`）。スキーマの正本（`packages/contracts`）は使える |
| 生成した呼び出しの置く場所 | #1 の設計の経緯の K2-2 は、操作ごとに生成した呼び出しを `apps/web/src/generated/` に置くとした。実際には操作ごとの呼び出しを生成せず、ルートごとに呼べる操作の一覧（`apps/web/src/routes/route-operations.generated.ts`）だけを生成し、ルートごとのクライアント（`apps/web/src/app/operations.ts`）がそれで操作の名前と型を絞る。`knip.jsonc` の注記と `tags`（`-screenPending`。画面がまだ無い操作の生成した呼び出しを、使われない書き出しの報告から外す指定）、`tools/test/knip-config.test.ts`、`tools/test/lint-config.test.ts` の K2-2 の見本は、まだ `apps/web/src/generated/` を前提にしている |
| 送り直しの判定 | 送る列の判定（`apps/web/src/offline/send.ts` の `classifyResult`）と直の送信の判定（`apps/web/src/screens/shared/write.ts` の `classifyDirect` と `direct`）が、要求仕様書の「今の姿」の送り直しの行のとおりに分けている。冪等キーを持たず 2 回実行すると結果が変わり得る操作は、通信の失敗・503・本文が API の形でない応答で送り直さない |

## 文脈と制約

- 画面の設計（[web-data.md](../../docs/nd-factory/detail/web-data.md#操作の-3-つの扱い)）の決定 32（操作の 3 つの区分）と、確定待ちの送り直しの決まりは承認済みである。この設計では、送り直しの回数・待ち時間・判定の結果を変えない（要求仕様の「含まない」）
- API の側の外部の呼び出しの部品（`packages/core` の `outbound`）は変えない
- 暫定の `PUT /v1/users` の呼び出し（`apps/web/src/users-client.ts` の `fetchSelf`）は #4 が消すので、置き換えない。起動（`app/boot.ts`）が渡された `fetch` をこれに渡すことは残る
- 検査を除外の注釈（`eslint-disable`）で通さない。ESLint の設定は、同じファイルに掛かる `no-restricted-syntax` の選び方を 1 つの塊にまとめる（後の塊が前の塊の同じ規則を上書きするため。`eslint.config.js` の `buildConfig` の注記）
- 設定の値（`/config.json`）の `api_url` は、設置のコマンドが書く。値はアプリのスタックの API Gateway の `apiEndpoint`（末尾に `/` の無い URL）から取る（`infra/lib/app-stack.ts`）
- 例とテストの送り先は作り物の値（`https://api.example.com`）だけを使う

## 解き方の全体像

この設計に沿って実装を終えると、画面から API への要求は次の 1 本の道だけを通り、道の外で大域の `fetch` を読むコードは ESLint が落とす。

```mermaid
graph TD
    C["起動の組み立て<br/>大域の fetch を取り出す"] -->|"fetch を渡す"| S["送信の口<br/>ロック・照合・通信の失敗の分類"]
    B["起動<br/>設定の値の api_url"] -->|"baseUrl"| S
    R["ルートごとのクライアント"] --> S
    S --> H["スキーマの正本の送り方<br/>api_url + /v1/..."]
    H -->|"別のオリジンへ POST"| API["API Gateway"]
    L["ESLint<br/>4 ファイルの外の .fetch を落とす"] -.->|"守る"| C
```

この設計では、次のようにする。

- 画面の通信の部品を、スキーマの正本の送り方（`httpTransport`）と画面の送信の口の 2 つにする。画面の設計書には、その置く場所と、画面のコードが操作を呼ぶときはルートごとのクライアントから送信の口を通すことを書く
- 送り先は設定の値の `api_url` で、送る URL は `api_url` に操作の経路（`/v1/...`）をつないだ絶対の URL になり、画面のオリジンへの相対のパスにはならない
- `fetch` という名前のプロパティを読んでよいのは、起動の組み立て・Service Worker・送信の口・起動の 4 ファイルだけにし、ほかの画面のソースで読むと ESLint が落とす
- 設計書の横断の部品の表の「外部の呼び出し」の行は、画面が横断の部品の `outbound` を使わず、画面の通信の部品を通すと書き、依存の検査と同じことを述べる
- 冪等キーを持たない操作の送り直しの決まりは、画面の設計書のテストの観点に書き、送る列と直の送信の両方の単体テストで縛る

## 決定の記録

### 決定 1: 操作の定義から送り方を 1 か所で組むため、画面の通信の部品をスキーマの正本の `httpTransport` と画面の送信の口の 2 つに定める

- **質問**: 画面の通信の部品を、スキーマの正本（`packages/contracts`）・横断の部品の画面向けのモジュール（`packages/core`）・画面（`apps/web`）のどこに置くか
- **選んだ案**: 画面の通信の部品を次の部品 1・部品 2 に分けて置き、画面の設計書に新しい節「API へ送る部品」を足して書く。どちらの部品も大域の `fetch` を読まず、起動の組み立てから渡された関数で送る。あわせて、生成した呼び出しの扱いを決める。
  - 部品 1: URL と本文を組む部分は、今のまま `packages/contracts/src/client.ts` の `httpTransport` に置く
  - 部品 2: サインインのロック・セッションの照合・通信の失敗の分類は、画面の送信の口（`apps/web/src/offline/api-transport.ts`）に置く
  - 生成した呼び出しの置く場所: 画面の設計書の節に、ルートごとに呼べる操作の一覧（`apps/web/src/routes/`）とルートごとのクライアント（`apps/web/src/app/operations.ts`）と書く。K2-2 の `apps/web/src/generated/` は使わない
  - 生成した呼び出しのための検査の指定: この設計では操作ごとの呼び出しを生成しないので、次のようにする
    - `knip.jsonc` の `tags`（`-screenPending`）とその注記は削除する
    - `tools/test/knip-config.test.ts` のうち、このタグの指定と除外の動作を要求するテストを削除する。`apps/web/src/generated/**` を入口にする行を要求するテストも削除する
    - 画面の入口の書き出しを照らす指定（`includeEntryExports`）と、テストだけが呼ぶ書き出しを落とす production の実行は残す。そのテストの見本のファイルは `apps/web/src/app/operations.ts` に置き換える
- 採らなかった案: `packages/core` に画面向けのモジュール（仮の名前 `web-http`）を新しく置く（依存の検査の規則 `web-uses-browser-core-only` に 5 つ目のモジュールを足すことになる。また、操作の経路と本文の形は、スキーマの正本の操作の定義から決まる。横断の部品へ移すと、同じ操作の定義を読む送り方とダミーの送り方（`createDummyTransport`）が 2 つのパッケージに分かれる）
- 採らなかった案: `httpTransport` を `apps/web` の中へ移す（API の操作の定義から HTTP の要求を組む部分は、人が任せた AI のエージェントや連携するシステムの呼び手も同じ形で使える。画面の中に置くと、ほかの呼び手が同じ組み方をコピーすることになる）
- 採らなかった案: K2-2 のとおり操作ごとの呼び出しを `apps/web/src/generated/` に生成する（操作の定義から実行時に組む汎用のクライアントと、ルートごとのクライアントが既にある。生成すると、同じ呼び出しを 2 通りに持つことになる）
- **代償**: スキーマの正本が、形の定義に加えて HTTP の要求の組み方を持ち続ける。画面の通信の部品が 2 つのパッケージにまたがるので、設計書の節が両方を名指す
- 作り方: 自前で作る
- 比べた候補: LIB1 / LIB2 / STD3
- 根拠: Value 11「外部のシステムとの接続はインタフェースの裏に置き、テストで差し替えられるようにする」・Value 13「同じ規則・定数・処理は 1 か所に置き、ほかから参照する」（MVV バージョン 4）

### 決定 2: API の操作と MCP からの呼び出しを同じ端点で受けるため、送り先を設定の値の `api_url`（画面とは別のオリジン）のままにする

- **質問**: 画面は API へ、設定の値の `api_url` が指す別のオリジンへ直に送るか、画面と同じオリジンのパスへ送って CloudFront から API Gateway へ振り分けるか
- **選んだ案**: 送り先は設定の値の `api_url` で、送る URL は `api_url` に操作の経路をつないだ絶対の URL にする。起動（`app/boot.ts`）が設定の値から送信の口の `baseUrl` を渡し、`httpTransport` がつなぐ。画面の設計書にこれを書く。`api_url` が `https://api.example.com` のとき、URL が `https://api.example.com/v1/` で始まり、画面のオリジンへの相対のパスにならないことを単体テストで縛る
- 採らなかった案: 画面と同じオリジンの `/v1/*` を CloudFront で API Gateway へ振り分ける（画面の配信の振る舞いとアプリのスタックを変えることになり、要求の範囲の外である。API は人が任せた AI のエージェントと連携するシステムも直に呼ぶので、端点は API Gateway のまま 1 つに保つ）
- **代償**: 別のオリジンへ送るので、ブラウザーが CORS の事前の要求を送る。API Gateway の CORS の設定が画面のオリジンを許し続ける必要がある
- 根拠: Value 4「画面も同じ API を通して動かし、画面にしか無い操作も、API や MCP にしか無い抜け道も作らない」（MVV バージョン 4）

### 決定 3: 大域の `fetch` を書き方の約束ではなく検査で守るため、`fetch` という名前のプロパティを読むコードを ESLint で 4 つのファイルに限る

- **質問**: 大域のオブジェクトを別の名前の変数か引数で受けてから `fetch` を読む書き方を、どの手段で落とすか
- **選んだ案**: `apps/web/src` のうち次の 4 ファイルを除くファイルで、`no-restricted-syntax` に選び方を足す。
  - 除く 4 ファイル: 起動の組み立て（`app/compose.ts`）・Service Worker（`sw/service-worker.ts`）・送信の口（`offline/api-transport.ts`）・起動（`app/boot.ts`）
  - 足す選び方: `fetch` という名前のプロパティの読み出し（`x.fetch` と `x["fetch"]`）・分割代入の `fetch` のキー・値としての文字列 `"fetch"`。文字列の選び方は `Reflect.get(x, "fetch")` などを落とし、型の位置の文字列は除く
  - 分割代入の範囲: 変数の宣言と代入に限らず、関数の引数・`for-of`・`catch` で受ける形も落とす。たとえば `function send({ fetch }: Window)` は、受けた `fetch` がローカルの名前になり、`no-restricted-globals` では落ちないためである
  - どの値のプロパティかを見分けないので、大域のオブジェクトをどんな名前で受けても落ちる
  - 今ある `no-restricted-globals`（直の `fetch` と `window`・`self`・`globalThis`・`global` からの参照）と分割代入の選び方は、4 ファイルにも残す。4 ファイルは今の書き方のまま除外の注釈なしで通る
  - 許すファイルの一覧は `eslint.config.js` の 1 か所に置き、画面の設計書の節と同じ 4 つにする
- 採らなかった案: 型の情報を使い、`Window` などの大域のオブジェクトの型から `fetch` を読むコードだけを落とす（引数を `{ fetch: typeof fetch }` のような狭い型で受けると、型から見分けられない。そのため、要求の受け入れ条件 5 の「引数で受けてから読む書き方」を落とせない。型の情報を読む lint は検査も遅くなる）
- 採らなかった案: 大域のオブジェクト（`window`・`self`・`globalThis`）を値として渡すこと自体を落とす（今 `window` を値として渡している 3 ファイルの組み直しが要る。3 ファイルは `screens/shared/read.ts`・`screens/shared/use-writer.ts`・`dummy/dummy-client.ts` である。`window.self`・`window.top`・`document.defaultView` のように大域のオブジェクトを返すプロパティも別に落とす必要があり、選び方が増える）
- 採らなかった案: 依存の検査（dependency-cruiser）で落とす（依存の検査は import の辺だけを見て、大域の名前の参照を見ない）
- **代償**: 渡された関数を `fetch` という名前のプロパティで受ける新しいファイルを画面に足すと、設計書と許すファイルの一覧を直すまで落ちる。`x["fe" + "tch"]` のように実行時に名前を組む書き方は、構文の検査では見分けられず、レビューで見る
- 作り方: ライブラリやサービスを使う
- 比べた候補: LIB3 / LIB4
- 根拠: Value 7「混入は検査（漏れの検査・秘密の形の検査・境界の検査）で機械的に止める」・Value 14「変更のたびに自動のテスト・静的解析・型の検査を通す」（MVV バージョン 4）

### 決定 4: 届いたか分からない要求で同じ操作を 2 回実行しないため、冪等キーを持たず 2 回実行すると結果が変わり得る操作は、要求全体の 429 と 401 のときだけ自動で送り直す

- **質問**: 冪等キーを持たない操作のうち、2 回実行すると結果が変わり得る操作を、どの応答で自動で送り直すか
- **選んだ案**: 送り直してよいのは、API が処理の前に拒んだと分かる応答（要求全体の 429 と 401）のときに限る。送り直し方は送る列と直の送信で違う。応答ごとの扱いは次のとおりである。
  - 要求全体の 429・401: HTTP のレスポンスのステータスが 429・401 の場合を指す
  - アイテムごとのエラー: HTTP 200 の本文に含まれるもの（`results` の中の 429 など）は要求全体の 429・401 に含めない。実行されなかった保証に数えないので、自動で送り直さない
  - 要求全体の 429: 送る列では何回目に受けても、待機の期限を書いてから送り直す。直の送信では確定していないとして、利用者が押し直せる状態に戻す。どちらも結果未確認の保留にしない
  - 直の送信の自動の送り直し: この操作を自動で送り直すのは、401 を受けてサインインを取り直した後の 1 回だけである。その送り直しで受けた 429 も初回と同じに扱う。このため、直の送信では、429 を初回で受けても 401 の後の送り直しで受けても、扱いは同じになる
  - 401: サインインの手順の後に送り直す
  - 通信の失敗（ブラウザーの `fetch` の `TypeError`）・503・本文が API の形でない応答: 自動で送り直さず、結果未確認にして対象を読み直す
  - 冪等キーを持つ操作: 今のとおり、通信の失敗と 503 で同じアイテムと同じ冪等キーで送り直す
  - 冪等キーを持たなくても 2 回実行して結果が変わらない操作（`resendableWithoutKey` のフラグと、直の送信の `REPEATABLE`）: 今のとおり送り直してよい
  - 判定は今の `classifyResult` と `classifyDirect` のままにする。この決まりを画面の設計書のテストの観点に書き、単体テストで縛る
- 採らなかった案: 429 だけを送り直す（API の認証（`authenticate`）は、署名と期限の照合に外れた要求を処理の前に要求全体の 401 で拒むので、401 も実行されていないと分かる。承認済みの画面の設計も 401 を送り直す）
- 採らなかった案: 送る前に端末がつながっていたかで通信の失敗を分け、つながっていなければ送り直す（ブラウザーの `fetch` は、接続できなかったときと、届いた後に応答を失ったときに、同じ `TypeError` を返す。`fetch` は失敗の詳細をスクリプトに明かさない（STD2）。つながりの表示はどちらの場合も「つながっている」になり得る）
- **代償**: 2 回実行すると結果が変わり得る操作は、通信の失敗のたびに結果未確認になり、利用者が読み直しの結果を見て押し直す手間が残る
- 作り方: 標準に倣う
- 比べた候補: STD1 / STD2 / STD3 / PRD1 / LIB1 / LIB2
- 根拠: Value 3「承認ゲートの承認のように取り消せない操作は、オフラインでは確定させず、つながってからサーバーの今の状態と照らして確定する」（MVV バージョン 4）

## 影響と危険

- **働く範囲**: このリポジトリだけで働く。画面（`apps/web`）の ESLint の検査と、設計書・knip の設定と検査のテストを変える。API（`apps/api`）とインフラは変えない
- **プロジェクトごとに違うもの**: 送り先の `api_url` は、今のとおりリポジトリの外の設定の値（`/config.json`）から受ける。この設計で足す設定と引数は無い
- **当たるモード**: 画面の本番の mode とダミーの mode の両方で、ESLint の検査は同じに掛かる。ダミーの mode の送り先（`dummy/dummy-client.ts`）は `fetch` という名前のプロパティを読まないので、許すファイルに入れない
- **壊れうる箇所**: `eslint.config.js` の画面の塊は、許す 4 ファイルとそれ以外とで `no-restricted-syntax` の塊を分ける。分け方を誤ると、後の塊が前の塊の経路の直書き・料金プランの名前・横断の部品の選び方を上書きして消す。`tools/test/lint-config.test.ts` の既存の画面の行が、4 ファイルにも 4 ファイルの外にも掛かり続けることを確認する
- **同じファイルを触る別の変更**: #4 は `users-client.ts`（`fetchSelf`）と、起動（`app/boot.ts`）からの `fetchSelf` の呼び出しを消す。消した後も起動は設定の値を渡された `fetch` で読むので、許すファイルの一覧から外さない。#4 が先にマージされても、この設計の一覧は変わらない
- **書きかけの文書**: #1 の設計の経緯（`docs/design-process/issue-1/`）の K2-2 は、作った経緯として残し、書き換えない。設計の正は画面の設計書の新しい節に置き、その節から K2-2 を使わないことを書く
- **検査の及ばない所**: `XMLHttpRequest`・`WebSocket`・`EventSource`・`navigator.sendBeacon` のような `fetch` 以外の送り方は、この設計の検査の外である（要求の範囲は大域の `fetch`）。画面のソースは今これらを使っていない（`apps/web/src` を名前で検索して 0 件。2026-12-02）

## 用語

| 用語 | 意味 | 用語集への反映 |
| --- | --- | --- |
| 画面の通信の部品 | 画面が API へ要求を送るときに通る部品。スキーマの正本の送り方（`httpTransport`）と画面の送信の口（`apps/web/src/offline/api-transport.ts`）の 2 つで、どちらも大域の `fetch` を読まず、起動の組み立てから渡された関数で送る | 追加 |

## テスト設計

| 受け入れ条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1・2・3・9・10 | 画面の設計書の新しい節と、プラットフォームの設計の横断の部品の表の「外部の呼び出し」の行を、設計 PR の差分で読んで判定する | 節が置く場所・送り先・許す 4 ファイル・送り直しの観点のどれかを欠く。表の行が画面も `outbound` を使うと読める |
| 4 | 送信の口に `baseUrl: "https://api.example.com"` を渡して操作を呼ぶと、渡した `fetch` が受ける URL は `https://api.example.com/v1/` で始まる | `baseUrl` をつながずに操作の経路だけ（`/v1/...`）を渡すように壊すと落ちる |
| 5 | 許す 4 ファイルの外の画面のソースで、直の `fetch`・`window.fetch`・`self.fetch`・`globalThis.fetch`・大域のオブジェクトからの分割代入・大域のオブジェクトを別の名前の変数で受けてからの `.fetch`・引数で受けてからの `.fetch`・関数の引数の分割代入（`({ fetch }: Window)` と `({ fetch: send }: Window)`）・`x["fetch"]`・`Reflect.get(x, "fetch")` が、それぞれ 1 件以上の誤りになる | 足した選び方を外すか、許すファイルの一覧に `apps/web/src/**` を入れると落ちる |
| 5 | `apps/web/src` の外（`apps/web/test`・`packages/*`・`apps/api`）では、`.fetch` のプロパティの読み出しは誤りにならない | 選び方を全体の塊に置くと、テストとスキーマの正本の `httpTransport` が落ちて気づく |
| 5 | 許す 4 ファイルの外でも、オブジェクトのリテラルで `fetch` という名前のキーを定義すること（`{ fetch: f }`）と、型の位置の文字列 `"fetch"` は誤りにならない | 選び方がプロパティの定義や型まで拾うと、ダミーの送り先と起動の組み立ての型が落ちて気づく |
| 6 | 許す 4 ファイルの今の中身が、除外の注釈なしで `npm run lint` を通る。4 ファイルでも直の `fetch` と `window.fetch` は今のとおり誤りになる | 4 ファイルから `no-restricted-globals` を外すと、直の `fetch` が lint を通り、このテストが失敗する |
| 6 | 既存の画面の規則（経路の直書き・料金プランの名前・横断の部品の選び方）が、許す 4 ファイルにも 4 ファイルの外にも今のとおり掛かる | 塊を分けたときに後の塊が前の `no-restricted-syntax` を上書きすると落ちる |
| 7 | 起動の組み立てから送信の口を import し、送信の口から `@nd-factory/contracts/client` を import する辺が、依存の検査で誤りにならない | 規則がこの辺を落とすように壊すと落ちる |
| 8 | 画面から `packages/core` の `outbound` などを import すると、今のとおり `web-uses-browser-core-only` が 1 件の誤りを出す | 規則を緩めると落ちる（既存のテスト。退行しない） |
| 9 | `knip.jsonc` の注記と `tools/test/lint-config.test.ts`・`tools/test/knip-config.test.ts` が `apps/web/src/generated/` を前提にせず、設計書の置く場所（`apps/web/src/routes/`・`apps/web/src/app/operations.ts`）を指す。`tools/test/lint-config.test.ts` で経路の直書きの検査に渡す見本のコードは、ファイル名を `apps/web/src/app/operations.ts` にする。経路の登録の書き出しから経路を読む見本は lint の誤りが 0 件、経路を文字のまま書く見本は誤りが 1 件になる。`knip.jsonc` は `tags` の指定を持たず、`@screenPending` を付けた使われない書き出しも knip の誤りになる | 見本のパスを `apps/web/src/generated/` に戻すと、テストと設計書が食い違う。`knip.jsonc` に `-screenPending` を戻すと落ちる |
| 11 | 冪等キーを持たず 2 回実行すると結果が変わり得る操作で、通信の失敗・503・本文が API の形でない応答を受けると、送る列では結果未確認にして送り直さず、直の送信では送り直さずに対象を読み直す | 判定がこれらの応答を `retry` か送り直し（`again`）にするように壊すと落ちる |
| 12 | 同じ操作で要求全体の 429 を受けると、送る列では待機の期限を書いて送り直しを待ち、結果未確認にしない。直の送信では、初回でも 401 の後の送り直しでも、確定していないとして返し、送信中の記録を残さず、利用者が押し直せる。HTTP 200 の本文のアイテムの 429 では、送る列は結果未確認にして送り直さず、直の送信は送り直さずに対象を読み直す | 要求全体の 429 を結果未確認にするか、送信中の記録を残すように壊すと落ちる。アイテムの 429 を要求全体の 429 と同じに扱うように壊すと落ちる |
| 13 | 冪等キーを持つ操作は、通信の失敗と 503 で同じアイテムと同じ冪等キーで送り直す | 送り直しで新しい冪等キーを作るか、送り直さないように壊すと落ちる（既存のテスト。退行しない） |
| 14 | `npm run check`・`npm run deps-check`・`npm run knip` が通る | — |

## どこを変えるか

詳細設計はこのセクションに畳む。新設する関数が 0、シグネチャを変える関数が 0 のためである（`eslint.config.js` に足すのは定数だけで、`buildConfig` は引数と返り値を変えない）。

| ファイル | 変える中身 | 決定 |
| --- | --- | --- |
| `docs/design/screens.md` | 新しい節「API へ送る部品」を「オフライン」の節の後に足す。節には次の 4 つを書く。(1) 画面の通信の部品は `packages/contracts/src/client.ts` の `httpTransport` と `apps/web/src/offline/api-transport.ts` の送信の口の 2 つであること。画面のコードはルートごとのクライアント（`apps/web/src/app/operations.ts`）から送信の口を通すこと。生成するのはルートごとに呼べる操作の一覧（`apps/web/src/routes/route-operations.generated.ts`）だけで、#1 の設計の経緯の K2-2 の `apps/web/src/generated/` は使わないこと。(2) 送り先は設定の値の `api_url` で、送る URL は `api_url` に操作の経路をつないだ絶対の URL になること。(3) `fetch` という名前のプロパティを読んでよいのは 4 ファイル（`app/compose.ts`・`sw/service-worker.ts`・`offline/api-transport.ts`・`app/boot.ts`）だけであること。(4) テストの観点として、冪等キーを持たない操作の送り直しの決まり（決定 4 の判定）を書くこと。用語「画面の通信の部品」は、用語集（`docs/glossary/glossary.json`）に設計の段で足してあるので、節ではその語を使う | 1・2・3・4 |
| `docs/design/platform.md` | 横断の部品の表の「外部の呼び出し」の行を直す。画面はこの部品（`outbound`）を使わず、画面の通信の部品を通すと書き、`screens.md` の新しい節へリンクする。依存の検査の規則 `web-uses-browser-core-only` と同じことを述べる | 1 |
| `eslint.config.js` | 定数を 2 つ足す。1 つ目は `WEB_FETCH_FILES` で、`fetch` という名前のプロパティを読んでよい 4 ファイルのパスの一覧である。2 つ目は `fetchPropertySyntax` で、`no-restricted-syntax` の選び方の一覧である。選び方は、`MemberExpression[property.name='fetch'][computed=false]`、`MemberExpression[computed=true][property.value='fetch']`、分割代入の `fetch` のキー（`ObjectPattern > Property[computed=false][key.name='fetch']` と `ObjectPattern > Property[key.value='fetch']`。親のノードを限らないので、変数の宣言と代入のほか、関数の引数・`for-of`・`catch`・入れ子の分割代入にも当たる）、型の位置を除く値としての文字列 `"fetch"`（`Literal[value='fetch']` のうち `TSLiteralType` と `Property` のキーの下に無いもの）である。オブジェクトのリテラルで `fetch` のキーを定義する形（`{ fetch: f }`）は落とさない。`buildConfig` の画面の塊（`{ files: WEB_SRC, rules: syntax(boundarySyntax, plan, routeSyntax) }`）を 2 つに分ける。4 ファイルの外の塊は `ignores: WEB_FETCH_FILES` を持ち、`syntax(boundarySyntax, plan, routeSyntax, fetchPropertySyntax)` にする。4 ファイルの塊は `files: WEB_FETCH_FILES` で、今と同じ `syntax(boundarySyntax, plan, routeSyntax)` にする。`no-restricted-globals` を持つ `boundaryRules` の塊は変えないので、4 ファイルにも直の `fetch` と `window.fetch` の検査が残る。`buildConfig` の引数（`{ planNames }`）と返り値（`tseslint.config` の結果）は変えない。4 ファイルの今の中身は、除外の注釈なしで通る | 3 |
| `knip.jsonc` | `"tags": ["-screenPending"]` とその注記を消す。`apps/web` の注記のうち `apps/web/src/generated/` と K2-2 を前提にする文（生成を置く #2 の Pull Request で `entry` に足すという文）を消す。生成するのはルートごとに呼べる操作の一覧だけと書き直す。`includeEntryExports` と `project` の指定は変えない | 1 |
| `tools/test/knip-config.test.ts` | 削除するテストは 3 種類である。`config.tags` が `["-screenPending"]` であることを求める期待、`@screenPending` で使われない書き出しを外すことを確かめるテスト、`describe("生成した画面の呼び出しを production の入口にする行（K2-2）")` の塊である。塊とあわせて、塊だけが使う補助（`GENERATED_ENTRY` など）も消す。代わりに、`knip.jsonc` が `tags` を持たないことと、`@screenPending` を付けた使われない書き出しも当たることを確かめるテストを足す。`includeEntryExports` と production の実行を確かめるテストは残す。そのテストが置く見本のファイル（`GENERATED`）は `apps/web/src/app/operations.ts` に置き換える | 1 |
| `tools/test/lint-config.test.ts` | 経路の直書きの検査（`describe("…生成した画面の呼び出しは経路を…（K2-2・K2-3）")`）の見本のパス `GENERATED_PATH` を `apps/web/src/app/operations.ts` にし、題から K2-2 を外す。新しい `describe` を足し、テスト設計の受け入れ条件 5・6 の行を縛る。足す確かめは 5 つある。(1) 4 ファイルの外の画面のソースで、テスト設計の受け入れ条件 5 の 1 行目に挙げた 10 の書き方（引数の分割代入は `{ fetch }` と `{ fetch: send }` の両方の見本を置く）がそれぞれ 1 件以上の誤りになる。(2) `apps/web/test`・`packages/contracts/src`・`apps/api/src` では `.fetch` の読み出しが誤りにならない。(3) 4 ファイルの外でも、`{ fetch: f }` と型の位置の `"fetch"` は誤りにならない。(4) 4 ファイルの今の中身が誤り 0 件で通り、4 ファイルでも直の `fetch` と `window.fetch` は誤りになる。(5) 経路の直書き・料金プランの名前・横断の部品の選び方が、4 ファイルにも 4 ファイルの外にも掛かる | 3 |
| `tools/test/deps-config.test.ts` | 許された依存の見本に、起動の組み立て（`apps/web/src/app/compose.ts`）から送信の口を import する辺を足す。送信の口（`apps/web/src/offline/api-transport.ts`）から `@nd-factory/contracts/client` を import する辺も足す。どちらも誤りにならないことを確かめる。画面から `packages/core` の `outbound` を import すると `web-uses-browser-core-only` が 1 件の誤りを出す見本は今のまま残す | 1 |
| `apps/web/test/offline/api-transport.test.ts` | テストを 1 つ足す。`baseUrl: "https://api.example.com"` で送信の口を作り、操作を呼ぶ。渡した `fetch` の偽物が受けた URL が `https://api.example.com/v1/` で始まることを確かめる | 2 |
| `apps/web/test/offline/send.test.ts` | `classifyResult` のテストを足す。対象は `idempotent: false` で、かつ `resendableWithoutKey` の無い操作である。通信の失敗・503・本文が API の形でない応答は、送り直さずに結果未確認にする。要求全体の 429 は、何回目でも待機の期限を書いて送り直しを待ち、結果未確認にしない。HTTP 200 の本文のアイテムの 429 は、送り直さずに結果未確認にする。判定の関数は変えない | 4 |
| `apps/web/test/write.test.ts` | `classifyDirect` と `direct` のテストを足す。対象は `REPEATABLE` に無く、冪等キーを持たない操作である。通信の失敗・503・本文が API の形でない応答では、送り直さずに対象を読み直す。要求全体の 429 では、初回でも 401 の後の送り直しでも確定していないとして返し、送信中の記録を残さない。アイテムの 429 では、送り直さずに対象を読み直す。判定の関数は変えない | 4 |

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #92 | 実装する | — | `docs/design/screens.md`、`docs/design/platform.md`、`eslint.config.js`、`knip.jsonc`、`tools/test/lint-config.test.ts`、`tools/test/knip-config.test.ts`、`tools/test/deps-config.test.ts`、`apps/web/test/offline/api-transport.test.ts`、`apps/web/test/offline/send.test.ts`、`apps/web/test/write.test.ts` |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 送り直してよい要求の条件は HTTP の仕様が、ブラウザーの `fetch` の失敗の形は Fetch の標準が決める |
| 主要な製品 | 調べる | 冪等でない要求を通信の失敗のときにどう扱うかを、決済の API の送り直しの指針と比べる |
| ライブラリとサービス | 調べる | 送り直しを持つ HTTP のライブラリを使うかと、ESLint の組み込みの規則で大域の名前をどこまで落とせるかを決める |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | RFC 9110 の冪等なメソッド（9.2.2）と、送り直しの指針の草案（draft-nottingham-httpbis-retry） | GET・PUT・DELETE などは冪等で、POST と PATCH は冪等でない。冪等でない要求は、実行されていないと分かるときだけ自動で送り直してよい。5xx は実行されなかった印にならない | 冪等キーを持たない操作は、処理の前に拒んだと分かる 429 と 401 だけで送り直し、503 では送り直さない（決定 4） | https://datatracker.ietf.org/doc/html/draft-nottingham-httpbis-retry （2026-12-02） |
| STD2 | WHATWG Fetch | `fetch()` は通信の誤りをすべて同じ `TypeError` で返し、詳細を攻撃者に見せないため分けない。HTTP の誤りの状態は通常の応答として返す | 通信の失敗では届いたかを見分けられないので、送り直しを冪等キーの有無で分ける（決定 4） | https://fetch.spec.whatwg.org/ ・ https://lists.w3.org/Archives/Public/public-webapps-github/2019Aug/0976.html （2026-12-02） |
| STD3 | The Idempotency-Key HTTP Header Field（IETF の草案 07） | POST と PATCH を、冪等キーで送り直しても 1 回だけ実行されるようにする | 冪等キーを持つ操作は同じキーで送り直す（決定 4）。キーは今のとおりアイテムの項目で送る。ヘッダーへ移すと API の操作の形が変わり、要求の範囲（公開インタフェースは変えない）を超えるので、移さない | https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-07.html （2026-12-02） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | Stripe の API | 通信の失敗のときは同じ冪等キーと同じ値で送り直す。キーの期限までに結果が分からなければ、送り直さずに対象を読んで結果を突き合わせる。結果が分かる前に新しいキーで始め直さない | 冪等キーを持つ操作は同じキーで送り直し、上限と期限で止めて読み直す今の形を保つ（決定 4） | https://docs.stripe.com/error-low-level ・ https://docs.stripe.com/api/idempotent_requests （2026-12-02） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | ky | 2.2.0 | MIT | 2026-10-09 | 無し | 満たさない。送り直しを既定で冪等なメソッド（GET・PUT など）に限り、POST は送り直さない点は決定 4 と同じ考え方だが、API の操作はすべて POST で、冪等キーの有無と操作の区分で分ける判定を持たない。画面の送り直しは端末のデータベースの送る列と結び付いており、ライブラリの送り直しと二重になる | `npm view ky`（2026-12-02）・ https://unpkg.com/browse/ky@2.2.0/distribution/types/retry.d.ts （2026-12-02） |
| LIB2 | ofetch | 1.5.1 | MIT | 2025-11-01 | 無し | 満たさない。本文を持たないメソッドだけを既定で送り直し、LIB1 と同じ理由で操作ごとの判定を持たない | `npm view ofetch`（2026-12-02）・ https://www.mintlify.com/unjs/ofetch/features/auto-retry （2026-12-02） |
| LIB3 | ESLint の `no-restricted-globals`（`checkGlobalObject`）と `no-restricted-syntax` | 10.15.0（リポジトリで使っているバージョン。登録簿の最新は 10.16.0） | MIT | 2026-11-27 | 無し | 満たす。`no-restricted-globals` は既定で `globalThis`・`self`・`window` からの参照を落とすが、別の名前で受けた大域のオブジェクトは見ない。`no-restricted-syntax` の選び方で `fetch` という名前のプロパティの読み出しを落とせる（決定 3） | https://eslint.org/docs/rules/no-restricted-globals （2026-12-02）・`node -e 'require("eslint/package.json").version'`・`npm view eslint`（2026-12-02） |
| LIB4 | typescript-eslint（型の情報を使う規則） | 8.74.0 | MIT | 2026-11-26 | 無し | 満たさない。型の情報で大域のオブジェクトの `fetch` を見分ける規則は組み込みに無く、作っても狭い型で受けた引数を見分けられない（決定 3） | `npm view typescript-eslint`（2026-12-02） |

### 確認できなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| Fetch の標準の「network error」の規範の文 | WHATWG fetch standard network error rejects TypeError の検索 | 検索の結果は標準の冒頭だけで、規範の文の位置を取得できなかった。編集者のメーリングリストの投稿で振る舞いを確認した |
| RFC 9110 の 9.2.2 の原文 | RFC 9110 idempotent methods automatic retry client の検索 | 検索の結果は草案とメーリングリストで、RFC の原文の取得は試していない |

調べた量: 候補 8 件・取得の試み 9 回。
