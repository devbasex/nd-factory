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

## 実装したページ

設定の「チーム」の [「コネクタ」](../../connector-connections.md#チームのページ) を、作り物の値で動かして撮ったものである。「Acme Drive」「Acme Chat」は、撮るために足した作り物の種類である。今、登録が要るのは Figma・HubSpot・Google Workspace である。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| オーナーが開いた。「会社」の下に、登録が要らない種類・未登録・登録済みが並ぶ | [画像](../../manual/images/connectors-team.webp) | [画像](issue-2421-phone-owner.webp) |
| 「アプリを登録」を押して、欄に入れた | [画像](../../manual/images/connectors-team-form.webp) | [画像](issue-2421-phone-form.webp) |
| 登録した直後 | [画像](issue-2421-pc-registered.webp) | [画像](issue-2421-phone-registered.webp) |
| 「入れ替える」を押した | [画像](issue-2421-pc-replace.webp) | [画像](issue-2421-phone-replace.webp) |
| 「削除」を押した後の確認 | [画像](issue-2421-pc-delete.webp) | [画像](issue-2421-phone-delete.webp) |
| 削除した直後 | [画像](issue-2421-pc-deleted.webp) | [画像](issue-2421-phone-deleted.webp) |
| メンバーが開いた。登録の有無と今の範囲だけが出る | [画像](issue-2421-pc-acme-member.webp) | [画像](issue-2421-phone-acme-member.webp) |
| 今のフロント。登録の要らない Notion と、未登録の Figma が並ぶ | [画像](../../manual/images/connectors-team-figma.webp) | [画像](issue-2430-team-phone.webp) |
| Figma のアプリを登録した後 | [画像](issue-2430-team-registered-pc.webp) | [画像](issue-2430-team-registered-phone.webp) |
| 種類のトグル `connectors.hubspot` を On にした。Figma と HubSpot がどちらも未登録で並ぶ | [画像](../../manual/images/connectors-team-hubspot.webp) | [画像](issue-3738-team-phone.webp) |
| HubSpot のアプリを登録した直後 | [画像](issue-3738-registered-pc.webp) | [画像](issue-3738-registered-phone.webp) |
| オーナーが見た「会社」。会社のドメインと使ってよい先と「編集」が出る | [画像](issue-4199-pc-company.webp) | [画像](issue-4199-phone-company.webp) |
| 「会社」の「編集」を押した。3 つの欄が出る | [画像](issue-4199-pc-edit.webp) | [画像](issue-4199-phone-edit.webp) |
| 「会社」を保存した直後 | [画像](issue-4199-pc-saved.webp) | [画像](issue-4199-phone-saved.webp) |
| Google Workspace のアプリが登録済みで、会社のドメインが空。オーナーには、ドメインの欄が初めから開いている | [画像](issue-4199-pc-needed.webp) | [画像](issue-4199-phone-needed.webp) |
| メンバーが見た「会社」。値だけが出て、「編集」が無い | [画像](issue-4199-pc-member.webp) | [画像](issue-4199-phone-member.webp) |
| Google Workspace の「アプリを登録」を押した。手順の下の会社のドメインに、オーナーの Google アカウントの会社が入っている | [画像](issue-4199-pc-register.webp) | [画像](issue-4199-phone-register.webp) |
| オーナーの Google アカウントの会社が分からず、会社のドメインを空のまま「登録」を押した | [画像](issue-4199-pc-register-empty.webp) | [画像](issue-4199-phone-register-empty.webp) |
| 登録済みの Google Workspace で「入れ替える」を押した。同じ手順の下に、入れ替えの説明が出る | [画像](issue-3988-pc-replace.webp) | 撮っていない |
| Notion で「停止」を選んだ直後 | [画像](../../manual/images/connectors-team-stopped.webp) | [画像](issue-2421-phone-stopped.webp) |
| Notion で「読み取りだけ」を選んだ直後 | [画像](issue-2421-pc-readonly.webp) | [画像](issue-2421-phone-readonly.webp) |
| Notion を停止したチームを、メンバーが開いた | [画像](issue-2421-pc-member.webp) | [画像](issue-2421-phone-member.webp) |
| 「外部サービス」の「シークレット」を開いた。コネクタとの違いの 1 文が出る | [画像](issue-2423-pc-team-secrets.webp) | [画像](issue-2423-phone-team-secrets.webp) |

チームの上限（止める・読むだけ）は、モックのボタンでなく、3 つから 1 つを選ぶ欄にした。今の範囲と、ほかに選べる範囲を同時に見せるためである。書く道具の無い Figma には、読み取りだけと停止の 2 つを出す。

アカウントの「プラグインとシークレット」の、Figma の行は次のとおりである。Notion の行は [プラグインのモック](../plugins/README.md) にある。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 選んだチームがアプリを登録していない | [画像](issue-4200-pc-missing.webp) | [画像](issue-4200-phone-missing.webp) |
| どのチームにも入っていない。接続するボタンが出ない | [画像](issue-4200-pc-noteam.webp) | [画像](issue-4200-phone-noteam.webp) |
| 接続した後に「⋯」を押した。「AI が行える範囲」は出ない | [画像](issue-2430-more-pc.webp) | [画像](issue-2430-more-phone.webp) |
| 切断した。取り消しは相手に届かず、Figma の側での解除を案内する | [画像](../../manual/images/connectors-figma-disconnected.webp) | [画像](issue-2430-disconnected-phone.webp) |

使うチームを選ぶ所は次のとおりである。[出す条件](../../connector-connections.md#ページ) は設計が持つ。「選べるチームが無い」のほかは、チームが 2 つの人で撮った。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 一覧。チームが決まっていない Notion に、使うチームを選ぶ欄が出る。Figma の行には使うチームの名前が出る | [画像](issue-4200-pc-undecided.webp) | [画像](issue-4200-phone-undecided.webp) |
| 「このチームで使う」を押した直後 | [画像](issue-4200-pc-settled.webp) | [画像](issue-4200-phone-settled.webp) |
| Google の接続のアカウントが、選んだチームの会社のものと確認できず、断られた | [画像](issue-4200-pc-mismatch.webp) | [画像](issue-4200-phone-mismatch.webp) |
| 同じ種類をつないだチームしか無く、選べるチームが無い | [画像](issue-4200-pc-none-left.webp) | [画像](issue-4200-phone-none-left.webp) |
| 追加のページ。選んだチームでは Notion が接続済み | [画像](issue-4200-pc-add-connected.webp) | [画像](issue-4200-phone-add-connected.webp) |
| 追加のページで、まだつないでいないチームを選んだ | [画像](issue-4200-pc-add.webp) | [画像](issue-4200-phone-add.webp) |
| 「URL でコネクタを追加」を押した | [画像](issue-4200-pc-url.webp) | [画像](issue-4200-phone-url.webp) |

HubSpot の行と、書き込みの確認は次のとおりである。種類のトグル `connectors.hubspot` を On にして撮った。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 追加のページを開いた。初めに並ぶのは 2 種類で、HubSpot は「すべて表示」を押すと出る | [画像](issue-3738-first-pc.webp) | [画像](issue-3738-first-phone.webp) |
| 「すべて表示」を押した | [画像](../../manual/images/connectors-hubspot-add.webp) | [画像](issue-3738-add-phone.webp) |
| チームのアプリが未登録のまま「接続する」を押した。オーナーに登録を頼むよう案内する | [画像](issue-3738-missing-pc.webp) | [画像](issue-3738-missing-phone.webp) |
| 接続した直後 | [画像](issue-3738-connected-pc.webp) | [画像](issue-3738-connected-phone.webp) |
| 「⋯」を押した。書く道具があるので、書く範囲を選べる | [画像](issue-3738-more-pc.webp) | [画像](issue-3738-more-phone.webp) |
| 書き込みの確認。書く先の接続のチーム・宛先の指定が無いことと、渡す値の全部が出る。渡す値は作り物である | [画像](../../manual/images/connectors-hubspot-confirm.webp) | [画像](issue-4278-hubspot-confirm-phone.webp) |
| 切断し、取り消しが届かなかった | [画像](../../manual/images/connectors-hubspot-disconnected.webp) | [画像](issue-3738-disconnected-phone.webp) |
| 同じ場面の英語の表示 | [画像](issue-3738-disconnected-en-pc.webp) | [画像](issue-3738-disconnected-en-phone.webp) |

自分で足したコネクタの書き込みの確認は次のとおりである。用意した種類のトグルをすべて Off、`connectors` と `connectors.custom` を On にして撮った。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 「承認待ち・問い合わせ」で確認を開いた。「サービス」と「宛先」の代わりに「送信先のホスト」が、操作の隣に接続のチームの名前が出て、渡す値はすべて「中身」に出る。ホストも値も作り物である | [画像](../../manual/images/connectors-custom-confirm.webp) | [画像](issue-4278-custom-confirm-phone.webp) |

[ログインの型](../../connectors.md#ログインの型カオナビバクラク) の行は次のとおりである。この型の種類はまだ宣言に無く、利用者のページには出ない。作り物の種類「作り物の勤怠」を足し、拡張機能の答えも作り物にして撮った。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 接続する前。先にこの Chrome でログインすることと、受け取るのがどのホストのログインかが出る | [画像](issue-3742-add-pc.webp) | [画像](issue-3742-add-phone.webp) |
| 拡張機能が無いまま「接続する」を押した | [画像](issue-3742-missing-pc.webp) | [画像](issue-3742-missing-phone.webp) |
| 前の版の拡張機能のまま「接続する」を押した。更新のしかたが出る | [画像](issue-3742-outdated-pc.webp) | [画像](issue-3742-outdated-phone.webp) |
| サービスにログインしないまま「接続する」を押した | [画像](issue-3742-empty-pc.webp) | [画像](issue-3742-empty-phone.webp) |
| AI がタブを操作しているなどで、Chrome から読めなかった | [画像](issue-3742-failed-pc.webp) | [画像](issue-3742-failed-phone.webp) |
| ログインが切れた。切り替えの代わりに「再ログイン」が出る | [画像](issue-3742-reauth-pc.webp) | [画像](issue-3742-reauth-phone.webp) |
| 「再ログイン」を押して、つなぎ直した | [画像](issue-3742-connected-pc.webp) | [画像](issue-3742-connected-phone.webp) |

### 自分で足したコネクタのページ

`connectors` と `connectors.custom` を On にして撮った。接続先・ツール・文は作り物である。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 「追加」のメニューを開いた | [画像](../../manual/images/connectors-url-menu.webp) | [画像](issue-3755-menu-phone.webp) |
| 「URL でコネクタを追加」を押して、URL を入れた | [画像](../../manual/images/connectors-url-form.webp) | [画像](issue-3755-url-form-phone.webp) |
| `https` でない URL を入れた。送らずに理由を出す | [画像](issue-3755-url-invalid-pc.webp) | [画像](issue-3755-url-invalid-phone.webp) |
| サーバーの守りが断った | [画像](../../manual/images/connectors-url-refused.webp) | [画像](issue-3755-url-refused-phone.webp) |
| 語で探した。「MCP Registry」のまとまりが出る | [画像](../../manual/images/connectors-registry.webp) | [画像](issue-3755-registry-phone.webp) |
| 許可のページから戻った直後。ツールの一覧が開いている | [画像](issue-3755-connected-pc.webp) | [画像](issue-3755-connected-phone.webp) |
| ツールの名前と説明。まだ 1 つも認めていない | [画像](../../manual/images/connectors-tools.webp) | [画像](issue-3755-tools-phone.webp) |
| 確認を省く印を付けて、1 つを認めた | [画像](../../manual/images/connectors-tools-accepted.webp) | [画像](issue-3755-accepted-phone.webp) |
| 相手が説明を変えたツールがある | [画像](../../manual/images/connectors-tools-changed.webp) | [画像](issue-3755-changed-phone.webp) |
| 認めるのと同時に、相手が説明を変えた。認めずに読み直す | [画像](issue-3755-mismatch-pc.webp) | [画像](issue-3755-mismatch-phone.webp) |

### 認証の依頼

「承認待ち・問い合わせ」に出る [認証の依頼](../../connector-auth-requests.md#ページ) である。`connectors` と `connectors.notion` を On にして撮った。セッションとチームの名前は作り物である。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 一覧とベルに 1 件で出る | [画像](issue-4299-list-pc.webp) | [画像](issue-4299-list-phone.webp) |
| 詳細を開いた。セッションが 2 つ待っている。会話が一覧にあるセッションだけ、名前から会話を開ける | [画像](../../manual/images/connectors-auth-request.webp) | [画像](issue-4299-detail-phone.webp)・[英語](issue-4299-detail-en-phone.webp) |
| 「今回は認証しない」を押した直後 | [画像](issue-4299-declined-pc.webp) | [画像](issue-4299-declined-phone.webp) |
