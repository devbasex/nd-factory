# 画面の通信の部品（API へ送る部品の置き場・送り先・大域の `fetch` を読む場所・送り直しの決まり）

## 概要

画面（`apps/web`）が API へ要求を送るときは、画面の通信の部品を通す。部品は、スキーマの正本の送り方（`httpTransport`）と画面の送信の口の 2 つである。

- 送り先は画面の設定の値（`/config.json`）の `api_url` で、画面とは別のオリジン（API Gateway）である。送る URL は `api_url` に操作の経路（`/v1/...`）をつないだ絶対の URL になる
- 画面のソース（`apps/web/src`）で `fetch` という名前のプロパティを読んでよいのは 4 つのファイルだけで、ほかのファイルで読むと ESLint が落とす
- 冪等キーを持たず 2 回実行すると結果が変わり得る操作は、API が処理の前に拒んだと分かる応答（要求全体の 429 と 401）のときだけ自動で送り直す

設計の正は [画面の設計の「API へ送る部品」](../design/screens.md#api-へ送る部品) にある。この文書は、その決まりが今のコードと検査でどう守られているかを書く。

## 用語

語の意味は [用語集](../glossary.md) に従う。「画面の通信の部品」の定義は用語集にある。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| 許す 4 ファイル | 画面のソースのうち、`fetch` という名前のプロパティを読んでよいファイル。`eslint.config.js` の `WEB_FETCH_FILES` |
| 要求全体の 429・401 | HTTP の応答のステータスそのものが 429・401 の場合。HTTP 200 の本文の `results` の中でアイテムごとに返る 429（アイテムの 429）は含まない |
| 送る列 | オフラインのときに押した確定待ちの操作を端末に貯め、つながってから送る仕組み（[端末のデータとそろえ方の仕様](./screen-offline-data.md)） |
| 直の送信 | つながっているときに、送る列を通さずにその場で送る書き込み（`apps/web/src/screens/shared/write.ts`） |

## 構成要素と責務

| 要素 | 置き場 | 責務 |
| --- | --- | --- |
| スキーマの正本の送り方 `httpTransport` | `packages/contracts/src/client.ts` | `POST <baseUrl>/v1/<entity>/<verb>` の URL・見出し・JSON の本文を組み、引数で受けた `fetch` で送る（[スキーマの正本と横断の部品の仕様](./contracts-and-core.md)） |
| 画面の送信の口 | `apps/web/src/offline/api-transport.ts` | サインインのロックと送るセッションの照合を通してから `httpTransport` を呼び、通信の失敗を `network` に分ける（[画面の基盤の仕様](./screen-foundation.md)） |
| ルートごとのクライアント | `apps/web/src/app/operations.ts` | ルートごとに呼べる操作の一覧（`apps/web/src/routes/route-operations.generated.ts`。生成物）で操作の名前と型を絞り、送信の口を通して送る |
| 起動の組み立て | `apps/web/src/app/compose.ts` | 大域の `fetch` を取り出し、送信の口へ渡す |
| 起動の処理 | `apps/web/src/app/boot.ts` | 設定の値の `api_url` を送信の口の `baseUrl` に渡す。渡された `fetch` で設定の値を読む |
| ESLint の設定 | `eslint.config.js` | 許す 4 ファイルの外で `fetch` という名前のプロパティを読むコードを落とす |
| 送り直しの判定 | `apps/web/src/offline/send.ts` の `classifyResult`、`apps/web/src/screens/shared/write.ts` の `classifyDirect` と `direct` | 応答ごとに、送り直すか・結果未確認にするかを決める |

```mermaid
graph TD
    C["起動の組み立て<br/>大域の fetch を取り出す"] -->|"fetch を渡す"| S["送信の口<br/>ロック・照合・通信の失敗の分類"]
    B["起動の処理<br/>設定の値の api_url"] -->|"baseUrl"| S
    R["ルートごとのクライアント"] --> S
    S --> H["スキーマの正本の送り方<br/>api_url + /v1/..."]
    H -->|"別のオリジンへ POST"| API["API Gateway"]
    L["ESLint<br/>4 ファイルの外の .fetch を落とす"] -.->|"守る"| C
```

## 背景

画面が API へ送る仕組みは画面の基盤と機能の画面の課題で作られたが、置き場と送り先は確定仕様にだけ書かれ、設計書の横断の部品の表（画面も `outbound` を使うと読めた）と食い違っていた。大域の `fetch` を呼ぶ場所も、書き方の約束だけで守られていた。主な判断は次のとおりである。

| 判断 | 理由 |
| --- | --- |
| 部品を `packages/contracts` の `httpTransport` と `apps/web` の送信の口の 2 つに置く | 操作の経路と本文の形はスキーマの正本の操作の定義から決まる。`packages/core` へ移すと、送り方とダミーの送り方（`createDummyTransport`）が 2 つのパッケージに分かれる。`apps/web` へ移すと、AI のエージェントや連携するシステムの呼び手が同じ組み方をコピーすることになる |
| 操作ごとの呼び出しを生成しない | 操作の定義から実行時に組む汎用のクライアントとルートごとのクライアントが既にあり、生成すると同じ呼び出しを 2 通りに持つ。#1 の設計の経緯の K2-2 が決めた置き場 `apps/web/src/generated/` は使わない |
| 送り先を別のオリジンの `api_url` のままにする | API は AI のエージェントと連携するシステムも直に呼ぶので、端点を API Gateway の 1 つに保つ。代わりに、ブラウザーが CORS の事前の要求を送り、API Gateway の CORS の設定が画面のオリジンを許し続ける必要がある |
| 検査を、型の情報ではなく構文で、どの値のプロパティかを見分けずに掛ける | 引数を `{ fetch: typeof fetch }` のような狭い型で受けると、型からは大域のオブジェクトと見分けられないため |
| 冪等キーを持たない操作を通信の失敗・503 で送り直さない | ブラウザーの `fetch` は、接続できなかったときと、届いた後に応答を失ったときに、同じ `TypeError` を返す。HTTP の仕様でも 5xx は実行されなかった印にならない。送り直すと同じ操作が 2 回実行され得る |

## 対象範囲

- 含む: 画面の通信の部品の置き場と送り先、`fetch` という名前のプロパティを読む場所の検査、生成物の置き場の記述（`knip.jsonc`）、冪等キーを持たない操作の送り直しの判定を縛るテスト
- 含まない: API の側（`apps/api`）の外部の呼び出しの部品（`packages/core` の `outbound`）、送り直しの回数と待ち時間の値（[端末のデータとそろえ方の仕様](./screen-offline-data.md)）、暫定の `PUT /v1/users` の呼び出し（`apps/web/src/users-client.ts` の `fetchSelf`。[#4](https://github.com/devbasex/nd-factory/issues/4) が消す）

## 仕様

### 常に成り立つ条件

- 画面のコードは、横断の部品の `outbound` を使わない。画面が使える `packages/core` のモジュールは `clock`・`ids`・`redact`・`log` だけである（依存の検査の規則 `web-uses-browser-core-only`）
- 画面（`apps/web/src/screens/`）は、送信の口と汎用のクライアントを値として import しない（依存の検査の規則 `screens-use-route-client-only`）。操作はルートごとのクライアントから呼ぶ
- 画面の通信の部品のどちらも大域の `fetch` を読まず、起動の組み立てから渡された関数で送る
- 送る URL は常に `api_url` から始まる絶対の URL で、画面のオリジンへの相対のパスにならない
- 許す 4 ファイルの一覧は `eslint.config.js` の `WEB_FETCH_FILES` の 1 か所だけにあり、[画面の設計の表](../design/screens.md#大域の-fetch-を読む場所) と同じである
- 検査を除外の注釈（`eslint-disable`）で通さない。許す 4 ファイルの今の中身は、注釈なしで lint を通る

### 送り先

起動の処理（`app/boot.ts`）が設定の値の `api_url` を送信の口の `baseUrl` に渡し、`httpTransport` が `baseUrl` に操作の経路をつなぐ。たとえば `api_url` が `https://api.example.com` なら、要求の URL は `https://api.example.com/v1/` で始まる。`api_url` の値は設置のコマンドが、アプリのスタックの API Gateway の端点（末尾に `/` の無い URL）から書く。

### 大域の `fetch` を読む場所

画面のソースで `fetch` という名前のプロパティを読んでよいのは、次の 4 ファイルだけである。

| ファイル | 読むもの |
| --- | --- |
| `apps/web/src/app/compose.ts`（起動の組み立て） | 大域の `fetch`。取り出して送信の口へ渡す |
| `apps/web/src/sw/service-worker.ts`（Service Worker） | 大域の `fetch`。画面の設定の値と画面の殻を読む。API への要求は送らない |
| `apps/web/src/offline/api-transport.ts`（送信の口） | 渡された関数 |
| `apps/web/src/app/boot.ts`（起動の処理） | 渡された関数 |

ESLint の検査は次の 3 つで組む。

| 規則 | 掛かる範囲 | 落とすもの |
| --- | --- | --- |
| `no-restricted-globals`（`checkGlobalObject: true`） | 画面のソース全体（許す 4 ファイルを含む） | 直の `fetch`。`window`・`self`・`globalThis`・`global` からの参照（`window.fetch` など） |
| `no-restricted-syntax` の大域のオブジェクトからの分割代入 | 画面のソース全体（許す 4 ファイルを含む） | `const { fetch } = window` のような、大域のオブジェクトの名前から直に受ける分割代入 |
| `no-restricted-syntax` の `fetchPropertySyntax` | 許す 4 ファイルの外の画面のソース | `fetch` という名前のプロパティの読み出し全般（下の表） |

`fetchPropertySyntax` の選び方は次のとおりである。どの値のプロパティかを見分けないので、大域のオブジェクトをどんな名前の変数や引数で受けても落ちる。

| 選び方 | 落とす書き方の例 |
| --- | --- |
| `MemberExpression[computed=false][property.name='fetch']` | `win.fetch(...)`・`deps.fetch` |
| `MemberExpression[computed=true][property.value='fetch']` | `x["fetch"]` |
| `ObjectPattern > Property[computed=false][key.name='fetch']` | `const { fetch } = w`・`function send({ fetch }: Window)`・`function request({ fetch: send }: Window)`。親のノードを限らないので、関数の引数・`for-of`・`catch`・入れ子の分割代入にも当たる |
| `ObjectPattern > Property[key.value='fetch']` | `const { "fetch": f } = w` |
| `Literal[value='fetch']:not(TSLiteralType > Literal):not(Property > Literal.key)` | `Reflect.get(x, "fetch")` のような値としての文字列 |

- 落とさないもの: オブジェクトのリテラルで `fetch` のキーを定義する形（`{ fetch: f }`）と、型の位置の文字列 `"fetch"`
- ESLint は同じ規則を後の塊で上書きするので、`buildConfig` は画面の `no-restricted-syntax` を 2 つの塊に分ける。許す 4 ファイルの外の塊（`ignores: WEB_FETCH_FILES`）は、横断の部品・料金プランの名前・経路の直書きの選び方に `fetchPropertySyntax` を加える。許す 4 ファイルの塊（`files: WEB_FETCH_FILES`）は、前の 3 つの選び方だけを持つ。どちらの塊にも既存の画面の規則が掛かる
- 画面の外（`apps/web/test`・`packages/*`・`apps/api`）には `fetchPropertySyntax` を掛けない。テストとスキーマの正本の `httpTransport` は `fetch` を読む
- 実行時に名前を組む書き方（`x["fe" + "tch"]`）は構文の検査で見分けられないので、レビューで見る
- `XMLHttpRequest`・`WebSocket`・`EventSource`・`navigator.sendBeacon` のような `fetch` 以外の送り方は、この検査の外である

### 冪等キーを持たない操作の送り直し

冪等キーを持たず 2 回実行すると結果が変わり得る操作は、API が処理の前に拒んだと分かる応答（要求全体の 429 と 401）のときだけ自動で送り直す。判定は送る列の `classifyResult` と直の送信の `classifyDirect`・`direct` にある。

| 受けた応答 | 送る列 | 直の送信 |
| --- | --- | --- |
| 要求全体の 429 | 何回目に受けても、待機の期限を書いてから送り直す。結果未確認の保留にしない | 自動で送り直さない。初回でも 401 の後の送り直しで受けても、確定していないとして返し、送信中の記録を残さず、利用者が押し直せる状態に戻す |
| 401 | サインインの手順の後に送り直す | サインインを取り直した後に 1 回だけ送り直す |
| 通信の失敗（`TypeError`）・503・本文が API の形でない応答 | 自動で送り直さず、結果未確認の保留にする | 自動で送り直さず、結果未確認にして対象を読み直す |
| アイテムの 429（HTTP 200 の本文） | 自動で送り直さず、結果未確認の保留にする | 自動で送り直さず、結果未確認にして対象を読み直す |

- 冪等キーを持つ操作は、通信の失敗と 503 で、同じアイテムと同じ冪等キーで送り直す
- 冪等キーを持たなくても 2 回実行して結果が変わらない操作（送る列の区分の `resendableWithoutKey` と、直の送信の `REPEATABLE`）は、この制限を受けない
- 送り直しの回数・待ち時間・保留の扱いは [端末のデータとそろえ方の仕様](./screen-offline-data.md) にある

### 生成物の置き場

操作ごとの呼び出しは生成しない。生成するのはルートごとに呼べる操作の一覧（`apps/web/src/routes/route-operations.generated.ts`）だけである。`knip.jsonc` の `apps/web` の注記はこの置き場を指し、使われない書き出しの報告から外すタグの指定（`tags`）を持たない。

## データ・設定

| 設定 | 置き場 | 値 |
| --- | --- | --- |
| 送り先 | 画面の設定の値 `/config.json` の `api_url` | API Gateway の端点。例とテストでは `https://api.example.com` などの作り物の値だけを使う |
| 許す 4 ファイル | `eslint.config.js` の `WEB_FETCH_FILES` | 上の「大域の `fetch` を読む場所」の表の 4 つ |
| `fetch` の読み出しの選び方 | `eslint.config.js` の `fetchPropertySyntax` | 上の選び方の表の 5 つ。誤りの文は「外部の呼び出し…。画面は画面の通信の部品を通して送る」 |
| knip の `apps/web` | `knip.jsonc` | `entry` は Service Worker の起点、`includeEntryExports: true`、`tags` は持たない |

## 外部連携

| 相手 | 内容 |
| --- | --- |
| API Gateway | 画面とは別のオリジンへ `POST <api_url>/v1/<entity>/<verb>` を送る。ブラウザーが CORS の事前の要求を送るので、API Gateway の CORS の設定が画面のオリジンを許す必要がある |

## エラー処理

| 場面 | 振る舞い |
| --- | --- |
| 許す 4 ファイルの外で `fetch` という名前のプロパティを読む | `npm run lint` が `no-restricted-syntax` の誤りで落ちる |
| 許す 4 ファイルで直の `fetch` か `window.fetch` を書く | `npm run lint` が `no-restricted-globals` の誤りで落ちる |
| 新しいファイルで渡された関数を `fetch` という名前のプロパティで受ける | 設計書の表と `WEB_FETCH_FILES` の両方を直すまで lint が落ちる |
| 画面から `outbound` などを import する | `npm run deps-check` が `web-uses-browser-core-only` の誤りで落ちる |
| 応答ごとの送り直し | 上の「冪等キーを持たない操作の送り直し」の表のとおり |

## セキュリティ

- 画面からの送信は送信の口を通るので、サインインのロックと送るセッションの照合を必ず通る。照合が外れたら `fetch` を呼ばない
- 冪等キーを持たない操作を、届いたか分からない失敗で送り直さないので、同じ操作が利用者の意図せず 2 回実行されない

## 運用

- 画面に `fetch` を読むファイルを足すときは、[画面の設計の表](../design/screens.md#大域の-fetch-を読む場所) と `WEB_FETCH_FILES` を同じ変更で直す
- 手元の確かめは `npm run check`・`npm run deps-check`・`npm run knip`

## テスト観点

| 観点 | テスト |
| --- | --- |
| `baseUrl: "https://api.example.com"` の送信の口で操作を呼ぶと、渡した `fetch` が受ける URL が `https://api.example.com/v1/` で始まる | `apps/web/test/offline/api-transport.test.ts` |
| 許す 4 ファイルの外で、直の `fetch`・`window.fetch`・`self.fetch`・`globalThis.fetch`・大域のオブジェクトからの分割代入・別の名前の変数や引数で受けてからの `.fetch`・関数の引数の分割代入（`{ fetch }` と `{ fetch: send }`）・`x["fetch"]`・`Reflect.get(x, "fetch")` がそれぞれ 1 件以上の誤りになる | `tools/test/lint-config.test.ts` |
| `apps/web/test`・`packages/contracts/src`・`apps/api/src` では `.fetch` の読み出しが誤りにならない。許す 4 ファイルの外でも `{ fetch: f }` と型の位置の `"fetch"` は誤りにならない | `tools/test/lint-config.test.ts` |
| 許す 4 ファイルの今の中身が誤り 0 件で通り、4 ファイルでも直の `fetch` と `window.fetch` は誤りになる。経路の直書き・料金プランの名前・横断の部品の選び方が、4 ファイルにも外にも掛かる | `tools/test/lint-config.test.ts` |
| 経路の直書きの検査の見本を `apps/web/src/app/operations.ts` に置き、経路の登録から読む見本は誤り 0 件、経路を文字のまま書く見本は誤り 1 件 | `tools/test/lint-config.test.ts` |
| 起動の組み立てから送信の口へ、送信の口から `@nd-factory/contracts/client` への import が依存の検査を通る。画面から `outbound` を import すると `web-uses-browser-core-only` が落とす | `tools/test/deps-config.test.ts` |
| `knip.jsonc` が `tags` を持たず、`@screenPending` を付けた使われない書き出しも knip の誤りになる | `tools/test/knip-config.test.ts` |
| 冪等キーを持たない操作で、通信の失敗・503・本文が API の形でない応答・アイテムの 429 を受けると送り直さずに結果未確認にする。要求全体の 429 は何回目でも待機の期限を書いて送り直しを待つ | `apps/web/test/offline/send.test.ts` |
| 同じ操作の直の送信で、通信の失敗・503・本文が API の形でない応答・アイテムの 429 では送り直さずに対象を読み直す。要求全体の 429 は初回でも 401 の後でも確定していないとして返し、送信中の記録を残さない | `apps/web/test/write.test.ts` |
| 冪等キーを持つ操作は、通信の失敗と 503 で同じアイテムと同じ冪等キーで送り直す | `apps/web/test/offline/send.test.ts` |

## 関連リンク

- [画面の設計の「API へ送る部品」](../design/screens.md#api-へ送る部品)
- [プラットフォームの設計の横断の部品の保存先の基準](../design/platform.md#横断の部品の保存先の基準)
- [画面の基盤の仕様](./screen-foundation.md)・[端末のデータとそろえ方の仕様](./screen-offline-data.md)・[スキーマの正本と横断の部品の仕様](./contracts-and-core.md)
- 課題: 画面が API へ要求を送る部品の置き場・送り先・送り直しの決まりを設計書に書く（ https://github.com/devbasex/nd-factory/issues/92 ）
