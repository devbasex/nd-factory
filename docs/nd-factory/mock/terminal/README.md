# ターミナルパネルのモック

ターミナルパネル。会話の下（ターミナルペイン）にタブで並べたシェル・「⋯」の「ターミナルに接続」・複数行の貼り付けの帯・つなぎ直し・開けない理由・390 px のキーの列を試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/terminal/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/terminal/index.html npm run mock:up` で開く。設計は [ターミナルパネル](../../terminal-panel.md) にある。端末の出力は作り物の文字で、シェルにはつながない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`panel`（開いたターミナル）・`menu`（「⋯」のターミナルに接続）・`paste`（複数行の貼り付け）・`reconnect`（つなぎ直している）・`ended`（シェルが終わった）・`stopped`（止まったセッション）・`offline`（オフライン）・`pcoffline`（PC がつながっていない）・`denied`（持ち主でない）。「ターミナルに接続」のほかの状態は、`menu-stopped`（止まったセッション）・`menu-offline`（オフライン）・`menu-pcoffline`（PC がつながっていない）・`menu-noentry`（パネルの入口が無い会話）・`menu-resume`（自分で作った開発コンテナ） |
| 幅 | `&view=` の後に、`pc`・`phone`（390 px） |
| 配色 | `&color=` の後に、`light`・`dark` |
| 接続のタブ | `&tab=` の後に、`panel`（ターミナルパネル）・`pc`（PC のターミナル） |
| 接続の言語 | `&lang=` の後に、`ja`・`en`。「ターミナルに接続」のダイアログだけが切り替わる |

モックを直したら、`node docs/nd-factory/mock/terminal/check.mjs http://127.0.0.1:8000/terminal/index.html` を打つ。390・1280 px と明暗と場面の組ではみ出さないこと、閉じるに確認を出さないこと、出力のリンクは行き先を出してから開くこと、「ターミナルに接続」の 2 つのタブに決めたものだけが出て、キーボードでも移れ、日本語と英語のどちらでもはみ出しと重なりが無いこと、複数行の貼り付けをパネルの中の帯で確かめること、開けない理由を出すこと、390 px でキーの列を出すことを見る。

## 「ターミナルに接続」のダイアログ

ターミナルパネルから会話に入る道と、PC のターミナルから入る道を、2 つのタブに分ける（[#3407](https://github.com/devbasex/nd-factory/issues/3407)）。どちらも、コンテナのシェルを開き、そのシェルで同じコマンドを実行して会話に入る。まだ作っていない。

| 状態 | 場面とタブ | PC | 390 px |
| --- | --- | --- | --- |
| ターミナルパネル（初めに開く） | `menu`・`panel` | [画像](issue-3407-pc-panel.png) | [画像](issue-3407-phone-panel.png) |
| PC のターミナル | `menu`・`pc` | [画像](issue-3407-pc-pc.png) | [画像](issue-3407-phone-pc.png) |
| パネルを開けない（止まったセッション） | `menu-stopped`・`panel` | [画像](issue-3407-pc-stopped.png) | [画像](issue-3407-phone-stopped.png) |
| パネルの入口が無い会話 | `menu-noentry` | [画像](issue-3407-pc-noentry.png) | [画像](issue-3407-phone-noentry.png) |
| 自分で作った開発コンテナ | `menu-resume` | [画像](issue-3407-pc-resume.png) | [画像](issue-3407-phone-resume.png) |

- 開けない理由は、ボタンと、ボタンに添える文の代わりに出す。文はターミナルパネルに出すものと同じで、会話に入るコマンドは残す
- タブは、クリックのほか、左右の矢印・Home・End で移る。移ると中身もすぐ替わる
- 文字の選び方は、両方のタブで同じ文にする。ターミナルパネルの部品（xterm.js）は、macOS の Option での選択が既定で切れているので、作るときに `macOptionClickForcesSelection` を入れる
- リポジトリの名前が届いていない会話では、「1. コンテナのシェルを開く」のコマンドから `-w <作業フォルダー>` を省く。会話へ直に入るコマンドには戻さず、1 と 2 の順を保つ
