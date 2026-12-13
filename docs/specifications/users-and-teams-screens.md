# 利用者とチームの画面（サインイン・最初の画面・設定・サインアウト）

## 概要

画面 R1（サインイン）・R2（サインインの後に開くオーガナイザーの一覧）・R9（チーム）・R14（自分の設定）が、[利用者とチームの 18 操作](../nd-factory/detail/users-and-teams.md) を呼んで実際のデータを出している。この文書は、画面の側の次の仕組みを書く。

| 仕組み | 置き場 |
| --- | --- |
| サインインの確定（`sessions.create` の後にだけログインのキャッシュを置く） | `apps/web/src/app/boot.ts`・`app/session-client.ts`・`offline/login-store.ts`・`app/compose.ts` |
| サインインの選択肢とつなぐ候補を画面の設定の値 `idps` から出す | `apps/web/src/screens/signin.tsx`・`screens/me.tsx` |
| R2 の区画ごとの読み出しと、チームの作成ダイアログ | `apps/web/src/screens/organizers.tsx`・`screens/team.tsx` |
| ログインをつなぐ流れ | `apps/web/src/app/link-flow.ts` |
| サインアウトと今のログインの連携の解除の途中のフラグ | `apps/web/src/app/signout.ts`・`offline/signout-flag.ts`・`offline/unlink-outcome.ts` |

サインアウトと連携の解除の各段の中身（証の準備・消去・Cognito のログアウト）は、[画面の文書の「サインアウトで消す」](../design/screens.md#サインアウトで消す) が正である。この文書は、関数の分け方と判定を書く。

## 用語

語の意味は [用語集](../glossary.md) に従う。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| ログインのキャッシュ | サインインを続けるための端末の記録。refresh token と形のバージョン（`form_version`）を、1 件ごとに暗号化して IndexedDB に置く |
| 途中のフラグ | サインアウトか連携の解除の進み具合を、再読み込みとタブをまたいで残す記録。サインアウトのフラグと解除のフラグの 2 種類がある |
| 段 | 途中のフラグの進み具合。解除のフラグは `sent`（`logins.delete` を送り、結果を確かめていない）と `check_session`（`logins.delete` を送らず `users.get` でセッションの存続を確かめる）を持つ |
| 照合 | 再起動の後に、解除のフラグに残した同じ冪等キーとアイテムに `result_only: true` を足して `logins.delete` を送る結果の照会 |
| 区画の印 | R2 の区画ごとに、実際のデータを読むかを表す画面のコードの定数 |

## 構成要素と責務

| 関数 | 置き場 | 責務 |
| --- | --- | --- |
| `createSession` | `app/session-client.ts` | `sessions.create` を 1 回送り、自分の利用者の ID を返す。401 は `unauthorized`、409・503・通信の失敗は `error` |
| `acceptSignin` | `app/session-client.ts` | `sessions.create` を送る前と成功を受けた後の 2 回、サインインの成功を受け入れるかを照合する純粋な関数 |
| `boot` | `app/boot.ts` | 起動の順。token をメモリだけに置き、受け入れた成功だけをログインのキャッシュへ確定する |
| `realDeps` | `app/compose.ts` | 本番の `oidc-client-ts` の `userStore` を、暗号化した IndexedDB のログインのキャッシュにする |
| `confirmSignin`・`readSession` | `offline/login-store.ts` | キャッシュに形のバージョンを書き、違うバージョンのキャッシュを読まずに消す |
| `readsOfSections`・`firstTeamDialogOpen` | `screens/organizers.tsx` | R2 が読む操作と、作成ダイアログを開くかを決める純粋な関数 |
| `startLink`・`handleLinkReturn`・`confirmLink` | `app/link-flow.ts` | ログインをつなぐ流れの開始・戻りの受け取り・確定 |
| `readFlag`・`updateFlag` | `offline/signout-flag.ts` | 途中のフラグの読み書き |
| `unlinkOutcomeOf`・`resumeActionOf` | `offline/unlink-outcome.ts` | 連携の解除の応答から段と理由を決め、再開の最初の動きを段だけで決める |
| `runSignout`・`runUnlinkCurrent` | `app/signout.ts` | サインアウトと、今のログインの連携の解除の手順 |

## 背景

- IdP から戻った token は、`sessions.create` が成功するまで端末へ保存しない。確定しなかったサインインの token を端末に残さないためである
- ログインのキャッシュは、提供の段階 1 から暗号化して IndexedDB に置く（要求定義書の S6-3）。`sessionStorage` には置かない
- 前のバージョンの画面が残したキャッシュは、読まずに消してサインインへ戻す。古いキャッシュの token では、新しい表の対応の行が無く `sessions.create` の照合で外れるためである
- サインインの選択肢を `idps` から出すのは、GitHub の仲介を設定していない設置で、通らない選択肢を出さないためである
- サインインの後は R2 を開く。サービスが立てるオーガナイザーは、まだ実際のデータで出せないので、R2 はその区画を読まずに「AI のオーガナイザーは、まだ使えません」と次にすることを出す。最初の画面を R2 から動かさないので、区画を足す課題は区画の印を替えるだけで済む
- 連携の解除の理由を決める関数を 1 つにし、再開を段だけで分ける。理由を持つ条件が複数の分岐に散らないようにするためである

## 対象範囲

- 対象: R1・R2・R9・R14 の API 接続、サインインの確定とログインのキャッシュ、ログインをつなぐ流れ、サインアウトと今のログインの連携の解除の途中のフラグ、理由のコードの翻訳
- 対象外: API の側（[利用者とチームの 18 操作](../nd-factory/detail/users-and-teams.md)）。端末のキャッシュからの表示・まだ送れていない操作の列・つながったときのそろえ方（[端末のデータとそろえ方](screen-offline-data.md)）。R2 の手元の会話の区画（[#399](https://github.com/devbasex/nd-factory/issues/399)）とサービスのオーガナイザーの区画（[#10](https://github.com/devbasex/nd-factory/issues/10)）の中身

## 仕様

### サインインの確定

```mermaid
sequenceDiagram
    participant B as 画面（boot）
    participant A as API
    participant S as ログインのキャッシュ（IndexedDB）
    B->>B: IdP から戻った token をメモリに置く
    B->>B: サインインの錠を取り、acceptSignin で照合
    B->>A: sessions.create
    A-->>B: 自分の利用者の ID
    B->>B: 錠を取り直し、acceptSignin で照合し直す
    B->>S: confirmSignin（暗号化して置く）
    B->>A: users.get・teams.list
    B->>B: R2 を開く
```

照合と送信の開始はサインインの錠（Web Locks）の中で行い、応答は錠を放してから待つ。`acceptSignin` は次の順に当て、3 つとも通ったときだけ受け入れる。

| 順 | 照合 | 外れたときの理由 |
| --- | --- | --- |
| 1 | サインアウトか解除の途中のフラグが無い | `flagged` |
| 2 | このタブのメモリにあるサインインの戻りの記録が、送った token のフィンガープリントと同じ。ほかのタブがサインアウトを始めたら、記録を捨てる | `no_record` |
| 3 | ログインのキャッシュが無いか、キャッシュのセッションのフィンガープリントが送った token と同じ | `cache_mismatch` |

キャッシュが無いことは外れに数えない（初めてのサインインでは、成功を受けた時点でキャッシュが無い）。受け入れなかった成功は捨て、ログインのキャッシュを置かず、端末のフラグとキャッシュを書き換えない。`sessions.create` の 409 `state_mismatch` では、得た token をメモリから捨て、token の取り直しもサインアウトもせずに、サインインの画面に「サインインを終えられませんでした。もう一度サインインしてください」を出す。

### ログインのキャッシュ

本番の `createAuth` の `userStore` は、`DEVICE_PARTS.createLoginStore` で作る暗号化した IndexedDB のログインのキャッシュである。認可の途中の `state`（`stateStore`）は、これまでどおりタブの `sessionStorage` に置く。

キャッシュは形のバージョン `form_version` を持ち、今のバージョンは `LOGIN_FORM_VERSION`（2）である。`readSession` は、バージョンが違うか列が無いキャッシュを読まずに消して `null` を返す。`boot` は起動のたびに、前のバージョンの画面が `sessionStorage` に置いたキャッシュを読まずに消す。

### サインインの選択肢とつなぐ候補

R1 は、画面の設定の値 `idps` の IdP ごとにボタンを出し、`idps` に無い IdP は出さない。選んだ IdP は `IDP_PROVIDER_NAMES` の値を `identity_provider` として認可の URL に渡す。サインインの流れは、錠を取って途中のフラグが無いことを確かめてから始める。R14 のつなぐ候補は、`idps` のうちまだ結んでいない IdP だけである。結んでいるログインが 1 つだけなら、連携を解除する操作を出さない。`users.get` の `delete_pending` が真のログインには、解除を再開する案内を出す。

### R2 と最初のチーム

R2 は、区画の印 `SECTION_READS = { local: true, service: false }` を `readsOfSections` へ渡し、読む操作を決める。

| 区画の印 | 読む操作 |
| --- | --- |
| `service` が偽 | `teams.list` だけ。`organizers.*`・`organizer_messages.*`・`projects.list` を呼ばない |
| `service` が真 | `teams.list`・`organizers.list`・`projects.list` |
| `local` が真 | 上に加えて、手元のマシンの区画（`screens/local/local-machines.tsx`）が自分で `machines.list`・`local_sessions.list` を読む。自分のマシンが無ければ何も出さない |

読まない区画は、空の状態として「AI のオーガナイザーは、まだ使えません」と、次にすること（席を持つチームの一覧から R9 へ、自分の設定 R14 へ）を出す。ダミーのデータも、読めない操作のエラーも出さない。手元の会話の区画は #399 が読むようにした。`service` を真にするのは #10 である。

`firstTeamDialogOpen` は、席を持つチームが 0 件と分かったときだけ真を返し、R2 の上にチームの作成ダイアログ（R9 と同じ `CreateTeam`）を開く。読めていないとき（`null`）と 1 件以上のときは偽である。R2 は名前の初期値を翻訳のキー `screens.team.defaults.name` から利用者の言語で渡し、R9 は空の初期値を渡す。

### ログインをつなぐ流れ

流れの ID・2 つの冪等キー・認可コード・段は、このタブの `sessionStorage`（キー `nd.link`）にだけ置き、流れの終わりの結果を受けるまで消さない。戻り先・照合・送り直し・キャッシュを消す終端の結果は、[全体の詳細設計の `verifyLoginToLink`](../nd-factory/detail/api.md#認証と主体) の (3) のとおりである。`error` つきの戻りか `code` の無い戻りは、交換を送らずにキャッシュを消し、元のセッションのまま R14 を出す。

### サインアウトと連携の解除の途中のフラグ

途中のフラグは秘密を含まないので、暗号化せずに `localStorage` に置く。サインアウトの消去の段が IndexedDB を消した後も残り、ほかのタブは `storage` のイベントで気づく。

| フラグ | キー | 主な項目 |
| --- | --- | --- |
| サインアウトのフラグ | `nd.signout` | 対象のセッションのフィンガープリント・次に打つ段（`proof`＝証の準備、1〜7）・`api_revoke`・`cognito_revoke`・`unlink_result`・`unlink_reason` |
| 解除のフラグ | `nd.unlink` | フィンガープリント・段（`sent`・`check_session`）・`unlink_reason` |

両方あればサインアウトのフラグを先に読む。`updateFlag` は、サインインの錠を持たないと拒み、段・理由・結果を 1 回の書き込みで更新する。解除のフラグをサインアウトのフラグへ置き換えるときは、新しいフラグを書いてから古いフラグを消す。

### 連携の解除の応答と再開

`logins.delete` を `result_only` なしで送るのは、利用者が連携の解除を押したときの最初の送信の 1 回だけである。再開の後の照合と、一時の失敗の後の送り直しは、すべて同じ冪等キーとアイテムに `result_only: true` を付けて送る。送り直してよいかを時刻では判定しない。

段が `sent` の間に受けた応答（最初の送信・照合・送り直しのどれも）は、次の表で扱う。理由を決めるのは `unlinkOutcomeOf` の 1 か所だけである。

| 応答 | 段 | `unlink_reason` | 再開の後に 401 `session_ended` を受けたときの `unlink_result` | 次の動き |
| --- | --- | --- | --- | --- |
| 409 `state_mismatch`・`version_mismatch`・`login_delete_in_progress`・`last_login`、404 | `check_session` | 応答の理由のコード | 解除できなかった（`not_unlinked`） | `logins.delete` を送らず、`users.get` で存続を確かめる |
| 409 `result_unknown`、422 `idempotency_key_reused` | `check_session` | 持たない | 確認できず（`unknown`） | 同上。存続していれば一覧を読み直し、解除できたかを確認できなかった案内を出す |
| 成功（解除の確定） | サインアウトのフラグ（段は証の準備）へ置き換える | 持たない | 解除した（`unlinked`）。`api_revoke` は確定 | 照合を送らず、サインアウトの手順へ移る |
| 401 `session_ended` | 同上 | 持たない | 確認できず（`api_revoke` は確定） | 同上 |
| 401 `unauthorized` | `sent` のまま | 持たない | 確認できず | 同じセッションの次の token の候補で照合を続け、使い切ったらサインアウトへ移る |
| 409 `in_progress`・429・503・通信の失敗 | `sent` のまま | 持たない | 確認できず | 間を空けて照合を送り直す |

成功と 401 `session_ended` は `unlinkOutcomeOf` へ渡さず、`runUnlinkCurrent` がフラグを置き換える。再開の最初の動き（`resumeActionOf`）は段だけで決める。`check_session` なら `users.get` から、`sent` なら照合から続ける。

### 理由のコードの翻訳

18 操作の理由のコードのどれにも、日本語と英語の翻訳のファイル（`apps/web/src/i18n/ja.json`・`en.json`）の両方に `errors.reason.<コード>` の文がある。R14 で言語を変えると、R1・R9・R14 のエラーの案内が選んだ言語で出る。

## データ・設定

| 名前 | 置き場 | 値 |
| --- | --- | --- |
| `LOGIN_FORM_VERSION` | `apps/web/src/offline/login-store.ts` | 2 |
| `SECTION_READS` | `apps/web/src/screens/organizers.tsx` | `{ local: false, service: false }` |
| 途中のフラグのキー | `apps/web/src/offline/signout-flag.ts` | `nd.signout`・`nd.unlink`（`localStorage`） |
| つなぐ流れのキャッシュのキー | `apps/web/src/app/link-flow.ts` | `nd.link`（`sessionStorage`） |
| `idps` | 画面の設定の値（`config.json`） | [利用者とチームの 18 操作の「画面の設定の値 `idps`」](../nd-factory/detail/users-and-teams.md#画面に渡すサインインの選択肢) |

## エラー処理

| 失敗 | 画面の出力 | 後始末 |
| --- | --- | --- |
| `sessions.create` の 401 | サインインの画面に「サインインを終えられませんでした。もう一度サインインしてください」 | token をメモリから捨てる。端末には何も置かない |
| `sessions.create` の 409・503・通信の失敗 | 同じ告知か、つながっていないときの案内 | キャッシュを置かない |
| `acceptSignin` が受け入れない | フラグもキャッシュも無ければサインインの画面のまま | 成功を捨て、端末の状態を書き換えない |
| サインインの後の `users.get` が 401 | サインインの画面 | ログインのキャッシュを消す |
| `updateFlag` が書けない | 「サインアウトを続けられません。もう一度試してください」 | フラグは前の段のまま。再実行できる |

## セキュリティ

- refresh token はログインのキャッシュに暗号化して置き、access token と IdP から戻った直後の token はメモリだけに置く。`sessionStorage` に token を置かない
- 途中のフラグとつなぐ流れのキャッシュは、token・利用者のデータ・鍵を持たない。つなぐ流れの認可コードは、`code_verifier` をサーバーだけが持つため画面に残っても交換に使えない
- 画面のログに token・`sub`・メールアドレス・冪等キー・フィンガープリントを出さない

## テスト観点

| 観点 | 確かめること |
| --- | --- |
| サインインの確定 | `sessions.create` の後にだけキャッシュが置かれ、確定の前の IndexedDB は空。409 `state_mismatch` で token を捨てる |
| 成功の照合 | フラグがある・戻りの記録が無い・キャッシュのフィンガープリントが違うときは成功を捨て、キャッシュが無い初めてのサインインは受け入れる |
| キャッシュ | `userStore` が暗号化した IndexedDB のキャッシュで、`sessionStorage` に token が無い。違う `form_version` と `sessionStorage` の古いキャッシュは読まずに消す |
| 選択肢 | R1 の選択肢と R14 のつなぐ候補が `idps` だけから出て、結んだ IdP は候補から外れる。最後の 1 つのログインは連携を解除できない |
| R2 | サインインの後に R2 が開き、`teams.list` と手元のマシンの区画の読み出しだけを呼んでダミーのデータを出さない。席を持つチームが 0 件ならダイアログが開く。区画の印を「読む」にした合成では `organizers.list` を呼ぶ |
| R9・R14 | API の応答を表示し、メンバーには変更の操作を出さない。`delete_pending` が真のログインに再開の案内を出す |
| 連携の解除 | 上の表の行ごとに段・理由・再開の動き・告知が決まる。理由を持つのは 409 `state_mismatch`・`version_mismatch`・`login_delete_in_progress`・`last_login` と 404 だけ。最初の送信だけが `result_only` を持たず、送り直しはすべて `result_only: true` を持つ |
| フラグ | 段と理由が 1 回で書かれる。錠を持たないと拒む。書けなければ段を進めない |
| つなぐ流れ | 開始・戻り・確定。`state` の不一致、拒否の戻り、`code` の欠け、確定の 409 |
| 翻訳 | どちらかの翻訳のファイルから理由のコードの文を 1 つ消すと検査が落ちる |

実際の Google と GitHub のアカウントでのサインイン・サインアウト・つなぐ・連携の解除の一巡は、検証環境へ反映した後に手で確かめる。スマートフォンとタブレットの実機でも行う。

## 関連リンク

- [利用者とチームの 18 操作](../nd-factory/detail/users-and-teams.md)
- [画面の基盤](screen-foundation.md)・[端末のデータとそろえ方](screen-offline-data.md)
- [ログインの連携の解除とサインインを守る横断の部品](../nd-factory/detail/signin.md#ログインを外す)
- 全体の設計: [画面](../design/screens.md)・[詳細設計](../nd-factory/detail/core.md)
- 課題: 利用者とチーム（ [#4](https://github.com/devbasex/nd-factory/issues/4) ）
