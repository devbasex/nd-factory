# 本文の検査: 同じ対象を指す 2 つのアイテムを、照合の値が違っても 400 duplicate_item で拒否できる（#111）

これまで、本文の検査（`bodyFaultOf`）は冪等キーを除いたアイテムの全体が一致するときだけを重なりとして拒否していたため、同じログインを指して読んだ時刻だけが違う 2 つのアイテムが本文の検査を通り、ログインを外す操作のハンドラーが入れば、戻せない Cognito の操作を含むアイテムごとの処理へ進む状態だった。この設計では、操作の定義（`OperationDef`）に、何を同じ対象とみなすかの決まり（`sameTarget`）を必須の項目として足し、既にある行を指す書く操作はその行を指す項目だけで、作成と読み出しはこれまでどおり冪等キーを除いたアイテムの全体で比べる。HTTP・MCP・画面のダミーの API は今も同じ `bodyFaultOf` を通るため、この設計の後は 3 か所が同じ決まりで拒否する。採らなかった案は「決定の記録」に、調べた標準と製品は末尾の「外部の調査」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-111-requirements.md](./issue-111-requirements.md)。要求の正）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまでの、本文の検査の位置は次のとおりである。太字の所が、同じ対象を決める材料を持たない所である。

```mermaid
graph TD
    H["HTTP の入口<br/>readHttpCall"] --> B["本文の検査<br/>bodyFaultOf"]
    M["MCP の入口<br/>dispatch の arguments.items"] --> B
    D["画面のダミーの API<br/>client.ts"] --> B
    B -->|"op を渡す"| T["比べる値<br/>targetOf<br/>**冪等キーを除いた全体**"]
    O["操作の定義<br/>OperationDef<br/>**同じ対象の決まりが無い**"] -.-> T
    B -->|"重なり無し"| I["アイテムごとの処理<br/>冪等キーの照合・ハンドラー"]
```

設計に要る今の構造は次のとおりである。

| 観点 | 今の構造 |
| --- | --- |
| 検査の場所 | `packages/contracts/src/request-body.ts` の `bodyFaultOf(items, op)` が、配列でない → 空 → 数の上限 → 同じ対象の重なり の順に見る（JSON でないは読む所で先に見る）。HTTP の入口（`packages/core/src/dispatch/http.ts` の `readHttpCall`）、MCP の入口（`packages/core/src/dispatch/dispatch.ts`）、画面のダミーの API（`packages/contracts/src/client.ts`）の 3 か所がこの関数を呼ぶ |
| 比べる値 | `targetOf(item, op)` が、冪等キーを持つ操作ではアイテムから `idempotency_key` だけを除き、残りを `canonicalJson`（キーの順によらない JSON）にして比べる |
| 操作の定義 | `packages/contracts/src/operation.ts` の `OperationDef` は 25 の項目を持ち、どの項目が対象を指し、どの項目が更新の値や照合の値かを示す項目を持たない。操作の表は 90 件で、アイテムの形が決まっているのは 64 件（読む操作 31 件・書く操作 33 件）、残りの 26 件は形の未定である（2026-12-07、操作の表を読み込んで数えた） |
| 表の行の作り方 | 操作の表（`packages/contracts/src/operations/*.ts`）の行は、`marks.ts` の `ownedBy` が返す `read`・`write`・`human` で作り、形を渡さない行は形の未定（`pendingShape`）になる |
| 生成物 | `npm run generate` が操作の定義から `generated/openapi.json`・`mcp-tools.json` などを作る。今の OpenAPI は同じ対象の決まりを持たない |

## 文脈と制約

- 重なりの理由コード `duplicate_item` と HTTP の状態 400 は変えない。本文の検査の順（JSON でない → 配列でない → 空 → 数の上限 → 同じ対象の重なり）も変えない（どちらも要求仕様の「含まない」と受け入れ条件 8）
- 読む操作も本文の検査の対象のままにし、同じ対象を 2 回読む要求は今と同じく 400 にする（要求仕様の前提 1）
- 画面も `packages/contracts` を読む。そのため `request-body.ts` は zod と操作の定義のほかを import しない（`.dependency-cruiser.cjs` の `contracts-depends-on-zod-only`）
- 操作の定義の誤りは、`defineOperation` がモジュールの読み込みで例外にする。`npm run check` はこの例外で落ちる（[確定仕様の操作の表](../docs/specifications/contracts-and-core.md#操作の表)）
- 形を変えたら `npm run generate` で生成物を作り直し、同じ変更でコミットする（`AGENTS.md`）
- 冪等キーの照合の順と結果は変えない（#113・#151 が扱う）

## 解き方の全体像

この設計に沿って実装を終えると、本文の検査は操作の定義の `sameTarget` を読んで比べる値を決める。

```mermaid
graph TD
    O["操作の定義<br/>sameTarget"] --> T["比べる値<br/>targetOf"]
    T -->|"項目の並び"| F["その項目だけを比べる<br/>例 logins.delete は idp・subject"]
    T -->|"item"| W["冪等キーを除いた<br/>アイテムの全体を比べる"]
    F --> B["bodyFaultOf<br/>HTTP・MCP・ダミーの API が共有"]
    W --> B
    O -->|"生成"| G["OpenAPI の<br/>x-same-target"]
```

この設計では、次のようにする。

- 操作の定義に `sameTarget` を足す。値は、対象を指すアイテムの項目の名前の並びか、アイテムの全体で比べることを表す `"item"` のどちらかである。形の決まった書く操作は省けず、読む操作と形の未定の操作は省くと `"item"` になる
- 既にある行を指す書く操作は、その行を指す項目（ID か、`logins.delete` の `idp` と `subject` のような組）を並べる。既にある行を指す項目を持たない作成と、読む操作と、形の未定の操作は `"item"` にする。名前が create でも既にある行を指す操作（`project_transfers.create`）は、その行を指す項目を並べる
- 本文の検査は、2 つのアイテムの比べる値が同じなら 400 `duplicate_item` にする。決まりは操作の定義の 1 か所だけにあり、HTTP・MCP・画面のダミーの API はどれも同じ関数で判定する
- 生成した OpenAPI の各操作に、同じ値を `x-same-target` として載せ、API と MCP を使う人と AI が決まりを読めるようにする

## 入出力のコントラクト

### 操作の定義に足す項目

| 項目 | 型 | 中身 | 既定 |
| --- | --- | --- | --- |
| `sameTarget` | `readonly [string, ...string[]] \| "item"` | 同じ対象を見分ける、アイテムの最上位の項目の名前の並び。`"item"` は冪等キーを除いたアイテムの全体で比べる | 読む操作と形の未定の操作は `"item"`。形の決まった書く操作は既定を持たず、省くと `defineOperation` が投げる |

`defineOperation` は、次のどれかに当たる定義をモジュールの読み込みで例外にする。診断は操作の名前と違反の種類だけを出し、項目の名前を載せない（ほかの検査と同じく、誤って貼った値を CI のログに残さない）。

- 形の決まった書く操作が `sameTarget` を持たない
- 並びが空か、同じ名前が 2 回あるか、名前が英小文字・数字・`_` の形でないか、`idempotency_key` を含む
- 並びの名前が、アイテムの形に無い。アイテムの形が union（`z.union` か `z.discriminatedUnion`）なら、どれか 1 つの枝にでも無ければ例外にする
- 読む操作が並びを持つ（読む操作は `"item"` だけ）
- アイテムが照合の値 `version` を持つ操作が `"item"` を持つ（既にある行を指す書く操作で、照合の値だけが違う 2 つのアイテムを通さないため）

例外にする場合の全部の一覧は、「どこを変えるか」の違反の表と、その下の段落にある。

### 比べる値

`targetOf(item, op)` は次の値を `canonicalJson` にして比べる。

| 場合 | 比べる値 |
| --- | --- |
| アイテムがオブジェクトでない、または `op` が無い | アイテムそのもの（今と同じ） |
| `sameTarget` が `"item"` | 冪等キーを持つ操作ではアイテムから `idempotency_key` を除いたもの、持たない操作ではアイテムそのもの（今と同じ） |
| `sameTarget` が並びで、アイテムが並びの項目をすべて持つ | 並びの項目だけを取り出したオブジェクト |
| `sameTarget` が並びで、アイテムが並びの項目のどれかを持たないか、値が `undefined` | `"item"` と同じ値（決定 3） |

並びの項目を持たないアイテムの値には並びのどれかの項目が無く、並びの項目だけを取り出した値には並びのすべての項目があるため、2 つの場合の値が同じになることは無い。

### 操作ごとの決まり

形の決まった書く操作 33 件の決まりは次のとおりである。読む操作 31 件と形の未定の操作 26 件は `"item"` である。

| 操作 | `sameTarget` |
| --- | --- |
| `approvals.answer` | `approval_id` |
| `delegations.revoke` | `delegation_id` |
| `execution_settings.update`・`spend_caps.update`・`teams.update` | `team_id` |
| `invitations.accept`・`invitations.delete` | `invitation_id` |
| `logins.delete` | `idp`・`subject` |
| `machines.delete` | `machine_id` |
| `model_keys.delete` | `model_key_id` |
| `notices.mark_read` | `notice_id` |
| `organizer_messages.withdraw` | `message_id` |
| `organizers.close`・`organizers.resume` | `organizer_id` |
| `projects.close`・`projects.update`・`project_transfers.create` | `project_id` |
| `project_transfers.accept`・`project_transfers.delete` | `transfer_id` |
| `questions.answer` | `question_id` |
| `repositories.remove` | `repo_id` |
| `seats.delete`・`seats.update` | `team_id`・`user_id` |
| `sprints.cancel` | `sprint_id` |
| `delegations.create`・`invitations.create`・`model_keys.create`・`organizer_messages.create`・`organizers.create`・`projects.create`・`repositories.add`・`sprints.create`・`teams.create` | `"item"` |

ID の項目を 1 つだけ並べた操作は、その ID が `<接頭辞>_<UUIDv7>` の形で全体で一意である（`packages/contracts/src/ids.ts`）。`seats.*` の `user_id` は利用者の ID で、シートはチームごとにあるため `team_id` と組にする。`project_transfers.create` はプロジェクトの行の `version` を照合する操作である。同じプロジェクトの移管を 1 つの要求で 2 回指すことを拒否するため、`project_id` にする。

### 生成物

`generated/openapi.json` の各操作（`paths.<ルート>.post`）に `x-same-target` を足す。値は `sameTarget` と同じ（項目の名前の配列か `"item"`）にする。OpenAPI 3.1 は `x-` で始まる名前を仕様の拡張として許す（STD3）。`mcp-tools.json` には足さない（MCP のツールの注釈は仕様が決めた名前だけを持つため）。MCP を使う AI も、決まりはこの OpenAPI の `x-same-target` で読む。

## 決定の記録

### 決定 1: 同じ対象の決まりを 1 か所に置くため、操作の定義に必須の項目 `sameTarget` を足す

- 質問: 操作ごとの「同じ対象」をどこで決めるか
- 選んだ案: 操作の定義に `sameTarget` を足し、形の決まった書く操作では省けないようにする。本文の検査はこの値だけを読む
- 理由: 本文の検査は HTTP・MCP・画面のダミーの API の 3 か所から呼ばれ、どこもハンドラーより前に動く。操作の定義に置けば、3 か所が同じ値を読み、ハンドラーを書く課題ごとの解釈も生まれない。省けなくすれば、新しい書く操作を形つきで足すときに決め忘れがモジュールの読み込みで落ちる（受け入れ条件 1）
- 採らなかった案: ID の項目（名前が `_id` で終わる項目）や書いた後の反映先（`after.target`）から自動で導く。採らなかった理由は次の 2 つである
  - `logins.delete` は ID の項目を持たず、`seats.*` は 2 つの ID の組で 1 つの対象を指すため、導いた値が操作の意味と合わない
  - 導く規則を読まないと決まりが分からない
- 採らなかった案: ハンドラーの中で重なりを判定する（本文の検査の後に動くため、戻せない操作を始める前に要求全体で拒否する目的に合わない。操作ごとに判定が散らばる）
- 代償: 形の決まった書く操作 33 件と、テストで `defineOperation` を呼ぶ書く操作の定義のすべてに値を書く手間がかかる
- 作り方: 自前で作る・標準に倣う
- 比べた候補: STD1 / STD2 / PRD1
- 根拠: Value 10「正しいデータ構造から作る」・Value 13「重複と冗長を作らない」（MVV バージョン 4）。STD1・STD2

### 決定 2: 作る前の対象を決められない操作のため、作成と読み出しと形の未定の操作はアイテムの全体で比べる

- 質問: 既にある行を指す項目を持たない操作（作成・読み出し・形の未定）で、何を同じ対象とみなすか
- 選んだ案: `"item"`（冪等キーを除いたアイテムの全体）にする。読む操作の作り手（`read`）と形の未定の行は `"item"` を入れ、書く操作の作り手（`write`・`human`）は形を渡すときに値を求める
- 理由: 作成は送る時点で対象の行が無く、名前や組の一意は既にある行との照合（ハンドラーの条件付きの書き込み）でしか決まらない。アイテムの全体が同じ 2 回の作成は今と同じく拒否でき、中身の違う 2 回の作成は別の 2 つの行として扱える。読む操作は状態を変えないため、全体で比べても誤った結果を生まない（要求仕様の前提 1）
- 採らなかった案: 作成にも業務上の一意の項目の組（`invitations.create` の `team_id` と `email` など）を並べる。採らなかった理由は次の 2 つである
  - 一意の決まりはデータの設計とハンドラーが持つ。本文の検査にもコピーすると、同じ規則が 2 か所になる
  - 既にある行との重なりは、本文の検査では見つけられない。要求の中の重なりだけを先に拒否しても、ハンドラーの照合は省けない
- 代償: 1 つの要求で同じ相手に 2 通の招待を送るような、業務上は同じ対象の作成は本文の検査を通り、ハンドラーの照合で 2 つ目が失敗する。採らなかった案とは、利用者が受け取る結果が次のように違う

| 操作 | 選んだ案 | 採らなかった案（要求の中の重なりを本文の検査で拒否） |
| --- | --- | --- |
| アイテムごとに確定する作成（`invitations.create` など） | 1 つ目は成功し、2 つ目はハンドラーの照合で失敗する | 要求全体が 400 `duplicate_item` になり、1 つ目も成功しない |
| 全部か無かの作成（`projects.create`・`repositories.add`）で、2 つ目が一意の照合に当たるとき | 2 つ目がハンドラーの照合で失敗し、1 つ目は 409 `not_applied` になる | 要求全体が 400 `duplicate_item` になる |

アイテムごとに確定する作成では、選んだ案の方が、重ならないアイテムを確定できる。全部か無かの作成では、どちらの案でも何も確定しない。
- 根拠: Value 10（MVV バージョン 4）

### 決定 3: 形の違うアイテムを重なりと取り違えないため、決まりの項目を持たないアイテムは全体で比べる

- 質問: `sameTarget` の項目のどれかを持たないアイテム（形が違い、後で 400 `item_invalid` になるもの）を、どう比べるか
- 選んだ案: そのアイテムだけ `"item"` と同じ値で比べる
- 理由: 本文の検査はアイテムの形の検査より前に動く。項目の無いアイテムどうしを並びの項目だけで比べると、どちらも空のオブジェクトになって重なりとみなされ、本来の誤り（形の違い）ではなく `duplicate_item` が返る
- 採らなかった案: 項目の無い値を `null` として比べる（形の違う 2 つのアイテムが重なりになり、上と同じく本来の誤りが隠れる）
- 代償: 比べる値の作り方が 2 通りになり、テストで両方を縛る
- 根拠: Value 1「操作を速く分かりやすく」（MVV バージョン 4）

### 決定 4: 照合の値だけが違う重なりを決め忘れないため、`version` を持つアイテムの操作に `"item"` を許さない

- 質問: 操作の定義の値が操作の意味に合っているかを、どこまで機械で落とすか
- 選んだ案: `defineOperation` が、アイテムが `version` を持つ操作の `"item"` と、読む操作の並びを例外にする。`logins.delete` の `bound_auth_time` のように名前の決まっていない照合の値は、操作ごとの単体テストで縛る
- 理由: `version` は既にある行を書き換えるアイテムだけが持つ照合の値である（[API の設計のバージョンと条件付き更新](../docs/design/api.md#バージョンと条件付き更新)）。`"item"` と組むと、受け入れ条件 5 の重なりを通してしまう。今の 33 件の書く操作のうち `version` を持つ 15 件は、どれも行を指す項目を並べている
- 採らなかった案: 規則を置かずに単体テストだけで縛る（新しい操作を足すたびにテストを足す必要があり、足し忘れを見つけられない）
- 代償: 将来、既にある行を指す項目を持たないのに、アイテムが `version` を持つ操作（作成の操作など）ができたら、この規則を見直す。今の `project_transfers.create` は、照合するプロジェクトを `project_id` で指せるため当たらない
- 根拠: Value 14「モダンな開発の手順で品質を確かめる」（MVV バージョン 4）

### 決定 5: API と MCP を使う人と AI が決まりを読めるよう、OpenAPI に `x-same-target` で載せる

- 質問: 同じ対象の決まりを、操作の定義の外の読み手にどう伝えるか
- 選んだ案: 生成した OpenAPI の各操作に `x-same-target` として載せ、API の設計の文書は決まりの考え方と、`sameTarget` が正であることだけを書く
- 理由: 定義から作れるものは手で写さず生成する（Value 13）。OpenAPI は `x-` の拡張を許し（STD3）、呼び出し元はどの組み合わせが 400 になるかを送る前に読める
- 採らなかった案: API の設計の文書に操作ごとの表を手でコピーする（操作の定義と文書の 2 か所に同じ値を持ち、片方だけが直る）
- 代償: 生成物の差分が全操作に出る
- 作り方: 標準に倣う
- 比べた候補: STD3
- 根拠: Value 4「AI からも人と同じく使える」・Value 13（MVV バージョン 4）。STD3

## 影響と危険

- **働く範囲**: このリポジトリの API（HTTP と MCP）と、画面のダミーの API。利用先のリポジトリには働かない
- **プロジェクトごとに違うもの**: 無い（操作の定義はコードで、設定と引数で変えない）
- **当たるモード**: `standard`
- **公開の約束**: これまで通っていた「同じ対象で、ほかの値だけが違う」アイテムの組が 400 `duplicate_item` になる（要求仕様の「影響」の `互換なし`）。呼び出し元は対象ごとにアイテムを 1 つにして送り直す。この手順を実装の PR の「移行の手順」に書く。本番の環境はまだ無く、API の外の呼び出し元もいない
- **テストの操作の定義**: `packages/contracts/test/`・`packages/core/test/`・`apps/web/test/` には、`defineOperation` で書く操作を形つきで組むテストの定義がある。これらは `sameTarget` を足さないとモジュールの読み込みで落ちるため、同じ変更で足す
- **形の未定の操作を受け持つ課題**: 形を渡すときに `sameTarget` を求められる。値の選び方は API の設計の文書の「同じ対象の重なり」の行に書く
- **画面の送る列の「同じ対象」**: 画面の確定待ちの送る列（`apps/web/src/offline/outbox.ts`）は、画面のルートの ID から別の決まりで同じ対象を決めている。この設計では変えない（本文の検査とは目的が違い、送り始める前の置き換えの単位である）
- **同じファイルを触る変更**: #113 は `operation.ts`・`marks.ts`・`users.ts`・`notices.ts` に別の項目（`syncOutbound`）を足す。#151 は `docs/design/api.md` の「本文は配列」の別の行を直す。どちらも同じスプリントの別の設計で、行が重ならないように項目と行を分ける

## 用語

| 用語 | 意味 | 用語集への反映 |
| --- | --- | --- |
| 同じ対象の決まり | 1 つの要求の中の 2 つのアイテムが同じ対象を指すかを見分ける、操作ごとの決まり。操作の定義の `sameTarget` が、対象を指すアイテムの項目の並びか、冪等キーを除いたアイテムの全体（`"item"`）で持つ。同じ対象を指すアイテムが 2 つあれば、要求全体が 400 `duplicate_item` になる | 追加（`platform`） |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1 | 操作の表のすべての操作が `sameTarget` を持ち、形の決まった書く操作に `sameTarget` を渡さない定義、並びの名前がアイテムに無い定義、`version` を持つアイテムで `"item"` の定義、読む操作の並びの定義が、どれも `defineOperation` で例外になる | `defineOperation` の検査を外す、書く操作の既定を `"item"` にする |
| 2 | 本物の `logins.delete` の操作の定義に呼ばれた回数を数えるハンドラーを組み、`idp` と `subject` が同じで `bound_auth_time` と冪等キーが違う 2 アイテムを HTTP で送ると、要求全体が 400 `duplicate_item` で、ハンドラーが 1 回も呼ばれない | `targetOf` が `sameTarget` を読まずに全体で比べる |
| 3 | 2 と同じ 2 アイテムを MCP の `arguments.items` で送ると、`isError: true` の 400 `duplicate_item` になる | MCP の入口が `bodyFaultOf` に操作の定義を渡さない |
| 4 | 2 と同じ 2 アイテムを画面のダミーの API に送ると、HTTP と同じ 400 `duplicate_item` の応答になる | ダミーの API が独自の比べ方をする |
| 5 | `projects.update` で、同じ `project_id` を指し `name` か `version` だけが違う 2 アイテムが 400 `duplicate_item` になる | `projects.update` の `sameTarget` を `"item"` にする（決定 4 の検査も落ちる） |
| 6 | `logins.delete` で `subject` だけが違う 2 アイテムは本文の検査を通る（`bodyFaultOf` が `null`） | 並びの一部の項目だけで比べる |
| 7 | 中身がすべて同じ 2 アイテムと、冪等キーだけが違う 2 アイテムは、`"item"` の操作でも並びの操作でも 400 `duplicate_item` になる。並びの項目を持たない 2 アイテムは、ほかの項目が違えば本文の検査を通る（決定 3） | 冪等キーを比べる値に残す、項目の無いアイテムを空のオブジェクトで比べる |
| 8 | 配列でない・空・数の上限を越える本文で、重なりを含んでも先の理由が返る | 重なりの判定を数の上限より前に動かす |
| 9 | 生成した OpenAPI の各操作の `x-same-target` が操作の定義の `sameTarget` と同じで、`npm run generate:check` が差を出さない。API の設計・詳細設計・確定仕様の「同じ対象」の記述は文書のレビューで見る | 生成のスクリプトが値を写さない、生成物を作り直さない |

## どこを変えるか

（新設する関数が 1 つで、シグネチャを変える関数が無いため、詳細設計は別のファイルにせず、このセクションに書く）

この設計では、次の所を変える。「決定」の列は、行が満たす「決定の記録」の番号である。新設する関数は `resolveSameTarget` の 1 つだけである。`defineOperation` は、受け取る型 `OperationInput` に省ける項目 `sameTarget` が増えるだけで、引数と戻り値の型の名前は変わらない。

| ファイル | 変える中身 | 決定 |
| --- | --- | --- |
| `packages/contracts/src/operation.ts` | 型 `OperationInput` に省ける項目 `sameTarget?: readonly [string, ...string[]] \| "item"` を、型 `OperationDef` に必須の項目 `readonly sameTarget`（型は `OperationInput` の項目と同じ）を足す。`OperationDef` の項目の並びは生成物の JSON の鍵の順でもあるため、`idempotencyKey` の次に置き、生成物を作り直す | 1 |
| `packages/contracts/src/operation.ts` | `resolveSameTarget`（新設）。入力: 操作の名前（`name: string`）・`access`・アイテムの形（`item: Shape`）・定義に書かれた値（`given: SameTarget \| undefined`）。返り: 定義に入れる `SameTarget`。異常系: 下の表のどれかに当たれば `OperationDefinitionError`（`fail` を通して投げる）。診断は操作の名前と違反の種類だけを出し、項目の名前を載せない。副作用は無い | 1・2・4 |
| `packages/contracts/src/operation.ts` | `defineOperation`（シグネチャは同じ）: これまでは `sameTarget` を持たず、書く操作の印の検査だけを通していた。この設計では、`checkRefusals` の前に `resolveSameTarget(def.name, def.access, def.item, def.sameTarget)` を呼び、返りを組んだ定義の `sameTarget` に入れる。例外はモジュールの読み込みで出る（`npm run check` が落ちる） | 1 |
| `packages/contracts/src/request-body.ts` | `targetOf`（非公開。シグネチャは同じ）: これまでは冪等キーを持つ操作でアイテムから `idempotency_key` だけを除いた値を返していた。この設計では、「入出力のコントラクト」の「比べる値」の表の 4 つの場合に分けて返す。並びの項目の有無は `Object.hasOwn` と値が `undefined` でないことで見る。どの入力にも値を返し、例外は投げない。`bodyFaultOf` は `op` を渡す呼び方のまま変えず、先頭のコメントの「冪等の鍵を持つ操作では除いて比べる」を `sameTarget` の説明に直す | 1・2・3 |
| `packages/contracts/src/operations/marks.ts` | 型 `OperationShape` の `Pick` に `"sameTarget"` を足す。`read`・`write`・`human`（シグネチャは同じ）は `...shape` で値を `defineOperation` へ渡す。形を渡さない行は値を渡さず、既定の `"item"` になる | 1・2 |
| `packages/contracts/src/operations/decisions.ts`、`delegations.ts`、`execution.ts`、`machines.ts`、`notices.ts`、`organizers.ts`、`projects.ts`、`sprints.ts`、`teams.ts`、`usage.ts`、`users.ts` | 形の決まった書く操作 33 件の形の引数に `sameTarget` を足す。値は「入出力のコントラクト」の「操作ごとの決まり」の表と同じにする。作成の 9 件も `"item"` を書く（形の決まった書く操作は既定を持たないため）。読む操作と形の未定の行は書かない（既定の `"item"` になる） | 1・2 |
| `packages/contracts/scripts/artifacts.ts` | `buildOpenApi`（シグネチャは同じ）: これまでは各操作の `post` に `operationId`・`description`・`requestBody`・`responses` を持たせていた。この設計では `"x-same-target": op.sameTarget` を足す。`buildMcpTools` は変えない。`createDocument` の型が `x-` の項目を受けなければ、`npm run check` の型検査で分かり、その場合は組んだ後の代入で足す | 5 |
| `packages/contracts/generated/openapi.json` | `npm run generate` で作り直す。全操作に `x-same-target` が入る | 5 |
| `packages/contracts/test/operation.test.ts` | `resolveSameTarget` の既定（読む操作と形の未定の行は `"item"`）と、下の表の違反 9 通りと、その下の段落の枝を読めない形が、`defineOperation` で例外になることを足す | 1・4 |
| `packages/contracts/test/operations.test.ts` | 操作の表のすべての操作が `sameTarget` を持つこと、33 件の値が「操作ごとの決まり」の表と一致すること、アイテムが `version` を持つ操作が `"item"` でないことを足す | 1・4 |
| `packages/contracts/test/artifacts.test.ts`、`packages/contracts/test/generate.test.ts` | 生成した OpenAPI の各操作の `x-same-target` が `sameTarget` と同じであること、`npm run generate:check` が差を出さないことを足す | 5 |
| `packages/contracts/test/client.test.ts` | 本物の `logins.delete` の定義に画面のダミーの API で `idp` と `subject` が同じ 2 アイテムを送ると、HTTP と同じ 400 `duplicate_item` になることを足す | 2・3 |
| `packages/contracts/test/operations-roundtrip.test.ts`、`packages/contracts/test/fixtures/operations.ts`、`packages/contracts/test/fixtures/screen-operations.ts` | 形の決まった書く操作を組む定義に `sameTarget` を足す。足さないとモジュールの読み込みで落ちる | 1 |
| `packages/core/test/http.test.ts`、`packages/core/test/dispatch.test.ts` | 本物の `logins.delete` の定義に、呼ばれた回数を数えるハンドラーを組む。`idp` と `subject` が同じで `bound_auth_time` と冪等キーが違う 2 アイテムを HTTP と MCP の `arguments.items` で送ると、400 `duplicate_item` でハンドラーが 1 回も呼ばれないことを足す。`subject` だけが違う 2 アイテムは本文の検査を通ること、並びの項目を持たない 2 アイテムは本文の検査を通ることも足す | 2・3 |
| `packages/core/test/fixtures/operations.ts`、`packages/core/test/fixtures/dispatch.ts` | 形の決まった書く操作を組む定義に `sameTarget` を足す | 1 |
| `apps/web/test/form.test.ts`、`apps/web/test/write.test.ts`、`apps/web/test/offline/drafts.ts`、`apps/web/test/offline/api-transport.test.ts`、`apps/web/test/offline/item-build.test.ts`、`apps/web/test/offline/send-support.ts`、`apps/web/test/offline/send.test.ts`、`apps/web/test/offline/transport.test.ts` | 形の決まった書く操作を `defineOperation` で組む定義に `sameTarget` を足す。足さないとモジュールの読み込みで落ちる。振る舞いのテストは足さない | 1 |
| `docs/design/api.md` | 「本文は配列」の「同じ対象の重なり」の行に、決まりの考え方（既にある行を指す書く操作はその行を指す項目、作成と読み出しはアイテムの全体）と、`sameTarget` が正で `x-same-target` で読めることを書く。操作ごとの表は写さない。形の未定の操作を受け持つ課題が値を選ぶ考え方もこの行に書く | 1・2・5 |
| `docs/design/detail.md` | `dispatch` の異常系の「本文のエラー」の 2 つの行にある「同じ対象の重なり」に、比べる値が操作の定義の `sameTarget` で決まることを足す | 1 |
| `docs/specifications/contracts-and-core.md` | 操作の表の節に `sameTarget` の項目と `defineOperation` の検査を書き、本文の検査の記述に、比べる値の決まり（「比べる値」の表の 4 つの場合）を足す | 1・2 |
| `docs/glossary/glossary.json`、`docs/glossary.md` | 用語「同じ対象の決まり」を足し、`ndf records glossary render` で文書を作り直す | 1 |

`resolveSameTarget` が例外にする違反は、次の 9 通りである。

| 場合 | 例外にする理由 | 決定 |
| --- | --- | --- |
| 形の決まった書く操作が `given` を持たない | 決め忘れを読み込みで落とす | 1 |
| 並びが空 | 何も比べない定義になり、どの 2 アイテムも重なりになる | 1 |
| 並びに同じ名前が 2 回ある | 書き間違いで、比べる項目が 1 つ減る | 1 |
| 並びの名前が英小文字・数字・`_` の形でない | アイテムの最上位の項目の名前にならない | 1 |
| 並びが `idempotency_key` を含む | 冪等キーは送り直しを見分ける値で、対象を指さない | 1 |
| 並びの名前が、アイテムの形の枝のどれか 1 つにでも無い | 項目を持たない枝のアイテムは決定 3 の比べ方になり、決まりが働かない | 1 |
| 読む操作が並びを持つ | 読む操作は `"item"` だけ（要求仕様の前提 1） | 2 |
| アイテムの形の枝のどれかが `version` を持つのに `"item"` | 照合の値だけが違う 2 アイテムを通してしまう | 4 |
| 形の未定の操作が並びを持つ | アイテムの形が無く、名前を照らせない。形を渡す課題が値を足す | 1 |

表の 9 通りのほかに、「決定の記録」に無い扱いを 1 つ、この詳細設計で決めた。アイテムの形の枝は、形が `z.object` ならその 1 つ、`z.union` か `z.discriminatedUnion` ならその選択肢である。選択肢に `z.object` でないものがあれば、項目の有無を読めないため例外にする。読み方は `idFieldsOfShape` と同じ（枝を取り出す式は 4 行のため、共通の関数に分けずに `resolveSameTarget` の中に置く）。

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #111 | 実装する | — | `packages/contracts/src/operation.ts`、`packages/contracts/src/request-body.ts`、`packages/contracts/src/operations/marks.ts`、`packages/contracts/src/operations/decisions.ts`、`packages/contracts/src/operations/delegations.ts`、`packages/contracts/src/operations/execution.ts`、`packages/contracts/src/operations/machines.ts`、`packages/contracts/src/operations/notices.ts`、`packages/contracts/src/operations/organizers.ts`、`packages/contracts/src/operations/projects.ts`、`packages/contracts/src/operations/sprints.ts`、`packages/contracts/src/operations/teams.ts`、`packages/contracts/src/operations/usage.ts`、`packages/contracts/src/operations/users.ts`、`packages/contracts/scripts/artifacts.ts`、`packages/contracts/generated/openapi.json`、`packages/contracts/test/operation.test.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/test/artifacts.test.ts`、`packages/contracts/test/client.test.ts`、`packages/contracts/test/generate.test.ts`、`packages/contracts/test/operations-roundtrip.test.ts`、`packages/contracts/test/fixtures/operations.ts`、`packages/contracts/test/fixtures/screen-operations.ts`、`packages/core/test/http.test.ts`、`packages/core/test/dispatch.test.ts`、`packages/core/test/fixtures/operations.ts`、`packages/core/test/fixtures/dispatch.ts`、`apps/web/test/form.test.ts`、`apps/web/test/write.test.ts`、`apps/web/test/offline/drafts.ts`、`apps/web/test/offline/api-transport.test.ts`、`apps/web/test/offline/item-build.test.ts`、`apps/web/test/offline/send-support.ts`、`apps/web/test/offline/send.test.ts`、`apps/web/test/offline/transport.test.ts`、`docs/design/api.md`、`docs/design/detail.md`、`docs/specifications/contracts-and-core.md`、`docs/glossary/glossary.json`、`docs/glossary.md` |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 一括の書き込みで「同じ対象」をどう見分けるかに、使っているデータベースと API の記述形式の決まりがある |
| 主要な製品 | 調べる | 一括の操作を持つ公開の API 設計の指針が、同じ要求の中の重なりをどう扱うかを比べる |
| ライブラリとサービス | 調べない | 比べ方は操作の定義と `canonicalJson` だけで決まり、足す依存は無い。zod の形から項目の有無を読む関数（`schemasAt`）は既にある |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | DynamoDB `BatchWriteItem` | 同じ要求に、ハッシュキーとレンジキーが同じ 2 つのアイテムを含むと `ValidationException` で要求全体を拒否する。同じ対象を、アイテムの中身でなく主キーで見分ける | 書く操作は対象を指す項目だけで比べる（決定 1） | https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_BatchWriteItem.html （2026-12-07） |
| STD2 | DynamoDB `TransactWriteItems` | 1 つのトランザクションの中の 2 つの操作は同じアイテムを対象にできない（条件の確認と更新の組も不可） | 同じ行を 2 回指すアイテムを、書き込みの前に要求全体で拒否する（決定 1） | https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html （2026-12-07） |
| STD3 | OpenAPI 3.1.0 の仕様の拡張 | `x-` で始まる名前の項目を、仕様の拡張として各オブジェクトに置ける | 生成する OpenAPI に `x-same-target` を置く（決定 5） | https://spec.openapis.org/oas/v3.1.0.html （2026-12-07） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | Google の API 設計の指針（AIP-233 一括作成・AIP-235 一括削除） | 一括の操作を、全部か無かか部分の成功かで分け、同期の一括削除は全部か無かにする。リソースの名前（ID）で対象を指す | 既にある行を指す操作は ID で対象を見分ける。全部か無かと部分の成功の分け方は API の設計の決定 41 のまま変えない | https://google.aip.dev/233 ・ https://google.aip.dev/235 （2026-12-07） |

調べた量: 候補 4 件・取得の試み 4 回。
