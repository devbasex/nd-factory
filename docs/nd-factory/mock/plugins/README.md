# プラグインとシークレットのモック

設定のアカウントの「プラグインとシークレット」・検索して追加するページ・始めるダイアログを、押して試せる。設計は [プラグイン](../../plugins.md) と [アカウントグループ](../../work-teams.md) にある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/plugins/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/plugins/index.html npm run mock:up` で開く。中身は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 様子 | `?scene=` の後に、`used`（使っている）・`empty`（まだ何も無い）・`reauth`（再認証が要る）・`loading`（読み込み中）・`error`（読めない）・`offline`（オフライン） |
| 幅 | `&view=` の後に、`1280`・`390` |
| 配色 | `&color=` の後に、`light`・`dark` |
| ページ | `&url=` の後に、`/chat`・`/me?item=plugins`・`/me?item=plugins&add=1`・`/me?item=secrets`・`/chat?new=1`（`?`・`=`・`&` は `%3F`・`%3D`・`%26` にする） |
| アカウントグループ | `&groups=` の後に、`1`（1 つだけ）・`2`（2 つ）。2 つのとき、`&group=1` で「取引先 B」を選んだ状態になる |

- 本人だけのページなので、「権限なし」の様子は無い
- 相手のサービスの許可のページは、「許可した」のボタンで代える
- コネクタは 3 種類を並べている。実際のフロントには、出せるようになった種類だけを出す
- プラグインと Skill・シークレットの名前は作り物である
- シークレットの登録・値の入れ替え・詳細と、アカウントグループを消す操作は省いている

モックを直したら、`node docs/nd-factory/mock/plugins/check.mjs http://127.0.0.1:8000/plugins/index.html` を打つ。26 の場面・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、切り替え・押す回数・「元に戻す」・NDF を止められないこと・シークレットへの案内・AI が足したものの印と使う範囲を見る。アカウントグループでは、1 つだけの人に「アカウントグループを追加」のほかの語が出ないこと・足すまでと始めるまでに押す回数・選ぶまで始められないことを見る。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

## アカウントグループ

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 1 つだけの人の「プラグイン」 | [画像](issue-2941-pc-list.png) | [画像](issue-2941-phone-list.png) |
| 1 つだけの人の「シークレット」 | [画像](issue-3187-pc-one-secrets.png) | [画像](issue-3187-phone-one-secrets.png) |
| 1 つだけの人の始めるダイアログ | [画像](issue-3187-pc-one-start.png) | [画像](issue-3187-phone-one-start.png) |
| 「アカウントグループを追加」を押した | [画像](issue-3187-pc-add.png) | [画像](issue-3187-phone-add.png) |
| 2 つの人の「プラグイン」 | [画像](issue-3187-pc-two-plugins.png) | [画像](issue-3187-phone-two-plugins.png) |
| 2 つの人の「シークレット」 | [画像](issue-3187-pc-two-secrets.png) | [画像](issue-3187-phone-two-secrets.png) |
| 2 つの人が、鍵を移す所を開いた | [画像](issue-3187-pc-two-move.png) | [画像](issue-3187-phone-two-move.png) |
| 2 つの人の始めるダイアログ（前に使ったプロジェクト） | [画像](issue-3187-pc-two-start.png) | [画像](issue-3187-phone-two-start.png) |
| 同じ（初めてのプロジェクト） | [画像](issue-3187-pc-two-start-first.png) | [画像](issue-3187-phone-two-start-first.png) |
| 同じ（ミッションのセッション） | [画像](issue-3187-pc-two-start-mission.png) | [画像](issue-3187-phone-two-start-mission.png) |

## 画像

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 入っているもの（すべて） | [画像](issue-2941-pc-list.png) | [画像](issue-2941-phone-list.png) |
| コネクタだけ | [画像](issue-2941-pc-list-connectors.png) | [画像](issue-2941-phone-list-connectors.png) |
| Skills だけ | [画像](issue-2941-pc-list-skills.png) | [画像](issue-2941-phone-list-skills.png) |
| 「⋯」を押した（更新・使うプロジェクト・削除） | [画像](issue-2941-pc-list-more.png) | [画像](issue-2941-phone-list-more.png) |
| AI が足したものの「⋯」（使うプロジェクトは、委任の範囲だけ） | [画像](issue-2941-pc-list-ai.png) | [画像](issue-2941-phone-list-ai.png) |
| 無効にした直後 | [画像](issue-2941-pc-list-disabled.png) | [画像](issue-2941-phone-list-disabled.png) |
| 検索して追加するページ | [画像](issue-2941-pc-add.png) | [画像](issue-2941-phone-add.png) |
| 検索して、中身を見た | [画像](issue-2941-pc-add-search.png) | [画像](issue-2941-phone-add-search.png) |
| 追加した直後 | [画像](issue-2941-pc-add-done.png) | [画像](issue-2941-phone-add-done.png) |
| GitHub のリポジトリから追加 | [画像](issue-2941-pc-add-repo.png) | [画像](issue-2941-phone-add-repo.png) |
| まだ何も無い・再認証が要る | — | [何も無い](issue-2941-phone-list-empty.png)・[再認証](issue-2941-phone-list-reauth.png) |
| 読み込み中・読めない・オフライン | — | [読み込み中](issue-2941-phone-list-loading.png)・[読めない](issue-2941-phone-list-error.png)・[オフライン](issue-2941-phone-list-offline.png) |
| 見つからない | — | [画像](issue-2941-phone-add-none.png) |

## 実装したページ

上のモックは設計の全体で、次は今のフロントを作り物の値で動かして撮ったものである。アカウントグループは、フィーチャートグル `account_groups` が On のときだけ出る。コネクタの行は、`connectors` と種類のトグルが両方 On のときだけ出る。モックとの違いは、ボタンの文が「つなぐ」でなく「接続する」であること、移す欄が「⋯」でなく行の詳細にあることと、追加したグループを消すボタンがあることである。`issue-3169`・`issue-3170` の画像は、「プラグイン」と「シークレット」を 1 つの項目にまとめる前に撮ったので、メニューの行と項目の名前が今と違う。「プラグイン」の一覧の画像のいちばん下の「プラグインを追加 →」は、今は「その他のプラグインを検索して追加 →」である。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| アカウントのメニューの「プラグインとシークレット」 | [画像](issue-3251-pc-menu.png) | [画像](issue-3251-phone-menu.png) |
| 「プラグイン」の表示 | [画像](issue-3251-pc-plugins.png) | [画像](issue-3251-phone-plugins.png) |
| 「シークレット」の表示 | [画像](issue-2423-pc-secrets.webp) | [画像](issue-2423-phone-secrets.webp) |
| 追加のページで「aws」を探した。シークレット・クラウドの連携の順に並ぶ | [画像](../../manual/images/plugins-add-aws.webp) | [画像](issue-2423-phone-aws.webp) |
| 「アカウントグループを追加」を押した | [画像](../../manual/images/account-groups-add.webp) | [画像](issue-3254-phone-add.png) |
| 「プラグインを追加」のページの、接続する前の Notion と Figma | [画像](../../manual/images/connectors-add.webp) | [画像](../connectors/issue-2430-add-phone.webp) |
| 接続した後の、同じページ | [画像](issue-3320-pc-add-connected.png) | [画像](issue-3320-phone-add-connected.png) |
| 許可して戻り、接続した直後の一覧 | [画像](../../manual/images/connectors-connected.webp) | [画像](issue-3320-phone-connected.png) |
| コネクタを無効にした直後 | [画像](../../manual/images/connectors-off.webp) | [画像](issue-3320-phone-off.png) |
| コネクタの「⋯」を押した（AI が行える範囲・使うプロジェクト・接続し直す・切断） | [画像](../../manual/images/connectors-more.webp) | [画像](../issue-3454-scope-phone.webp) |
| 書き込みも許可した直後 | [画像](../../manual/images/connectors-write.webp) | [画像](../issue-3454-scope-write-phone.webp) |
| 再認証が必要 | [画像](../../manual/images/connectors-reauth.webp) | [画像](issue-3320-phone-reauth.png) |
| チームで停止中 | [画像](../../manual/images/connectors-stopped.webp) | [画像](issue-3320-phone-stopped.png) |
| 切断したが、取り消しが相手に届かなかった | [画像](../../manual/images/connectors-not-revoked.webp) | [画像](issue-3320-phone-not-revoked.png) |
| 始めた記録と合わない戻り | [画像](issue-3320-pc-lost.png) | [画像](issue-3320-phone-lost.png) |
| アカウントグループが 2 つの人が接続する前 | [画像](../../test-procedure/images/connectors-group.webp) | [画像](../connectors/issue-2430-group-phone.webp) |
| アカウントグループが 2 つの人の「シークレット」 | [画像](issue-3254-pc-two-secrets.png) | [画像](issue-3254-phone-two-secrets.png) |
| 同じ人の「プラグイン」（追加した直後） | [画像](issue-3254-pc-two-plugins.png) | [画像](issue-3254-phone-two-plugins.png) |
| 同じ人が、シークレットを登録する欄 | [画像](issue-3254-pc-two-register.png) | [画像](issue-3254-phone-two-register.png) |
| 同じ人が、シークレットの使うグループを変える所 | [画像](../../manual/images/account-groups-move.webp) | [画像](issue-3254-phone-two-move.png) |
| 使うグループを変えた直後 | [画像](../../manual/images/account-groups-moved.webp) | [画像](issue-3254-phone-moved.png) |
| 同じ人が、PC から転送で、同じ名前の候補を同じグループへ登録しようとした | [画像](issue-3326-pc-same.webp) | [画像](issue-3326-phone-same.webp) |
| 同じ人が、PC から転送で、同じ名前の候補の登録先を分けた | [画像](../../manual/images/account-groups-transfer.webp) | [画像](issue-3326-phone-chosen.webp) |
| 同じ人の、PC から転送の結果 | [画像](issue-3326-pc-result.webp) | [画像](issue-3326-phone-result.webp) |
| 同じ人の、会話のシークレットの入力のカード | [画像](issue-3254-pc-two-card.png) | [画像](issue-3254-phone-two-card.png) |
| 同じ人の、始めるダイアログ（前に使ったプロジェクト） | [画像](issue-3325-pc-start.png) | [画像](issue-3325-phone-start.png) |
| 同じ人の、始めるダイアログ（初めてのプロジェクト） | [画像](issue-3325-pc-start-first.png) | [画像](issue-3325-phone-start-first.png) |
| 同じ人の、始めるダイアログ（ミッションのセッション。選んだ後） | [画像](issue-3325-pc-start-mission.png) | [画像](issue-3325-phone-start-mission.png) |
| 同じ人の、再開のダイアログ | [画像](issue-3325-pc-resume.png) | [画像](issue-3325-phone-resume.png) |
| 同じ人の、会話の見出し | [画像](issue-3325-pc-head.png) | [画像](issue-3325-phone-head.png) |
| 同じ人の、テーマとフォルダから始める所 | [画像](issue-3325-pc-folders.png) | [画像](issue-3325-phone-folders.png) |
| 同じ人の、セットアップの、最初のセッションを始める所 | [画像](issue-3325-pc-setup-first.png) | [画像](issue-3325-phone-setup-first.png) |
| 同じ人の、セットアップの終わりの、残りの設定を続ける所 | [画像](issue-3325-pc-setup.png) | [画像](issue-3325-phone-setup.png) |
| 入っているもの（すべて） | [画像](issue-3170-pc-list.png) | [画像](issue-3170-phone-list.png) |
| 何も接続していない人が、「コネクタ」に切り替えた | [画像](issue-3170-pc-connectors.png) | [画像](issue-3170-phone-connectors.png) |
| PC が取得できなかったものがある（理由の 3 種類） | [画像](issue-3171-pc-unplaced.png) | [画像](issue-3171-phone-unplaced.png) |
| 「⋯」の「中身を見る」を押した | [画像](issue-2964-pc-contents.webp) | [画像](issue-2964-phone-contents.webp) |
| 新しいバージョンがあるものの「⋯」を押した | [画像](issue-2964-pc-new-version.webp) | [画像](issue-2964-phone-new-version.webp) |
| 「更新する」を押した直後 | [画像](issue-2964-pc-updated.webp) | [画像](issue-2964-phone-updated.webp) |
| 使うプロジェクトを 1 つ外した直後 | [画像](issue-2964-pc-projects.webp) | [画像](issue-2964-phone-projects.webp) |
| 無効にした直後 | [画像](issue-3170-pc-disabled.png) | [画像](issue-3170-phone-disabled.png) |
| 削除した直後 | [画像](issue-3170-pc-removed.png) | [画像](issue-3170-phone-removed.png) |
| まだ何も無い | [画像](issue-3170-pc-empty.png) | [画像](issue-3170-phone-empty.png) |
| 追加のページを開いた | [画像](issue-3312-pc-add.png) | [画像](issue-3312-phone-add.png) |
| 公式の一覧のものの「中身を見る」を押した | [画像](issue-3312-pc-look.png) | [画像](issue-3312-phone-look.png) |
| 検索して追加した直後 | [画像](issue-3312-pc-done.png) | [画像](issue-3312-phone-done.png) |
| 値で使うほうが向くサービスを検索した | [画像](issue-3312-pc-secret.png) | [画像](issue-3312-phone-secret.png) |
| 見つからない | [画像](issue-3312-pc-none.png) | [画像](issue-3312-phone-none.png) |
| 「追加」のメニューを開いた | [画像](issue-3312-pc-menu.png) | [画像](issue-3312-phone-menu.png) |
| GitHub のリポジトリを指して、フックと MCP サーバーのあるものの「中身を見る」を押した | [画像](issue-3312-pc-found.png) | [画像](issue-3312-phone-found.png) |
| 同じ名前のものがあり、追加を断られた | [画像](issue-3170-pc-add-refused.png) | [画像](issue-3170-phone-add-refused.png) |
| 読めないリポジトリを指した | [画像](issue-3170-pc-add-unread.png) | [画像](issue-3170-phone-add-unread.png) |
| 読めない・オフライン | — | [読めない](issue-3169-phone-error.png)・[オフライン](issue-3169-phone-offline.png) |

オフラインの画像には、一覧のいちばん下の追加への道が写っていない。

追加を断られた画像と、読めないリポジトリを指した画像は、検索が無かったときに撮った。今は、リポジトリの欄の下に検索の欄とまとまりの一覧が続き、PC の幅では「中身を見る」と「追加」が行の右に並ぶ。理由の文と、それを出す所は同じである。
