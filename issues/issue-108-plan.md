# セッションの取り消しの行: 行を残す長さを送り直しの猶予を含む長さにし、token の寿命をスタックで指定する実装計画（#108）

受け入れ条件のハッシュ値: #108=49e3b3e353cb

## 関連リンク

- 要求仕様: [issue-108-requirements.md](./issue-108-requirements.md)（元の Issue は [#108](https://github.com/devbasex/nd-factory/issues/108)）。受け入れ条件は `108:<番号>` で指す
- 設計書: [issue-108-design.md](./issue-108-design.md)。詳細設計は設計書の「どこを変えるか」に畳んである（新設する関数 0・シグネチャを変える関数 0）
- モード: `standard`（工程の入力）。スプリントの課題が 4 つ（#106・#107・#108・#158）なので、実装計画を省ける条件（課題 1）に当たらず、実装計画を書く

## 修正対象

設計書の「どこを変えるか」の表から写す。行ごとの中身は設計書が正である。

| ファイル | 変える中身 |
| --- | --- |
| `packages/contracts/src/tokens.ts` | 定数 `REFRESH_TOKEN_LIFETIME_MS` と `ACCESS_TOKEN_LIFETIME_MS` を置く |
| `packages/core/src/auth/authenticate.ts` | `SESSION_REVOKED_KEEP_MARGIN_MS` と `SESSION_REVOKED_KEEP_MS`（2 つの寿命・猶予・余裕の和）を公開の定数で置く。猶予の値と認証の分岐は変えない |
| `packages/contracts/src/rows/users.ts` | 取り消しの行の `expire_at` のコメントに、定数の置き場所と、長さが猶予を含むことを書く。行の形は変えない |
| `infra/lib/app-stack.ts` | `userPool.addClient("WebClient", …)` に 2 つの寿命を定数で指定する |
| `packages/core/test/auth.test.ts` | 定数の値と和の関係を確かめる |
| `infra/test/app-stack-login.test.ts` | 合成したすべてのアプリのクライアントの 2 つの寿命を、単位で換算して定数と比べる。期待値 `clientProps` に寿命と単位を足す |
| `docs/design/data.md`・`docs/design/detail.md`・`docs/design/platform.md` | 設計書の「影響と危険」の全体の設計の文書の行のとおり。詳細設計の単体テストの観点に、猶予の 1 秒前の送り直しを足す |
| `issues/issue-4-requirements.md` | `sessions.delete` が `expire_at` を `SESSION_REVOKED_KEEP_MS` で書くことを受け入れ条件に足す |

## タスク分解

分け方と順番の理由: 変更の種類は不具合なので、再現のテストを最初に置く。Task 1 の再現のテストは、行を残す長さが猶予の終わりの 1 秒前まで届くこと（今は 31 日で届かないので落ちる）を定数で縛る。Task 2 のスタックの指定は、Task 1 で置く寿命の定数を読むので後に置く。Task 3 の文書は、Task 1・2 で決まる定数の名前と関係を書くので最後にする。

### Task 1: 行を残す長さを、2 つの寿命と猶予と余裕の和にする

- **対象ファイル:** `packages/contracts/src/tokens.ts`、`packages/core/src/auth/authenticate.ts`、`packages/contracts/src/rows/users.ts`（取り消しの行の `expire_at` のコメント）、`packages/core/test/auth.test.ts`
- **変更内容:** 設計書の「どこを変えるか」の 3 つの行のとおり。`SESSION_REVOKED_KEEP_MS` は 5,271,300,000（61 日 15 分）になる
- **満たす受け入れ条件:** 108:1・108:2・108:5
- **進め方:** 再現のテスト（取り消しの時刻に行を残す長さを足した時刻が、最後の access token の期限に猶予を足した時刻の 1 秒前より後になる。今は落ちる）→ 通す最小の実装 → 整理。和の関係（決定 2）と、猶予を過ぎた token と取り消し済みのセッションの今のテストが通り続けること（条件 5 の退行）も確かめる

### Task 2: アプリのクライアントの 2 つの寿命をスタックで指定する

- **対象ファイル:** `infra/lib/app-stack.ts`、`infra/test/app-stack-login.test.ts`
- **変更内容:** 設計書の「どこを変えるか」の 2 つの行のとおり。定数は `@nd-factory/contracts/tokens` から読む
- **満たす受け入れ条件:** 108:6
- **進め方:** 失敗するテスト（合成したすべての `AWS::Cognito::UserPoolClient` の寿命を `TokenValidityUnits` で換算すると定数と同じ。今は寿命を指定していないので落ちる）→ 通す最小の実装 → 整理

### Task 3: 全体の設計の文書と #4 の要求仕様書を直す

- **対象ファイル:** `docs/design/data.md`、`docs/design/detail.md`、`docs/design/platform.md`、`issues/issue-4-requirements.md`
- **変更内容:** 設計書の「影響と危険」と「どこを変えるか」の文書の行のとおり。データの文書の「残す長さ」の行と詳細設計の定数の説明に、行を残す長さは猶予を含むことを同じ言い方で書く。詳細設計の単体テストの観点に、猶予の 1 秒前の送り直しが 1 回目と同じ取り消しの時刻を返すことを足す
- **満たす受け入れ条件:** 108:3・108:4
- **進め方:** 文書の変更なのでテスト駆動にしない。2 つの文書の関係の書き方が食い違わないことと、定数の名前と値が Task 1 のコードと一致することを、差分を読んで確かめる

## レビューの単位

分け方の理由: 1 つの課題を 1 つの単位にする。見込みは約 200 行で、目安の 400 行に収まる。#106 とは `rows/users.ts`・`app-stack.ts` が、#106・#107・#158 とは全体の設計の文書と #4 の要求仕様書が重なる。設計書の「影響と危険」のとおり実装は 1 本ずつ順に進めるので、#107 の単位の後に流す。

| 単位 | 含むタスク | 満たす受け入れ条件 | 見込みの差分の行数 | 実行順 | 先に要る単位 | マージの順 | 実際の行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #108 取り消しの行を残す長さと token の寿命 | Task 1・2・3 | 108:1・108:2・108:3・108:4・108:5・108:6 | 200 | 5 | #106 予約の行とリースの長さ（#106。同じ rows/users.ts と infra/lib/app-stack.ts を触る）、#107 サインアウトしたセッションの確定と送り直し（#107。同じ全体の設計の文書（data.md・detail.md）と #4 の要求仕様書を触る） | 7 |  |

## 並列と直列

| 実行順 | この実行順の単位 | 並列に流れる単位（依存が無く、触るファイルが重ならない） | 直列に残す依存と理由 |
| --- | --- | --- | --- |
| 5 | #108 取り消しの行を残す長さと token の寿命 | #108 取り消しの行を残す長さと token の寿命: 無し | #106 予約の行とリースの長さ（#106） → #108 取り消しの行を残す長さと token の寿命: 同じ rows/users.ts と infra/lib/app-stack.ts を触る<br>#107 サインアウトしたセッションの確定と送り直し（#107） → #108 取り消しの行を残す長さと token の寿命: 同じ全体の設計の文書（data.md・detail.md）と #4 の要求仕様書を触る |

## リファクタリングの時機

| 時機 | 対象 | 理由 |
| --- | --- | --- |
| 実装の前（準備のリファクタリング） | しない | 触る既存のコードは `authenticate.ts`（437 行）と `app-stack.ts`（414 行）と `rows/users.ts`（167 行）で、どれも定数か指定を数行足すだけである。3 タスクのうち同じファイルを触る組は無い |
| 実装の中 | 各タスクで行う | `tdd-cycle` のリファクタリングのステップ |
| スプリントの終わり（cross-refactoring） | しない | #106 と同じファイル（`rows/users.ts`・`app-stack.ts`）を触るが、#108 はコメントとクライアントの指定だけで、同じ形の処理を足さない |

## 完了の定義

- [ ] 受け入れ条件 108:1〜108:6 をすべて満たし、条件ごとに確かめ方と結果が対応している。単体テストは `npx vitest run packages/core/test/auth.test.ts infra/test/app-stack-login.test.ts`、条件 3・4 は文書の差分を読んで判定する
- [ ] `npm run check` が通る
