## 何が起きたか

2026-11-24 に全体の設計を見直したとき（全体の設計の見直しの PR https://github.com/devbasex/nd-factory/pull/139 ）、API の設計（[api.md](https://github.com/devbasex/nd-factory/blob/develop/docs/design/api.md)）にある次の 5 つの機能について、データの保存先の設計（[data.md](https://github.com/devbasex/nd-factory/blob/develop/docs/design/data.md)）に、データを置く行（DynamoDB のテーブルの中のレコードの種類と、そのキー）が無いことが分かった。

| 機能 | API の設計にある操作 |
| --- | --- |
| 人をチームへ招く（招待） | `invitations.list`・`invitations.create`・`invitations.accept`・`invitations.delete` |
| GitHub App を入れ、その導入を nd-factory に結ぶ（GitHub App の導入） | `github_installations.list`・`github_installations.link` |
| 利用者が持ち込んだ推論の API キーを登録する・消す（持ち込みのキー） | `model_keys.list`・`model_keys.create`・`model_keys.delete` |
| 実行の場所と推論の手段を決める（実行の設定） | `execution_settings.get`・`execution_settings.update` |
| チームの月間上限額を変える | `spend_caps.update` |

これまで、data.md のテーブルとキーの表・ER 図・CRUD 図と、全体の設計（[overview.md](https://github.com/devbasex/nd-factory/blob/develop/docs/design/overview.md)）の集約の表には、これらの行もキーも無かった。CRUD 図は、機能ごとにどのデータを作る（C）・読む（R）・更新する（U）・消す（D）かを記号で示す表である。招待は、data.md のテーブル定義で、列を形の定義の課題（ https://github.com/devbasex/nd-factory/issues/2 ）に任せると書いてあるだけだった。

見直しでは、ほかに次の 3 つの欠けも見つかった。

- CRUD 図の「通知の送信側」の行は、通知の更新（U）だけを持っていた。通知は、作るときと送る直前の 2 回、受け取る人がまだそのプロジェクトを見られるかを照合する決まりである（[api.md の決定 53](https://github.com/devbasex/nd-factory/blob/develop/docs/design/api.md#決定-53-見えないプロジェクトのレコードを読まないよう一覧は見えるプロジェクトの-id-からテーブルを引き通知は送る直前にも照合する)）。ところが、送る直前の照合に要る読み取り（割り当てと通知先の R）が無かった
- CRUD 図の「F5 リポジトリの登録」の行には、GitHub App の導入を受け持つ列が無かった
- サインアウトしたセッションを API の側で拒むための行（セッションの取り消しの行）が、利用者のテーブル（`db-users`）に無かった。この行は、取り消しの行を残す長さを直す課題（ https://github.com/devbasex/nd-factory/issues/108 ）が前提にしている。その後 2026-11-25 に、形の定義の課題の PR（ https://github.com/devbasex/nd-factory/pull/149 ）が、テーブルとキーの表とその節に足した

## 種類

機能追加（API の設計が約束する操作の保存先を、データの保存先の設計に、新たな行・キー・集約の項目として足すため）

## 今の姿

data.md は、状態をどこに保存するかを決める唯一の文書である（[data.md の冒頭](https://github.com/devbasex/nd-factory/blob/develop/docs/design/data.md)）。実装の課題は、ここのテーブルとキーの表・ER 図・CRUD 図を引いて行を作る。全体の設計の集約の表（[overview.md の集約](https://github.com/devbasex/nd-factory/blob/develop/docs/design/overview.md#集約)）は、どのデータがどのまとまり（集約）に属し、どのモジュールが書き換えてよいかを決める。

2026-11-28 の時点（形の定義の課題の PR が、セッションの取り消しの行を足した後）で、対象のデータは次のとおり載っている。表の「CRUD 図」の欄にある「列」は、CRUD 図でデータのまとまりを並べた列の見出し（「チーム・席・マシン」など）を指す。テーブルの列（カラム）とは別である。F3・F5・F17・F19 は、CRUD 図の機能の行の番号である。

| 対象 | data.md のテーブルとキーの表 | ER 図 | CRUD 図 | 集約の表 |
| --- | --- | --- | --- | --- |
| 招待 | 無い | 無い | 「チーム・席・マシン」の列で F3（チームと席）が CRUD を持つが、その列が招待を含むかは書いていない | チームのエンティティとして載っている |
| GitHub App の導入 | 無い | 無い | 受け持つ列が無い | 無い |
| 持ち込みのキー | 無い | 無い | 受け持つ列が無い | 無い（推論の手段の値として `byok` が載るだけ） |
| 実行の設定 | 無い（チームの行の列としても書いていない） | 無い | F17（実行の場所）が「チーム・席・マシン」の列で RU を持つ | チームの値オブジェクト（実行の場所・推論の手段）として載っている |
| 月間上限額 | 無い（チームの行の列としても書いていない） | 無い | F19（使える量と上限額）が「チーム・席・マシン」の列で RU を持つ | チームの値オブジェクト（月間上限額・通貨）として載っている |
| セッションの取り消しの行 | `db-users` にある（ https://github.com/devbasex/nd-factory/pull/149 が足した） | 無い | 受け持つ列が書いていない | 無い |
| 通知の送信側の読み取り | — | — | 「通知・通知先」の U だけ | — |

## 何を足すか・変えるか

| 変わる点 | 今 | 足した後 |
| --- | --- | --- |
| data.md のテーブルとキーの表 | 招待・GitHub App の導入・持ち込みのキーの行が無い。実行の設定と月間上限額の保存先が書いていない | 3 つの行のテーブルとキーがある。実行の設定と月間上限額の保存先（チームの行の列か、別の行か）が書いてある |
| ER 図 | 招待・GitHub App の導入・持ち込みのキー・セッションの取り消しの行が無い | 4 つが描かれている |
| CRUD 図 | GitHub App の導入と持ち込みのキーを受け持つ列が無い。通知の送信側は U だけ | どの列がどのデータを受け持つかが見出しから分かる。F3・F5・F17・F19 がその列に記号を持つ。通知の送信側は、送る直前の照合で読む列に R を持つ |
| 集約の表 | GitHub App の導入・持ち込みのキー・セッションの取り消しの行が無い | どの集約に属するかが書いてある |

## なぜ困るか

保存先の設計が無いまま実装に入ると、それぞれの機能を作る課題が、行の形をそれぞれ自分で決めることになる。API の設計の受け持ちの表（[api.md](https://github.com/devbasex/nd-factory/blob/develop/docs/design/api.md)）では、招待は利用者とチームの課題（ https://github.com/devbasex/nd-factory/issues/4 ）、GitHub App の導入はプロジェクトとリポジトリの課題（ https://github.com/devbasex/nd-factory/issues/5 ）、実行の設定と持ち込みのキーは実行の課題（ https://github.com/devbasex/nd-factory/issues/6 ）、月間上限額は使える量と費用の課題（ https://github.com/devbasex/nd-factory/issues/29 ）が作る。課題ごとに行を決めると、同じ事実（たとえばチームの推論の手段）を 2 つの行に持つおそれがある。これは、同じ事実を 2 か所に持たないという開発の目標（MVV の Value 10「正しいデータ構造から作る」）に反する。

通知の送信側の読み取りが CRUD 図に無いままだと、実装が送る直前の照合を落とすおそれがある。照合を落とすと、プロジェクトの割り当てを別のチームへ移した直後に、もうそのプロジェクトを見られない古いチームの人へ通知が届く。

## 目的

この課題により、API の設計にある 5 つの機能・セッションの取り消しの行・通知の送信側の照合について、どのテーブルのどの行に何を置き、どの機能が読み書きするかを、data.md と全体の設計の集約の表から引けるようにする。実装の課題は、行の形を自分で決めずに、この設計を引いて作れるようになる。

## 対象範囲

含む:

- data.md のテーブルとキーの表に、招待・GitHub App の導入・持ち込みのキーの行（テーブル・パーティションキー・ソートキー・持つ集約・時系列の扱い）を足す
- 実行の設定（実行の場所・推論の手段）と月間上限額の保存先を決め、data.md に書く
- data.md の ER 図に、招待・GitHub App の導入・持ち込みのキー・セッションの取り消しの行を足す
- data.md の CRUD 図の列と、F3・F5・F17・F19 と通知の送信側の記号を直す
- overview.md の集約の表に、GitHub App の導入・持ち込みのキー・セッションの取り消しの行を載せる

含まない:

- 列の型の細部（スキーマの正本 `packages/contracts/` が持ち、形の定義の課題 https://github.com/devbasex/nd-factory/issues/2 が決める）
- API の操作の形（api.md の今の操作の表のまま）
- 実装（ https://github.com/devbasex/nd-factory/issues/4 ・ https://github.com/devbasex/nd-factory/issues/5 ・ https://github.com/devbasex/nd-factory/issues/6 ・ https://github.com/devbasex/nd-factory/issues/29 の各課題）
- 退会とチームの削除で行を消す流れ（退会と削除の課題 https://github.com/devbasex/nd-factory/issues/131 ）
- セッションの取り消しの行を残す長さ（ https://github.com/devbasex/nd-factory/issues/108 ）

## 前提

- 前提 1: この課題は設計の文書（`docs/design/data.md`・`docs/design/overview.md`）だけを変え、コードとスキーマの正本（`packages/contracts/`）を変えない
- 前提 2: セッションの取り消しの行のテーブルとキー（`db-users` の `COGNITO#<Cognito の sub>` / `REVOKED#<origin_jti>`）は、 https://github.com/devbasex/nd-factory/pull/149 が足したものを変えずに使う。この課題では、ER 図・CRUD 図・集約の表への記載だけを足す

## 受け入れ条件

- [ ] 1. data.md のテーブルとキーの表・ER 図・CRUD 図に、招待・GitHub App の導入・持ち込みのキー・セッションの取り消しの行がある。テーブルとキーの表では各行のテーブル・パーティションキー・ソートキーが読め、CRUD 図では各行を受け持つ列が見出しから分かる
- [ ] 2. 実行の設定と月間上限額の保存先（行か列か）が決まっている。data.md に、実行の場所・推論の手段・月間上限額・通貨を持つテーブルとキー（列にするなら、どの行の列か）が書いてある
- [ ] 3. CRUD 図の通知の送信側の行が、決定 53 の送る直前の照合に要る読み取りを持つ。少なくとも「割り当て」の列と、通知先を受け持つ列に R がある
- [ ] 4. api.md の操作の表にある書く操作のうち、`invitations.create`・`invitations.accept`・`invitations.delete`・`github_installations.link`・`model_keys.create`・`model_keys.delete`・`execution_settings.update`・`spend_caps.update` の 8 つのそれぞれについて、書き込む先の行（テーブルとキー）を data.md から引ける
- [ ] 5. CRUD 図で、F3（チームと席）は招待を、F5（リポジトリの登録）は GitHub App の導入を、F17（実行の場所）は持ち込みのキーと実行の設定を、F19（使える量と上限額）は月間上限額を受け持つ列に、その機能の操作に当たる記号（C・R・U・D）を持つ
- [ ] 6. 集約の表で、招待・GitHub App の導入・持ち込みのキー・実行の設定・月間上限額・セッションの取り消しの行のそれぞれが、どれかの集約のエンティティか値オブジェクトとして載っている
- [ ] 7. 足した 3 つの行（招待・GitHub App の導入・持ち込みのキー）のパーティションキーが、チームかプロジェクトの ID（利用者だけに属するものは利用者の ID）で始まる（[data.md の保存先の分け方](https://github.com/devbasex/nd-factory/blob/develop/docs/design/data.md#保存先の分け方) の決まり）
- [ ] 8. 持ち込みのキーの行の列に、キーの値そのものが無い（秘密の値をテーブルに置かない。[AGENTS.md の「秘密とインフラの値を置かない」](https://github.com/devbasex/nd-factory/blob/develop/AGENTS.md)）
- [ ] 9. 実行の場所・推論の手段・月間上限額の 3 つの事実は、それぞれ data.md の 1 つの行の列にだけ置かれている（同じ事実を 2 か所に持たない）。推論の手段の値（`byok` を含む）は実行の設定の 1 つの列にだけ置き、持ち込みのキーの行は別の事実（キーの登録）を持つ
- [ ] 10. data.md のテーブルとキーの表にある既存のキー（2026-11-28 の時点の `db-users` から `db-idempotency` までの各キー）が、名前を変えずに残っている（退行しない）

## 影響

| 対象 | 影響 |
| --- | --- |
| 公開インタフェース | 変わらない（設計の文書だけを変え、API の操作・スキーマの正本・コードを変えない） |
| データ | スキーマの変更と移行は無い。設計の文書に行を足すだけで、テーブルの行は実装の課題が作る |
| 既存の振る舞い | 変わらない。実装の課題（ https://github.com/devbasex/nd-factory/issues/4 ・ https://github.com/devbasex/nd-factory/issues/5 ・ https://github.com/devbasex/nd-factory/issues/6 ・ https://github.com/devbasex/nd-factory/issues/29 ）が引く設計が増える |

## ドメインイベント

この課題で足す行を書き込む出来事を、起きる順に並べる。失敗したときの扱いのうち、操作に共通するもの（バージョンの食い違いの 409 など）は [api.md のエラーの形](https://github.com/devbasex/nd-factory/blob/develop/docs/design/api.md#エラーの形) のとおりで、ここには行の設計に関わるものだけを書く。

| # | イベント | 引き金 | 失敗したとき | 順序の前提 |
| --- | --- | --- | --- | --- |
| E1 | チームの持ち主が人を招いた | `invitations.create` | 招待の行を書かない | チームがある |
| E2 | 招かれた人が招待を受けた | `invitations.accept` | 取り消した招待・受けた後の招待では席を作らない | E1 |
| E3 | チームの持ち主が招待を取り消した | `invitations.delete` | 受けた後の招待は取り消さない | E1 |
| E4 | 利用者が GitHub App を入れ、その導入を nd-factory に結んだ | GitHub から戻った画面の `github_installations.link` | 結べない導入（未決の 1）では行を書かない | 利用者が GitHub で App を入れた |
| E5 | チームの持ち主が持ち込みのキーを登録した | `model_keys.create` | 秘密の値を保存できなければ行を書かない | — |
| E6 | チームの持ち主が持ち込みのキーを消した | `model_keys.delete` | 未決の 3 | E5 |
| E7 | チームの持ち主が実行の設定を変えた | `execution_settings.update` | 推論の手段に持ち込みのキーを選び、キーが無いときの扱いは未決の 3 | 持ち込みのキーを選ぶなら E5 |
| E8 | チームの持ち主が月間上限額を変えた | `spend_caps.update` | 行を書かない | — |
| E9 | 通知の送信側が、送る直前に、受け取る人がまだ見られるかを照合した | 通知を送る | 見られなければ送らない | 通知を作った |

## 検証手段

| 項目 | 手段 |
| --- | --- |
| 静的解析 | `ndf records glossary render --check` が `ok` を返す |
| 手動確認（マージ前） | 設計のレビューで、受け入れ条件 4 の 8 つの操作のそれぞれについて、data.md から書き込む先のテーブルとキーを引けることを見る。受け入れ条件 10 は、`git diff develop -- docs/design/data.md` で、テーブルとキーの表の既存のキーが消えていないことを見る |

## 未決

| 項目 | 誰が決めるか | 期限 |
| --- | --- | --- |
| 1. GitHub App の導入を、チームとプロジェクトのどちらに属する行にするか。別のチームが結んだ導入を結ぼうとしたときの扱い | この課題の設計 | 設計承認ゲート |
| 2. 実行の設定と月間上限額を、チームの行の列にするか別の行にするか（受け入れ条件 2） | この課題の設計 | 設計承認ゲート |
| 3. 実行の設定が使っている持ち込みのキーを消せるか。消せるなら、実行の設定をどうするか | 実行の課題（ https://github.com/devbasex/nd-factory/issues/6 ）の設計 | その課題の設計承認ゲート |

## 起票者の推定

| # | 条件 | 推した出所 | この要求での扱い |
| --- | --- | --- | --- |
| S1 | 足す行のキーの名前を `INVITE#`・`INSTALL#`・`MODELKEY#` にする | 課題の本文の「対象範囲」 | 受け入れ条件 1（キーの名前はこの課題の設計が決め、この名前に縛らない） |
| S2 | 実行の設定と月間上限額を、チームの行（`TEAM`）の列に置く | 課題の本文の「対象範囲」 | 受け入れ条件 2・未決の 2（行か列かはこの課題の設計が決める） |
| S3 | 行の形を自分で決めることになる実装の課題は #4・#5・#7 | 課題の本文の「なぜ困るか」 | 採らない。api.md の受け持ちの表では、実行の設定と持ち込みのキーは #6、月間上限額は #29 が作る。#7 は手元のマシンの課題で、この 5 つの機能の操作を受け持たない |
| S4 | 通知の送信側に要る読み取りは、割り当てと通知先の R | 課題の本文の「何が起きたか」 | 受け入れ条件 3 |
| S5 | セッションの取り消しの行が `db-users` に無い | 課題の本文の「何が起きたか」 | 前提 2（2026-11-25 に https://github.com/devbasex/nd-factory/pull/149 が足したため、ER 図・CRUD 図・集約の表への記載だけが残る） |
| S6 | 重さは中 | 課題の本文の「種類」 | 採らない（変更の種類を機能追加にしたため。重さは不具合のときに書く項目） |
| S7 | 列の型の細部は形の定義の課題（#2）に任せる | 課題の本文の「対象範囲」 | 含まない |

## リクエスト（原文）

<details>
<summary>課題の題と本文（起票時）</summary>

> 題: データの置き場: 招待・GitHub App の導入・持ち込みのキー・実行の設定・月の上限額の行が、表と鍵と集約に無い
>
> ## 何が起きたか
>
> api.md には `invitations.*`・`github_installations.link`・`model_keys.*`・`execution_settings.update`・`spend_caps.update` があるが、data.md の表と鍵の一覧・ER 図・overview.md の集約の表に、行も鍵も無い（探した語: INVITE・installation・model_key・上限額）。招待は data.md のテーブル定義で列の名前を #2 に任せているだけである。CRUD 図の「知らせの送り手」の行は U だけで、決定 53 の「送る直前にも照らす」に要る割り当てと通知先の R が無い。F5 にも導入の列が無い。#108 が前提にするセッションの取り消しの行も、`db-users` に無い
>
> ## 種類
>
> 設計の欠け（重さ: 中）
>
> ## なぜ困るか
>
> #4・#5・#7 の実装が行の形を自分で決めることになり、同じ事実を 2 か所に持つ（Value 10）おそれがある
>
> ## 対象範囲
>
> 含む: data.md の表と鍵（`INVITE#`・`INSTALL#`・`MODELKEY#`・セッションの取り消しの行）・TEAM の行の列（実行の設定・上限額）・ER 図・CRUD 図・overview.md の集約の表
> 含まない: 列の型の細部（#2 の形の正本）
>
> ## 受け入れ条件
>
> - [ ] 1. data.md の表と鍵・ER 図・CRUD 図に、招待・導入・持ち込みのキー・セッションの取り消しの行がある
> - [ ] 2. 実行の設定と月の上限額の置き場（行か列か）が決まっている
> - [ ] 3. CRUD 図の知らせの送り手の行が、決定 53 の照らしに要る読み取りを持つ
>
> ## 見つけた場所
>
> 全体の設計の見直し（NDF 11.0.32 への移行に合わせた、2026-11-24 の見直し。設計 PR `design/review-ndf11`）

</details>

（書き手: 起票者（全体の設計の見直しで課題を起こした AI）、日付: 2026-11-24。書き手が利用者でないため、利用者の指示の原文として扱わない）

