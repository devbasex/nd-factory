# プロジェクトの画面: GitHub App を入れて結ぶ流れと、プロジェクトを閉じられない理由の表示に要る API の形と理由のコードを決める（#259）

これまで、R10（プロジェクトを作る画面）で GitHub App を入れて結ぶ流れと、R8（プロジェクトの設定）でプロジェクトを閉じられない理由の表示は、画面の設計にあるだけで、API・契約・画面の設定に必要な形も理由のコードも無かった。この設計では、導入を結ぶ流れを「始める・戻りを確認する・結ぶ」の 3 つの操作に分ける。結ぶ人の GitHub の token は、GitHub の認可の戻りの値を API の中でだけ token に替えて使う。導入の URL は API の返りで渡し、画面の設定は変えない。プロジェクトを閉じる操作は、動いているスプリントがある間は 409 で拒み、スプリントを止めない。採らなかった案は「決定の記録」に、GitHub の文書で確認した事実は「外部の調査」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様（[issue-259-requirements.md](./issue-259-requirements.md)、元の課題は [#259](https://github.com/devbasex/nd-factory/issues/259)）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

呼び名の意味（以後はこの呼び方で書く）: R8・R10 は画面の設計の画面の番号で、R8 がプロジェクトの設定、R10 がプロジェクトを作る画面である。割り当ては、プロジェクトを 1 つのチームに結ぶ記録で、チームの席（チームの一員であることと役割の記録）を持つ人だけがプロジェクトを見られる。`human_only` は、人のブラウザーの操作からだけ呼べ、AI のエージェントの委任からは呼べない操作の印である。Value 4・9・10・11・15 は、プロジェクト MVV（バージョン 4。このプロジェクトの使命と価値観の文書）の価値観の番号である。MVV の Value 9 は、プロジェクトの中身と存在を割り当てたチームの外に見せないことを定める。C2 は NDF の共通原則の表にある「認証・認可を変える操作」で、必ず人の承認が要る。

```mermaid
graph TD
    R10["R10 プロジェクトを作る<br/>「GitHub App を入れる」が無い"] -->|"① 導入の URL・結ぶ操作の形が無い"| GH["GitHub"]
    R8["R8 プロジェクトの設定<br/>閉じる"] -->|"② 止まりきっていない理由のコードが無い"| API["projects.close"]
```

設計に要る今の構造は次のとおりである。2026-12-01 に `develop`（`2d385b7f`）で読んだ。

| 事実 | 出所 |
| --- | --- |
| データの設計は、導入を結ぶ流れを「GitHub から戻った `installation_id` を信じず、結ぶ人の GitHub の token で導入を読み、その導入があるときだけ行を作る。許すリポジトリは結ぶ人が選ぶ」と決めている。token の得方と、選ぶ候補の読み方は書いていない | `docs/design/data.md` の「GitHub App の導入を結ぶ」 |
| `github_installations.link` は、入力も結果も持たない（コードの注記は「形は後に書く」）。生成した OpenAPI の入力は何も通さない形になっている | `packages/contracts/src/operations/projects.ts` |
| 画面の設定（`webConfigSchema`）は知らない項目を拒む形で、画面と Service Worker の両方がこの形で検証する。項目は 4 つで、導入の URL を持たない | `packages/contracts/src/web-config.ts` |
| R10 の設計は「GitHub App を入れる（GitHub へ移り R10 へ戻る。戻りで `github_installations.link`）」。戻りは R10 で受けるとある | `docs/design/screens.md` の R10 の行と画面マップの戻りの節 |
| R8 の設計は「409（スプリントが止まりきっていない・移行中・資格情報の差し替え中）: 理由を出す」と、確認ダイアログに「止まるスプリントの数」を出すを並べて書く。閉じる操作が止めるのか、止まるまで閉じられないのかは、API・データの設計のどこにも書いていない | `docs/design/screens.md` の R8 の行、`docs/design/api.md`、`docs/design/data.md`（`grep -c "projects\.close" docs/design/data.md` が 0） |
| `projects.close` の理由の一覧は共通の 5 件で、移行中と資格情報の差し替え中のコードも無い。`unfinished_sprints` の注記は「動いているか止まった」と書くが、スプリントの状態で「止まった」は失敗で終わった状態である | `packages/contracts/generated/reasons.json`、`docs/design/execution.md` の「スプリントの状態」 |
| Slack の通知先の登録は、始めるときにサーバーが取引の行（`state` の要約値・利用者・セッション・10 分の期限）を書き、戻りの認可コードを `human_only` の操作の中で token に替える。結ぶ流れと同じ形の先例である | `docs/design/execution.md` の「Slack の登録」 |

## 文脈と制約

- 導入を結べるのはチームの持ち主だけで、人のブラウザーの中の流れである。設置の段階によらず、委任からは呼べない（前提 3・4。この設計でも変えない）
- 結ぶ人の GitHub の token は、保存せず、ログにも操作の記録にも出さない（前提 2）。サーバーが GitHub から読む導入だけを結ぶ
- 実際の App の名前・URL・環境の名前の値は、リポジトリに置かない（AGENTS.md）。設置する人の設定のファイルから受ける
- 結べなかった理由に、他のチームが同じ導入を結んでいるかを含めない（Value 9）
- GitHub の側の決まり: 戻りの `installation_id` は偽れる（STD1）。導入の間に認可を求める設定にすると Setup URL を使えず、Callback URL へ戻る（STD2）。Callback URL は固定で、チームの ID のような可変の部分を持てない（STD6）
- API のサーバー側は [#5](https://github.com/devbasex/nd-factory/issues/5)（導入・リポジトリ）と [#285](https://github.com/devbasex/nd-factory/issues/285)（割り当てを移す・閉じる）が実装する。この課題は設計・契約・画面（ダミーのクライアントで動かす）・手順書を決める

## 解き方の全体像

```mermaid
sequenceDiagram
    participant U as 持ち主（R10）
    participant A as API
    participant G as GitHub
    U->>A: authorize（チーム）
    A-->>U: 導入の URL と state
    U->>G: 導入の URL へ移る
    G-->>U: Callback URL /github/return へ戻る
    U->>A: verify（code・state・導入の ID）
    A->>G: code を token に替える・導入とリポジトリを読む
    A-->>U: 候補のリポジトリ
    U->>A: link（state・選んだ ID）
    A-->>U: 結んだ
```

この設計では、導入を結ぶ流れは、開始（`github_installations.authorize`）・戻りの確認（`github_installations.verify`）・結ぶ（`github_installations.link`）の 3 つの人だけの操作になる。API は、開始のときに GitHub の認可の取引の行（認可の開始から結ぶまでの間だけ持つ 10 分期限の一時の行で、利用者・セッション・チームに紐づける）を書き、戻りの確認で、戻りの `code` を結ぶ人の GitHub の token に替えて導入と候補のリポジトリを読み、結果を取引の行へ書く。token は API の中だけで使って捨て、画面にも保存先にも渡さない。結ぶ操作は、取引の行にある候補の中から結ぶ人が選んだリポジトリだけを許すリポジトリとして書く。導入の URL は開始の操作の返りで受けるため、画面の設定は変わらない。

プロジェクトを閉じる操作は、動いているスプリントがあるか、動いている・休止中のオーガナイザーがあるか、移行中か、資格情報を差し替えている間は、それぞれ別の理由のコード（新しいコードは 2 つで、残り 2 つは既存のコード）を付けた 409 で拒む。オーガナイザーは止めず、専用の委任も取り消さない。

## 構成要素

| 要素 | 責務 |
| --- | --- |
| `github_installations.authorize`（新設） | 取引の行を書き、導入の URL（`state` 付き）を返す。持ち主だけ・人だけ |
| `github_installations.verify`（新設） | 戻りの `code` を token に替え、導入が結ぶ人のものかを確認し、候補のリポジトリを取引の行へ書いて返す |
| `github_installations.link`（変える） | 取引の行の候補から選んだリポジトリだけを許すリポジトリとして、導入の行を書く |
| GitHub の認可の取引の行（新設） | 開始・確認・結ぶの 3 つの操作が受け渡す状態。token は持たない |
| `projects.close`（変える） | 動いているスプリント・動いている／休止中のオーガナイザー・移行中・資格情報の差し替え中を、確定の書き込みの条件にして拒む |
| プロジェクトの行の `running_sprints`（新設の列） | 動いているスプリントの数。閉じる操作の条件と、確認ダイアログの数の元になる |
| 設定のファイルの `github_app`・シークレット `github-app-oauth`（新設） | App の slug とクライアントの ID（秘密でない値）と、クライアントの secret の保存先 |
| 画面の戻り先 `/github/return`（新設。画面ではない処理） | GitHub から戻った値を受け、履歴から消し、取引を照合して確認の操作へ渡す |
| R10 の選ぶ場面・R8 の閉じるの表示（変える） | 候補を選んで結ぶ。閉じられない理由と次にすることを出す |
| 設置の手順書（変える） | GitHub App に登録する Callback URL と、設定のファイルの項目を書く |

## データ構造

### GitHub の認可の取引の行

| 項目 | 内容 |
| --- | --- |
| 保存先 | `db-projects`。キーは `USER#<利用者>` / `GHAUTH#<state の要約値>`（`state` の SHA-256。Slack の取引の `SLACKAUTH#` と同じ形） |
| 列 | `team_id`・セッションの `origin_jti`・`status`（`issued`・`verified`・`used`）・`installation_id`（確認の後）・`candidate_repository_ids`（確認の後。GitHub のリポジトリの ID の一覧）・`created_at`・`expires_at`・`version` |
| 期限 | 作ってから 10 分。`expires_at` を DynamoDB の TTL に使い、削除の遅れがあるため、使うときに時刻を比べて判定する |
| 持たないもの | GitHub の token・`code`・`state` の原文 |

```mermaid
stateDiagram-v2
    [*] --> issued: authorize
    issued --> verified: verify（導入と候補を確認）
    verified --> used: link
    issued --> [*]: 期限
    verified --> [*]: 期限
    used --> [*]: 期限（TTL で消える）
```

状態の遷移は、遷移の前の状態を条件にした書き込みで行う（`verify` は `issued`、`link` は `verified` を条件にする）。同じ `code` や同じ取引の再利用は、どちらも条件に外れて拒まれる。

### プロジェクトの行の `running_sprints`

| 項目 | 内容 |
| --- | --- |
| 列 | `running_sprints`（整数・必須・既定 0）。状態が「動いている」のスプリントの数 |
| 増える | スプリントを作る書き込み（`sprints.create`）と同じトランザクションで 1 上げる |
| 減る | 「動いている」から終わった・止まった・取り消したへ移る書き込みと同じトランザクションで 1 下げる |
| 使うもの | `projects.close` の条件と、`projects.get` の `unfinished_sprints`（同じ値を返す） |

### 設定のファイルとシークレット

| 項目 | 内容 |
| --- | --- |
| `github_app.slug` | 任意。導入の URL の `/apps/<slug>/installations/new` に使う、GitHub App の slug（英小文字・数字・`-`） |
| `github_app.client_id` | 任意。GitHub App のクライアントの ID。秘密ではない |
| シークレット `<prefix>/<environment>/github-app-oauth` | クライアントの secret。API の関数だけが読む。`github_app` を書かない設置では作らず、`authorize` が 409 `github_app_not_configured` を返す |
| 手順書（`docs/operations/idp-and-apps.md` の「GitHub App」）に書くこと | GitHub App の Callback URL に `https://<画面のドメイン>/github/return` を 1 つだけ登録し（ワイルドカードの照合は有効にしない）、「導入の間に利用者の認可を求める」を選ぶ（Setup URL は入力できなくなり、空のままにする）。クライアントの secret を作り、シークレットへ入れる。slug とクライアントの ID を設定のファイルの `github_app` へ書く |
| 受け渡し | 設置のコマンドが設定のファイルを検査し、スタックが API の関数の環境変数へ渡す（API の関数ができる #5 で行う。この課題は設定のファイルの形と手順書までを決める） |

## 入出力のコントラクト

### 操作の表

| 操作 | HTTP のルート | MCP のツールか | `human_only` か | 読む / 書く |
| --- | --- | --- | --- | --- |
| `github_installations.authorize`（新設） | `/v1/github_installations/authorize` | 依頼と材料の読み出しだけ（`github_installations.list`） | `human_only`。設置の段階によらず委任から呼べない（人のブラウザーの中の流れ） | 書く |
| `github_installations.verify`（新設） | `/v1/github_installations/verify` | 同上 | 同上 | 書く |
| `github_installations.link`（変える） | `/v1/github_installations/link` | 同上 | 同上（変えない） | 書く |
| `projects.close`（変える） | `/v1/projects/close` | 同上（変えない） | `human_only`（変えない） | 書く |

3 つの操作とも、呼べるのはチームの持ち主だけである。冪等キーは持たない（`link` を送り直したとき、1 回目が確定済みなら取引が `used` で 409 `github_flow_invalid` になるため、画面は導入の一覧を読み直して結果を見る）。

### アイテムの形

| 操作 | 入力のアイテム | 成功の結果 |
| --- | --- | --- |
| `authorize` | `team_id` | `{url, state}`。`url` は `https://github.com/apps/<slug>/installations/new?state=<state>`。`state` は 32 バイトの乱数の base64url（43 字） |
| `verify` | `team_id`・`state`・`code`・`installation_id`（正の整数）。`state` と `code` は秘密の入力として、ログと操作の記録に出さない | `{installation_id, account, repositories, truncated}`。`repositories` は `{github_repo_id, github_repo}` の配列（最大 1,000 件・`github_repo` の昇順）。1,000 件を超えるときは先頭の 1,000 件で打ち切り、`truncated` を真にする |
| `link` | `team_id`・`state`（秘密の入力）・`allowed_repository_ids`（`verify` が返した `github_repo_id` の配列。1〜1,000 件・重ならない） | `{installation_id, team_id}`。書いた後は `github_installations.list` を読み直す |

`link` の入力は、導入の ID も GitHub の token も受けない。結ぶ導入は取引の行から決まる。

### 理由のコード

| 操作 | 理由のコード（HTTP の状態） | いつ |
| --- | --- | --- |
| `authorize` | `github_app_not_configured`（409） | この設置の設定のファイルに `github_app` が無い |
| `verify`・`link` | `github_flow_invalid`（409） | 取引が無い・期限切れ・使用済み・別の利用者か別のセッション・別のチームのもの・状態が合わない。原因を区別しない |
| `verify` | `github_code_rejected`（409） | GitHub が `code` を拒んだ（期限・使用済み・形の誤り） |
| `verify` | `github_installation_not_found`（409） | 戻りの導入の ID が、結ぶ人の GitHub の token で読める導入の中に無い。ほかのチームが結んでいるかは判定に入れない |
| `link` | `github_repository_unreadable`（409） | 選んだ ID が、取引の行の候補（結ぶ人が GitHub の token で読めたもの）に無い |
| 3 つ共通 | 共通の `item_invalid`・`not_found`・`role_insufficient`・`version_mismatch`・`state_mismatch` | 形の誤り・チームが見えない・持ち主でない・同時に結び直された（`version_mismatch`） |
| 3 つ共通 | 503 `unavailable`（リクエスト全体） | GitHub に届かない・GitHub が 5xx を返した |

理由の一覧に、ほかのチームが結んでいるかを表すコードは置かない。同じ導入をほかのチームが既に結んでいても、`verify`・`link` の成否・理由のコード・結果の形は変わらない。

### `projects.close` が拒む条件

| 条件 | 理由のコード（HTTP の状態） | 次にすること（画面） |
| --- | --- | --- |
| 状態が「動いている」のスプリントがある（`running_sprints` が 1 以上） | `sprints_not_finished`（409） | スプリントが終わるのを待つか、スプリントの詳細から取り消す |
| 動いている・休止中のオーガナイザーがある（プロジェクトの行の `organizer_slots_used` が 1 以上。この数は、状態が `active` か `paused` のオーガナイザーを数える） | `organizers_not_ended`（409） | オーガナイザーを終える（`organizers.close`）。終えると専用の委任も取り消される |
| 割り当ての移行の途中（移行中のフラグがある） | `project_transfer_in_progress`（409。既存のコードを、この操作の一覧へ足す） | 移行の受け入れか取り下げが済んでから閉じる |
| 資格情報の差し替えの完了待ち | `credential_rotation_in_progress`（409。同上） | 差し替えが終わってから閉じる |

4 つが同時に成り立つときは、上の表の下から（差し替え → 移行 → オーガナイザー → スプリント）の順に判定して、最初に当たったコードを返す。閉じる操作は、スプリントも動いているオーガナイザーも止めず、専用の委任も取り消さない。止まったオーガナイザー（`stopped`）と終えたオーガナイザーは枠を持たず、閉じる条件に数えない。オーガナイザーを終える操作は専用の委任を取り消す（organizer.md の「終える」）ので、閉じた後に専用の委任が残ることはない。止める手段は、既にある `sprints.cancel` である。契約の `unfinished_sprints` の注記は「状態が『動いている』のスプリントの数」に直す。

### 画面と画面の設定

| 項目 | 内容 |
| --- | --- |
| 画面の設定（`/config.json`） | 変えない。導入の URL は `authorize` の返りで受ける。古い画面・新しい画面のどちらも設定を読めるため、反映の順序の制約は生じない |
| `/github/return`（画面マップの戻り先。画面ではない） | GitHub App の Callback URL に登録する固定の path。`/me/logins/return` と同じく、受けたら履歴を置き換える。CDN は path に `.` を含まないため、画面のルートと同じに `index.html` を返す（変更不要） |
| 画面マップの戻りの節（`docs/design/screens.md`） | 「GitHub App を入れた後の戻りは R10 で受ける（検索の値を保ったまま、登録の候補を読み直す）」は、戻りを `/github/return` で受けて履歴から消し、`verify` の後に R10 へ移る、に直す |
| R10 | 持ち主にだけ「GitHub App を入れる」と、戻った後の「許すリポジトリを選ぶ」の部品を出す。メンバーには出さない（変えない） |
| R8 | 閉じる操作の確認ダイアログと、4 つの理由の表示（下の「処理の流れ」） |

## 処理の流れ

### 導入を結ぶ

この設計では、画面の側の流れを次の順にする。

1. R10 で持ち主が「GitHub App を入れる」を押すと、画面は `authorize` を呼ぶ。返った `url` の origin が `https://github.com` で、path が `/apps/` で始まるものでなければ移らず、「設置の設定が正しくありません」を出す。正しければ、`state` を key にした `sessionStorage` の項目へ `team_id` を置き、`url` へ移る。`github_app_not_configured` のときは「この環境では GitHub App がまだ設定されていません。設置する人に頼んでください」を出す
2. GitHub で App を入れて認可すると、GitHub は Callback URL の `/github/return` へ `code`・`installation_id`・`setup_action`・`state` を付けて戻す（STD2・STD3。`state` が戻りへ付く挙動は未確認で、下の「未確認のまま残ること」に書く）
3. `/github/return` の処理は、受けた値をすぐ履歴から消す（`history.replaceState`）。`state` が `sessionStorage` に無い・`code` が空・`installation_id` が正の整数でないときは、API を呼ばず、`/` へ移って「GitHub App の導入を確認できませんでした」を出す。組織の持ち主へ依頼を出しただけのときは `installation_id` が付かない可能性があり、同じ案内を出す（STD7）。3 つの検査をすべて通ったときは、`sessionStorage` の項目を消し、`team_id` を読み、`verify` を呼ぶ
4. `verify` が成功したら、処理は結果の候補と `state` を画面のメモリ（保存先に書かない）に置き、R10 へ移る。R10 は候補の一覧を、チェックを何も入れない状態で出す（「すべて選ぶ」の操作を持つ）。1 件も選ばないうちは「結ぶ」を押せない。`verify` が失敗したら、理由のコードごとの文言を R10 に出し、導入の一覧と登録の候補は変えない
5. 持ち主が選んで「結ぶ」を押すと、画面は `link` を呼ぶ。成功したら、メモリの候補と `state` を捨て、`github_installations.list` と登録の候補を読み直す。失敗したら理由のコードごとの文言を出す。`github_flow_invalid` のときはメモリを捨て、導入の一覧を読み直す（送り直しで 1 回目の確定が見える場合があるため）。`version_mismatch` のときは選んだ状態を残して、もう一度押せる
6. R10 を開き直すか再読み込みすると、メモリの候補は消える。持ち主は、もう一度「GitHub App を入れる」から始める

`verify` の中の手順（API）:

1. チームの持ち主・人のセッションかを判定する（見えないチームは 404、持ち主でなければ 403）
2. 取引の行を `state` の要約値で強整合に読み、`status` が `issued`・`origin_jti` が同じ・`team_id` が同じ・作ってから 10 分以内であることを確認する。外れたら 409 `github_flow_invalid`
3. `code` を token に替える（クライアントの secret はシークレットから読む）。GitHub が拒めば 409 `github_code_rejected`
4. token で導入の一覧を読み、`installation_id` が含まれることを確認する。無ければ 409 `github_installation_not_found`
5. token で、その導入のリポジトリ（結ぶ人が読めるもの）を読む（STD5）。1,000 件で打ち切る
6. 取引の行を、`status = issued` を条件に `verified` へ書き、`installation_id` と候補の ID を置く。条件に外れたら 409 `github_flow_invalid`
7. token を変数から落とす。ログと操作の記録に出さない

`link` の中の手順（API）: 判定（上の 1）→ 取引の行を読み、`status` が `verified`・利用者・セッション・チーム・10 分以内を確認する → 選んだ ID がすべて候補に含まれることを確認する（外れたら 409 `github_repository_unreadable`）→ 次の書き込みを 1 つのトランザクションで確定する。

| 書き込み | 内容 |
| --- | --- |
| 導入の行 | `TEAM#<チーム>` / `INSTALL#<導入の ID>` を、無ければ作り、あれば読んだ `version` を条件に置き換える。`allowed_repository_ids`・`linked_by`・`linked_at` を書く |
| 取引の行 | `verified` を条件に `used` へ書く |
| 操作の記録 | アイテムの記録（`state` は載せない） |
| 確認 | 席の役割が判定のときと同じであること |

### プロジェクトを閉じる

この設計では、`projects.close` は、プロジェクトの行の更新を 1 つのトランザクションで行う。条件は、読んだ `version` と同じ・`running_sprints` が 0・`organizer_slots_used` が 0・移行中のフラグが空・差し替えの完了待ちが偽・今の割り当てが判定のときと同じことである。条件に外れたら、`ReturnValuesOnConditionCheckFailure: ALL_OLD` で返る更新前の行から、差し替え → 移行 → オーガナイザー → スプリントの順で理由のコードを決める。どれにも当たらなければ `version_mismatch` を返す。

R8 の確認ダイアログは、`unfinished_sprints` が 1 以上のとき、「動いているスプリントが N 件あります。終わるのを待つか、スプリントの詳細から取り消してから閉じてください」を出し、「閉じる」を押せなくする。0 のときは、これまでの確認の文を出す。オーガナイザーが動いている・休止中のときは、409 `organizers_not_ended` の文言（「オーガナイザーを終えてから閉じてください」）を出す。409 のときは、プロジェクトを閉じずに R8 に残り、理由のコードごとの文言と次にすること（上の表）を出す。

## 非機能の実現方式

| 条件 | 実現方式 |
| --- | --- |
| 結ぶ人の GitHub の token を保存せず、ログにも出さない | token は `verify` の関数の中の変数にだけあり、取引の行・操作の記録・ログ・画面へ渡さない。`code`・`state` は秘密の入力として、ログと操作の記録に出さない。画面は token を受けず、`code` は `/github/return` で履歴から消す |
| 移る先は GitHub の導入の URL だけ | 画面は `authorize` の返りの `url` の origin が `https://github.com` で、path が `/apps/` で始まるときだけ移る |
| 戻りの値を信じない | `state` を `sessionStorage` と取引の行の両方で突き合わせ、導入の ID は結ぶ人の token で読んだ一覧と突き合わせる。取引はセッションに紐づけ、1 回しか使えない |
| 他のチームの存在を明かさない | 導入の行はチームごとで、結ぶ操作はほかのチームの行を読まない。理由のコードにほかのチームの有無を含めない |
| 実際の値をリポジトリに置かない | App の slug とクライアントの ID は設定のファイルから、secret はシークレットから受ける。見本とテストには作り物の値（`acme-factory` など）だけを使う |

## 決定の記録

### 決定 1: 古い画面と新しい画面が互いの設定を読めるよう、導入の URL を画面の設定ではなく開始の操作の返りで渡す

- **質問**: 導入の URL を、画面の設定（`/config.json`）に置くか、API の返りに置くか
- **選んだ案**: API の返りに置く。URL は `authorize` がサーバー側の設定（`github_app.slug`）から組み、取引の `state` を付けて返す
- 採らなかった案: 画面の設定に URL の項目を足す（画面の設定は知らない項目を拒む形のため、項目を足すと古い画面が新しい値を読めず、反映の順序を決める手順と専用のテストが要る。URL に付ける `state` は取引ごとに変わるので、設定の値だけでは URL を組めない）
- **代償**: 導入の URL を読むために API を 1 回呼ぶ。設定のファイルから API の関数へ値を渡す経路（環境変数）を足す
- 作り方: 自前で作る
- 比べた候補: STD3 / STD2
- 根拠: Value 3 / Value 7（MVV バージョン 4）。STD3

### 決定 2: 結ぶ人の GitHub の token を保存せずに得るため、GitHub の認可の戻りの `code` を API の中でだけ token に替える

- **質問**: 結ぶ人の GitHub の token を、何から得るか。サインインの手段（Google か GitHub）によらず得られ、保存しない方法にしたい
- **選んだ案**: 導入の間に利用者の認可を求める設定の GitHub App（STD2）にし、戻りの `code` を API が `client_secret` とともに token に替える（STD4）。token はその操作の中でだけ使い、捨てる
- 採らなかった案: サインインで得た GitHub の token を使う（サインインは Google でも受け、GitHub のサインインの仲介は #86 で未決。どの利用者も GitHub の token を持つとは限らない）
- 採らなかった案: デバイスフローを使う（アプリの設定で有効にし、利用者が GitHub でコードを入力する手順が増える。ブラウザーの戻りで足りる）
- 採らなかった案: 暗号化した token を画面へ返し、結ぶ操作で受け取る（ブラウザーのメモリに token が渡る。保存しないだけでなく、画面へも渡さない方針に合わない）
- **代償**: クライアントの secret をシークレットに置き、API の関数が読む。GitHub App の設定で「導入の間に利用者の認可を求める」を選ぶと Setup URL を使えず、戻りが Callback URL 1 つになる。PKCE は、GitHub が認可を始める導入の流れでは使えない
- 作り方: ライブラリやサービスを使う
- 比べた候補: STD4 / STD1 / LIB1 / LIB2 / LIB3
- 根拠: Value 15 / Value 9（MVV バージョン 4）。STD4

### 決定 3: 選んだ結果を信じ込まずに結ぶため、候補を取引の行へ書き、結ぶ操作が取引の行だけを根拠にする

- **質問**: 許すリポジトリの候補を、どこで読み、結ぶ操作でどう使うか。token は保存しないので、2 つの操作の間で受け渡す値が要る
- **選んだ案**: `verify` が候補の ID を取引の行へ書き（token は書かない）、`link` が「選んだ ID ⊆ 取引の候補」だけを確認して導入の行を書く。導入の ID も取引の行から決める
- 採らなかった案: `link` の入力に導入の ID と候補を持たせる（呼び出し側が偽の値を送れる。サーバーが読んだ値だけを根拠にするというデータの設計の決まりに合わない）
- 採らなかった案: 候補の一覧に署名をして画面へ返す（署名の鍵の管理が増え、取引の行で足りる）
- 採らなかった案: `link` の中で、もう一度 token を得て候補を読む（`code` は 1 回しか使えず、GitHub の認可をもう 1 回通す手順が増える）
- **代償**: 取引の行が 1 種類増え、候補の ID（最大 1,000 件）を一時的に保存する。取引の行は期限 10 分で消え、中身は GitHub のリポジトリの ID だけである
- 作り方: 自前で作る
- 比べた候補: STD5 / STD4
- 根拠: Value 9 / Value 10（MVV バージョン 4）。STD5

### 決定 4: Callback URL をチームの ID なしで登録できるよう、戻り先を固定の `/github/return` にし、チームは取引と `sessionStorage` で引く

- **質問**: GitHub に登録する戻り先を、R10 の URL にするか、固定の path にするか
- **選んだ案**: 固定の `/github/return`。画面が `authorize` のときに `state` を key にして `team_id` を `sessionStorage` に置き、戻りでその項目から R10 を決める。サーバーも取引の行の `team_id` と突き合わせる
- 採らなかった案: 戻り先を R10 の URL にする（R10 の URL はチームの ID を含む。Callback URL は固定の値で、導入の流れではチームごとの URL を渡せない（STD6））
- **代償**: 画面マップに戻り先が 1 つ増える（画面ではない処理。`/me/logins/return` と同じ扱い）。別のタブで戻ると `sessionStorage` に項目が無く、結ばずに案内を出す
- 作り方: 標準に倣う
- 比べた候補: STD6 / STD3
- 根拠: Value 9（MVV バージョン 4）。STD6

### 決定 5: 閉じる操作を即時にし、実行中のものを止める操作と混ぜないため、動いているスプリントがある間は閉じる操作を拒む

- **質問**: 動いているスプリントがあるとき、閉じる操作は止めてから閉じるのか、拒むのか
- **選んだ案**: 拒む（409 `sprints_not_finished`）。閉じる操作は、プロジェクトの行を 1 回の条件付き更新で閉じ、スプリントを止めない。止めるのは `sprints.cancel` で、利用者が先に行う。動いている・休止中のオーガナイザーがあるときも同じ理由で拒む（409 `organizers_not_ended`）。閉じる操作が止めて専用の委任を取り消す案は採らない。オーガナイザーの終えるは、専用の委任の取り消し・会話のキャッシュの期限の更新も 1 つのトランザクションに含む別の操作で、閉じる更新に混ぜると 1 回の条件付き更新に収まらない。確認ダイアログは件数が 1 以上のとき「閉じる」を押せなくする
- 採らなかった案: 閉じる操作がスプリントを止めてから閉じる（止め終えるまでの途中の状態と、止め終えたことを確認する再試行が要る。割り当てを移す操作と同じ規模の状態の設計（移行中のフラグ・止め終えたかの記録）を足すことになり、閉じる操作の約束が非同期になる）
- **代償**: 動いているスプリントがあるプロジェクトを閉じるには、先に取り消す手順が増える
- 根拠: Value 4 / Value 11（MVV バージョン 4）

### 決定 6: 閉じる条件を 1 回の書き込みで判定するため、動いているスプリントの数をプロジェクトの行の列に持つ

- **質問**: 「動いているスプリントが無い」を、閉じる書き込みの条件にどう入れるか
- **選んだ案**: プロジェクトの行の `running_sprints` を、スプリントの作成と終わりの書き込みと同じトランザクションで増減し、閉じる更新の条件に `running_sprints = 0` を入れる。スプリントを作る書き込みも同じ行を書くので、閉じる更新とは直列になる
- 採らなかった案: 閉じる前にスプリントの一覧を読んで判定する（読んだ後・書く前にスプリントが始まると見逃す。API の設計の「確定の時にも照合する」の決まりに合わない）
- **代償**: 数のずれ（増減の書き忘れ）が起きると、閉じられないままになる。数は `unfinished_sprints` として画面に出るので、ずれは利用者にも見える。数とスプリントの状態の一致は、テストで縛る。読み取りを速くするための集計ではなく、1 回の条件で判定するための値で、先例に `organizer_slots_used` がある
- 根拠: Value 10（MVV バージョン 4）

### 決定 7: 呼び出し側が原因ごとに対応を変えられるよう、拒みと失敗に専用の理由のコードを使う

- **質問**: 結べない場合と閉じられない場合の理由に、既存の `state_mismatch` を使うか、専用のコードを足すか
- **選んだ案**: 7 つの専用のコード（`github_app_not_configured`・`github_flow_invalid`・`github_code_rejected`・`github_installation_not_found`・`github_repository_unreadable`・`sprints_not_finished`・`organizers_not_ended`）を足す。移行中と資格情報の差し替え中は既存のコードを `projects.close` の一覧へ足す。取引が合わない原因（期限・使用済み・別のセッション）は、1 つのコードにまとめる
- 採らなかった案: `state_mismatch` にまとめる（画面が、導入をやり直す・スプリントを取り消す・待つのどれを案内するかを決められない）
- 採らなかった案: 取引が合わない原因ごとにコードを分ける（原因を区別して返すと、他の利用者の取引の存在を推測できる）
- **代償**: 理由のコードが 7 つ増え、契約・API の設計・翻訳ファイルの 3 か所に同じコードを置く。契約から生成する一覧と、翻訳ファイルの検査が置き忘れを落とす
- 根拠: Value 2 / Value 9（MVV バージョン 4）

## 影響と危険

- **働く範囲**: このリポジトリの API の設計・データの設計・画面の設計・契約・画面・設置の手順書。利用先のリポジトリへは働かない
- **プロジェクトごとに違うもの**: App の slug とクライアントの ID は設定のファイル（`github_app`）で、クライアントの secret はシークレットで受ける。Callback URL は環境（画面のドメイン）ごとに設置する人が GitHub App へ登録する
- **当たるモード**: `standard`
- **同じファイルを触る別の変更**: [#144](https://github.com/devbasex/nd-factory/issues/144) が `docs/design/api.md`・`docs/design/screens.md`・`packages/contracts/src/operations/projects.ts` を直す。#144 は `repositories.remove` の行と I1 の文だけで、行は重ならない
- **壊れうる箇所**: 契約の理由の一覧と操作の定義を変えるため、生成物（`packages/contracts/generated/`）を作り直してコミットしないと、CI の `check` が落ちる。`human_only` の操作の表と契約の `human_only` のフラグの一致は `packages/contracts/test/operations.test.ts` が見る。`running_sprints` の増減の書き忘れは、閉じられないプロジェクトを作る
- **API のサーバー側への引き継ぎ**: 取引の行・増減・条件付き書き込み・GitHub との通信は、#5 と #285 が実装し、この文書の「テスト設計」の行をテストで縛る
- **`projects.create`・`repositories.add` の人のセッションの照合（#5）**: 登録する人の GitHub の token は、同じ得方（認可の戻りの `code` をその操作の中でだけ token に替える）を使う。入力の項目の足し方と、結ぶ操作との認可の戻りの共有は、#5 の設計で決める

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| 結ぶ人の GitHub の token の得方（GitHub の認可の戻りの `code` を API の中でだけ token に替える）と、そのためにクライアントの secret をシークレットへ置くこと | C1 / C2 | token とクライアントの secret は秘密に触れる（C1）。許すリポジトリの決め方は、委任が登録できる範囲、つまり認可を決める（C2） |

## テスト設計

| 受け入れ条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1・2・3 | 契約のテスト: 3 つの操作の入力と結果のスキーマ、理由の一覧（`github_installations` の 5 つのコードと各 HTTP の状態）、ほかのチームを表すコードが無いこと。#5 の実装のテスト: 同じ導入を別のチームが結んでいても `verify`・`link` の結果が同じ | 一覧からコードを消す・ほかのチームの有無でコードを変える・結果の形を変えると落ちる |
| 4 | 契約のテスト: `authorize` の結果に `url` と `state` がある。設定のファイルの検査: `github_app` を受け、slug と client_id の形を検査する。画面の設定の形は変わらない | `url` を結果から外す・設定の検査で形の外れを通すと落ちる。`webConfigSchema` に項目を足すと画面の設定のテストが落ちる |
| 5 | 契約のテスト: `projects.close` の一覧に 4 つのコード（409）。実装のテスト（#285）: `running_sprints` が 1 以上・`organizer_slots_used` が 1 以上・移行中・差し替え中のそれぞれで拒まれ、止まったオーガナイザーだけなら閉じられ、同時のときは決めた順のコードになる | 一覧からコードを消す・条件を外すと落ちる |
| 6 | 手順書の文書の突き合わせ（`idp-and-apps.md` に Callback URL と設定のファイルの項目がある）。cross-review が読む | 記述を消すと cross-review が指摘する |
| 7 | 画面のテスト: R10 の「GitHub App を入れる」を押すと `authorize` を呼び、移る先が返りの `url` と一致する。origin が違う URL には移らない | 移り先を固定の URL にする・origin の検査を外すと落ちる |
| 8・18 | 画面のテスト: `/github/return` に、`state` が `sessionStorage` にある値・`code`・`installation_id` が揃うと `verify` を呼び、候補を選ばせてから `link` を呼ぶ。成功後に一覧と登録の候補を読み直し、`code` を履歴から消す。`state` が無い・合わない・`installation_id` が無い・形が違うときは API を呼ばず、導入の一覧と候補は変わらない | 検査を外す・選ぶ前に `link` を呼ぶ・履歴に `code` を残すと落ちる |
| 9 | 画面のテスト: `verify`・`link` の各理由のコードで文言が出て、導入の一覧と登録の候補が変わらない。日本語・英語の翻訳ファイルの両方に文言がある | 文言の欠け・失敗で一覧を変えると落ちる |
| 10 | 画面のテスト: `projects.close` の 4 つの 409 で、理由の文言と次にすることが出て、R8 に残る（一覧へ移らない）。翻訳ファイルに両言語の文言がある | 409 で移る・文言が欠けると落ちる |
| 11 | 画面のテスト: メンバーには R10 への導線も「GitHub App を入れる」も出ない。直に R10 を開いたときの案内は変わらない | 持ち主でなくても出すと落ちる |
| 12・19 | 画面の設定を変えないので、項目の有無による起動の差が無い。`github_app_not_configured` のとき R10 は案内を出し、R10 以外の画面は影響を受けない（画面のテスト）。画面の設定の形の既存のテストが通る | `webConfigSchema` に項目を足す・案内を出さないと落ちる |
| 13 | 契約のテスト: `human_only` のフラグの一致（`operations.test.ts`）。新しい 2 つの操作も `human_only` | フラグを外すと落ちる |
| 14 | 画面のテスト: 結ぶ流れの前後で `localStorage`・IndexedDB・Cache Storage に token と `code` が無く、履歴の URL に `code` が残らない。実装のテスト（#5）: 取引の行・操作の記録・ログに token・`code`・`state` の原文が無い | 保存先へ書く・ログに出すと落ちる |
| 15 | `npm run check` と `npm run e2e`（R8・R10 に関わる既存の spec） | 既存の spec が落ちる変更を入れると落ちる |
| 16・17 | 文書の突き合わせ（候補の読み方・選ぶ場面・token の得方が API の設計・データの設計・画面の設計の同じ内容を指す。`projects.create`・`repositories.add` が同じ得方を指す）。cross-review が読む | 食い違いを cross-review が指摘する |
| 取引の行（新しい状態） | 実装のテスト（#5）: 使用済み・期限切れ・別のセッション・別のチームの取引が `github_flow_invalid`。`verify` は `issued` だけから進む | 状態の条件を外すと落ちる |
| `running_sprints`（新しい列） | 実装のテスト（#285）: スプリントの作成・終わり・取り消しで数が合い、数が 0 でない間は閉じられない | 増減を書き忘れると落ちる |

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #259 | 実装する | — | `docs/design/api.md`、`docs/design/data.md`、`docs/design/screens.md`、`docs/design/platform.md`、`docs/operations/idp-and-apps.md`、`docs/operations/settings.md`、`packages/contracts/src/operations/projects.ts`、`packages/contracts/src/settings.ts`、`packages/contracts/test/operations.test.ts`、`packages/contracts/test/settings.test.ts`、`packages/contracts/generated/reasons.json`、`packages/contracts/generated/openapi.json`、`packages/contracts/generated/operations.schema.json`、`packages/contracts/generated/routes.json`、`packages/contracts/generated/mcp-tools.json`、`packages/contracts/generated/input-fields.md`、`apps/web/src/screens/project-new.tsx`、`apps/web/src/screens/project-settings.tsx`、`apps/web/src/routes/route-table.ts`、`apps/web/test/route-table.test.ts`、`apps/web/src/i18n/ja.json`、`apps/web/src/i18n/en.json`、`apps/web/src/dummy/dummy-client.ts`、`apps/web/test/project-settings.test.tsx`、`apps/web/test/screens.test.tsx`、`apps/web/e2e/settings.spec.ts`、`apps/web/src/github/return.ts`、`apps/web/src/github/install-flow.ts`、`apps/web/src/app/App.tsx`、`apps/web/test/github-return.test.ts`（詳細設計は [issue-259-design-detail.md](./issue-259-design-detail.md)） |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| 「導入の間に認可を求める」を選んだ導入の戻りに、`state` と `code` と `installation_id` がそろって付くか | GitHub の文書は、導入の URL の `state` が戻りまで保たれること（STD3）と、導入の間に認可を求めると Callback URL へ戻ること（STD2）を別々に書き、2 つを合わせた戻りの全パラメーターの記述は見つからなかった。付かなければ、戻りの確認が閉じる側（結ばない）に倒れる。実際の GitHub App を入れた検証環境で、#5 が API のサーバー側を実装した後に確認する |
| 組織の持ち主へ導入を依頼した後の戻り | 依頼を出した人には導入の ID が無く、持ち主が承認した後に nd-factory へ戻る経路は文書に見つからなかった。この設計では、導入の ID が無い戻りを結ばずに案内する。検証環境で確認する |
| `running_sprints` を書く側（スプリントの作成と終わり）の既存の設計 | 実行の設計に、数を増減する書き込みの記述は無い。この課題では、増減を同じトランザクションに入れる決まりを足し、書く側の実装は #5 と #285 が行う |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | GitHub App の導入・ユーザーの認可・REST の仕様が、結ぶ流れの形を決める |
| 主要な製品 | 調べない | 導入を結ぶ手順の部品（導入の URL・認可の戻り・ユーザーの token）は GitHub が定めた仕様で、製品ごとの差が決定に影響しない。取引の持ち方は、この設計書の Slack の登録に倣う |
| ライブラリとサービス | 調べる | GitHub への通信を、公式の Octokit のライブラリで行うか、自前の HTTP 呼び出しにするかを決める |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | GitHub: About the setup URL | 戻りの `installation_id` は偽れる。ユーザーアクセストークンを作り、導入がその利用者に結び付くかを確認する | 戻りの導入の ID を信じず、結ぶ人の token で読んだ一覧と突き合わせる | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url （2026-12-01） |
| STD2 | GitHub: Registering a GitHub App | 「導入の間に利用者の認可を求める」を選ぶと Setup URL を入れられず、Callback URL へ戻る。Callback URL は最大 10 件 | 結ぶ人の認可を導入の間に得る。戻り先は Callback URL の 1 つにする | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app （2026-12-01） |
| STD3 | GitHub: Sharing your GitHub App | 導入の URL に `state` を付けて、導入・認可・更新の後に同じ状態へ戻せる。URL は `https://github.com/apps/<app name>/installations/new?state=…` | 導入の URL の形と、取引の `state` を付ける根拠 | https://docs.github.com/en/apps/sharing-github-apps/sharing-your-github-app （2026-12-01） |
| STD4 | GitHub: Generating a user access token for a GitHub App | 認可の戻りの `code` を、クライアントの ID と secret で token に替える。token は 8 時間で切れる。`state` を戻りと突き合わせる。デバイスフローはアプリの設定で有効にする | `code` を API の中だけで token に替える。デバイスフローは採らない | https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app （2026-12-01） |
| STD5 | GitHub REST: Apps / Installations | `GET /user/installations` はユーザーの token で読める導入を、`GET /user/installations/{installation_id}/repositories` はユーザーが明示的に権限を持つ導入のリポジトリを返す。どちらも GitHub App のユーザーアクセストークンで使う。後者は Metadata の読み取り権限が要る。1 ページ最大 100 件 | 導入の確認と候補の読み出しに使う。候補は 1,000 件で打ち切る | https://docs.github.com/en/rest/apps/installations （2026-12-01） |
| STD6 | GitHub: About the user authorization callback URL | Callback URL は最大 10 件。複数あるとき `redirect_uri` で選び、無ければ最初の URL を使う。ワイルドカードの照合を有効にしない限り、完全に一致する必要がある | 固定の `/github/return` を 1 つだけ登録する。チームの ID を URL に持てない | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url （2026-12-01） |
| STD7 | GitHub: Requesting a GitHub App from your organization owner | 組織のメンバーは、導入の権限が無いとき、組織の持ち主へ導入の依頼を出せる | 依頼だけのときは導入の ID が無い可能性があり、結ばずに案内する | https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner （2026-12-01） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | `@octokit/oauth-methods` | 6.0.5 | MIT | 2026-08-30 | 無し（リポジトリはアーカイブされていない。最後の push は 2026-11-30） | 満たす（認可の `code` の交換） | https://registry.npmjs.org/@octokit/oauth-methods ・ https://api.github.com/repos/octokit/oauth-methods.js （2026-12-01） |
| LIB2 | `@octokit/request` | 10.0.19 | MIT | 2026-11-29 | 無し（アーカイブされていない。最後の push は 2026-11-29） | 満たす（`GET /user/installations` などの呼び出し） | https://registry.npmjs.org/@octokit/request ・ https://api.github.com/repos/octokit/request.js （2026-12-01） |
| LIB3 | `octokit`（一式のパッケージ） | 5.0.5 | MIT | 2025-10-31 | 無し（アーカイブされていない。最後の push は 2026-11-30） | 満たすが、導入の確認と `code` の交換の 3 つの呼び出しに対して依存が広い | https://registry.npmjs.org/octokit ・ https://api.github.com/repos/octokit/octokit.js （2026-12-01） |

決定 2 では LIB1 と LIB2 を使う。LIB3 は、使う呼び出しが 4 つ（`code` の交換・導入の一覧・導入のリポジトリの一覧・ページ送り）に限られ、一式のパッケージの機能のほとんどを使わないため採らない。API のサーバー側を実装する #5 が、`package.json` に足す。

### 確認できなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| 導入の間に認可を求める設定のとき、Callback URL に付く全パラメーターの一覧 | 上の STD2・STD3・STD4・STD6 のページを取得し、`state`・`installation_id` の語を検索した | 導入の流れと認可の流れの両方を合わせた戻りの全パラメーターの記述は見つからなかった。「未確認のまま残ること」に書いた |
| 主要な製品の導入の結び方 | 試していない | 上の表のとおり、決定に影響しないため調べていない |

調べた量: 候補 10 件・取得の試み 14 回。
