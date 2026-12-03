# 92: 画面の通信の部品: 画面から API へ送る部品の置く場所・送り先・送り直しの決まりを設計書に書き、大域の `fetch` を読む場所を ESLint で守る

受け入れ条件のハッシュ値: #92=835c4dd4af9f

## 関連リンク

- 要求仕様: [issue-92-requirements.md](./issue-92-requirements.md)（元の課題は [#92](https://github.com/devbasex/nd-factory/issues/92)）。受け入れ条件は番号で指す
- 設計書: [issue-92-design.md](./issue-92-design.md)。詳細設計は設計書の「どこを変えるか」に畳んである（新設する関数 0・シグネチャを変える関数 0）
- モード: `standard`（工程の入力）。触るファイルが 10 あり、実装計画を省く条件（触るファイル 4 以下）を外れるので書く

## 修正対象

設計書の「どこを変えるか」の表から写す。行ごとの中身は設計書が正である。

| ファイル | 変える中身 |
| --- | --- |
| `docs/design/screens.md` | 新しい節「API へ送る部品」を「オフライン」の節の後に足す（部品の置く場所・送り先・`fetch` を読んでよい 4 ファイル・冪等キーを持たない操作の送り直しのテストの観点） |
| `docs/design/platform.md` | 横断の部品の表の「外部の呼び出し」の行に、画面は `outbound` を使わず画面の通信の部品を通すと書き、`screens.md` の新しい節へリンクする |
| `eslint.config.js` | 定数 `WEB_FETCH_FILES` と `fetchPropertySyntax` を足し、`buildConfig` の画面の塊を 4 ファイルの外と 4 ファイルの 2 つに分ける |
| `knip.jsonc` | `"tags": ["-screenPending"]` とその注記、`apps/web/src/generated/` と K2-2 を前提にする注記を消す |
| `tools/test/knip-config.test.ts` | `-screenPending` と K2-2 の入口の行を求めるテストを消し、`tags` を持たないことを確かめるテストを足す。見本のファイルを `apps/web/src/app/operations.ts` にする |
| `tools/test/lint-config.test.ts` | 経路の直書きの検査の見本のパスを `apps/web/src/app/operations.ts` にし、`fetch` のプロパティの検査の `describe` を足す |
| `tools/test/deps-config.test.ts` | 起動の組み立てから送信の口へ、送信の口から `@nd-factory/contracts/client` への辺が誤りにならない見本を足す |
| `apps/web/test/offline/api-transport.test.ts` | `baseUrl: "https://api.example.com"` で送る URL が `https://api.example.com/v1/` で始まるテストを足す |
| `apps/web/test/offline/send.test.ts` | 冪等キーを持たない操作の `classifyResult` のテストを足す |
| `apps/web/test/write.test.ts` | 冪等キーを持たない操作の `classifyDirect` と `direct` のテストを足す |

## タスク分解

変更の種類は機能追加なので、Task 1 と Task 2 で今の送り先・依存・送り直しの判定を縛るテストを先に置く。判定の関数・送信の口・依存の規則は変えないので、この 2 つは書いた時点で通る。その後に、振る舞いを変える ESLint の検査（Task 3）、置く場所の記述の揃え（Task 4）、設計書の節（Task 5）の順に進める。

### Task 1: 送り先と依存の辺を縛るテストを足す

- **対象ファイル:** `apps/web/test/offline/api-transport.test.ts`、`tools/test/deps-config.test.ts`
- **変更内容:** 設計書の「どこを変えるか」の 2 つの行のとおり。送信の口に `baseUrl: "https://api.example.com"` を渡して操作を呼び、渡した `fetch` の偽物が受けた URL を確かめる。依存の検査の見本に、許された 2 つの辺を足す。`outbound` を import すると落ちる今の見本は残す
- **満たす受け入れ条件:** 4・7・8
- **進め方:** 今の振る舞いを縛るテストなので、書いた時点で通ることを確かめる（失敗するテストから始めない）。`baseUrl` をつながないように一時的に壊すと落ちることを一度確かめる

### Task 2: 冪等キーを持たない操作の送り直しの判定を縛るテストを足す

- **対象ファイル:** `apps/web/test/offline/send.test.ts`、`apps/web/test/write.test.ts`
- **変更内容:** 設計書の決定 4 とテスト設計の行 11・12・13 のとおり。通信の失敗・503・本文が API の形でない応答・HTTP 200 の本文のアイテムの 429 では送り直さず、要求全体の 429 では結果未確認にしないことを、送る列（`classifyResult`）と直の送信（`classifyDirect`・`direct`）の両方で確かめる。判定の関数は変えない
- **満たす受け入れ条件:** 11・12・13
- **進め方:** 今の振る舞いを縛るテストなので、書いた時点で通ることを確かめる。判定を `retry` か `again` にするように一時的に壊すと落ちることを一度確かめる

### Task 3: `fetch` という名前のプロパティを読むコードを ESLint で 4 つのファイルに限る

- **対象ファイル:** `eslint.config.js`、`tools/test/lint-config.test.ts`
- **変更内容:** 設計書の決定 3 と「どこを変えるか」の `eslint.config.js` の行のとおり。`WEB_FETCH_FILES` と `fetchPropertySyntax` を足し、画面の塊を 2 つに分ける。テストは新しい `describe` に、テスト設計の行 5・6 の確かめを置く。関数の引数の分割代入（`function send({ fetch }: Window)` と `function request({ fetch: send }: Window)`）が、4 ファイルの外で誤りになる確かめを含める
- **満たす受け入れ条件:** 5・6
- **進め方:** 失敗するテスト（4 ファイルの外の 10 の書き方がそれぞれ 1 件以上の誤りになる）→ 通す最小実装 → 整理。4 ファイルの今の中身が誤り 0 件で通ること、既存の画面の規則が 4 ファイルにも外にも掛かることを同じ `describe` で見る

### Task 4: 生成した呼び出しの置く場所の記述を、ルートごとのクライアントに揃える

- **対象ファイル:** `knip.jsonc`、`tools/test/knip-config.test.ts`、`tools/test/lint-config.test.ts`
- **変更内容:** 設計書の決定 1 と「どこを変えるか」の 3 つの行のとおり。`knip.jsonc` から `tags` と K2-2 の注記を消す。`knip-config.test.ts` は `-screenPending` と K2-2 の入口の行のテストと補助（`GENERATED_ENTRY` など）を消し、見本 `GENERATED` を `apps/web/src/app/operations.ts` にする。`lint-config.test.ts` の経路の直書きの検査の `GENERATED_PATH` を `apps/web/src/app/operations.ts` にし、題から K2-2 を外す
- **満たす受け入れ条件:** 9・14
- **進め方:** 失敗するテスト（`knip.jsonc` が `tags` を持たない・`@screenPending` を付けた使われない書き出しも knip の誤りになる）→ `knip.jsonc` を直す → 整理。最後に `npm run check`・`npm run deps-check`・`npm run knip` を通す

### Task 5: 画面の設計書に「API へ送る部品」の節を足し、横断の部品の表を直す

- **対象ファイル:** `docs/design/screens.md`、`docs/design/platform.md`
- **変更内容:** 設計書の「どこを変えるか」の 2 つの行のとおり。許す 4 ファイルは Task 3 の `WEB_FETCH_FILES` と同じにする。用語「画面の通信の部品」は用語集に設計の段で足してあるので、節ではその語を使う
- **満たす受け入れ条件:** 1・2・3・10
- **進め方:** 文書の変更なのでテスト駆動を適用しない。節が置く場所・送り先・許す 4 ファイル・送り直しの観点のすべてを持ち、表の行が `web-uses-browser-core-only` と食い違わないことを差分で読んで確かめる

## レビューの単位

1 つの課題で見込みが 600 行あり、目安の 400 行を超えるので、触るファイルの重ならない 2 つの単位に分ける。今の振る舞いを縛るテストの単位と、ESLint の検査・置く場所の記述・設計書の単位である。2 つは型も関数も共有しないので、どちらも単独でテストが通り、並列に流れる。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 送り先と送り直しの退行テスト | Task 1・2 | 92:4・92:7・92:8・92:11・92:12・92:13 | 270 | 1 | 無し | 1 |  |
| fetch の検査と置く場所の記述 | Task 3・4・5 | 92:1・92:2・92:3・92:5・92:6・92:9・92:10・92:14 | 330 | 1 | 無し | 2 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 1 | 送り先と送り直しの退行テスト、fetch の検査と置く場所の記述 | 送り先と送り直しの退行テスト: fetch の検査と置く場所の記述<br>fetch の検査と置く場所の記述: 送り先と送り直しの退行テスト | 無し |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のコードのファイルは `eslint.config.js` の 250 行で、足すのは定数 2 つと塊の分け方だけである。5 タスクのうち同じファイルを触るのは `lint-config.test.ts`（Task 3・4）の 1 組で、触る `describe` が分かれる。触る既存のテストのファイル 6 つは今 3,092 行あり、テストは 160 件ある |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | しない | 2 つの単位は同じファイルを触らない。テストを足すだけの単位と検査の設定を変える単位で、同じ形の処理も無い |

## リスクと対処

| リスク | 対処 |
| --- | --- |
| `eslint.config.js` の画面の塊を 2 つに分けると、後の塊の `no-restricted-syntax` が前の塊の選び方（経路の直書き・料金プランの名前・横断の部品）を上書きして消す | Task 3 のテストで、既存の画面の規則が 4 ファイルにも外にも掛かることを確かめる（設計書の「影響と危険」） |
| `fetchPropertySyntax` の文字列の選び方が、型の位置の `"fetch"` やオブジェクトのリテラルの `fetch` のキーまで拾い、ダミーの送り先と起動の組み立ての型が落ちる | Task 3 のテストで、`{ fetch: f }` と型の位置の `"fetch"` が誤りにならないことを確かめる |
| 同じく `app/boot.ts` を触る #4 が先にマージされる | 許すファイルの一覧は #4 の後も変わらない（設計書の「影響と危険」）。衝突したら `develop` を取り込んでから Task 3 のテストを打ち直す |

## 完了の定義

- [ ] 受け入れ条件 1〜14 をすべて満たし、条件ごとに検証手段と結果が対応している。単体テストは `npx vitest run tools/test/lint-config.test.ts tools/test/knip-config.test.ts tools/test/deps-config.test.ts apps/web/test/offline/api-transport.test.ts apps/web/test/offline/send.test.ts apps/web/test/write.test.ts`、条件 1〜3・10 は設計書の差分を読んで判定する
- [ ] `npm run check`・`npm run deps-check`・`npm run knip` が通る
