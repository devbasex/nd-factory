# プラグインのモック

設定のアカウントの「プラグイン」と、検索して追加するページを、押して試せる。設計は [プラグイン](../../plugins.md) にある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/plugins/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/plugins/index.html npm run mock:up` で開く。中身は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 様子 | `?scene=` の後に、`used`（使っている）・`empty`（まだ何も無い）・`reauth`（再認証が要る）・`loading`（読み込み中）・`error`（読めない）・`offline`（オフライン） |
| 幅 | `&view=` の後に、`1280`・`390` |
| 配色 | `&color=` の後に、`light`・`dark` |
| ページ | `&url=` の後に、`/chat`・`/me?item=plugins`・`/me?item=plugins&add=1`・`/me?item=secrets`（`?`・`=`・`&` は `%3F`・`%3D`・`%26` にする） |

- 本人だけのページなので、「権限なし」の様子は無い
- 相手のサービスの許可のページは、「許可した」のボタンで代える
- コネクタは 3 種類を並べている。実際のフロントには、出せるようになった種類だけを出す
- プラグインと Skill の名前は作り物である

モックを直したら、`node docs/nd-factory/mock/plugins/check.mjs http://127.0.0.1:8000/plugins/index.html` を打つ。16 の場面・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、切り替え・押す回数・「元に戻す」・NDF を止められないこと・シークレットへの案内・AI が足したものの印と使う範囲を見る。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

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

上のモックは設計の全体で、次は今のフロントを作り物の値で動かして撮ったものである。公式の一覧と検索・更新・使うプロジェクト・コネクタの行は、まだ無い。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| アカウントのメニューの「プラグイン」 | [画像](issue-3169-pc-menu.png) | [画像](issue-3169-phone-menu.png) |
| 入っているもの（すべて） | [画像](issue-3170-pc-list.png) | [画像](issue-3170-phone-list.png) |
| 「コネクタ」に切り替えた（当てはまるものが無い） | [画像](issue-3170-pc-connectors.png) | [画像](issue-3170-phone-connectors.png) |
| 「⋯」の「中身を見る」を押した | [画像](issue-3170-pc-more.png) | [画像](issue-3170-phone-more.png) |
| 無効にした直後 | [画像](issue-3170-pc-disabled.png) | [画像](issue-3170-phone-disabled.png) |
| 削除した直後 | [画像](issue-3170-pc-removed.png) | [画像](issue-3170-phone-removed.png) |
| まだ何も無い | [画像](issue-3170-pc-empty.png) | [画像](issue-3170-phone-empty.png) |
| 追加のページを開いた | [画像](issue-3170-pc-add.png) | [画像](issue-3170-phone-add.png) |
| リポジトリの中身を読んだ | [画像](issue-3170-pc-add-found.png) | [画像](issue-3170-phone-add-found.png) |
| フックと MCP サーバーのあるものの「中身を見る」を押した | [画像](issue-3170-pc-add-look.png) | [画像](issue-3170-phone-add-look.png) |
| 追加した直後 | [画像](issue-3170-pc-add-done.png) | [画像](issue-3170-phone-add-done.png) |
| 同じ名前のものがあり、追加を断られた | [画像](issue-3170-pc-add-refused.png) | [画像](issue-3170-phone-add-refused.png) |
| 読めないリポジトリを指した | [画像](issue-3170-pc-add-unread.png) | [画像](issue-3170-phone-add-unread.png) |
| 読めない・オフライン | — | [読めない](issue-3169-phone-error.png)・[オフライン](issue-3169-phone-offline.png) |

オフラインの画像には、一覧のいちばん下の「プラグインを追加 →」が写っていない。
