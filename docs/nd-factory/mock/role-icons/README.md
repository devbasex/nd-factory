# 役のアイコンのモック

会話・「承認待ち・問い合わせ」・進捗で、どの役の AI の発言や依頼か、だれが対応中かを絵で示す（#1963）。対象はオーガナイザー・バトラー・レフェリー・ワーカーの 4 つで、レフェリーとスーパーバイザーは 1 つを共用する。3 つとも作ってある。

## 見方と、直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/role-icons/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/role-icons/index.html npm run mock:up` で開く。会話・依頼・Issue は作り物で、何も送らない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、下の「画像」の表の値 |
| 幅 | `&view=` の後に、`pc`・`phone`（390 px） |
| 配色 | `&color=` の後に、`light`・`dark` |
| アイコン | `&icons=` の後に、`1`（出す）・`0`（出さない。本文の幅を比べる用） |

モックを直したら、`node docs/nd-factory/mock/role-icons/check.mjs http://127.0.0.1:8000/role-icons/index.html` を打つ。すべての場面・2 つの幅・明暗の組で、はみ出さないこと・アイコンが文字と重ならないこと・押す所が 44 px 以上あること・axe の違反が無いことを見る。続けて、出す行と出さない行・本文の幅・役の名前の読み上げ・外から読み込まないことを見る。最後の行が `OK 0 errors []` なら通っている。末尾に `docs/nd-factory/mock/role-icons` を足すと、下の画像を撮り直す。

## 決めたこと

- **絵は、役を表す道具にする**。オーガナイザーは指揮棒、バトラーは蝶ネクタイ、レフェリーは笛、ワーカーはヘルメット。20 px でも輪郭だけで見分けられる。キャラクターの顔は小さくすると 4 つが似て見え、頭文字は見た目を華やかにする目的に合わないので採らない
- **役ごとに違う淡い色の丸い下地を付ける**。下地の丸が、状態のアイコン（◆▶✓■✕○◌）との違いにもなる。色は、状態の緑・青・紫・黄・赤と違うだいだい・青緑・赤紫・黄緑にする。文字と同じ 1 色は、状態のアイコンと見え方が近づくので採らない
- **会話では、アイコンと役の名前を、本文の上の 1 行に出す**。本文の横に置かないので、本文の幅は変わらない。マウスを載せられないスマートフォンでも、名前が読める
- **まとまりは、人の発言か「nd-factory からの依頼」の後の、最初の AI の行から始まる**。ツールの実行だけの行も、AI の行に数える。会話の区切りや裏の作業の行を挟んでも、同じ役が続く間は繰り返さない
- **「承認待ち・問い合わせ」の一覧は、行の頭にアイコンだけを出し、詳細では役の名前を添える**。一覧で名前も出すと、狭い幅で問いの文が短くなる
- **進捗は、「〜が対応中」の文の頭に、少し小さい 20 px で添える**。「計画への追加待ち」は役が対応していないので、付けない
- **役の名前の文が隣にあれば、読み上げは文だけにする**。無ければアイコンが名前を持つ。どちらでも、マウスを載せると役の名前が出る

## 役を決める値

実装では次の値だけから決め、無ければアイコンを出さない。行の文と操作はそのまま出す。

| 所 | 値 | 役 |
| --- | --- | --- |
| 手元の会話 | 会話の行の `role` | `organizer` はオーガナイザー、`conductor` はワーカー、`butler` はバトラー |
| 実行の会話 | 会話の対応（`talks`）を持つ所 | 実行の `talks` はワーカー、計画の `talks` はレフェリー |
| 依頼を出した役 | 承認の依頼の行の `issuer` | 値と同じ役。API が一覧と詳細の両方で返し、値の無い前の依頼では null になる |
| 対応中の役 | 進捗の行の受け持つ者 | レフェリー・バトラー・オーガナイザー |

取り次ぎの資料を作った役は、API が資料と一緒に保存し、詳細の `relay_by` で返す。`relay_by` の値でアイコンと文を出す。値の無い前の資料では、文だけを残してアイコンを出さない。

## 画像

| 場面 | 値 | 1280 px・ライト | 1280 px・ダーク | 390 px・ライト | 390 px・ダーク |
| --- | --- | --- | --- | --- | --- |
| 4 つのアイコン | `icons` | [画像](issue-1963-pc-light-icons.png) | [画像](issue-1963-pc-dark-icons.png) | [画像](issue-1963-phone-light-icons.png) | [画像](issue-1963-phone-dark-icons.png) |
| 絵柄と色の案 | `plans` | [画像](issue-1963-pc-light-plans.png) | [画像](issue-1963-pc-dark-plans.png) | [画像](issue-1963-phone-light-plans.png) | [画像](issue-1963-phone-dark-plans.png) |
| オーガナイザーの会話 | `talk` | [画像](issue-1963-pc-light-talk.png) | [画像](issue-1963-pc-dark-talk.png) | [画像](issue-1963-phone-light-talk.png) | [画像](issue-1963-phone-dark-talk.png) |
| 実行の会話 | `run` | [画像](issue-1963-pc-light-run.png) | [画像](issue-1963-pc-dark-run.png) | [画像](issue-1963-phone-light-run.png) | [画像](issue-1963-phone-dark-run.png) |
| 承認待ち・問い合わせの一覧 | `waiting` | [画像](issue-1963-pc-light-waiting.png) | [画像](issue-1963-pc-dark-waiting.png) | [画像](issue-1963-phone-light-waiting.png) | [画像](issue-1963-phone-dark-waiting.png) |
| 承認待ち・問い合わせの詳細 | `detail` | [画像](issue-1963-pc-light-detail.png) | [画像](issue-1963-pc-dark-detail.png) | [画像](issue-1963-phone-light-detail.png) | [画像](issue-1963-phone-dark-detail.png) |
| 進捗 | `progress` | [画像](issue-1963-pc-light-progress.png) | [画像](issue-1963-pc-dark-progress.png) | [画像](issue-1963-phone-light-progress.png) | [画像](issue-1963-phone-dark-progress.png) |

## 実装したフロント

実際のフロントで撮った画像である。会話・依頼・Issue は作り物である。

| 場面 | 1280 px・ライト | 1280 px・ダーク | 390 px・ライト | 390 px・ダーク |
| --- | --- | --- | --- | --- |
| オーガナイザーの会話 | [画像](issue-1963-screen-pc-light-talk.png) | [画像](issue-1963-screen-pc-dark-talk.png) | [画像](issue-1963-screen-phone-light-talk.png) | [画像](issue-1963-screen-phone-dark-talk.png) |
| Issue の実行の会話 | [画像](issue-1963-screen-pc-light-run.png) | [画像](issue-1963-screen-pc-dark-run.png) | [画像](issue-1963-screen-phone-light-run.png) | [画像](issue-1963-screen-phone-dark-run.png) |
| 計画の判断の会話 | [画像](issue-1963-screen-pc-light-plan.png) | [画像](issue-1963-screen-pc-dark-plan.png) | [画像](issue-1963-screen-phone-light-plan.png) | [画像](issue-1963-screen-phone-dark-plan.png) |
| 承認待ち・問い合わせの一覧 | [画像](issue-3179-screen-pc-light-waiting.png) | [画像](issue-3179-screen-pc-dark-waiting.png) | [画像](issue-3179-screen-phone-light-waiting.png) | [画像](issue-3179-screen-phone-dark-waiting.png) |
| 承認待ち・問い合わせの詳細 | [画像](issue-3179-screen-pc-light-detail.png) | [画像](issue-3179-screen-pc-dark-detail.png) | [画像](issue-3179-screen-phone-light-detail.png) | [画像](issue-3179-screen-phone-dark-detail.png) |
| 進捗 | [画像](issue-3179-screen-pc-light-progress.png) | [画像](issue-3179-screen-pc-dark-progress.png) | [画像](issue-3179-screen-phone-light-progress.png) | [画像](issue-3179-screen-phone-dark-progress.png) |
