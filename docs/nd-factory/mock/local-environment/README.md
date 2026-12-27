# ローカル検証環境のモック

所有PC の中で動かしたアプリの、検証環境のカード。プロジェクトのページと所有PC のページの両方で、状態と使用中のメモリを見て、アプリを開く・止める・動かす・消すを押して試せる。セッションを止めたときに連れて止まる様子と、ほかの端末から開く道を 1 つずつ試し、前に開けた道が先に出る様子も試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/local-environment/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/local-environment/index.html npm run mock:up` で開く。設計は [ローカル検証環境](../../local-environment.md) にある。プロジェクト・PC・URL・大きさは作り物で、何も止めず、消さない。

### 実装したページ

ダミーの値で動かして撮った。フィーチャートグル `local_environment` を On にしたときの見た目である。

- PC の幅: [プロジェクトの設定・動作中](issue-2905-pc-project.png)・[「アプリを開く」を初めて押した後](issue-2905-pc-open.png)・[「消す」の確認](issue-2905-pc-remove.png)・[所有PC の設定・動作中と停止中](issue-2905-pc-machine.png)・[所有PC がオフライン](issue-2905-pc-offline.png)・[進捗のパネル・動作中](issue-2905-pc-talk.png)・[進捗のパネル・まだ無い](issue-2905-pc-none.png)・[最後のセッションを止めた後](issue-2905-pc-linked.png)
- スマートフォンの幅: [プロジェクトの設定・動作中](issue-2905-phone-project.png)・[「アプリを開く」を押した後](issue-2905-phone-open.png)・[所有PC の設定](issue-2905-phone-machine.png)・[進捗のパネル](issue-2905-phone-talk.png)・[最後のセッションを止めた後](issue-2905-phone-linked.png)

### 実装の前の案

動かさずに見るときは、次の画像を開く。実装の前に描いた案で、文言と配置は「実装したページ」の画像を正とする。別の PC とスマートフォンから開く道は、まだ作っていない。

- PC の幅: [動作中](issue-2791-pc-running.png)・[所有PC のページ](issue-2791-pc-machine.png)・[最後のセッションを止めた後](issue-2791-pc-linked.png)・[「消す」を押したときの確認](issue-2791-pc-remove.png)
- PC の幅で、別の PC から開く道: [1 SSH](issue-2857-pc-ssh.png)・[Windows に `ssh` が無く、WSL を通す](issue-2857-pc-wsl.png)・[2 Tailscale](issue-2857-pc-tailscale.png)・[3 SSH を有効にする](issue-2857-pc-enable.png)・[4 Tailscale を入れる](issue-2857-pc-install.png)・[前に開けた道が先に出る](issue-2857-pc-known.png)・[補助プログラムで開いた後](issue-2857-pc-helper.png)・[SSH の転送が切れた](issue-2857-pc-cut.png)
- スマートフォンの幅: [動作中](issue-2791-phone-running.png)・[所有PC のページ](issue-2791-phone-machine.png)・[最後のセッションを止めた後](issue-2791-phone-linked.png)・[空きが足りない](issue-2791-phone-nospace.png)
- スマートフォンの幅で開く道: [1 Tailscale](issue-2857-phone-tailscale.png)・[2 SSH のアプリ](issue-2857-phone-app.png)・[3 Tailscale を入れる](issue-2857-phone-install.png)・[前に開けた道で、押すだけで開いた後](issue-2857-phone-known.png)・[止まった後に転送が残っている](issue-2857-phone-leftover.png)

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場所 | `?page=` の後に、`project`（プロジェクト）・`machine`（所有PC） |
| 場面 | `&scene=` の後に、`running`（動作中）・`shared`（動作中で、ほかのセッションも動いている）・`preparing`（準備中）・`stopped`（本人が止めた）・`idle`（使わなかったので止まった）・`linked`（最後のセッションが止まったので止まった）・`rested`（PC を休ませた）・`storage`（空きが少ないので止まった）・`nospace`（空きが足りず動かせない）・`failed`（起動できない）・`offline`（所有PC がオフライン）・`none`（まだ無い）・`remote`（ほかの端末から初めて開く）・`known`（前に開けた道がある）・`helper`（補助プログラムがある）・`cut`（SSH の転送が切れた）・`leftover`（止まった後に転送のコマンドが残っている）・`wsl`（別の PC の Windows に `ssh` が無く、WSL を通す） |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/local-environment/check.mjs http://127.0.0.1:8000/local-environment/index.html` を打つ。360・390・768・1280 px と明暗と場面の組ではみ出さず、押せる部品が 44 px 以上であること、PC とスマートフォンの幅のどちらでも、プロジェクトと所有PC のページの両方に、状態と「アプリを開く」「動かす」「止める」「消す」があり、押すと変わること、「動かす」「止める」のそばにメモリが出ること、止まった理由が本人・使わなかった・最後のセッションで違う文になること、セッションに連れて止まるのは最後のセッションのときだけであること、確認を出すのが「消す」だけであること、開けないときに理由を出すことを確認する。ほかの端末から開く道では、PC とスマートフォンのそれぞれで決めた順に進むこと、開けた道が次から先に出ること、「-」で始まる宛先をコマンドに入れないこと、PC の名前が公開されることと SSH の入口が増えることを先に出すことも確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
