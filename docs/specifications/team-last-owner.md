# チームの最後の持ち主を外す・メンバーにする失敗の理由

## 概要

チームの持ち主の席を 0 にする要求を、席の役割を変える操作（`seats.update`）と席を外す操作（`seats.delete`）は理由コード `last_owner`（409）で拒む。チームの画面（R9）は、この理由コードを受けると、失敗の理由と次にすることを 1 つの文で出す。

今のコードにあるのは、スキーマの正本（`packages/contracts`）の理由コードの定義と生成物、画面の翻訳の表の文、そのテストである。席の操作のサーバー側の実装と、R9 を本物の API へつなぐ作業は、利用者とチームの課題（ [#4](https://github.com/devbasex/nd-factory/issues/4) ）が受け持つ。それまでは、ダミーの mode（Vite の `--mode dummy` で、本物の API の代わりに見本を返す画面の動かし方）とテストで表示を確かめる。規則の正本は API の設計の「持ち主を 0 人にしない」である（「関連リンク」）。

## 用語

語の意味は [用語集](../glossary.md) に従う。「最後の持ち主」は用語集（`identity`）にある。チームの持ち主の席のうち、外す・メンバーにすると持ち主の席が 0 になる席を指す。

## 構成要素と責務

| 要素 | ファイル | 責務 |
| --- | --- | --- |
| 理由コードの定義 | `packages/contracts/src/operations/teams.ts` の `LAST_OWNER` | 409 `last_owner`（`when: "always"`）を 1 つの定数で持ち、`seats.update`・`seats.delete` の `reasons` が共有する |
| 生成物 | `packages/contracts/generated/reasons.json`・`openapi.json`・`operations.schema.json`・`dummy/seats.update.json`・`dummy/seats.delete.json` | `npm run generate` が定義から作る。理由の一覧・API の記述・ダミーの失敗の見本に `last_owner` が載る |
| 翻訳の表 | `apps/web/src/i18n/ja.json`・`en.json` の `errors.reason.last_owner` | 日本語と英語の文を持つ |
| 失敗を文にする処理 | `apps/web/src/i18n/translate.ts` の `reasonKey`、`apps/web/src/screens/team.tsx` | 理由コードから翻訳の表の文を引く。表に無いコードは汎用の文にする。この処理は `last_owner` 専用の分岐を持たない |

## 背景

サーバーは文言を返さず理由コードだけを返し、文は画面の翻訳の表が持つ。最後の持ち主の失敗に専用の理由コードが無いと、画面は理由と次にすることを出せない。判断は次のとおりである。

| 判断 | 理由 |
| --- | --- |
| 外す操作とメンバーにする操作で、同じ 1 つの理由コード `last_owner` を使う | 原因も利用者が次にすることも同じで、別のコードにすると翻訳の文と画面の分岐が 2 つになる。既存の `state_mismatch` を使い回すと「状態が変わりました」になり、次にすることが読めない |
| `version_mismatch`・`state_mismatch` を `last_owner` より先に判定する | 古い一覧のまま持ち主の数を判定すると、その間に別の人が持ち主になっていても「別の人を持ち主にして」と案内してしまう。`version_mismatch` を受けた画面は一覧を読み直す |
| 同時の操作でも持ち主が 0 人にならないことを API の契約にし、書き込みの組み方は #4 が決める | 判定を書き込みの前の読み出しだけで行うと、持ち主 2 人が互いを同時に操作したとき 2 つとも通る。この課題はデータの形を変えない |

## 対象範囲

- 含む: 上の構成要素の表のコードと、そのテスト
- 含まない: 席の操作のサーバー側の判定と書き込み（#4）。押す前に操作を隠す・押せなくする変更

## 仕様

### 集約

チーム（根）の席の役割を書き換えてよいのは、#4 が作る席の操作だけである。

### 常に成り立つ条件

| 条件 | 縛るもの |
| --- | --- |
| チームの持ち主の席は 1 つ以上ある。持ち主の席が 0 になる要求は、席を外す操作でも役割をメンバーにする操作でも 409 `last_owner` で拒み、席を書き換えない | 契約と画面の表示はこの文書のテスト。サーバーの判定と同時の操作は #4 のテスト |
| `last_owner` を失敗に持つ操作は `seats.update`・`seats.delete` の 2 つだけである | `packages/contracts/test/operations.test.ts` |

### 理由コードを返す要求

| 操作 | 拒む要求 |
| --- | --- |
| `seats.delete` | 外す席が持ち主の席で、ほかに持ち主の席が無い |
| `seats.update` | 変える席が持ち主の席で、新しい役割が `member`、ほかに持ち主の席が無い |

判定の順は、400 `item_invalid` → 404 `not_found` → 403 `role_insufficient` → 409 `version_mismatch` → 409 `state_mismatch` → 409 `last_owner` である。席の操作を呼べるのは持ち主だけなので、メンバーが呼ぶと 403 `role_insufficient` になる。

### 失敗から表示までの流れ

```mermaid
graph TD
    OWN["持ち主が R9 で<br/>外す・メンバーにする"] --> OP["seats.delete・seats.update"]
    OP -->|"409 last_owner"| WEB["画面が reasonKey で<br/>翻訳の表の文を引く"]
    WEB --> MSG["失敗の通知に<br/>専用の文を出す"]
```

R9 の状態ごとの出し方は次のとおりである。

| 受けた結果 | 出す文 |
| --- | --- |
| 409 `last_owner` | 「チームの持ち主が 0 人になるため、操作できません。先に別の人を持ち主にしてください」。外す・メンバーにするのどちらでも同じ文 |
| 409 `state_mismatch` | 「状態が変わりました」 |
| 成功 | 成功の文 |
| 表に無い理由コード | 汎用の「処理できませんでした」 |

## データ・設定

理由コードの定義は次の形である。

```ts
const LAST_OWNER = [{ code: "last_owner", status: 409, when: "always" }] as const;
```

翻訳の表の文は次のとおりである。英語は同じファイルの役割の呼び名（`Owner`）に合わせる。

| 言語 | `errors.reason.last_owner` |
| --- | --- |
| 日本語 | チームの持ち主が 0 人になるため、操作できません。先に別の人を持ち主にしてください |
| 英語 | This would leave the team with no Owner, so it cannot be done. Make someone else an Owner first |

ダミーの mode では、クエリパラメータ `failure=last_owner` を付けると、`seats.update`・`seats.delete` がダミーの失敗の見本の 409 `last_owner` を返す。

## 外部連携

#4 の席の操作は、上の「理由コードを返す要求」と判定の順のとおりに `last_owner` を返す。同時の操作では、判定に使ったほかの持ち主の席が書き込みの時点でも持ち主のままであることを、書き込みと同じトランザクションで確かめる。崩れていれば書き込まずに判定をやり直す。

理由コードが 1 つ増えるだけで、リクエストとレスポンスの形は変わらない。理由コードを知らない画面は、表に無いコードとして汎用の文を出す。

## テスト観点

- `seats.update`・`seats.delete` の失敗に 409 `last_owner` があり、ほかの操作には無い。既存の 5 つの失敗（400 `item_invalid`・404 `not_found`・403 `role_insufficient`・409 `version_mismatch`・409 `state_mismatch`）も残る（`packages/contracts/test/operations.test.ts`）
- 生成した理由の一覧とダミーの失敗の見本に `last_owner` が載る（`npm run generate:check`）
- ダミーの失敗の見本は、2 操作とも `{ ok: false, status: 409, reason: "last_owner" }` である
- 持ち主の席を「外す」を確認の後に送ると専用の文が出る。「メンバーにする」を押しても同じ文が出る（`apps/web/test/team-screen.test.tsx` の「最後の持ち主の失敗」）
- 文は失敗の理由（持ち主が 0 人になる）と次にすること（先に別の人を持ち主にする）の両方を含み、「状態が変わりました」と「処理できませんでした」ではない
- 日本語と英語の翻訳の表のキーの集合が一致する
- 409 `state_mismatch` の文と成功の文は変わらない
- サーバーの判定（持ち主が 1 人のときの外す・メンバーにする、2 人が互いを同時に操作する）は #4 のテストで確かめる。それまでは、この理由コードが実際に返る経路を検証環境で確かめられない

## 関連リンク

- [API の設計の「持ち主を 0 人にしない」](../nd-factory/detail/users-and-teams.md#持ち主を-0-人にしない)（規則と判定の順の正本）
- [API の設計のエラーの形](../nd-factory/detail/contracts.md#エラーの形)
- [チームの画面の決まり](../nd-factory/detail/users-and-teams.md#画面の決まり)
- [画面の基盤の仕様](../nd-factory/detail/web-foundation.md)
- 要求: [#262](https://github.com/devbasex/nd-factory/issues/262)
