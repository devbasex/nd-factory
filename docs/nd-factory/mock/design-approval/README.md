# 設計の承認と、設計・リリース承認のモック

「承認待ち・問い合わせ」で、設計書か画面モックを先に作った Issue の設計の承認と、リリースの前に 1 回だけ答える設計・リリース承認を、押して試せる。設計の承認、設計・リリース承認、進捗の「設計承認待ち」は、どれもフロントにある。進捗のフロントでは、行の「承認待ちの詳細を開く」の代わりに、ほかの承認と同じ「回答する」を出す。今のフロントと承認の決まりは [承認と問い合わせ](../../detail/decisions.md) にある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/design-approval/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/design-approval/index.html npm run mock:up` で開く。Issue・設計書・画像は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、下の「画像」の表の値 |
| 幅 | `&view=` の後に、`pc`・`phone`（390 px） |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/design-approval/check.mjs http://127.0.0.1:8000/design-approval/index.html` を打つ。すべての場面・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、資料を開いて戻る・答える・初めから開く Issue・進捗から開く流れを見る。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

## 決めたこと

- **設計・リリース承認は、Issue ごとに折り畳む**。まだ見ていない設計がある Issue と、承認の後に変わった Issue だけを初めから開く。すべて開くと答えるボタンまでが長くなり、すべて畳むと見る所を見落とす
- **見るものが無い Issue も並べる**。「承認した設計のまま」「見るものなし」「取得できませんでした」を見出しの印で分け、開くと理由が出る。無いことと、取れなかったことを取り違えさせない
- **承認の後に変わった所は、文書は差分、画像は承認したときと今を並べて示す**
- **設計書と画面モックは、「選ぶとどうなるか」のすぐ後に置く**。タブの中に入れると、開かずに答えてしまう。設計・リリース承認では、要点の 1 行目からも移れる
- **設計書の章と画像は、フロントの中で開く**。画像は承認資料の上に重ねて開き、閉じると読んでいた位置に戻る。設計書の章は文書ビューアで開き、戻ると、読んでいた位置と開け閉めが残る。画面モックだけを先に作った Issue では、設計書の欄を出さない
- **承認しないときの言葉は、設計の承認が「変更要求」、設計・リリース承認が「却下」**。設計の承認は直した設計がもう一度届く。設計・リリース承認は、理由に Issue の番号を書かなければそこで止まる
- **却下の理由の欄に、Issue の番号と直す所の書き方を示す**。NDF は「#41: 直す所」の形を読み、直しの Issue を作り、閉じたらもう一度承認を求める。示さないと、この動きに気づけない
- **前の版の NDF のリリースの承認は、設計の欄に「対応していません」と出し、ほかの資料と答え方は変えない**。無いことにすると、設計の変更が無いと読める
- **設計の承認を待つものは、進捗の「CI・マージ」に「設計承認待ち」と出す**。カードの種類と並びは変えず、説明の文に足す

## 画像

| 場面 | 値 | 1280 px | 390 px |
| --- | --- | --- | --- |
| 一覧 | `list` | [画像](issue-2697-pc-list.png) | [画像](issue-2697-phone-list.png) |
| 設計の承認 | `design` | [画像](issue-2697-pc-design.png) | [画像](issue-2697-phone-design.png) |
| 設計の承認（画面モックだけ） | `design-mock` | [画像](issue-2697-pc-design-mock.png) | [画像](issue-2697-phone-design-mock.png) |
| 変更要求を書く | `design-change` | [画像](issue-2697-pc-design-change.png) | [画像](issue-2697-phone-design-change.png) |
| 設計・リリース承認 | `release` | [画像](issue-2697-pc-release.png) | [画像](issue-2697-phone-release.png) |
| 却下の理由を書く | `release-reject` | [画像](issue-2697-pc-release-reject.png) | [画像](issue-2697-phone-release-reject.png) |
| 見るものが無いリリース | `release-none` | [画像](issue-2697-pc-release-none.png) | [画像](issue-2697-phone-release-none.png) |
| 前の版の NDF | `release-old` | [画像](issue-2697-pc-release-old.png) | [画像](issue-2697-phone-release-old.png) |
| 進捗 | `progress` | [画像](issue-2697-pc-progress.png) | [画像](issue-2697-phone-progress.png) |
| Issue が多いリリース | `release-many` | — | [画像](issue-2697-phone-release-many.png) |
| 設計書の章を開いた | `document` | — | [画像](issue-2697-phone-document.png) |
| 画面モックを開いた | `image` | — | [画像](issue-2697-phone-image.png) |
| 回答した後 | `answered` | — | [画像](issue-2697-phone-answered.png) |
| 読み込み中 | `loading` | — | [画像](issue-2697-phone-loading.png) |
| 読めない | `error` | — | [画像](issue-2697-phone-error.png) |
| オフライン | `offline` | — | [画像](issue-2697-phone-offline.png) |
| 回答できない人 | `owner` | — | [画像](issue-2697-phone-owner.png) |

## 実装した画面

設計の承認、設計・リリース承認、進捗を、作り物の値で動かして撮ったもの。

| 場面 | 1280 px | 390 px |
| --- | --- | --- |
| 設計の承認 | [画像](issue-2697-built-pc-design.png) | [画像](issue-2697-built-phone-design.png) |
| 画面モックを開いた | [画像](../../manual/images/approvals-design-image.webp) | [画像](issue-2697-built-phone-image.png) |
| 変更要求を書く | [画像](../../manual/images/approvals-design-change.webp) | [画像](issue-2697-built-phone-design-change.png) |
| 設計・リリース承認 | [画像](issue-3096-built-pc-release.png) | [画像](issue-3096-built-phone-release.png) |
| 設計・リリース承認で却下の理由を書く | [画像](../../manual/images/approvals-release-reject.webp) | — |
| 進捗の「設計承認待ち」 | [画像](../../manual/images/progress-panel.webp) | [画像](../../manual/images/progress-phone.webp) |
