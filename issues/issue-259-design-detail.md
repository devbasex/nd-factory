# #259 の詳細設計: GitHub App を結ぶ戻り先の処理と、契約・設定・画面の関数

設計文書 [issue-259-design.md](./issue-259-design.md) の構成要素と構造を、ファイルと関数の粒度へ下ろした文書である。API のサーバー側（取引の行・GitHub との通信・`running_sprints` の増減）は #5 と #285 が実装するため、この文書は契約・設定のファイルの検査・画面の関数だけを決める。

## 地図

パッケージ・モジュール構成（触るファイルだけ。`*` は新設）:

```text
packages/contracts/
  src/operations/projects.ts      変更: 3 操作の入力と結果、projects.close の理由
  src/settings.ts                 変更: github_app の項目
apps/web/
  src/github/return.ts *          戻り先の値の検査と team_id の受け渡し
  src/github/install-flow.ts *    開始・戻り・結ぶの流れ（画面が呼ぶ）
  src/routes/route-table.ts       変更: matchReturn に /github/return を足す
  src/app/App.tsx                 変更: 戻り先の処理を呼ぶ
  src/screens/project-new.tsx     変更: 導入を結ぶ部品
  src/screens/project-settings.tsx 変更: 閉じる確認と 409 の表示
```

依存の向き: 画面（`project-new.tsx`・`App.tsx`）→ `install-flow.ts` → `return.ts` → 契約（`packages/contracts`）の一方向である。`return.ts` は DOM の `Storage` と `URL` の型だけを受け、API を呼ばない。API は `install-flow.ts` が、既存の操作を呼ぶ口（`RouteClient`）を通して呼ぶ。型の関係は設計書に図が無く、新設する型は下の表の戻り値だけである。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `apps/web/src/github/return.ts` | 新設 | `/github/return` で受けた値の検査と、`state` を key にした `team_id` の受け渡し | `packages/contracts`（ID の形） | モジュール | `isGithubInstallUrl`・`rememberInstall`・`readGithubReturn` |
| `apps/web/src/github/install-flow.ts` | 新設 | 開始の呼び出し・戻りの処理・結ぶ操作を、画面が 1 つずつ呼べる形にする | `return.ts`、操作を呼ぶ口 | モジュール | `startInstall`・`finishReturn` |
| `apps/web/src/routes/route-table.ts` | 変更 | 戻り先の判定に `/github/return` を足す | 無し | モジュール | `matchReturn`（戻り値の型 `ReturnKind` を足す） |
| `packages/contracts/src/settings.ts` | 変更 | 設定のファイルの `github_app` の形を検査する | zod | モジュール | `githubAppSchema`（定数） |
| `packages/contracts/src/operations/projects.ts` | 変更 | 3 操作の入力と結果・理由の一覧 | zod | モジュール | 操作の定義（関数は足さない） |
| `apps/web/src/screens/project-new.tsx`・`project-settings.tsx`・`app/App.tsx` | 変更 | 上の関数を呼び、文言を出す | `install-flow.ts` | 画面の部品 | 既存の部品の中身だけを変える（シグネチャは変えない） |

## GitHub App を入れて結ぶ流れ（画面の側）

満たす決定: 決定 1・決定 4、受け入れ条件 4・7・8・9・14・18

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `isGithubInstallUrl` | `apps/web/src/github/return.ts` | 新設 | `(url: string) => boolean` | 移る先が `https://github.com` で、path が `/apps/` で始まるかだけを返す |
| `rememberInstall` | `apps/web/src/github/return.ts` | 新設 | `(storage: Storage, state: string, teamId: string) => void` | `state` を key にして `team_id` を `sessionStorage` の項目として置く |
| `readGithubReturn` | `apps/web/src/github/return.ts` | 新設 | `(url: URL, storage: Storage, history: Pick<History, "replaceState">) => GithubReturn` | 受けた値を読み、すぐ履歴から消し、検査を通ったときだけ値を返す |
| `startInstall` | `apps/web/src/github/install-flow.ts` | 新設 | `(call: Authorize, teamId: string, go: (url: string) => void, storage: Storage) => Promise<StartResult>` | `authorize` を呼び、返りの URL を検査して `team_id` を覚え、移る |
| `finishReturn` | `apps/web/src/github/install-flow.ts` | 新設 | `(call: Verify, value: Extract<GithubReturn, {kind: "ready"}>) => Promise<FinishResult>` | `verify` を呼び、候補と `state` を呼び出し元へ返す（保存先へ書かない） |
| `matchReturn` | `apps/web/src/routes/route-table.ts` | 変更 | `(url: URL) => ReturnKind \| null`。`ReturnKind` に `"return:github"` を足す | `/github/return` を戻り先として判定する |

`GithubReturn` は `{kind: "ready", state, code, installationId, teamId}` か `{kind: "rejected"}`、`StartResult` は `{kind: "moved"}` か `{kind: "failed", reason}`、`FinishResult` は `{kind: "verified", state, candidates, truncated}` か `{kind: "failed", reason}` である。

- `readGithubReturn`
  - 事前条件: `url.pathname` が `/github/return`
  - 事後条件: 戻り値にかかわらず、履歴の URL に `code`・`state`・`installation_id` が残らない。`ready` のとき、`state` を key にした `sessionStorage` の項目を消してある
  - 副作用: `history.replaceState`・`sessionStorage` の読み出しと削除
- `startInstall`
  - 事後条件: 移ったときだけ `sessionStorage` に `state` の項目がある
  - 副作用: `authorize` の呼び出し、`sessionStorage` への書き込み、`go` による移動
- `finishReturn`
  - 副作用: `verify` の呼び出しだけ。`code` と `state` はログと操作の記録へ出さず、保存先（`localStorage`・IndexedDB・Cache Storage）へ書かない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `startInstall` | 移り先が GitHub の導入の URL でない | 設置の設定の誤り | `isGithubInstallUrl` | 移らず `failed` を返す | 「設置の設定が正しくありません」 | 何も書かない。押し直せる |
| `startInstall` | 409 `github_app_not_configured` | この設置に `github_app` が無い | `authorize` の応答 | `failed` を返す | 「この環境では GitHub App がまだ設定されていません。設置する人に頼んでください」 | 何も書かない |
| `readGithubReturn` | `state` が `sessionStorage` に無い・`code` が空・`installation_id` が正の整数でない | 別のタブで戻った・組織の持ち主へ依頼しただけ・偽の戻り | 関数の中の 3 つの検査 | `rejected` を返す（API を呼ばない） | 呼び出し元が `/` へ移し「GitHub App の導入を確認できませんでした」を出す | 履歴は消してある。もう一度「GitHub App を入れる」から始める |
| `finishReturn` | 409 `github_flow_invalid`・`github_code_rejected`・`github_installation_not_found` | 取引の期限切れ・使用済み・`code` の拒否・導入が結ぶ人のものでない | `verify` の応答 | `failed` を返す | 理由のコードごとの文言を R10 に出す。導入の一覧と登録の候補は変えない | `code` は 1 回しか使えない。「GitHub App を入れる」から始める |
| `finishReturn` | 503 `unavailable` | GitHub に届かない | `verify` の応答 | `failed` を返す | 共通の「つながりません」の文 | `code` が使われたかは不明。始め直す |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `readGithubReturn` | `state` の項目あり・`code` あり・`installation_id` が正の整数 | `ready`。項目を消す |
| `readGithubReturn` | 上のどれか 1 つでも外れる | `rejected`。`sessionStorage` の項目は消さない（別のタブの戻りを壊さない） |

- 分岐（繰り返しは無い）: `link` の失敗で `github_flow_invalid` のときはメモリの候補を捨てて導入の一覧を読み直し、`version_mismatch` のときは選んだ状態を残す。この分岐は画面の部品（`project-new.tsx`）が持ち、`install-flow.ts` は理由のコードを返すだけにする

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `readGithubReturn` | `/me/logins/return` の履歴の置き換え | `grep -n "replaceState" -r apps/web/src` | `boot.ts` が `history.replaceState` を使う。同じ口（`Pick<History, "replaceState">`）を受け、処理は別にする（戻り先ごとに消す値が違う） |
| `startInstall`・`finishReturn` | 操作を呼ぶ既存の口 | `ls apps/web/src/app apps/web/src/routes` | `RouteClient` と `route-operations.generated.ts` が操作の呼び出しを持つ。呼び出しは使い、取引の扱いは新設する |
| `isGithubInstallUrl` | 外部 URL の検査 | `grep -rn "https://" apps/web/src` | 同じ検査は無い。新設する |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `isGithubInstallUrl` | `https://github.com/apps/acme-factory/installations/new?state=x` で真 | `https://github.com/apps`（末尾の `/` なし）・大文字の host | 別の host・`http`・`https://github.com.example.com/apps/x` は偽 |
| `rememberInstall`・`readGithubReturn` | 値が揃うと `ready`、履歴から `code` が消え、項目が消える | `installation_id` が `0`・負・小数 | `state` が無い・合わない・`code` が空で `rejected`、API を呼ばない |
| `startInstall` | 返りの URL へ移り、項目が `state` の key で残る | `team_id` が ID の形でない | 移り先の検査に外れる・`github_app_not_configured` で移らない |
| `finishReturn` | 候補と `state` を返し、保存先へ書かない | 候補 0 件・1,000 件・`truncated` が真 | 3 つの 409 と 503 が `failed` で理由のコードを返す |
| `matchReturn` | `/github/return` で `return:github` | 末尾の `/`・検索の値つき | 既存の 3 つの戻り先の判定が変わらない |

## 設定のファイルの `github_app`

満たす決定: 決定 1・決定 2、受け入れ条件 4・6

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `githubAppSchema` | `packages/contracts/src/settings.ts` | 新設 | zod の定数（`z.strictObject({ slug, client_id }).optional()`） | `github_app` の形を検査する。`settingsSchema` の項目に足す |

`slug` は英小文字・数字・`-`、`client_id` は GitHub のクライアントの ID の形（空でない英数字）を受ける。形の正規表現は、既存の `PREFIX_SHAPE` の隣に定数として 1 か所に置き、手順書の文は契約の生成物を指す。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `githubAppSchema` | slug・client_id の形の誤り・知らない項目 | 設定のファイルの書き間違い | 設置のコマンドの設定の検査 | 呼び出し元へ返す | 設置のコマンドの既存の設定の検査と同じ（終了コードは `exit-codes.ts` のとおり） | 何も書かない。直して再実行できる |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `githubAppSchema` | `settingsSchema` の既存の項目の書き方 | `grep -n "z.strictObject\|PREFIX_SHAPE" packages/contracts/src/settings.ts` | 同じ書き方（`strictObject` と正規表現の定数）で足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `githubAppSchema` | `acme-factory` と作り物の ID を受ける | `github_app` を書かない（任意） | 大文字・空の slug・知らない項目を拒む |

## 3 操作の契約と `projects.close` の理由

満たす決定: 決定 2・決定 3・決定 7、受け入れ条件 1・2・3・5・13

契約の操作の定義は、既存の `human(...)` の宣言を変えるだけで、関数は足さない。

| 操作 | 保存先 | 種類 | 変える中身 |
| --- | --- | --- | --- |
| `github_installations.authorize`・`verify` | `packages/contracts/src/operations/projects.ts` | 新設 | `human(...)` で宣言する。入力・結果は設計書「アイテムの形」。`state`・`code` は秘密の入力として宣言する |
| `github_installations.link` | 同上 | 変更 | 入力を `team_id`・`state`・`allowed_repository_ids` に、結果を `{installation_id, team_id}` にする。注記の「形は後に書く」を消す |
| `projects.close` | 同上 | 変更 | 理由に 4 つの 409 を足す。`unfinished_sprints` の注記を「状態が『動いている』のスプリントの数」に直す |

操作の追加と理由の追加は、`packages/contracts/test/operations.test.ts` の表の一致と、`npm run generate` の生成物の差が落とす。`human_only` のフラグは 3 操作とも立てる。

## プロジェクトを閉じる画面（R8）

満たす決定: 決定 5・決定 7、受け入れ条件 10

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `CloseSection` | `apps/web/src/screens/project-settings.tsx` | 変更 | `({ project, action, locked }) => JSX`（変えない） | 動いているスプリントがあるとき「閉じる」を押せなくし、409 のとき R8 に残って理由を出す |

責務の変更だけで、シグネチャは変えない。確認の文は `unfinished_sprints` が 1 以上のとき設計書の文を出し、0 のときは今の確認の文を出す。409 の表示は既存の `reasonKey`（`apps/web/src/i18n/translate.ts`）が理由のコードから文言を引くので、翻訳ファイルへ 4 つのコード（日本語・英語）と次にすることの文を足すだけで足りる。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `CloseSection` | 409 の 4 つのコード | スプリント・オーガナイザー・移行・差し替え | 操作の応答 | R8 に残り、`navigate` を呼ばない | 理由の文言と次にすること | 閉じていない。条件が済めば押し直せる |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `CloseSection` | `unfinished_sprints` が 0 で閉じて `/` へ移る | 1 件で「閉じる」が押せない | 4 つの 409 で R8 に残り、翻訳が日本語・英語の両方にある |

## 取引の行・`running_sprints`・設置の手順書（関数を足さない構成要素）

満たす決定: 決定 2・決定 3・決定 6、受け入れ条件 6・14

設計書の構成要素のうち、次の 3 つはこの課題では関数を足さない。

| 構成要素 | 下ろし先 |
| --- | --- |
| GitHub の認可の取引の行・`verify` と `link` のサーバー側の手順 | API の関数は #5 が実装する。形と手順は設計書の「データ構造」と「処理の流れ」が決めていて、この課題は契約の入出力と理由のコード（上の「3 操作の契約」）で縛る |
| プロジェクトの行の `running_sprints` | #285 が実装する。この課題は、`projects.get` が返す `unfinished_sprints` の注記を直すところまで（上の「3 操作の契約」） |
| 設置の手順書（`docs/operations/idp-and-apps.md`・`settings.md`） | 設計書の「設定のファイルとシークレット」の表の文を、手順書の「GitHub App」の節へ書く。関数は無い |
