# 問題を伝えるのモック

フロントで見つけた問題を、状態を添えて自分のセッションへ伝える流れを、押して試せる。設計は [問題を伝える](../../problem-report.md) にある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/problem-report/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/problem-report/index.html npm run mock:up` で開く。中身は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、下の表の名前 |
| 幅 | `&view=` の後に、`pc`・`phone`（390 px） |
| 配色 | `&color=` の後に、`light`・`dark` |

- メニューは、この入口のほかの行を減らして描いている
- 本人のセッションだけを並べるので、「権限なし」の場面は無い

モックを直したら、`node docs/nd-factory/mock/problem-report/check.mjs http://127.0.0.1:8000/problem-report/index.html` を打つ。11 の場面・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、2 つの入口から同じダイアログが開くこと・外したものが渡す文から消えること・違うプロジェクトを選ぶと名前が外れること・送れない理由・送った後に結果を読めることを見る。最後の行が `OK 0 errors []` なら通っている。末尾に `docs/nd-factory/mock/problem-report` を足すと、[モックの画像](#画像) を撮り直す。

## 画像

| 場面 | 名前 | 1280 px | 390 px |
| --- | --- | --- | --- |
| 入口: アカウントのメニュー | `menu` | [画像](issue-2817-pc-menu.png) | [画像](issue-2817-phone-menu.png) |
| 入口: エラーの表示の横 | `error` | [画像](issue-2817-pc-error.png) | [画像](issue-2817-phone-error.png) |
| 送る前（メニューから） | `report` | [画像](issue-2817-pc-report.png) | [画像](issue-2817-phone-report.png) |
| 送る前（エラーから。添えるものを見て外す） | `report-error` | [画像](issue-2817-pc-report-error.png) | [画像](issue-2817-phone-report-error.png) |
| 違うプロジェクトのセッションを選んだ | `other` | [画像](issue-2817-pc-other.png) | [画像](issue-2817-phone-other.png) |
| セッションを読み込み中 | `loading` | [画像](issue-2817-pc-loading.png) | [画像](issue-2817-phone-loading.png) |
| 動いているセッションが無い | `none` | [画像](issue-2817-pc-none.png) | [画像](issue-2817-phone-none.png) |
| オフライン | `offline` | [画像](issue-2817-pc-offline.png) | [画像](issue-2817-phone-offline.png) |
| 送れなかった | `failed` | [画像](issue-2817-pc-failed.png) | [画像](issue-2817-phone-failed.png) |
| 送った後 | `sent` | [画像](issue-2817-pc-sent.png) | [画像](issue-2817-phone-sent.png) |
| 結果が会話に返った | `result` | [画像](issue-2817-pc-result.png) | [画像](issue-2817-phone-result.png) |

## 作ったフロント

実装したフロントを、作り物のデータで動かして撮った。細かい文言はモックと違う所があり、こちらが今の姿である。添えるものの「通知を押した後の動き」の行は、「送る前（メニューから）」と「送る前（通知を押した後の動きを添える）」の 2 つの幅と、「送る前（エラーから）」の 1280 px の画像にだけ写っている。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 入口: アカウントのメニュー | [画像](../../manual/images/problem-report-menu.webp) | [画像](issue-3027-phone-menu.png) |
| 入口: エラーの表示の横 | [画像](../../manual/images/problem-report-error.webp) | [画像](issue-3027-phone-error.png) |
| 送る前（メニューから） | [画像](issue-4121-pc-report.webp) | [画像](../../test-procedure/images/problem-report-phone.webp) |
| 送る前（エラーから。添えるものを見て外す） | [画像](../../manual/images/problem-report-dialog.webp) | [画像](issue-3027-phone-report-error.png) |
| 送る前（通知を押した後の動きを添える） | [画像](issue-4121-pc-report-notice.webp) | [画像](issue-4121-phone-report-notice.webp) |
| 違うプロジェクトのセッションを選んだ | [画像](../../manual/images/problem-report-other.webp) | [画像](issue-3027-phone-other.png) |
| AI に渡す文を開いた | [画像](issue-3027-pc-raw.png) | [画像](issue-3027-phone-raw.png) |
| 動いているセッションが無い | [画像](issue-3027-pc-none.png) | [画像](issue-3027-phone-none.png) |
| オフライン | [画像](issue-3027-pc-offline.png) | [画像](issue-3027-phone-offline.png) |
| 送れなかった | [画像](issue-3027-pc-failed.png) | [画像](issue-3027-phone-failed.png) |
| 送った後 | [画像](../../manual/images/problem-report-sent.webp) | [画像](issue-3027-phone-sent.png) |
| 結果が会話に返り、「添えたもの」を開いた | [画像](issue-3027-pc-result-open.png) | [画像](issue-3027-phone-result-open.png) |
