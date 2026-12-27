# 手元の Chrome のモック

会話の AI が、利用者の PC の Chrome を操作するときの見え方。会話のカードから、拡張機能を入れる・範囲を選ぶ・つなぐ・切るまでと、設定の「PC の Chrome」、SaaS 管理の「開発者モード」を押して試せる。設計は [手元の Chrome](../../local-browser.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/local-browser/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/local-browser/index.html npm run mock:up` で開く。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`first`（初めて。拡張機能が無い）・`pick`（範囲を選ぶ窓）・`saved`（保存した Chrome でつなぐ）・`on`（つないでいる間）・`lost`（途中で切れた）・`settings`（設定の「PC の Chrome」）・`admin`（SaaS 管理の「開発者モード」） |
| 開発者モード | `&dev=` の後に、`off`・`on` |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

本物の Chrome にはつながず、拡張機能も入れない。窓は、実際は拡張機能が Chrome の別の窓に出す。モックの窓はサイトとタブを選ぶ形だが、実際の窓は、[すべてのサイトとタブ](../../local-browser.md#操作してよい範囲) を 1 回許すだけで、GitHub も止めない。モックは nd-factory のページを開発者モードでだけ操作できる形だが、実際は、開発者モードでなくても [AI が新しいタブで開ける](../../local-browser.md#nd-factory-のページを守る)。Cookie を読めることと、PC のファイルをサイトに渡せることも、窓の文に出す。タブと名前は作り物で、読み込み直すと戻る。

拡張機能を入れる案内は、[ストアで配る](../../local-browser.md#配り方) 形で、[実際のフロント](../../detail/browser-extension.md#入れてから登録するまで) と同じである。実際のフロントは次の 4 枚で見られる。

- [設定の「PC の Chrome」。拡張機能が無いとき](issue-2211-settings-install.png)
- [設定の「PC の Chrome」。フォルダーから入れた拡張機能が古いとき](issue-2211-settings-update.png)
- [会話のカードの「接続の準備」を開いた所](issue-2211-card-install.png)
- [接続専用のページ。拡張機能が無いとき](issue-2211-page-install.png)

カードの中身は、つなぐ流れを追うためにすべて開いて見せる。実際のフロントのカードは、[見出しとボタンの 1 行と、目的の 1 行](../../detail/browser-card.md#決まり) だけを出し、サイトは「詳細」に、入れる案内は「接続の準備」に畳む。モックは保存した Chrome でも「接続」を押してつなぐが、実際のフロントは、「すべてのサイト」を 1 回許した Chrome に [何も押さずにつなぐ](../../detail/browser-card.md#押さずにつなぐ)。

モックを直したら、`node docs/nd-factory/mock/local-browser/check.mjs http://127.0.0.1:8000/local-browser/index.html` を打つ。360・768・1280 px と明暗と場面の組ではみ出さないこと、初めてのときに入れる案内からつながるまで進むこと、nd-factory と GitHub のタブを開発者モードのほかでは選べないこと、保存した Chrome は 1 回でつながること、1 回で切れて何も残らないこと、開発者モードの接続を切った後だけは取り出された token への備えが閉じるまで残ること、途中で切れたときのトーストから 1 回でつなぎ直せることと、トーストが「×」と時間で消えること、保存した Chrome を削除できること、開発者モードの切り替えが記録に並ぶことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

## 実際のフロントの見え方

開発者モードの接続の見え方を、作り物のデータで写した。決まりは [開発者モードの接続の見え方](../../detail/browser-card.md#開発者モードの接続の見え方) にある。

| 場所と状態 | 写し |
| --- | --- |
| 会話のカード。つなぐ前 | [issue-2654-card.png](issue-2654-card.png) |
| 会話の帯。別のページでつないでいる間 | [issue-2654-bar.png](issue-2654-bar.png) |
| 会話のトースト。切断した後 | [issue-2654-ended-toast.png](issue-2654-ended-toast.png) |
| 接続専用のページ。つなぐ前と、切れた後 | [issue-2654-page.png](issue-2654-page.png)・[issue-2654-page-ended.png](issue-2654-page-ended.png) |
| チームの監査ログ・SaaS 管理の監査ログ | [issue-2654-team-audit.png](issue-2654-team-audit.png)・[issue-2654-saas-audit.png](issue-2654-saas-audit.png) |
| 承認の履歴 | [issue-2654-approval.png](issue-2654-approval.png) |
