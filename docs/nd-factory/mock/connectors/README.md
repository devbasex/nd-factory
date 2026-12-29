# コネクタのモック

設定の「外部サービス」のまとまり（コネクタ・シークレット・クラウドの連携）を、アカウント・チーム・プロジェクトの 3 か所で試せる。設計は [コネクタ](../../connectors.md) にある。

**アカウントとプロジェクトの並べ方は、2026-12-27 に改めた。** アカウントのコネクタは「プラグイン」の中に並ぶので、[プラグインのモック](../plugins/README.md) を採る。このモックで採るのは、チームのページ・4 つの様子・ログインを預ける流れである。書く範囲の選択と書き込みの確認は、実装したフロントの [範囲の選択](../../manual/images/connectors-more.webp)・[確認](../../manual/images/connectors-confirm.webp)・[答えた後](../issue-3454-answered.webp) を見る。スマートフォンの幅は、[一覧](../issue-3454-list-phone.webp)・[確認](../../manual/images/connectors-confirm-phone.webp)・[答えた後](../issue-3454-answered-phone.webp) を見る。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/connectors/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/connectors/index.html npm run mock:up` で開く。サービスとの接続は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 様子 | `?scene=` の後に、`none`（つなぐ前）・`ready`（つないだ後）・`reauth`（再認証が要る）・`stopped`（チームで止められている） |
| 幅 | `&view=` の後に、`1280`・`390` |
| 配色 | `&color=` の後に、`light`・`dark` |
| 立場 | `&role=` の後に、`owner`・`member` |
| ページ | `&url=` の後に、`/me?item=connectors`・`/t/acme?item=connectors`・`/p/acme-web/settings?item=connectors` など（`?` と `=` は `%3F` と `%3D` にする） |

- チームのページの「再認証が要る」は、登録したアプリの秘密を相手のサービスが受け付けなくなった様子である
- 相手のサービスの許可のページは、「許可した」のボタンで代える
- 8 種類を全部並べている。実際のフロントには、出せるようになった種類だけを出す
- 「シークレット」の中身は [シークレットのページの使い方](../../secrets-page.md) が持ち、ここでは案内の 1 文だけを見る

モックを直したら、`node docs/nd-factory/mock/connectors/check.mjs http://127.0.0.1:8000/connectors/index.html` を打つ。3 か所・4 つの様子・2 つの幅・明暗の組で、はみ出さないこと・ボタンの高さが 44 px 以上あること・axe の違反が無いことを確認する。あわせて、押す回数、サービスの名前から使える方法へ着けること、両方の案内の 1 文、チームで止めた種類とメンバーに出さない操作を確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
