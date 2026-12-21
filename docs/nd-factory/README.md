# nd-factory の文書

nd-factory が何をし、どう作られているかを読むための一式である。機能の分け方を、すべての文書の共通の軸にする。

| 知りたいこと | 文書 |
| --- | --- |
| なぜ作り、何ができるか | [要求定義書](requirements.md) |
| 全体の組み立てと、その理由 | [設計書](design.md) |
| 機能ごとの作りと、その理由 | [詳細設計書](#機能の一覧) |
| これから作るもの | [実装計画](plan.md) |
| 仕事の続きから始まるフロント（切り替えと最初のページはできた） | [ミッションモード](mission-mode.md) |
| テーマ・ndf-home のリポジトリ・開発への渡し方 | [ndf-home で構想を進める場](mission-work.md) |
| AI が作った文書を URL で渡す（置き場を決める所・読む所・セッションと開発コンテナから出す所・HTML を動かす所ができている） | [共有文書](shared-documents.md) |
| PC ごとの NDF の認証を 1 つのページで続けて許可し、使わない認証を決める | [NDF の認証を続けて許可する](account-auth.md) |
| 設定などのページのアクションを減らす直し方と、確認のダイアログの仕分け（守りの結果のカードだけを作った。ほかはこれから作る） | [アクションを減らす](fewer-actions.md) |
| フロントのすべてのパネルを VS Code のように配置できるようにする（承認待ちの設計） | [パネルの配置](panel-layout.md) |
| 会話の入力欄で話し、文字にして入れる | [会話の入力欄の音声入力](voice-input.md) |
| 機能を環境ごとに On/Off するフィーチャートグルと、SaaS オーナーだけが使う SaaS 管理ページ（承認を受け、トグルの土台と SaaS オーナーと SaaS 管理の API を作った。ほかはこれから作る） | [フィーチャートグルと SaaS 管理ページ](feature-toggles.md) |
| シナリオを選んで問いに答えると、リポジトリ・要件・最初の Issue まで進む（承認を受けた設計。シナリオの定義の形と、質問のカードを 1 つずつ見せる形を作った。ほかはこれから作る） | [オンボーディング](onboarding.md) |
| 開発の初心者が、案内と学ぶ支援を受けながら同じことをできるようにする（承認待ちの設計） | [ビギナーモード](beginner-mode.md) |
| セッションを動かす PC のディスクの空きを測り、早めに片付けて、満杯で Docker と全セッションが止まるのを防ぐ（承認を受けた設計。計測・内訳・段階と、サービスと NDF への受け渡し・判断の要らない片付け・抑制と停止・予備タンクと Docker の起こし直しはできた） | [PC のストレージの見張りと片付け](disk-space.md) |
| 所有PC の nd-factory を休ませる・終了する・切り離す、スリープや通信の切断で作業を壊さない（承認待ちの設計） | [PC を休ませる・終了する・切り離す](pc-stop.md) |
| 動いているセッションを、会話と作業を終わらせずにその場で凍らせ、すぐに続きから動かす（承認待ちの設計） | [セッションの一時停止](session-pause.md) |
| オーガナイザーが実機の PC（Linux・macOS）で確かめる手段（承認待ちの設計） | [オーガナイザーが実機の PC で確かめる](verification-machines.md) |
| オーガナイザーが、検証環境のフロントをブラウザーで確かめる（部品はできている。検証環境にはまだつないでいない） | [検証環境のフロントをブラウザーで確かめる](verification-browser.md) |
| nd ランタイムが PC の Node.js に頼らないよう、PC 本体に小さな常駐を残して Node.js を同梱し、残りをコンテナへ移す（承認待ちの設計） | [nd ランタイムを PC 本体の部分とコンテナに分ける](runtime-split.md) |

## 機能の一覧

機能ごとの詳細設計書が、先頭の `covers:` で受け持つファイルのパス（リポジトリの根からの glob）を持つ。1 行に 1 つのパスを書き、`{a,b}` のような波括弧でまとめない。変更から書き直す文書を選ぶ NDF は Git の glob で照らし、波括弧を展開しないので、受け持ちが無いことになる。テスト（`test/`・`e2e/` の下）・`README.md`・`docs/`・`issues/`・`package-lock.json` を除く Git の管理下のすべてのファイルが、ちょうど 1 本の詳細設計書に当たる。除いたもの（テスト・`README.md`・文書など）は `covers:` に書かない。テストを足しても `covers:` は直さない。書くと文書の検査が「この行を消す」と落とし、commit の前の検査（`.githooks/pre-commit`）が commit を止める。`tools/test/nd-factory-docs.test.ts` がこれを検査するので、ファイルを足したら、受け持つ詳細設計書の `covers:` に当たるかを見る。1 本の文書の大きさの目安は 64 KiB（65,536 バイト）である。超えたら主題ごとの文書に分け、経緯は Git の履歴と Issue に任せて今の決まりだけを残す。同じテストが、目安を超えた文書を知らせる。

| # | 機能 | 詳細設計書 |
| --- | --- | --- |
| 1 | スキーマの正本（contracts） | [detail/contracts.md](detail/contracts.md) |
| 2 | 横断の部品（core） | [detail/core.md](detail/core.md) |
| 3 | API の起点と認可 | [detail/api.md](detail/api.md) |
| 4 | サインインとログイン | [detail/signin.md](detail/signin.md) |
| 5 | 利用者とチーム | [detail/users-and-teams.md](detail/users-and-teams.md) |
| 6 | データベース | [detail/database.md](detail/database.md) |
| 7 | 手元のマシンと nd ランタイム（常駐と登録） | [detail/machines.md](detail/machines.md) |
| 8 | 手元の会話のページ | [detail/local-conversation.md](detail/local-conversation.md) |
| 9 | 画面の土台 | [detail/web-foundation.md](detail/web-foundation.md) |
| 10 | 画面のルートと操作 | [detail/web-routes.md](detail/web-routes.md) |
| 11 | 画面のオフラインとデータ | [detail/web-data.md](detail/web-data.md) |
| 12 | 業務の画面 | [detail/web-screens.md](detail/web-screens.md) |
| 13 | AWS のスタック | [detail/app-stack.md](detail/app-stack.md) |
| 14 | 反映のパイプライン | [detail/pipeline.md](detail/pipeline.md) |
| 15 | 設置のコマンド | [detail/setup.md](detail/setup.md) |
| 16 | 漏れの検査 | [detail/leak-check.md](detail/leak-check.md) |
| 17 | CI と手元の検査 | [detail/ci.md](detail/ci.md) |
| 18 | モックの配信 | [detail/mock-viewer.md](detail/mock-viewer.md) |
| 19 | リポジトリの決まりと NDF の設定 | [detail/repository.md](detail/repository.md) |
| 20 | NDF の契約の照合 | [detail/ndf-contract.md](detail/ndf-contract.md) |
| 21 | 漏れの検査の 1 回の探し | [detail/leak-scan.md](detail/leak-scan.md) |
| 22 | 費用の見込みと使える量の判定 | [detail/cost.md](detail/cost.md) |
| 23 | 実行の場所 | [detail/execution.md](detail/execution.md) |
| 24 | ランナー | [detail/runner.md](detail/runner.md) |
| 25 | 承認と通知 | [detail/decisions.md](detail/decisions.md) |
| 26 | サービスが立てるオーガナイザー | [detail/organizer.md](detail/organizer.md) |
| 27 | 手元のマシンの守り | [detail/machine-security.md](detail/machine-security.md) |
| 28 | 文書ビューア | [detail/documents.md](detail/documents.md) |
| 29 | シークレットの管理 | [detail/secrets.md](detail/secrets.md) |
| 30 | ndf-home のリポジトリとテーマ | [detail/work-repository.md](detail/work-repository.md) |
| 31 | ndf設定 | [detail/ndf-settings.md](detail/ndf-settings.md) |
| 32 | 検証環境のフロントの確かめ | [detail/verify-browser.md](detail/verify-browser.md) |
| 33 | ミッションのセッションの開始のページと考える材料 | [detail/mission-mode.md](detail/mission-mode.md) |
| 34 | 会話が届くまで | [detail/machine-conversations.md](detail/machine-conversations.md) |
| 35 | フロントから会話へ届ける | [detail/machine-inputs.md](detail/machine-inputs.md) |
| 36 | セッションのコンテナ | [detail/session-containers.md](detail/session-containers.md) |
| 37 | セッションのイメージ | [detail/session-images.md](detail/session-images.md) |
| 38 | ndf run の進み具合とセッションのキュー | [detail/session-queues.md](detail/session-queues.md) |
| 39 | 前のセッションから続ける | [detail/session-handoffs.md](detail/session-handoffs.md) |
| 40 | 開発コンテナ | [detail/dev-containers.md](detail/dev-containers.md) |
| 41 | フロントからの認証 | [detail/machine-auth.md](detail/machine-auth.md) |
| 42 | フロントからの更新 | [detail/runtime-update.md](detail/runtime-update.md) |
| 43 | セッションのエディター | [detail/session-editor.md](detail/session-editor.md) |
| 44 | 再起動と止める前の支度 | [detail/session-restarts.md](detail/session-restarts.md) |
| 45 | エディターのファイルの操作 | [detail/session-editor-files.md](detail/session-editor-files.md) |
| 46 | パネルの配置の作り | [detail/panel-layout.md](detail/panel-layout.md) |
| 47 | SaaS 管理とフィーチャートグル | [detail/saas-admin.md](detail/saas-admin.md) |
| 48 | PC の予備タンクと Docker の復旧 | [detail/storage-reserve.md](detail/storage-reserve.md) |
| 49 | PC のストレージの片付け | [detail/storage-cleanup.md](detail/storage-cleanup.md) |

まだコードの無い部分の設計も、その機能の詳細設計書の「これから作るもの」に置く。[ミッションモード](mission-mode.md)・[ndf-home で構想を進める場](mission-work.md) は、大半にまだ受け持つコードの無い設計なので `covers:` を書けず、この階層に置く。[PC のストレージの見張りと片付け](disk-space.md)・[オーガナイザーが実機の PC で確かめる](verification-machines.md)・[パネルの配置](panel-layout.md)・[nd ランタイムを PC 本体の部分とコンテナに分ける](runtime-split.md)・[PC を休ませる・終了する・切り離す](pc-stop.md)・[セッションの一時停止](session-pause.md) も、受け持つコードが無いので同じである（パネルの配置のできた部分の作りは [パネルの配置の作り](detail/panel-layout.md) に書く）。[PC の認証情報を転送する](secret-transfer.md) も、承認を受けた設計のうち大半にまだコードが無いので同じで、できた部分の作りは [シークレットの管理](detail/secrets.md#保管) に書く。[フィーチャートグルと SaaS 管理ページ](feature-toggles.md) も同じで、できた部分の作りは [SaaS 管理とフィーチャートグル](detail/saas-admin.md) に書く。[共有文書](shared-documents.md)・[NDF の認証を続けて許可する](account-auth.md)・[検証環境のフロントをブラウザーで確かめる](verification-browser.md) は、決めたことと理由だけを持ち、コードは機能ごとの詳細設計書が受け持つので、同じ階層に置く。できた部分の作りは、[ndf-home のリポジトリとテーマ](detail/work-repository.md)・[ミッションのセッションの開始のページと考える材料](detail/mission-mode.md) や [共有文書を読む所](detail/documents.md#共有文書)・[共有文書を出す所](detail/session-containers.md#共有文書を出す)・[続けて許可](detail/machine-auth.md#続けて許可) のように詳細設計書に書く。用語の意味は [用語集](glossary.md) にある。

フロントの見た目の手本は [mock/](mock/README.md) にある。新しいページの手本は、チャットモードが `ui-v12/`、ミッションモードが `mission/`、共有文書が `documents/` である。

## この一式に無いもの

| 知りたいこと | 文書 |
| --- | --- |
| 設置・反映・検査の手順 | [docs/operations/](../operations/setup.md) |
